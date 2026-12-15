//! Candidate-only asynchronous DNS and staggered address racing.
//! Cache lifetimes come from DNS; credentials and signed URLs never enter here.
use anyhow::{bail, Result};
use hickory_resolver::{TokioResolver, lookup::Lookup, config::{NameServerConfig, ResolverConfig},
    net::runtime::TokioRuntimeProvider, proto::rr::{DNSClass, Name, RData, RecordType}};
use std::{net::{IpAddr, SocketAddr}, time::{Duration, Instant}};
use tokio::net::TcpStream;
use tracing::{Instrument, instrument::WithSubscriber};

// Only bounded classifications leave this module; resolver errors can carry
// query names and arbitrary messages. Never log their Display/Debug output.
fn dns_failure(error: &hickory_resolver::net::NetError) -> (&'static str,Option<u16>,Option<std::io::ErrorKind>) {
    use hickory_resolver::{net::{NetError,DnsError},proto::op::ResponseCode};
    match error {
        NetError::Timeout => ("dns_timeout",None,None),
        NetError::NoConnections => ("dns_no_connections",None,None),
        NetError::Busy => ("dns_busy",None,None),
        NetError::Io(e) => ("dns_io",None,Some(e.kind())),
        NetError::Dns(DnsError::NoRecordsFound(r)) => (match r.response_code {
            ResponseCode::NXDomain=>"nxdomain",ResponseCode::NoError=>"nodata",_=>"dns_response",
        },Some(r.response_code.into()),None),
        NetError::Dns(DnsError::ResponseCode(code)) => ("dns_response",Some((*code).into()),None),
        NetError::Dns(DnsError::DnssecBogus) => ("dnssec_bogus",None,None),
        _ => ("dns_other",None,None),
    }
}

pub(crate) fn safe_failure_reason(error: &anyhow::Error) -> &'static str {
    let text=error.to_string();
    match text.as_str() {
        "invalid_request"=>"invalid_request", "invalid_host"=>"invalid_host",
        "resolver_init"=>"resolver_init", "resolve_failed"=>"resolve_failed",
        "resolve_cname_cycle"=>"resolve_cname_cycle", "connect_failed"=>"connect_failed",
        "tls_failed"=>"tls_failed", "io_failed"=>"io_failed", "handshake_failed"=>"handshake_failed",
        _ if text.strip_prefix("http_").and_then(|s|s.parse::<u16>().ok()).is_some_and(|s|(100..600).contains(&s))=>"http_rejected",
        _=>"other_failure",
    }
}

struct Diagnostic {
    started:Instant, family:&'static str, stage:&'static str, outcome:&'static str,
    reason:&'static str, rcode:Option<u16>, io_kind:Option<std::io::ErrorKind>,
    count:Option<usize>, index:Option<usize>, peer:Option<SocketAddr>,
    span:tracing::Span, dispatch:tracing::Dispatch, resolver_path: &'static str,
}
impl Diagnostic {
    fn dns(v6:bool)->Self {Self{started:Instant::now(),family:if v6{"AAAA"}else{"A"},stage:"dns",
        outcome:"cancelled",reason:"owner_dropped",rcode:None,io_kind:None,count:None,index:None,peer:None,
        span:tracing::Span::current(),dispatch:tracing::dispatcher::get_default(Clone::clone),resolver_path:"not_applicable"}}
}
impl Drop for Diagnostic {
    fn drop(&mut self) {
        // Tokio may abort a losing task outside the future's poll context.
        // Keep both the subscriber and span for Drop; entering a span alone
        // does not select its subscriber for a new event.
        tracing::dispatcher::with_default(&self.dispatch,|| {
        let _entered=self.span.enter();
        if self.index.is_none() {
            tracing::info!(resolver_path=self.resolver_path,family=self.family,outcome=self.outcome,reason=self.reason,dns_rcode=self.rcode,
                io_kind=?self.io_kind,dns_ms=self.started.elapsed().as_millis() as u64,address_count=self.count,
                "voice dns family timing");
        } else {
            tracing::info!(family=self.family,stage=self.stage,outcome=self.outcome,reason=self.reason,
                io_kind=?self.io_kind,elapsed_ms=self.started.elapsed().as_millis() as u64,
                address_index=self.index,peer=?self.peer,"voice tcp address timing");
        }
        });
    }
}

pub struct Connected { pub socket: TcpStream, pub dns_ms: u64, pub tcp_ms: u64, pub dns_path: &'static str }

const KEEPWARM_HOSTS: [&str; 2] = [
    "openspeech.bytedance.com",
    "cbm01.cn-huabei-1.xf-yun.com",
];
const KEEPWARM_MIN_REFRESH_MS: u64 = 1_000;
const KEEPWARM_MAX_REFRESH_MS: u64 = 45_000;
const KEEPWARM_RETRY_BACKOFF: Duration = Duration::from_secs(5);
const KEEPWARM_MAX_TTL_SECS: u64 = 300;

fn keepwarm_refresh_delay(capped_ttl_secs: u64) -> Duration {
    let refresh_ms = (capped_ttl_secs.saturating_mul(1_000).saturating_mul(4) / 5)
        .clamp(KEEPWARM_MIN_REFRESH_MS, KEEPWARM_MAX_REFRESH_MS);
    Duration::from_millis(refresh_ms)
}

/// P2-F + P2-07 Round-5: 基于真实剩余有效期计算预刷新延迟：
/// 1) sub-1s 场景采用纳秒级 80% 计算，即使 remaining <= 1ms 也严格保证 refresh_after < remaining（零越界、极短 TTL 立即刷新）；
/// 2) >=1s 场景：若距线上整数 TTL 仅差 <=50ms（同次两包递归 CNAME 传输抖动），按整数秒 80% 对齐；
///    否则按真实剩余时长纳秒级精确计算 80%（例如剩余 1501ms 精确返回 1200.8ms），并夹紧 [1s, 45s] 且 <= 90% remaining。
fn keepwarm_refresh_delay_from_remaining(remaining: Duration, capped_ttl_secs: u64) -> Duration {
    let rem_ns = remaining.as_nanos();
    if rem_ns == 0 {
        return Duration::ZERO;
    }
    if remaining < Duration::from_millis(KEEPWARM_MIN_REFRESH_MS) {
        let eighty_ns = (rem_ns.saturating_mul(4) / 5) as u64;
        let max_strict_ns = (rem_ns.saturating_sub(1)) as u64;
        return Duration::from_nanos(eighty_ns.min(max_strict_ns));
    }
    let capped_dur = Duration::from_secs(capped_ttl_secs.max(1));
    let nominal = if capped_dur >= remaining && capped_dur.saturating_sub(remaining) <= Duration::from_millis(50) {
        keepwarm_refresh_delay(capped_ttl_secs.max(1))
    } else {
        let eff_ns = remaining.min(capped_dur).as_nanos();
        let eighty_ns = (eff_ns.saturating_mul(4) / 5) as u64;
        Duration::from_nanos(eighty_ns).clamp(
            Duration::from_millis(KEEPWARM_MIN_REFRESH_MS),
            Duration::from_millis(KEEPWARM_MAX_REFRESH_MS),
        )
    };
    let max_safe = Duration::from_nanos(((rem_ns.saturating_mul(9) / 10).max(1)) as u64);
    nominal.min(max_safe)
}

#[derive(Clone, Debug)]
struct KeepwarmEntry {
    v4_ips: Vec<IpAddr>,
    chain_names: Vec<Name>,
    expires_at: Instant,
    refresh_at: Instant,
    generation: u64,
}

#[derive(Clone, Debug)]
struct KeepwarmHostSlot {
    latest_observed: Instant,
    entry: Option<KeepwarmEntry>,
}

#[derive(Debug, PartialEq, Eq)]
enum KeepwarmLookup {
    Fresh { addrs: Vec<SocketAddr>, generation: u64 },
    Cold,
    Expired { expired_ago_ms: u64 },
    Untracked,
}

#[derive(Default)]
struct KeepwarmCache {
    entries: std::sync::RwLock<std::collections::HashMap<&'static str, KeepwarmHostSlot>>,
    next_gen: std::sync::atomic::AtomicU64,
    notify: tokio::sync::Notify,
}

impl KeepwarmCache {
    fn canonical_host(host: &str) -> Option<&'static str> {
        let trimmed = host.trim_end_matches('.');
        KEEPWARM_HOSTS
            .iter()
            .copied()
            .find(|h| trimmed.eq_ignore_ascii_case(h))
    }

    #[cfg(test)]
    fn store_lookup_schedule(&self, host: &str, lookup: &Lookup, now: Instant) -> Option<Duration> {
        self.store_lookup_schedule_observed(host, lookup, now, now)
    }

    fn store_lookup_schedule_observed(
        &self,
        host: &str,
        lookup: &Lookup,
        lookup_started: Instant,
        now: Instant,
    ) -> Option<Duration> {
        let key = Self::canonical_host(host)?;
        let Ok((addrs, min_ttl)) = lookup_addresses_with_ttl_for_host(lookup, Some(key), 443, false) else {
            return None;
        };
        let Some(ttl_secs) = min_ttl.filter(|t| *t > 0) else {
            self.invalidate_if_not_newer(key, lookup_started, now);
            return None;
        };
        let v4_ips: Vec<IpAddr> = addrs.into_iter().map(|a| a.ip()).collect();
        if v4_ips.is_empty() {
            return None;
        }
        let capped = (ttl_secs as u64).min(KEEPWARM_MAX_TTL_SECS);
        let wire_expires_at = now + Duration::from_secs(capped);
        let expires_at = wire_expires_at.min(lookup.valid_until());
        if expires_at <= now {
            self.invalidate_if_not_newer(key, lookup_started, now);
            return None;
        }
        let remaining = expires_at.duration_since(now);
        let refresh_after = keepwarm_refresh_delay_from_remaining(remaining, capped);
        let refresh_at = (now + refresh_after).min(expires_at);

        let mut chain_names = vec![lookup.query().name().clone()];
        if let Ok(req_name) = format!("{key}.").parse::<Name>()
            && !chain_names.contains(&req_name)
        {
            chain_names.push(req_name);
        }
        for r in lookup.answers() {
            if !chain_names.contains(&r.name) {
                chain_names.push(r.name.clone());
            }
            if let RData::CNAME(cname) = &r.data
                && !chain_names.contains(&cname.0)
            {
                chain_names.push(cname.0.clone());
            }
        }
        if let Ok(mut guard) = self.entries.write() {
            // P2-F Round-6: 凡启动时刻早于本 host 已记录水位（slot.latest_observed > lookup_started）的慢查询一律无条件拒写：
            // 若当前条目尚未过期则返回现役剩余刷新周期，若当前条目已过期或已被 0-TTL / TCP 失败淘汰（None）则直接返回 None，
            // 彻底阻断「慢查询 A -> 0-TTL B -> 1s 短 TTL C -> C 过期 -> 慢查询 A 完成回填旧 IP」路径！
            if let Some(slot) = guard.get(key)
                && slot.latest_observed > lookup_started
            {
                return slot
                    .entry
                    .as_ref()
                    .filter(|cur| cur.expires_at > now)
                    .map(|cur| cur.refresh_at.saturating_duration_since(now));
            }
            let generation = self.next_gen.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
            let latest_observed = guard
                .get(key)
                .map_or(lookup_started, |s| s.latest_observed.max(lookup_started));
            let entry = KeepwarmEntry {
                v4_ips,
                chain_names,
                expires_at,
                refresh_at,
                generation,
            };
            guard.insert(
                key,
                KeepwarmHostSlot {
                    latest_observed,
                    entry: Some(entry),
                },
            );
            drop(guard);
            self.notify.notify_waiters();
            return Some(refresh_after);
        }
        None
    }

