#!/usr/bin/env python3
"""
阿里云 DNS 动态更新（DDNS）
- 取当前公网 IPv4（多源兜底）
- 比对 hahaxiong.cc 下指定子域的 A 记录
- 不一致则调 alidns UpdateDomainRecord（走 aliyun CLI 的 cc-remote OAuth profile）

用法：alidns-ddns.py [--dry-run] [--verbose]
真值：域名 hahaxiong.cc，子域 homehub wordpath tts ocr
"""
import json, os, subprocess, sys, time

DOMAIN = "hahaxiong.cc"
SUBDOMAINS = ["homehub", "wordpath", "tts", "ocr"]
PROFILE = "cc-remote"
ALIYUN = os.path.expanduser("~/.local/bin/aliyun")
IP_SOURCES = [
    "https://myip.ipip.net/s",
    "https://ipinfo.io/ip",
    "https://api.ipify.org",
]
LOG = "/data/home-studio/alidns-ddns.log"

def log(msg):
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(LOG), exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
        # 日志超过 2MB 截断
        if os.path.getsize(LOG) > 2 * 1024 * 1024:
            with open(LOG, encoding="utf-8") as f:
                lines = f.readlines()[-2000:]
            open(LOG, "w", encoding="utf-8").writelines(lines)
    except Exception:
        pass

def run(args, timeout=60):
    r = subprocess.run([ALIYUN] + args + ["--profile", PROFILE],
                       capture_output=True, text=True, timeout=timeout)
    return r.returncode, r.stdout, r.stderr

def public_ip():
    import urllib.request, ssl
    ctx = ssl.create_default_context()
    for url in IP_SOURCES:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "curl/8"})
            with urllib.request.urlopen(req, context=ctx, timeout=10) as resp:
                txt = resp.read().decode(errors="replace")
            import re
            m = re.search(r"(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})", txt)
            if m:
                ip = m.group(1)
                if not ip.startswith(("10.", "192.168.", "172.16.", "172.17.", "172.18.",
                                      "172.19.", "172.2", "172.30.", "172.31.", "127.")):
                    return ip, url
        except Exception:
            continue
    return None, None

def dns_records():
    rc, out, err = run(["alidns", "DescribeDomainRecords", "--DomainName", DOMAIN,
                        "--PageSize", "500"])
    if rc != 0:
        log(f"ERROR DescribeDomainRecords: {(err or out)[:200]}")
        return {}
    j = json.loads(out)
    m = {}
    for r in j.get("DomainRecords", {}).get("Record", []):
        if r.get("Type") == "A" and r.get("RR") in SUBDOMAINS:
            m[r["RR"]] = r
    return m

def update(rec, ip):
    rc, out, err = run(["alidns", "UpdateDomainRecord",
                        "--RecordId", rec["RecordId"],
                        "--RR", rec["RR"], "--Type", "A",
                        "--Value", ip, "--TTL", str(rec.get("TTL") or 600)])
    return rc == 0, (err or out)[:200]

def main():
    dry = "--dry-run" in sys.argv
    verbose = "--verbose" in sys.argv

    ip, src = public_ip()
    if not ip:
        log("ERROR 取不到公网 IPv4（所有源都失败）")
        return 1
    if verbose:
        log(f"公网 IPv4 = {ip}  (来源 {src})")

    recs = dns_records()
    if not recs:
        log("ERROR 没读到 DNS 记录")
        return 1

    changed = 0
    for sub in SUBDOMAINS:
        rec = recs.get(sub)
        if not rec:
            log(f"WARN {sub}.{DOMAIN} 没有 A 记录，跳过（需要先在控制台创建）")
            continue
        cur = rec.get("Value")
        if cur == ip:
            if verbose:
                log(f"OK   {sub}.{DOMAIN} = {cur}（一致）")
            continue
        log(f"SYNC {sub}.{DOMAIN}: {cur} → {ip}")
        if dry:
            log(f"     (dry-run，未写入)")
            continue
        ok, msg = update(rec, ip)
        if ok:
            changed += 1
        else:
            log(f"ERROR {sub}.{DOMAIN} 更新失败: {msg}")

    if changed == 0 and not verbose:
        log(f"OK 全部一致（{ip}）")
    elif changed:
        log(f"DONE 更新 {changed} 条 → {ip}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