    fn store_lookup_observed(&self, host: &str, lookup: &Lookup, lookup_started: Instant, now: Instant) -> bool {
        self.store_lookup_schedule_observed(host, lookup, lookup_started, now).is_some()
    }

    #[cfg(test)]
    fn store_lookup(&self, host: &str, lookup: &Lookup, now: Instant) -> bool {
        self.store_lookup_schedule(host, lookup, now).is_some()
    }

    fn next_refresh_at(&self, host: &str) -> Option<Instant> {
        let key = Self::canonical_host(host)?;
        self.entries
            .read()
            .ok()
            .and_then(|g| g.get(key).and_then(|s| s.entry.as_ref()).map(|e| e.refresh_at))
    }

    fn current_generation(&self, host: &str) -> u64 {
        let Some(key) = Self::canonical_host(host) else { return 0 };
        self.entries
            .read()
            .ok()
            .and_then(|g| g.get(key).and_then(|s| s.entry.as_ref()).map(|e| e.generation))
            .unwrap_or(0)
    }

    /// P2-06: 仅当前台在后台刷新失败期间写入了【更新代次】且尚未过期的有效缓存时，才允许抢占 5s 失败退避；
    /// 绝不用旧代次已过期的 refresh_at 去 min 抢占，防止旧缓存刷新失败后退避归零产生紧循环 DNS 风暴。
    fn next_refresh_if_newer_than(&self, host: &str, baseline_gen: u64, now: Instant) -> Option<Instant> {
        let key = Self::canonical_host(host)?;
        self.entries.read().ok().and_then(|g| {
            g.get(key)
                .and_then(|s| s.entry.as_ref())
                .filter(|e| e.generation > baseline_gen && e.expires_at > now)
                .map(|e| e.refresh_at)
        })
    }

    fn cached_chain_names(&self, host: &str) -> Vec<Name> {
        let Some(key) = Self::canonical_host(host) else { return Vec::new() };
        self.entries
            .read()
            .ok()
            .and_then(|g| g.get(key).and_then(|s| s.entry.as_ref()).map(|e| e.chain_names.clone()))
            .unwrap_or_default()
    }

    fn lookup_status(&self, host: &str, port: u16, now: Instant) -> KeepwarmLookup {
        let Some(key) = Self::canonical_host(host) else {
            return KeepwarmLookup::Untracked;
        };
        let Ok(guard) = self.entries.read() else {
            return KeepwarmLookup::Cold;
        };
        let Some(entry) = guard.get(key).and_then(|s| s.entry.as_ref()) else {
            return KeepwarmLookup::Cold;
        };
        if entry.v4_ips.is_empty() {
            return KeepwarmLookup::Cold;
        }
        if now >= entry.expires_at {
            return KeepwarmLookup::Expired {
                expired_ago_ms: now.duration_since(entry.expires_at).as_millis() as u64,
            };
        }
        KeepwarmLookup::Fresh {
            addrs: entry
                .v4_ips
                .iter()
                .copied()
                .map(|ip| SocketAddr::new(ip, port))
                .collect(),
            generation: entry.generation,
        }
    }

    #[cfg(test)]
    fn get_fresh(&self, host: &str, port: u16, now: Instant) -> Option<Vec<SocketAddr>> {
        match self.lookup_status(host, port, now) {
            KeepwarmLookup::Fresh { addrs, .. } => Some(addrs),
            _ => None,
        }
    }

    #[allow(dead_code)]
    fn invalidate(&self, host: &str) {
        let Some(key) = Self::canonical_host(host) else { return };
        if let Ok(mut guard) = self.entries.write()
            && let Some(slot) = guard.get_mut(key)
        {
            slot.entry = None;
        }
    }

    fn invalidate_if_not_newer(&self, host: &str, lookup_started: Instant, now: Instant) {
        let Some(key) = Self::canonical_host(host) else { return };
        if let Ok(mut guard) = self.entries.write() {
            if let Some(slot) = guard.get_mut(key) {
                if slot.latest_observed > lookup_started
                    && slot.entry.as_ref().is_some_and(|cur| cur.expires_at > now)
                {
                    return;
                }
                slot.latest_observed = slot.latest_observed.max(lookup_started);
                slot.entry = None;
            } else {
                guard.insert(
                    key,
                    KeepwarmHostSlot {
                        latest_observed: lookup_started,
                        entry: None,
                    },
                );
            }
        }
    }

    /// P2-5 Round-6: 仅当缓存代次仍等于本次失败拨号所读取的 expected_gen 时才淘汰，并同步推进 latest_observed 水位防在途旧慢查询回填。
    fn invalidate_if_generation(&self, host: &str, expected_gen: u64) -> Option<Vec<Name>> {
        self.invalidate_if_generation_at(host, expected_gen, Instant::now())
    }

    fn invalidate_if_generation_at(&self, host: &str, expected_gen: u64, now: Instant) -> Option<Vec<Name>> {
        let key = Self::canonical_host(host)?;
        let mut guard = self.entries.write().ok()?;
        let slot = guard.get_mut(key)?;
        if slot.entry.as_ref().is_some_and(|e| e.generation == expected_gen) {
            slot.latest_observed = slot.latest_observed.max(now);
            return slot.entry.take().map(|e| e.chain_names);
        }
        None
    }
}

fn clear_resolver_host_chain(
    resolver: &TokioResolver,
    fallback: Option<&TokioResolver>,
    host: &str,
    chain_names: &[Name],
) {
    let trimmed = host.trim_end_matches('.');
    let absolute = format!("{trimmed}.");
    for r in std::iter::once(resolver).chain(fallback) {
        for kind in [RecordType::A, RecordType::CNAME] {
            r.clear_lookup_cache(trimmed, kind);
            r.clear_lookup_cache(absolute.as_str(), kind);
            for name in chain_names {
                r.clear_lookup_cache(name.clone(), kind);
            }
        }
    }
}

async fn refresh_keepwarm_host_once(
    cache: &KeepwarmCache,
    resolver: &TokioResolver,
    fallback: Option<&TokioResolver>,
    host: &'static str,
    limit: &tokio::sync::Semaphore,
) -> Option<Duration> {
    // 提前在 80% TTL 刷新时，先清掉 Hickory 内部尚未过期的旧缓存（同时保留 KeepwarmCache 现役条目在线服务），
    // 确保本次预刷新真正发出线上 DNS 查询拿到最新 GSLB 地址与真实剩余 TTL，绝不把旧 Record.ttl 当新周期续命。
    let lookup_started = Instant::now();
    let prior_chain = cache.cached_chain_names(host);
    clear_resolver_host_chain(resolver, fallback, host, &prior_chain);
    let lookup_res = match fallback {
        Some(up) => lookup_with_fallback(
            resolver,
            up,
            host,
            RecordType::A,
            Duration::from_millis(200),
            limit,
        )
        .await
        .map(|(l, _)| l),
        None => observed_lookup(resolver, host, RecordType::A, "system_resolver").await,
    };
    match lookup_res {
        Ok(lookup) => cache.store_lookup_schedule_observed(host, &lookup, lookup_started, Instant::now()),
        Err(_) => None,
    }
}

fn global_keepwarm_cache() -> &'static KeepwarmCache {
    static CACHE: std::sync::OnceLock<KeepwarmCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(KeepwarmCache::default)
}

fn shared_system_resolver() -> Result<&'static TokioResolver> {
    static RESOLVER: std::sync::OnceLock<std::result::Result<TokioResolver, String>> = std::sync::OnceLock::new();
    RESOLVER.get_or_init(|| {
        let mut builder = TokioResolver::builder_tokio().map_err(|_| "resolver_config".to_owned())?;
        builder.options_mut().timeout = Duration::from_secs(1);
        builder.options_mut().attempts = 2;
        builder.build().map_err(|_| "resolver_init".to_owned())
    }).as_ref().map_err(|_| anyhow::anyhow!("resolver_init"))
}

fn shared_upstream_resolver() -> Option<&'static TokioResolver> {
    static UPSTREAM: std::sync::OnceLock<Option<TokioResolver>> = std::sync::OnceLock::new();
    UPSTREAM.get_or_init(|| {
        let resolver = configured_upstream();
        tracing::info!(available = resolver.is_some(), "voice DNS independent fallback initialized");
        resolver
    }).as_ref()
}

fn keepwarm_enabled_from(flag: Option<&str>) -> bool {
    flag == Some("1")
}

fn keepwarm_failure_wake_deadline_capped(
    cache: &KeepwarmCache,
    host: &str,
    baseline_gen: u64,
    backoff_at: Instant,
    now: Instant,
) -> Instant {
    match cache.next_refresh_if_newer_than(host, baseline_gen, now) {
        Some(refresh_at) if refresh_at < backoff_at => refresh_at,
        _ => backoff_at,
    }
}

#[cfg(test)]
fn keepwarm_failure_wake_deadline(
    cache: &KeepwarmCache,
    host: &str,
    baseline_gen: u64,
    now: Instant,
) -> Instant {
    keepwarm_failure_wake_deadline_capped(cache, host, baseline_gen, now + KEEPWARM_RETRY_BACKOFF, now)
}

async fn wait_keepwarm_failure_backoff(
    cache: &KeepwarmCache,
    host: &str,
    baseline_gen: u64,
    backoff_at: Instant,
    mut initial_notified: Option<std::pin::Pin<&mut tokio::sync::futures::Notified<'_>>>,
) {
    // P2-06 Round-5: 固定本次失败的绝对退避截止时刻 backoff_at；
    // 共享 Notify 被其他 host 触发时仅唤醒重查本 host 的 generation，若本 host 未出现更新代次则继续睡满剩余 5s 退避！
    loop {
        let now = Instant::now();
        let wake_at = keepwarm_failure_wake_deadline_capped(cache, host, baseline_gen, backoff_at, now);
        if now >= wake_at {
            break;
        }
        if let Some(notified) = initial_notified.take() {
            tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at)) => break,
                _ = notified => continue,
            }
        } else {
            let next_notified = cache.notify.notified();
            tokio::pin!(next_notified);
            next_notified.as_mut().enable();
            let now2 = Instant::now();
            let wake_at2 = keepwarm_failure_wake_deadline_capped(cache, host, baseline_gen, backoff_at, now2);
            if now2 >= wake_at2 {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(wake_at2)) => break,
                _ = &mut next_notified => continue,
            }
        }
    }
}

pub fn spawn_dns_keepwarm_if_enabled() {
    if !keepwarm_enabled_from(std::env::var("P003_DNS_KEEPWARM_V1").ok().as_deref()) {
        return;
    }
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    static BG_HEDGES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    tracing::info!(
        min_refresh_ms = KEEPWARM_MIN_REFRESH_MS,
        max_refresh_ms = KEEPWARM_MAX_REFRESH_MS,
        "voice DNS dynamic 80%-TTL keepwarm loops started"
    );
    for host in KEEPWARM_HOSTS {
        tokio::spawn(async move {
            let cache = global_keepwarm_cache();
            loop {
                // P2-F + P2-06: 记录刷新前代次并预先 enable 通知订阅
                let gen_before = cache.current_generation(host);
                let notified = cache.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();

                let refreshed = if let Ok(resolver) = shared_system_resolver() {
                    let tts_hedge = std::env::var("P003_TTS_DNS_HEDGE_V1").ok();
                    let asr_hedge = std::env::var("P003_ASR_DNS_HEDGE_V1").ok();
                    let use_fb = hedge_enabled(host, tts_hedge.as_deref())
                        || asr_hedge_enabled(host, asr_hedge.as_deref());
                    let fallback = if use_fb { shared_upstream_resolver() } else { None };
                    refresh_keepwarm_host_once(
                        cache,
                        resolver,
                        fallback,
                        host,
                        &BG_HEDGES,
                    )
                    .await
                    .is_some()
                } else {
                    false
                };
                if !refreshed {
                    let backoff_at = Instant::now() + KEEPWARM_RETRY_BACKOFF;
                    wait_keepwarm_failure_backoff(cache, host, gen_before, backoff_at, Some(notified.as_mut())).await;
                    continue;
                }
                // P2-6 + P2-F: 睡到当前缓存条目的 refresh_at；每次先 enable 通知再读 next_refresh_at，零窗口竞争
                loop {
                    let inner_notified = cache.notify.notified();
                    tokio::pin!(inner_notified);
                    inner_notified.as_mut().enable();
                    let Some(deadline) = cache.next_refresh_at(host) else {
                        break;
                    };
                    if Instant::now() >= deadline {
                        break;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => break,
                        _ = &mut inner_notified => {}
                    }
                }
            }
        });
    }
}

pub async fn connect(host: &str, port: u16) -> Result<Connected> {
    let keepwarm_on = keepwarm_enabled_from(std::env::var("P003_DNS_KEEPWARM_V1").ok().as_deref());
    if keepwarm_on {
        spawn_dns_keepwarm_if_enabled();
        match global_keepwarm_cache().lookup_status(host, port, Instant::now()) {
            KeepwarmLookup::Fresh { addrs: cached_addrs, generation } => {
                let tcp_t0 = Instant::now();
                match addresses_connect(cached_addrs.clone()).await {
                    Ok(socket) => {
                        tracing::info!(
                            resolver_path = "keepwarm_cache",
                            family = "A",
                            outcome = "resolved",
                            reason = "none",
                            dns_ms = 0u64,
                            address_count = cached_addrs.len(),
                            "voice dns family timing"
                        );
                        return Ok(Connected {
                            socket,
                            dns_ms: 0,
                            tcp_ms: tcp_t0.elapsed().as_millis() as u64,
                            dns_path: "keepwarm_cache",
                        });
                    }
                    Err(_) => {
                        if let Some(prior_chain) = global_keepwarm_cache().invalidate_if_generation(host, generation)
                            && let Ok(resolver) = shared_system_resolver()
                        {
                            clear_resolver_host_chain(resolver, shared_upstream_resolver(), host, &prior_chain);
                        }
                    }
                }
            }
            KeepwarmLookup::Cold => {
                tracing::info!(host, miss_reason = "cold", "voice dns keepwarm cache miss");
            }
            KeepwarmLookup::Expired { expired_ago_ms } => {
                tracing::info!(host, miss_reason = "expired", expired_ago_ms, "voice dns keepwarm cache miss");
            }
            KeepwarmLookup::Untracked => {}
        }
    }
    let resolver = shared_system_resolver()?;
    let use_hedge = hedge_enabled(host, std::env::var("P003_TTS_DNS_HEDGE_V1").ok().as_deref())
        || asr_hedge_enabled(host, std::env::var("P003_ASR_DNS_HEDGE_V1").ok().as_deref());
    let fallback = if use_hedge { shared_upstream_resolver() } else { None };
    dial_resolvers_with_keepwarm(resolver, fallback, host, port, keepwarm_on).await
}

fn hedge_enabled(host: &str, flag: Option<&str>) -> bool {
    // This connector is called only by the candidate async-DNS path. Never
    // bypass local/split-horizon policies for arbitrary names or new callers.
    flag==Some("1") && host.eq_ignore_ascii_case("cbm01.cn-huabei-1.xf-yun.com")
}

fn asr_hedge_enabled(host: &str, flag: Option<&str>) -> bool {
    flag == Some("1") && host.eq_ignore_ascii_case("openspeech.bytedance.com")
}

fn upstream_servers(managed_stub: bool, config: &str) -> Vec<IpAddr> {
    if !managed_stub {return vec![];}
    let mut ips=Vec::new();
    for line in config.lines() {
        let mut words=line.split_whitespace();
        if words.next()!=Some("nameserver"){continue;}
        if let Some(ip)=words.next().and_then(|v|v.parse::<IpAddr>().ok()) {
            if !ip.is_loopback()&&!ip.is_unspecified()&&!ip.is_multicast()&&!ips.contains(&ip){ips.push(ip);}
        }
        if ips.len()==2 {break;}
    }
    ips
}

fn configured_upstream() -> Option<TokioResolver> {
    let stub=std::path::Path::new("/run/systemd/resolve/stub-resolv.conf").canonicalize().ok()?;
    let managed=std::path::Path::new("/etc/resolv.conf").canonicalize().ok()?==stub;
    let config=std::fs::read_to_string("/run/systemd/resolve/resolv.conf").ok()?;
    let ips=upstream_servers(managed,&config);
    if ips.is_empty(){return None;}
    let config=ResolverConfig::from_name_servers(ips.into_iter().map(NameServerConfig::udp_and_tcp).collect());
    let mut builder=TokioResolver::builder_with_config(config,TokioRuntimeProvider::default());
    builder.options_mut().timeout=Duration::from_secs(1);
    builder.options_mut().attempts=1;
    builder.build().ok()
}

async fn addresses_connect(addresses: Vec<SocketAddr>) -> Result<TcpStream> {
    let mut attempts = tokio::task::JoinSet::new();
    // All tasks are owned by this scope: success, timeout and interruption drop
    // the losing sockets/futures. Limit the fan-out even for large DNS replies.
    for (index, address) in addresses.into_iter().take(8).enumerate() {
        attempts.spawn(async move {
            let mut trace=Diagnostic::dns(address.is_ipv6());
            trace.stage="stagger";trace.index=Some(index);trace.peer=Some(address);
            tokio::time::sleep(Duration::from_millis(index as u64 * 250)).await;
            trace.stage="tcp";trace.started=Instant::now();
            let result=TcpStream::connect(address).await;
            match &result {
                Ok(_)=>{trace.outcome="connected";trace.reason="none";},
                Err(e)=>{trace.outcome="failed";trace.reason="tcp_io";trace.io_kind=Some(e.kind());},
            }
            result
        }.in_current_span().with_current_subscriber());
    }
    while let Some(result) = attempts.join_next().await {
        if let Ok(Ok(socket)) = result { return Ok(socket); }
    }
    bail!("connect_failed")
}

async fn family_with_keepwarm(
    resolver: &TokioResolver,
    fallback: Option<&TokioResolver>,
    host: &str,
    port: u16,
    v6: bool,
    populate_keepwarm: bool,
) -> Result<Connected> {
    let start=Instant::now();
    let kind=if v6 {RecordType::AAAA} else {RecordType::A};
    static HEDGES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let (lookup,dns_path)=match fallback {
        Some(upstream)=>lookup_with_fallback(resolver,upstream,host,kind,Duration::from_millis(200),&HEDGES).await?,
        None=>(observed_lookup(resolver,host,kind,"system_resolver").await?,"system_resolver"),
    };
    if populate_keepwarm && !v6 {
        global_keepwarm_cache().store_lookup_observed(host, &lookup, start, Instant::now());
    }
    let (addresses,_)=lookup_addresses(&lookup,port,v6)?;
    let dns_ms=start.elapsed().as_millis() as u64;let tcp=Instant::now();
    let socket=addresses_connect(addresses).await?;
    Ok(Connected{socket,dns_ms,tcp_ms:tcp.elapsed().as_millis() as u64,dns_path})
}

#[cfg(test)]
async fn family(resolver: &TokioResolver, fallback: Option<&TokioResolver>, host: &str, port: u16, v6: bool) -> Result<Connected> {
    family_with_keepwarm(resolver, fallback, host, port, v6, false).await
}

// Hedge only a pending DNS lookup, never a healthy lookup or a slow TCP/TLS
// connection. No queue, blocking OS lookup, new public DNS, or detached task.
async fn lookup_with_fallback(
    resolver: &TokioResolver, fallback: &TokioResolver, host: &str, kind: RecordType,
    delay: Duration, limit: &tokio::sync::Semaphore,
) -> Result<(hickory_resolver::lookup::Lookup,&'static str)> {
    let primary=observed_lookup(resolver,host,kind,"system_resolver");tokio::pin!(primary);
    tokio::select! {
        result=&mut primary=>return Ok((result?,"system_resolver")),
        _=tokio::time::sleep(delay)=>{}
    }
    let Ok(_permit)=limit.try_acquire()else{return Ok((primary.await?,"system_resolver"));};
    tracing::info!(record_type=?kind,"tts slow DNS: bounded configured-upstream lookup started");
    // An absolute name avoids search-domain suffixes on the public fallback.
    let absolute=format!("{}.",host.trim_end_matches('.'));
    let secondary=observed_lookup(fallback,absolute.as_str(),kind,"configured_upstream");tokio::pin!(secondary);
    tokio::select! {
        result=&mut primary=>match result {Ok(l)=>Ok((l,"system_resolver")),Err(_)=>Ok((secondary.await?,"configured_upstream"))},
        result=&mut secondary=>match result {Ok(l)=>Ok((l,"configured_upstream")),Err(_)=>Ok((primary.await?,"system_resolver"))},
    }
}

// Validate and evict ADDITIONAL-shaped answers inside each resolver path,
// before a race winner is chosen. Otherwise a losing resolver can retain a
// target address for the longer CNAME TTL and win the next lookup from cache.
async fn observed_lookup(resolver:&TokioResolver, host:&str, kind:RecordType, path:&'static str)->Result<Lookup> {
    let mut trace=Diagnostic::dns(kind==RecordType::AAAA);trace.resolver_path=path;
    let lookup=resolver.lookup(host,kind).await.map_err(|error| {
        trace.outcome="failed";(trace.reason,trace.rcode,trace.io_kind)=dns_failure(&error);
        anyhow::anyhow!("resolve_failed")
    })?;
    let (addresses,uncache_names,min_ttl)=lookup_addresses_inner(&lookup,Some(host),0,kind==RecordType::AAAA).map_err(|error| {
        trace.outcome="failed";trace.reason=safe_failure_reason(&error);error
    })?;
    let zero_ttl = min_ttl == Some(0) || lookup.valid_until() <= Instant::now();
    if !uncache_names.is_empty() || zero_ttl {
        resolver.clear_lookup_cache(host,kind);
        resolver.clear_lookup_cache(host,RecordType::CNAME);
        for name in uncache_names {
            resolver.clear_lookup_cache(name.clone(),kind);
            resolver.clear_lookup_cache(name,RecordType::CNAME);
        }
        if zero_ttl {
            for r in lookup.answers() {
                resolver.clear_lookup_cache(r.name.clone(), kind);
                resolver.clear_lookup_cache(r.name.clone(), RecordType::CNAME);
                if let RData::CNAME(cname) = &r.data {
                    resolver.clear_lookup_cache(cname.0.clone(), kind);
                    resolver.clear_lookup_cache(cname.0.clone(), RecordType::CNAME);
                }
            }
        }
    }
    trace.count=Some(addresses.len());trace.outcome=if addresses.is_empty(){"empty"}else{"resolved"};
    trace.reason=if addresses.is_empty(){"no_addresses"}else{"none"};
    Ok(lookup)
}

fn lookup_addresses(lookup: &Lookup, port: u16, v6: bool) -> Result<(Vec<SocketAddr>,Vec<Name>)> {
    let (addresses, uncache, _) = lookup_addresses_inner(lookup, None, port, v6)?;
    Ok((addresses, uncache))
}

fn lookup_addresses_with_ttl_for_host(
    lookup: &Lookup,
    requested_host: Option<&str>,
    port: u16,
    v6: bool,
) -> Result<(Vec<SocketAddr>, Option<u32>)> {
    let (addresses, _, min_ttl) = lookup_addresses_inner(lookup, requested_host, port, v6)?;
    Ok((addresses, min_ttl))
}

fn lookup_addresses_inner(
    lookup: &Lookup,
    requested_host: Option<&str>,
    port: u16,
    v6: bool,
) -> Result<(Vec<SocketAddr>,Vec<Name>,Option<u32>)> {
    // Hickory preserves DNS sections; in split-packet recursive CNAME mode,
    // lookup.query().name() is the final hop while lookup.answers() still holds
    // the leading CNAME records from the requested domain. Start from the
    // requested domain whenever it appears in answers so leading hop TTLs
    // (including 0-TTL or 2s short CNAMEs) are never skipped.
    let requested_owner = requested_host
        .and_then(|h| format!("{}.", h.trim_end_matches('.')).parse::<Name>().ok())
        .filter(|req_name| lookup.answers().iter().any(|r| &r.name == req_name));
    let mut owner = requested_owner.unwrap_or_else(|| lookup.query().name().clone());
    let mut seen=std::collections::HashSet::new();seen.insert(owner.clone());
    let mut min_ttl: Option<u32> = None;
    let mut observe_ttl = |ttl: u32| {
        min_ttl = Some(min_ttl.map_or(ttl, |cur| cur.min(ttl)));
    };
    while let Some(next)=lookup.answers().iter().find_map(|r| {
        if r.name!=owner || r.dns_class!=DNSClass::IN{return None;}
        match &r.data {
            RData::CNAME(name) => {
                observe_ttl(r.ttl);
                Some(name.0.clone())
            }
            _ => None,
        }
    }) {
        if !seen.insert(next.clone()){bail!("resolve_cname_cycle");}
        owner=next;
    }
    let mut addresses=Vec::new();let mut uses_additional=false;
    for (r,additional) in lookup.answers().iter().map(|r|(r,false)).chain(lookup.additionals().iter().map(|r|(r,true))) {
        if r.name!=owner || r.dns_class!=DNSClass::IN{continue;}
        let address=match r.data {
            RData::A(a) if !v6=>SocketAddr::new(IpAddr::V4(a.0),port),
            RData::AAAA(a) if v6=>SocketAddr::new(IpAddr::V6(a.0),port),_=>continue,
        };
        observe_ttl(r.ttl);
        uses_additional|=additional;
        if !addresses.contains(&address){addresses.push(address);}
    }
    Ok((addresses,if uses_additional {seen.into_iter().collect()} else {Vec::new()},min_ttl))
}

#[cfg(test)]
async fn dial(resolver: &TokioResolver, host: &str, port: u16) -> Result<Connected> {
    dial_resolvers(resolver,None,host,port).await
}

#[cfg(test)]
async fn dial_resolvers(resolver: &TokioResolver, fallback: Option<&TokioResolver>, host: &str, port: u16) -> Result<Connected> {
    dial_resolvers_with_keepwarm(resolver, fallback, host, port, false).await
}

async fn dial_resolvers_with_keepwarm(
    resolver: &TokioResolver,
    fallback: Option<&TokioResolver>,
    host: &str,
    port: u16,
    populate_keepwarm: bool,
) -> Result<Connected> {
    if let Ok(ip)=host.parse::<IpAddr>() {
        let start=Instant::now();let socket=TcpStream::connect(SocketAddr::new(ip,port)).await?;
        return Ok(Connected{socket,dns_ms:0,tcp_ms:start.elapsed().as_millis() as u64,dns_path:"literal_ip"});
    }
    // Independent families: a missing AAAA response cannot delay working A,
    // and a stalled IPv4 TCP connect cannot prevent IPv6 success. This applies
    // the racing principle of RFC8305; it does not claim full RFC conformance.
    let v4=family_with_keepwarm(resolver,fallback,host,port,false,populate_keepwarm);
    let v6=async {tokio::time::sleep(Duration::from_millis(50)).await;family_with_keepwarm(resolver,fallback,host,port,true,false).await};
    tokio::pin!(v4,v6);
    tokio::select! {
        result=&mut v4 => match result {Ok(c)=>Ok(c),Err(_)=>v6.await},
        result=&mut v6 => match result {Ok(c)=>Ok(c),Err(_)=>v4.await},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing::{Instrument, instrument::WithSubscriber};
    use hickory_resolver::{config::{ResolverConfig, NameServerConfig}, net::runtime::TokioRuntimeProvider,
        proto::{op::{Message, OpCode}, rr::{Record, rdata::{A, AAAA, CNAME}}}};
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
    use tokio::net::{UdpSocket,TcpListener};
    struct Dns { resolver: TokioResolver, a: Arc<AtomicUsize>, task: tokio::task::JoinHandle<()> }
    impl Drop for Dns {fn drop(&mut self){self.task.abort();}}
    #[derive(Clone,Default)]
    struct Capture(Arc<std::sync::Mutex<Vec<u8>>>);
    impl std::io::Write for Capture {
        fn write(&mut self,bytes:&[u8])->std::io::Result<usize>{self.0.lock().unwrap().extend_from_slice(bytes);Ok(bytes.len())}
        fn flush(&mut self)->std::io::Result<()>{Ok(())}
    }
    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Capture {
        type Writer=Self;
        fn make_writer(&'a self)->Self{self.clone()}
    }
    async fn capture(f:impl std::future::Future<Output=()>) -> String {
        let output=Capture::default();
        let subscriber=tracing_subscriber::fmt().with_ansi(false).with_writer(output.clone()).finish();
        async {f.instrument(tracing::info_span!("voice_connection",provider="diagnostic_test",connect_id=701u64)).await}
            .with_subscriber(subscriber).await;
        let bytes=output.0.lock().unwrap().clone();String::from_utf8(bytes).unwrap()
    }
    #[tokio::test]
    async fn diagnostic_records_refused_address_then_success_with_same_connection() {
        let dns=dns_server("refused_first").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let out=capture(async {dial(&dns.resolver,"voice.test.",server.local_addr().unwrap().port()).await.unwrap();}).await;
        assert!(out.contains("voice dns family timing"),"missing real DNS diagnostic: {out}");
        assert!(out.contains("ConnectionRefused"),"failed address reason was lost: {out}");
        assert!(out.contains("address_index=1") && out.contains("outcome=\"connected\""),"alternate success missing: {out}");
        for line in out.lines().filter(|l|l.contains("voice dns family timing") || l.contains("voice tcp address timing")) {
            assert!(line.contains("connect_id=701") && line.contains("diagnostic_test"),"orphan record: {line}");
        }
        assert!(!out.contains("voice.test") && !out.contains("wss://"),"no query or signed URL in diagnostics");
    }
    #[tokio::test]
    async fn diagnostic_records_dns_cancellation_without_claiming_resolver_timeout() {
        let dns=dns_server("silent").await;
        let out=capture(async {assert!(tokio::time::timeout(Duration::from_millis(100),dial(&dns.resolver,"voice.test.",443)).await.is_err());}).await;
        let lines:Vec<_>=out.lines().filter(|l|l.contains("voice dns family timing")).collect();
        assert_eq!(lines.len(),2,"both started families must be observed: {out}");
        assert!(lines.iter().all(|l|l.contains("outcome=\"cancelled\"")),"owner cancellation is not a DNS timeout: {out}");
        assert!(!out.contains("dns_timeout"));
    }
    #[tokio::test]
    async fn diagnostic_cancelled_tcp_loser_keeps_connection_and_subscriber() {
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();let port=server.local_addr().unwrap().port();
        let out=capture(async {
            addresses_connect(vec![SocketAddr::from(([127,0,0,2],port)),server.local_addr().unwrap(),server.local_addr().unwrap()]).await.unwrap();
            // JoinSet abort is asynchronous; give the already-started stagger
            // loser time to drop. This wait is test-only, never in the dialer.
            tokio::time::sleep(Duration::from_millis(20)).await;
        }).await;
        let cancelled:Vec<_>=out.lines().filter(|l|l.contains("voice tcp address timing") && l.contains("outcome=\"cancelled\"")).collect();
        assert_eq!(cancelled.len(),1,"started loser must be recorded: {out}");
        assert!(cancelled[0].contains("connect_id=701") && cancelled[0].contains("stage=\"stagger\""),"orphan cancellation: {out}");
    }
    #[tokio::test]
    async fn diagnostic_records_real_negative_dns_rcode_and_never_starts_tcp() {
        for (mode,reason,rcode) in [("nxdomain","nxdomain",3),("empty","nodata",0)] {
            let dns=dns_server(mode).await;
            let out=capture(async {assert!(family(&dns.resolver,None,"voice.test.",443,false).await.is_err());}).await;
            assert!(out.contains("outcome=\"failed\"") && out.contains(&format!("reason=\"{reason}\"")),"{out}");
            assert!(out.contains(&format!("dns_rcode={rcode}")),"{out}");
            assert!(!out.contains("voice tcp address timing") && !out.contains("voice.test"),"{out}");
        }
    }
    #[test]
    fn diagnostic_error_classification_cannot_echo_untrusted_error_text() {
        use hickory_resolver::net::{NetError,DnsError};
        use hickory_resolver::proto::op::ResponseCode;
        assert_eq!(dns_failure(&NetError::Timeout),("dns_timeout",None,None));
        assert_eq!(dns_failure(&NetError::Dns(DnsError::ResponseCode(ResponseCode::ServFail))),("dns_response",Some(2),None));
        let dirty="wss://voice.invalid?authorization=SECRET user speech";
        assert_eq!(dns_failure(&NetError::Msg(dirty.into())),("dns_other",None,None));
        assert_eq!(safe_failure_reason(&anyhow::anyhow!(dirty)),"other_failure");
        assert_eq!(safe_failure_reason(&anyhow::anyhow!("http_403")),"http_rejected");
        assert_eq!(safe_failure_reason(&anyhow::anyhow!("http_403 body=SECRET")),"other_failure");
        assert_eq!(safe_failure_reason(&anyhow::anyhow!("tls_failed")),"tls_failed");
    }
    async fn dns_server(mode: &'static str) -> Dns {
        let socket=UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut server=NameServerConfig::udp("127.0.0.1".parse().unwrap());
        server.connections[0].port=socket.local_addr().unwrap().port();
        let mut builder=TokioResolver::builder_with_config(ResolverConfig::from_name_servers(vec![server]),TokioRuntimeProvider::default());
        builder.options_mut().attempts=1;builder.options_mut().timeout=Duration::from_millis(800);
        let resolver=builder.build().unwrap();let a=Arc::new(AtomicUsize::new(0));let count=a.clone();
        let task=tokio::spawn(async move {
            let mut buf=[0;2048];
            loop {
                let (n,peer)=socket.recv_from(&mut buf).await.unwrap();
                let req=Message::from_vec(&buf[..n]).unwrap();let q=req.queries[0].clone();
                if mode=="silent" || (mode=="a_only" && q.query_type()==RecordType::AAAA) {continue;}
                let mut resp=Message::response(req.metadata.id,OpCode::Query);resp.add_query(q.clone());
                if mode=="nxdomain" || mode=="empty" {
                    if mode=="nxdomain" {resp.metadata.response_code=hickory_resolver::proto::op::ResponseCode::NXDomain;}
                    socket.send_to(&resp.to_vec().unwrap(),peer).await.unwrap();continue;
                }
                if q.query_type()==RecordType::A {
                    count.fetch_add(1,Ordering::SeqCst);
                    if mode=="cname_answer" {
                        resp.add_answers(vec![
                            Record::from_rdata(q.name().clone(),60,RData::CNAME(CNAME("target.voice.test.".parse().unwrap()))),
                            Record::from_rdata("target.voice.test.".parse().unwrap(),1,RData::A(A::new(127,0,0,1))),
                        ]);
                    } else if mode=="cname_recursive" {
                        let target=match q.name().to_string().as_str() {
                            "voice.test."=>Some("middle.voice.test."),
                            "middle.voice.test."=>Some("target.voice.test."),_=>None,
                        };
                        if let Some(target)=target {
                            resp.add_answers(vec![Record::from_rdata(q.name().clone(),60,RData::CNAME(CNAME(target.parse().unwrap())))]);
                        } else {
                            resp.add_answers(vec![Record::from_rdata(q.name().clone(),1,RData::A(A::new(127,0,0,1)))]);
                        }
                    } else if mode=="cname_additional" || mode=="cname_zero" || mode=="cname_multi_additional" {
                        let target="target.voice.test.".parse().unwrap();
                        if mode=="cname_multi_additional" {
                            resp.add_answers(vec![
                                Record::from_rdata(q.name().clone(),60,RData::CNAME(CNAME("middle.voice.test.".parse().unwrap()))),
                                Record::from_rdata("middle.voice.test.".parse().unwrap(),60,RData::CNAME(CNAME(target))),
                            ]);
                        } else {resp.add_answers(vec![Record::from_rdata(q.name().clone(),60,RData::CNAME(CNAME(target)))]);}
                        resp.add_additionals(vec![Record::from_rdata("unrelated.voice.test.".parse().unwrap(),60,RData::A(A::new(127,0,0,2)))]);
                        resp.add_additionals(vec![Record::from_rdata("target.voice.test.".parse().unwrap(),if mode=="cname_zero" {0}else{1},RData::A(A::new(127,0,0,1)))]);
                    } else if mode!="v6_only" && mode!="cname_additional_v6" {
                        if mode=="slow_a" {tokio::time::sleep(Duration::from_millis(600)).await;}
                        if mode=="refused_first" {resp.add_answers(vec![Record::from_rdata(q.name().clone(),1,RData::A(A::new(127,0,0,2)))]);}
                        resp.add_answers(vec![Record::from_rdata(q.name().clone(),1,RData::A(A::new(127,0,0,1)))]);
                    }
                } else if q.query_type()==RecordType::AAAA && mode=="v6_only" {
                    resp.add_answers(vec![Record::from_rdata(q.name().clone(),1,RData::AAAA(AAAA(std::net::Ipv6Addr::LOCALHOST)))]);
                } else if q.query_type()==RecordType::AAAA && mode=="cname_additional_v6" {
                    resp.add_answers(vec![Record::from_rdata(q.name().clone(),1,RData::CNAME(CNAME("target.voice.test.".parse().unwrap())))]);
                    resp.add_additionals(vec![Record::from_rdata("target.voice.test.".parse().unwrap(),1,RData::AAAA(AAAA(std::net::Ipv6Addr::LOCALHOST)))]);
                }
                socket.send_to(&resp.to_vec().unwrap(),peer).await.unwrap();
            }
        });Dns{resolver,a,task}
    }
    #[tokio::test]
    async fn r16_a_success_does_not_wait_for_missing_aaaa_and_obeys_ttl() {
        let dns=dns_server("a_only").await;let server=TcpListener::bind("127.0.0.1:0").await.unwrap();let port=server.local_addr().unwrap().port();
        for _ in 0..2 {
            let c=tokio::time::timeout(Duration::from_millis(400),dial(&dns.resolver,"voice.test.",port)).await.unwrap().unwrap();
            assert!(c.socket.peer_addr().unwrap().is_ipv4());
        }
        assert_eq!(dns.a.load(Ordering::SeqCst),1);
        tokio::time::sleep(Duration::from_millis(1150)).await;
        dial(&dns.resolver,"voice.test.",port).await.unwrap();
        assert_eq!(dns.a.load(Ordering::SeqCst),2);
    }
    #[tokio::test]
    async fn r16_ipv6_and_alternate_address_remain_available() {
        let dns=dns_server("v6_only").await;let server=TcpListener::bind("[::1]:0").await.unwrap();
        let c=tokio::time::timeout(Duration::from_secs(2),dial(&dns.resolver,"voice.test.",server.local_addr().unwrap().port())).await.unwrap().unwrap();
        assert!(c.socket.peer_addr().unwrap().is_ipv6());
        let dns=dns_server("refused_first").await;let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let c=tokio::time::timeout(Duration::from_millis(600),dial(&dns.resolver,"voice.test.",server.local_addr().unwrap().port())).await.unwrap().unwrap();
        assert_eq!(c.socket.peer_addr().unwrap().ip(),"127.0.0.1".parse::<IpAddr>().unwrap());
    }
    #[tokio::test]
    async fn r16_dns_dial_cancellation_is_bounded() {
        let dns=dns_server("silent").await;
        assert!(tokio::time::timeout(Duration::from_millis(100),dial(&dns.resolver,"voice.test.",443)).await.is_err());
    }

    #[tokio::test]
    async fn r26_slow_stub_uses_independent_upstream_before_dns_timeout() {
        let primary=dns_server("slow_a").await;
        let fallback=dns_server("a_only").await;
        let limit=tokio::sync::Semaphore::new(2);
        let result=tokio::time::timeout(Duration::from_millis(300),lookup_with_fallback(
            &primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,
            Duration::from_millis(40),&limit)).await;
        assert!(result.is_ok_and(|r|r.is_ok()),"a slow stub must not hold a healthy independent upstream");
        assert_eq!(fallback.a.load(Ordering::SeqCst),1);
        assert_eq!(limit.available_permits(),2);
    }

    #[tokio::test]
    async fn r26_fast_primary_does_not_query_upstream_and_cache_obeys_ttl() {
        let primary=dns_server("a_only").await;let fallback=dns_server("a_only").await;
        let limit=tokio::sync::Semaphore::new(2);
        for _ in 0..2 {
            let (_,path)=lookup_with_fallback(&primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(40),&limit).await.unwrap();
            assert_eq!(path,"system_resolver");
        }
        assert_eq!(primary.a.load(Ordering::SeqCst),1);assert_eq!(fallback.a.load(Ordering::SeqCst),0);
        tokio::time::sleep(Duration::from_millis(1150)).await;
        lookup_with_fallback(&primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(40),&limit).await.unwrap();
        assert_eq!(primary.a.load(Ordering::SeqCst),2);assert_eq!(fallback.a.load(Ordering::SeqCst),0);
    }

    #[tokio::test]
    async fn r26_failed_upstream_preserves_primary_and_full_limit_never_queues() {
        let primary=dns_server("slow_a").await;let fallback=dns_server("v6_only").await;
        let limit=tokio::sync::Semaphore::new(1);
        // These assertions cover liveness and ownership, not the latency gate.
        // Allow the resolver's UDP retry budget when the CI scheduler is busy.
        let (_,path)=tokio::time::timeout(Duration::from_secs(2),lookup_with_fallback(
            &primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(40),&limit)).await.unwrap().unwrap();
        assert_eq!(path,"system_resolver");assert_eq!(limit.available_permits(),1);
        let permit=limit.acquire().await.unwrap();let queries=fallback.a.load(Ordering::SeqCst);
        // A fresh fixture keeps queued UDP retries from the previous slow query
        // out of this separate capacity-limit case.
        let primary=dns_server("slow_a").await;
        tokio::time::timeout(Duration::from_secs(2),lookup_with_fallback(
            &primary.resolver,&fallback.resolver,"other.test.",RecordType::A,Duration::from_millis(40),&limit)).await.unwrap().unwrap();
        assert_eq!(fallback.a.load(Ordering::SeqCst),queries);drop(permit);
    }

    #[tokio::test]
    async fn r26_cancellation_releases_hedge_capacity() {
        let primary=dns_server("silent").await;let fallback=dns_server("silent").await;
        let limit=tokio::sync::Semaphore::new(1);
        assert!(tokio::time::timeout(Duration::from_millis(100),lookup_with_fallback(
            &primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(20),&limit)).await.is_err());
        assert_eq!(limit.available_permits(),1);
    }

    #[tokio::test]
    async fn r26_fallback_connects_ipv6_when_primary_dns_is_silent() {
        let primary=dns_server("silent").await;let fallback=dns_server("v6_only").await;
        let server=TcpListener::bind("[::1]:0").await.unwrap();
        let connected=tokio::time::timeout(Duration::from_millis(500),dial_resolvers(
            &primary.resolver,Some(&fallback.resolver),"voice.test.",server.local_addr().unwrap().port())).await.unwrap().unwrap();
        assert!(connected.socket.peer_addr().unwrap().is_ipv6());
        assert_eq!(connected.dns_path,"configured_upstream");
    }

    #[test]
    fn r26_only_known_tts_opt_in_and_managed_upstream_config_are_allowed() {
        assert!(hedge_enabled("cbm01.cn-huabei-1.xf-yun.com",Some("1")));
        for raw in [None,Some("0"),Some("true")]{assert!(!hedge_enabled("cbm01.cn-huabei-1.xf-yun.com",raw));}
        for host in ["localhost","internal.local","example.com","cbm01.cn-huabei-1.xf-yun.com.evil"]{assert!(!hedge_enabled(host,Some("1")));}
        let text="nameserver 127.0.0.53\nnameserver ::1\nnameserver invalid\nnameserver 0.0.0.0\nnameserver 224.0.0.1\nnameserver 192.0.2.1\nnameserver 192.0.2.1\nnameserver 192.0.2.2 # configured\nnameserver 192.0.2.3\n";
        assert!(upstream_servers(false,text).is_empty());
        assert_eq!(upstream_servers(true,text),["192.0.2.1".parse::<IpAddr>().unwrap(),"192.0.2.2".parse().unwrap()]);
    }

    #[tokio::test]
    async fn cname_target_in_additional_is_not_discarded_as_no_addresses() {
        let dns=dns_server("cname_additional").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port=server.local_addr().unwrap().port();
        let _unrelated=TcpListener::bind((std::net::Ipv4Addr::new(127,0,0,2),port)).await.unwrap();
        for _ in 0..2 {
            let c=tokio::time::timeout(Duration::from_millis(400),dial(&dns.resolver,"voice.test.",port)).await.unwrap().unwrap();
            assert_eq!(c.socket.peer_addr().unwrap().ip(),std::net::Ipv4Addr::LOCALHOST);
        }
        assert_eq!(dns.a.load(Ordering::SeqCst),2,"additional response must bypass the longer alias cache");
        tokio::time::sleep(Duration::from_millis(1150)).await;
        dial(&dns.resolver,"voice.test.",port).await.unwrap();
        assert_eq!(dns.a.load(Ordering::SeqCst),3,"additional address must not extend DNS TTL");
    }
    #[tokio::test]
    async fn cname_additional_ipv6_remains_usable() {
        let dns=dns_server("cname_additional_v6").await;
        let server=TcpListener::bind("[::1]:0").await.unwrap();
        let c=tokio::time::timeout(Duration::from_millis(400),dial(&dns.resolver,"voice.test.",server.local_addr().unwrap().port())).await.unwrap().unwrap();
        assert_eq!(c.socket.peer_addr().unwrap().ip(),std::net::Ipv6Addr::LOCALHOST);
    }
    #[tokio::test]
    async fn cname_answer_preserves_the_shortest_answer_ttl() {
        let dns=dns_server("cname_answer").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port=server.local_addr().unwrap().port();
        for _ in 0..2 {dial(&dns.resolver,"voice.test.",port).await.unwrap();}
        assert_eq!(dns.a.load(Ordering::SeqCst),1,"ordinary CNAME answer should remain cached");
        tokio::time::sleep(Duration::from_millis(1150)).await;
        dial(&dns.resolver,"voice.test.",port).await.unwrap();
        assert_eq!(dns.a.load(Ordering::SeqCst),2);
    }
    #[tokio::test]
    async fn multihop_and_zero_ttl_additional_results_are_requeried() {
        for mode in ["cname_multi_additional","cname_zero"] {
            let dns=dns_server(mode).await;
            let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port=server.local_addr().unwrap().port();
            for _ in 0..2 {
                let c=tokio::time::timeout(Duration::from_secs(2),dial(&dns.resolver,"voice.test.",port)).await.unwrap().unwrap();
                assert_eq!(c.socket.peer_addr().unwrap().ip(),std::net::Ipv4Addr::LOCALHOST);
            }
            assert_eq!(dns.a.load(Ordering::SeqCst),2,"must invalidate every cached alias in the observed chain");
        }
    }
    #[tokio::test]
    async fn recursive_lookup_owner_and_cached_original_owner_both_work() {
        let dns=dns_server("cname_recursive").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port=server.local_addr().unwrap().port();
        for _ in 0..2 {dial(&dns.resolver,"voice.test.",port).await.unwrap();}
        assert_eq!(dns.a.load(Ordering::SeqCst),3);
        tokio::time::sleep(Duration::from_millis(1150)).await;
        dial(&dns.resolver,"voice.test.",port).await.unwrap();
        assert_eq!(dns.a.load(Ordering::SeqCst),6);
    }
    #[tokio::test]
    async fn candidate_fallback_cname_ttl_and_diagnostics_stay_on_own_resolver() {
        let primary=dns_server("silent").await;
        let fallback=dns_server("cname_multi_additional").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port=server.local_addr().unwrap().port();
        let out=capture(async {
            for _ in 0..2 {
                let c=tokio::time::timeout(Duration::from_secs(2),dial_resolvers(
                    &primary.resolver,Some(&fallback.resolver),"voice.test.",port)).await.unwrap().unwrap();
                assert_eq!(c.dns_path,"configured_upstream");
                assert_eq!(c.socket.peer_addr().unwrap().ip(),std::net::Ipv4Addr::LOCALHOST);
            }
        }).await;
        assert_eq!(fallback.a.load(Ordering::SeqCst),2,"evict the fallback's alias chain, not just primary cache");
        assert!(out.lines().any(|l|l.contains("voice dns family timing") && l.contains("configured_upstream") && l.contains("resolved")));
        assert!(out.lines().any(|l|l.contains("voice dns family timing") && l.contains("system_resolver") && l.contains("cancelled")));
        for l in out.lines().filter(|l|l.contains("voice dns family timing")) {assert!(l.contains("connect_id=701"));}
    }

    #[tokio::test]
    async fn r27_silent_system_dns_uses_healthy_fallback_to_reach_tcp() {
        let primary=dns_server("silent").await;
        let fallback=dns_server("a_only").await;
        let server=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let result=tokio::time::timeout(Duration::from_millis(750),dial_resolvers(
            &primary.resolver,Some(&fallback.resolver),"voice.test.",server.local_addr().unwrap().port())).await;
        assert!(result.is_ok(),"silent system DNS must not hold a healthy independent resolver for 750ms");
        let connected=result.unwrap().unwrap();
        assert!(connected.socket.peer_addr().unwrap().is_ipv4());
        assert_eq!(connected.dns_path,"configured_upstream");
        assert_eq!(fallback.a.load(Ordering::SeqCst),1);
    }

    #[tokio::test]
    async fn r27_fast_negative_answer_does_not_trigger_positive_fallback() {
        for mode in ["nxdomain","empty"] {
            let primary=dns_server(mode).await;let fallback=dns_server("a_only").await;
            let limit=tokio::sync::Semaphore::new(2);
            let result=lookup_with_fallback(&primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(200),&limit).await;
            assert!(result.is_err());assert_eq!(fallback.a.load(Ordering::SeqCst),0);
            assert_eq!(limit.available_permits(),2);
        }
    }
    #[tokio::test]
    async fn r27_cname_fallback_evicts_additional_cache_and_preserves_path() {
        let primary=dns_server("silent").await;let fallback=dns_server("cname_zero").await;
        let limit=tokio::sync::Semaphore::new(2);
        for _ in 0..2 {
            let (value,path)=lookup_with_fallback(&primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(20),&limit).await.unwrap();
            assert_eq!(path,"configured_upstream");
            let (addresses,_)=lookup_addresses(&value,443,false).unwrap();
            assert_eq!(addresses[0].ip(),std::net::Ipv4Addr::LOCALHOST);
        }
        assert_eq!(fallback.a.load(Ordering::SeqCst),2);assert_eq!(limit.available_permits(),2);
    }
    #[tokio::test]
    async fn r27_both_resolvers_silent_cancelled_by_shared_deadline() {
        let primary=dns_server("silent").await;let fallback=dns_server("silent").await;
        let limit=tokio::sync::Semaphore::new(2);
        let result=tokio::time::timeout(Duration::from_millis(300),lookup_with_fallback(
            &primary.resolver,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(200),&limit)).await;
        assert!(result.is_err());assert_eq!(limit.available_permits(),2);
    }

    #[tokio::test]
    async fn r27_fast_transport_failure_is_explicit_and_does_not_expand_retries() {
        let endpoint=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port=endpoint.local_addr().unwrap().port();drop(endpoint);
        let mut server=NameServerConfig::tcp("127.0.0.1".parse().unwrap());
        server.connections[0].port=port;
        let mut builder=TokioResolver::builder_with_config(ResolverConfig::from_name_servers(vec![server]),TokioRuntimeProvider::default());
        builder.options_mut().attempts=0;builder.options_mut().timeout=Duration::from_millis(800);
        let primary=builder.build().unwrap();let fallback=dns_server("a_only").await;
        let limit=tokio::sync::Semaphore::new(2);
        let result=tokio::time::timeout(Duration::from_millis(150),lookup_with_fallback(
            &primary,&fallback.resolver,"voice.test.",RecordType::A,Duration::from_millis(200),&limit)).await;
        assert!(result.is_ok_and(|r|r.is_err()),"fast refusal remains an explicit error; this feature hedges pending lookups");
        assert_eq!(fallback.a.load(Ordering::SeqCst),0);assert_eq!(limit.available_permits(),2);
    }

    #[test]
    fn p2_asr_dns_hedge_only_matches_known_volc_host() {
        assert!(asr_hedge_enabled("openspeech.bytedance.com", Some("1")));
        assert!(asr_hedge_enabled("OPENSPEECH.BYTEDANCE.COM", Some("1")));
        for raw in [None, Some("0"), Some("true")] {
            assert!(!asr_hedge_enabled("openspeech.bytedance.com", raw));
        }
        for host in ["localhost", "internal.local", "cbm01.cn-huabei-1.xf-yun.com", "openspeech.bytedance.com.evil"] {
            assert!(!asr_hedge_enabled(host, Some("1")));
        }
    }

    #[tokio::test]
    async fn p2_keepwarm_serves_fresh_v4_respects_shortest_ttl_and_rejects_zero_ttl() {
        let cache = KeepwarmCache::default();
        let dns_normal = dns_server("cname_answer").await; // CNAME ttl=60, A ttl=1 -> shortest ttl=1s
        let lookup = observed_lookup(&dns_normal.resolver, "openspeech.bytedance.com.", RecordType::A, "system_resolver").await.unwrap();
        let t0 = Instant::now();
        assert!(cache.store_lookup("openspeech.bytedance.com", &lookup, t0));
        let fresh = cache.get_fresh("openspeech.bytedance.com", 443, t0 + Duration::from_millis(500));
        assert_eq!(fresh, Some(vec![SocketAddr::from(([127, 0, 0, 1], 443))]));
        // Expired after shortest TTL (1s) -> must NOT serve stale IP
        assert_eq!(cache.get_fresh("openspeech.bytedance.com", 443, t0 + Duration::from_millis(1001)), None);
        // Arbitrary unapproved domain must NEVER be cached
        assert!(!cache.store_lookup("evil.example.com", &lookup, t0));

        // Zero-TTL record (cname_zero: CNAME ttl=60, ADDITIONAL A ttl=0) must NEVER enter keepwarm cache
        let dns_zero = dns_server("cname_zero").await;
        let zero_lookup = observed_lookup(&dns_zero.resolver, "cbm01.cn-huabei-1.xf-yun.com.", RecordType::A, "system_resolver").await.unwrap();
        assert!(!cache.store_lookup("cbm01.cn-huabei-1.xf-yun.com", &zero_lookup, t0));
        assert_eq!(cache.get_fresh("cbm01.cn-huabei-1.xf-yun.com", 443, t0), None);
    }

    #[test]
    fn p2_keepwarm_refresh_delay_uses_80_percent_ttl_with_1s_to_45s_bounds() {
        assert_eq!(keepwarm_refresh_delay(1), Duration::from_millis(1_000));
        assert_eq!(keepwarm_refresh_delay(2), Duration::from_millis(1_600));
        assert_eq!(keepwarm_refresh_delay(5), Duration::from_millis(4_000));
        assert_eq!(keepwarm_refresh_delay(10), Duration::from_millis(8_000));
        assert_eq!(keepwarm_refresh_delay(30), Duration::from_millis(24_000));
        assert_eq!(keepwarm_refresh_delay(60), Duration::from_millis(45_000));
        assert_eq!(keepwarm_refresh_delay(300), Duration::from_millis(45_000));
    }

    #[tokio::test]
    async fn p2_dynamic_keepwarm_pre_refreshes_short_ttl_over_wire_without_expiry_gap() {
        // 自定义本地 UDP DNS：每次 A 查询返回 TTL=2s 且末字节递增(127.0.0.1 -> 127.0.0.2)，并支持模拟瞬时静音故障。
        let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let addr = socket.local_addr().unwrap();
        let mut server = NameServerConfig::udp(addr.ip());
        server.connections[0].port = addr.port();
        let mut builder = TokioResolver::builder_with_config(
            ResolverConfig::from_name_servers(vec![server]),
            TokioRuntimeProvider::default(),
        );
        builder.options_mut().attempts = 0;
        builder.options_mut().timeout = Duration::from_millis(150);
        let resolver = builder.build().unwrap();
        let fail_next = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let fail_srv = fail_next.clone();
        let queries = std::sync::Arc::new(AtomicUsize::new(0));
        let queries_srv = queries.clone();
        let dns_task = tokio::spawn(async move {
            let mut buf = [0u8; 512];
            while let Ok((len, peer)) = socket.recv_from(&mut buf).await {
                let n = queries_srv.fetch_add(1, Ordering::SeqCst) + 1;
                if fail_srv.load(Ordering::SeqCst) {
                    continue;
                }
                let req = Message::from_vec(&buf[..len]).unwrap();
                let q = req.queries[0].clone();
                let mut resp = Message::response(req.metadata.id, OpCode::Query);
                resp.add_query(q.clone());
                let target: Name = "gslb.voice.test.".parse().unwrap();
                resp.add_answers(vec![
                    Record::from_rdata(q.name().clone(), 30, RData::CNAME(CNAME(target.clone()))),
                    Record::from_rdata(target, 2, RData::A(A::new(127, 0, 0, n as u8))),
                ]);
                let _ = socket.send_to(&resp.to_vec().unwrap(), peer).await;
            }
        });

        let cache = KeepwarmCache::default();
        let limit = tokio::sync::Semaphore::new(2);
        assert_eq!(cache.lookup_status("openspeech.bytedance.com", 443, Instant::now()), KeepwarmLookup::Cold);

        // 第 1 次预热：观测最短 TTL=2s -> 动态刷新间隔应为 80% = 1600ms
        let d1 = refresh_keepwarm_host_once(&cache, &resolver, None, "openspeech.bytedance.com", &limit).await;
        assert_eq!(d1, Some(Duration::from_millis(1_600)));
        assert_eq!(queries.load(Ordering::SeqCst), 1);
        assert_eq!(
            cache.get_fresh("openspeech.bytedance.com", 443, Instant::now()),
            Some(vec![SocketAddr::from(([127, 0, 0, 1], 443))])
        );

        // 推进 800ms（仍在 2s TTL 内，Hickory 自身缓存尚未过期）：再次触发预刷新必须清掉 Hickory 缓存真正打到线上拿到 127.0.0.2
        tokio::time::sleep(Duration::from_millis(800)).await;
        let d2 = refresh_keepwarm_host_once(&cache, &resolver, None, "openspeech.bytedance.com", &limit).await;
        assert_eq!(d2, Some(Duration::from_millis(1_600)));
        assert_eq!(queries.load(Ordering::SeqCst), 2, "proactive 80%-TTL refresh must query wire DNS, not Hickory stale cache");
        assert_eq!(
            cache.get_fresh("openspeech.bytedance.com", 443, Instant::now()),
            Some(vec![SocketAddr::from(([127, 0, 0, 2], 443))])
        );

        // 若下一次刷新遇到瞬时 DNS 超时，返回 None（回退 5s 重试）但绝不抹掉仍在 TTL 有效期内的 127.0.0.2
        fail_next.store(true, Ordering::SeqCst);
        let d_err = refresh_keepwarm_host_once(&cache, &resolver, None, "openspeech.bytedance.com", &limit).await;
        assert_eq!(d_err, None);
        assert_eq!(
            cache.get_fresh("openspeech.bytedance.com", 443, Instant::now()),
            Some(vec![SocketAddr::from(([127, 0, 0, 2], 443))]),
            "transient refresh failure must preserve unexpired keepwarm entry"
        );
        dns_task.abort();
    }

    #[tokio::test]
    async fn p2_split_packet_cname_respects_leading_short_ttl_rejects_zero_ttl_and_guards_generation() {
        // P1-6 + P2-5 + P2-6 实测回归：
        // 分包递归 CNAME：第 1 包仅回 CNAME(ttl=cname_ttl)，第 2 包回目标 A(ttl=60s)。
        for (cname_ttl, expect_delay) in [(2u32, Some(Duration::from_millis(1_600))), (0u32, None)] {
            let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let addr = socket.local_addr().unwrap();
            let mut server = NameServerConfig::udp(addr.ip());
            server.connections[0].port = addr.port();
            let mut builder = TokioResolver::builder_with_config(
                ResolverConfig::from_name_servers(vec![server]),
                TokioRuntimeProvider::default(),
            );
            builder.options_mut().attempts = 0;
            builder.options_mut().timeout = Duration::from_millis(200);
            let resolver = builder.build().unwrap();
            let dns_task = tokio::spawn(async move {
                let mut buf = [0u8; 512];
                while let Ok((len, peer)) = socket.recv_from(&mut buf).await {
                    let req = Message::from_vec(&buf[..len]).unwrap();
                    let q = req.queries[0].clone();
                    let mut resp = Message::response(req.metadata.id, OpCode::Query);
                    resp.add_query(q.clone());
                    let target: Name = "gslb.split.voice.test.".parse().unwrap();
                    if q.name().to_string() == "openspeech.bytedance.com." {
                        resp.add_answers(vec![Record::from_rdata(
                            q.name().clone(),
                            cname_ttl,
                            RData::CNAME(CNAME(target)),
                        )]);
                    } else {
                        resp.add_answers(vec![Record::from_rdata(
                            q.name().clone(),
                            60,
                            RData::A(A::new(127, 0, 0, 9)),
                        )]);
                    }
                    let _ = socket.send_to(&resp.to_vec().unwrap(), peer).await;
                }
            });

            let cache = KeepwarmCache::default();
            let limit = tokio::sync::Semaphore::new(2);
            let t0 = Instant::now();
            let delay = refresh_keepwarm_host_once(&cache, &resolver, None, "openspeech.bytedance.com", &limit).await;
            assert_eq!(delay, expect_delay, "split CNAME ttl={cname_ttl}");
            if cname_ttl == 0 {
                assert_eq!(cache.get_fresh("openspeech.bytedance.com", 443, Instant::now()), None, "0-TTL split CNAME must never enter cache");
            } else {
                // 1s 内有效，超过前置 CNAME 的 2s TTL(第 2.2s)必须立即过期，绝不按末跳 A 的 60s 续航！
                let gen1 = match cache.lookup_status("openspeech.bytedance.com", 443, t0 + Duration::from_millis(500)) {
                    KeepwarmLookup::Fresh { addrs, generation } => {
                        assert_eq!(addrs, vec![SocketAddr::from(([127, 0, 0, 9], 443))]);
                        generation
                    }
                    other => panic!("expected Fresh, got {other:?}"),
                };
                assert_eq!(
                    cache.get_fresh("openspeech.bytedance.com", 443, t0 + Duration::from_millis(2_200)),
                    None,
                    "split CNAME ttl=2s + A ttl=60s must expire at 2s, not 60s"
                );

                // P2-5 + P2-6: 再次刷新升级到 gen2 并验证 notify 唤醒 + 旧 gen1 失效请求绝不误删新 gen2
                let notified = cache.notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                let _ = refresh_keepwarm_host_once(&cache, &resolver, None, "openspeech.bytedance.com", &limit).await;
                assert!(tokio::time::timeout(Duration::from_millis(50), &mut notified).await.is_ok(), "store_lookup_schedule must notify scheduler");
                assert!(cache.invalidate_if_generation("openspeech.bytedance.com", gen1).is_none(), "stale generation must not evict newer cache");
                assert!(cache.get_fresh("openspeech.bytedance.com", 443, Instant::now()).is_some());
            }
            dns_task.abort();
        }
    }

    #[tokio::test]
    async fn p2_f_keepwarm_subsecond_expiry_and_inflight_failure_never_miss_short_ttl_or_overwrite_newer() {
        let cache = KeepwarmCache::default();
        let now = Instant::now();
        // 1) Sub-1s (600ms) and 1.5s remaining TTL on Lookup.valid_until(): refresh_after must NEVER exceed remaining!
        let sub_delay = keepwarm_refresh_delay_from_remaining(Duration::from_millis(600), 1);
        assert_eq!(sub_delay, Duration::from_millis(480));
        assert!(sub_delay < Duration::from_millis(600));
        let mid_delay = keepwarm_refresh_delay_from_remaining(Duration::from_millis(1_501), 2);
        assert_eq!(
            mid_delay,
            Duration::from_micros(1_200_800),
            "1501ms remaining must compute exact 80% = 1200.8ms without coarse integer-second truncation"
        );
        // P2-07: <= 1ms 极短剩余寿命也严格满足 refresh_after < remaining，绝不相等越界
        let tiny_1ms = keepwarm_refresh_delay_from_remaining(Duration::from_millis(1), 1);
        assert_eq!(tiny_1ms, Duration::from_micros(800));
        assert!(tiny_1ms < Duration::from_millis(1));
        let tiny_1us = keepwarm_refresh_delay_from_remaining(Duration::from_micros(1), 1);
        assert!(tiny_1us < Duration::from_micros(1));

        // 2) Pre-enabled notify captures foreground update occurring WHILE background refresh is mid-flight failing,
        //    AND keepwarm_failure_wake_deadline caps wake time ONLY when a newer generation (> gen_before) arrived!
        let gen_before = cache.current_generation("openspeech.bytedance.com");
        let notified = cache.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let q = hickory_resolver::proto::op::Query::query("openspeech.bytedance.com.".parse().unwrap(), RecordType::A);
        let fresh_started = now + Duration::from_millis(50);
        let fresh_lookup = Lookup::new_with_deadline(
            q.clone(),
            vec![Record::from_rdata(
                "openspeech.bytedance.com.".parse().unwrap(),
                2,
                RData::A(A::new(127, 0, 0, 22)),
            )],
            fresh_started + Duration::from_secs(2),
        );
        assert_eq!(
            cache.store_lookup_schedule_observed("openspeech.bytedance.com", &fresh_lookup, fresh_started, fresh_started),
            Some(Duration::from_millis(1_600))
        );
        assert!(
            tokio::time::timeout(Duration::from_millis(10), &mut notified).await.is_ok(),
            "pre-enabled notify must resolve immediately when foreground populates short TTL during inflight failure"
        );
        let wake_at = keepwarm_failure_wake_deadline(
            &cache,
            "openspeech.bytedance.com",
            gen_before,
            fresh_started + Duration::from_millis(100),
        );
        assert_eq!(wake_at, fresh_started + Duration::from_millis(1_600));

        // P2-06: 若当前缓存代次等于刷新前代次且已过 refresh_at，刷新失败必须严格走 5s 退避，绝不选中过去时间导致紧循环风暴！
        let cur_gen = cache.current_generation("openspeech.bytedance.com");
        let after_refresh_due = fresh_started + Duration::from_millis(1_700);
        let backoff_wake = keepwarm_failure_wake_deadline(&cache, "openspeech.bytedance.com", cur_gen, after_refresh_due);
        assert_eq!(
            backoff_wake,
            after_refresh_due + KEEPWARM_RETRY_BACKOFF,
            "same generation past refresh_at must honor full 5s retry backoff without tight loop"
        );

        // 3) Stale lookup that started BEFORE fresh_started (at `now`) finishing AFTER `fresh_started` must NOT overwrite newer entry!
        let stale_lookup = Lookup::new_with_deadline(
            q,
            vec![Record::from_rdata(
                "openspeech.bytedance.com.".parse().unwrap(),
                60,
                RData::A(A::new(127, 0, 0, 99)),
            )],
            now + Duration::from_secs(60),
        );
        cache.store_lookup_observed(
            "openspeech.bytedance.com",
            &stale_lookup,
            now,
            fresh_started + Duration::from_millis(200),
        );
        assert_eq!(
            cache.get_fresh("openspeech.bytedance.com", 443, fresh_started + Duration::from_millis(300)),
            Some(vec![SocketAddr::from(([127, 0, 0, 22], 443))]),
            "slower lookup started earlier must never overwrite newer cached entry"
        );

        // 4) Round-5 回归 A: 新查询返回 0-TTL 淘汰条目后，较早发起的慢查询随后完成严禁重新写入旧 IP！
        let xfyun_q = hickory_resolver::proto::op::Query::query(
            "cbm01.cn-huabei-1.xf-yun.com.".parse().unwrap(),
            RecordType::A,
        );
        let t_slow_start = now + Duration::from_millis(400);
        let t_zero_start = now + Duration::from_millis(450);
        let zero_ttl_lookup = Lookup::new_with_deadline(
            xfyun_q.clone(),
            vec![Record::from_rdata(
                "cbm01.cn-huabei-1.xf-yun.com.".parse().unwrap(),
                0,
                RData::A(A::new(127, 0, 0, 77)),
            )],
            t_zero_start,
        );
        assert!(
            !cache.store_lookup_observed(
                "cbm01.cn-huabei-1.xf-yun.com",
                &zero_ttl_lookup,
                t_zero_start,
                t_zero_start + Duration::from_millis(5),
            ),
            "0-TTL lookup must reject caching"
        );
        let slow_old_lookup = Lookup::new_with_deadline(
            xfyun_q.clone(),
            vec![Record::from_rdata(
                "cbm01.cn-huabei-1.xf-yun.com.".parse().unwrap(),
                60,
                RData::A(A::new(127, 0, 0, 88)),
            )],
            t_slow_start + Duration::from_secs(60),
        );
        assert!(
            !cache.store_lookup_observed(
                "cbm01.cn-huabei-1.xf-yun.com",
                &slow_old_lookup,
                t_slow_start,
                t_zero_start + Duration::from_millis(20),
            ),
            "older slow query finishing after newer 0-TTL invalidation must NEVER repopulate stale IP"
        );
        assert_eq!(
            cache.get_fresh("cbm01.cn-huabei-1.xf-yun.com", 443, t_zero_start + Duration::from_millis(25)),
            None
        );

        // Round-6 扩展回归: 慢查询 A(T=400ms) -> 0-TTL(T=450ms) -> 1s 短 TTL C(T=460ms) -> C 在 T=1500ms 过期后 A 完成 -> 仍严禁回填旧 IP！
        let t_short_c = now + Duration::from_millis(460);
        let short_c_lookup = Lookup::new_with_deadline(
            xfyun_q.clone(),
            vec![Record::from_rdata(
                "cbm01.cn-huabei-1.xf-yun.com.".parse().unwrap(),
                1,
                RData::A(A::new(127, 0, 0, 66)),
            )],
            t_short_c + Duration::from_secs(1),
        );
        assert!(cache.store_lookup_observed(
            "cbm01.cn-huabei-1.xf-yun.com",
            &short_c_lookup,
            t_short_c,
            t_short_c,
        ));
        let t_after_c_expired = t_short_c + Duration::from_millis(1_100);
        assert_eq!(
            cache.get_fresh("cbm01.cn-huabei-1.xf-yun.com", 443, t_after_c_expired),
            None,
            "1s short TTL C should now be expired"
        );
        assert!(
            !cache.store_lookup_observed(
                "cbm01.cn-huabei-1.xf-yun.com",
                &slow_old_lookup,
                t_slow_start,
                t_after_c_expired + Duration::from_millis(10),
            ),
            "Round-6 DNS: slow query started before C must NEVER repopulate stale IP even after C expired"
        );
        assert_eq!(
            cache.get_fresh(
                "cbm01.cn-huabei-1.xf-yun.com",
                443,
                t_after_c_expired + Duration::from_millis(15),
            ),
            None
        );

        // 5) Round-5 回归 B (P2-06): 另一 host 刷新触发共享 Notify 严禁提前打断本 host 的失败退避等待！
        let cache_arc = std::sync::Arc::new(KeepwarmCache::default());
        let host_a_gen = cache_arc.current_generation("openspeech.bytedance.com");
        let backoff_target = Instant::now() + Duration::from_millis(120);
        let cache_waiter = cache_arc.clone();
        let waiter = tokio::spawn(async move {
            let init_notified = cache_waiter.notify.notified();
            tokio::pin!(init_notified);
            init_notified.as_mut().enable();
            wait_keepwarm_failure_backoff(
                &cache_waiter,
                "openspeech.bytedance.com",
                host_a_gen,
                backoff_target,
                Some(init_notified.as_mut()),
            )
            .await;
            Instant::now()
        });
        tokio::time::sleep(Duration::from_millis(15)).await;
        // 另一 host (xf-yun) 更新缓存并触发共享 notify_waiters()
        let t_other = Instant::now();
        let other_lookup = Lookup::new_with_deadline(
            xfyun_q,
            vec![Record::from_rdata(
                "cbm01.cn-huabei-1.xf-yun.com.".parse().unwrap(),
                30,
                RData::A(A::new(127, 0, 0, 33)),
            )],
            t_other + Duration::from_secs(30),
        );
        assert!(cache_arc.store_lookup_observed("cbm01.cn-huabei-1.xf-yun.com", &other_lookup, t_other, t_other));
        let finished_at = waiter.await.unwrap();
        assert!(
            finished_at >= backoff_target - Duration::from_millis(5),
            "P2-06: notification from sibling host must NEVER bypass host A failure backoff"
        );
    }
}
