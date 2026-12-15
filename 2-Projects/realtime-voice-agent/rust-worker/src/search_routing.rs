//! One bounded routing engine for the Worker and the offline admin preview.
use crate::search_policy::{Intent, QueryIntent, intent};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RoutingConfig { pub schema: u8, pub weather_enabled: bool, #[serde(default)] pub auto_location_enabled: bool, #[serde(default)] pub baidu_weather_enabled: bool, pub rules: Vec<Rule> }
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub id: String, pub enabled: bool, pub priority: u16,
    pub action: String, pub mode: String, pub triggers: Vec<String>, pub exclude: Vec<String>,
}
impl Default for RoutingConfig {
    fn default() -> Self { serde_json::from_str(include_str!("search-routing-defaults.json")).expect("built-in routing config") }
}
impl RoutingConfig {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.schema != 1 || self.rules.len() > 32 { return Err("invalid_schema_or_size"); }
        let mut ids = HashSet::new();
        for r in &self.rules {
            if r.id.is_empty() || r.id.len() > 40 || !r.id.bytes().all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)) || !ids.insert(&r.id)
                || r.priority > 1000 || !["search","weather","chat"].contains(&r.action.as_str())
                || !["prefix","contains_any","contains_all"].contains(&r.mode.as_str())
                || r.triggers.is_empty() || r.triggers.len() > 32 || r.exclude.len() > 32 { return Err("invalid_rule"); }
            for t in r.triggers.iter().chain(&r.exclude) {
                if t.trim()!=t || t.is_empty() || t.chars().count()>32 || t.chars().any(char::is_control) { return Err("invalid_phrase"); }
            }
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WeatherRequest { pub city_id: u32, pub city_name: String, pub day_offset: u8, pub metric: String }
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AutoWeatherRequest {pub day_offset:u8,pub metric:String}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PlaceWeatherRequest {pub place:String,pub day_offset:u8,pub metric:String}
#[derive(Clone, Debug, Serialize)]
pub struct Decision {
    pub action: String, pub rule_id: String, pub reason: String,
    pub query: Option<String>, pub weather: Option<WeatherRequest>,
    #[serde(skip_serializing_if="Option::is_none")] pub auto_weather: Option<AutoWeatherRequest>,
    #[serde(skip_serializing_if="Option::is_none")] pub place_weather: Option<PlaceWeatherRequest>,
}
impl Decision {
    fn new(action: &str, rule: &str, reason: &str) -> Self { Self {action:action.into(),rule_id:rule.into(),reason:reason.into(),query:None,weather:None,auto_weather:None,place_weather:None} }
    pub fn intent(&self) -> Option<Intent> {
        match self.action.as_str() {
            "search" => self.query.clone().map(Intent::Search), "replace" => self.query.clone().map(Intent::Replace),
            "cancel" => Some(Intent::Cancel), "resume" => Some(Intent::Resume), "clarify"|"clarify_city" => Some(Intent::Clarify), _=>None,
        }
    }
}
const CITIES: &[(u32,&str)] = &[(2,"北京"),(39,"上海"),(94,"沈阳"),(104,"大连"),(886,"广州"),(892,"深圳"),(1185,"杭州")];
fn trim(t: &str) -> &str { t.trim().trim_end_matches(|c: char| "。！!？?，,.；; ".contains(c)) }
fn addressed(t: &str) -> &str {
    let mut t=trim(t);
    for _ in 0..4 {
        if let Some(rest)=["小可小可","小可","嗯，","嗯,","那个，","那个,"].iter().find_map(|p|t.strip_prefix(p)) {t=rest.trim_start_matches(|c:char|"，,:： ".contains(c));} else {break;}
    } t
}
fn ark_resource_question(t: &str) -> bool {
    let domain = ["方舟", "星尘", "家族币", "补勤卡", "补签卡"].iter().any(|w| t.contains(w));
    let usage = ["什么用", "作用", "干嘛", "怎么用", "用来", "用途"].iter().any(|w| t.contains(w));
    domain && usage && !["取消", "继续", "改查", "原神", "我的世界", "哆啦", "王者荣耀", "天文", "恒星", "星空", "天上的", "黄金", "金价", "金店", "比特币"].iter().any(|w| t.contains(w))
}

fn protected(t: &str) -> bool {
    if t.starts_with("比如") && match_catalog_place_from_stem(weather_request_core(t)).is_some_and(|p| p.starts_with("比如")) {
        return false;
    }
    ["如果","假如","例如","比如","不要","不用","别","我自己","我说","他说","她说","你说","我今天","我现在","我们","“","‘","\"","'"].iter().any(|p| t.starts_with(p))
        || ["不要真的查","但不用搜索","心情","编一个","讲个故事"].iter().any(|p|t.contains(p))
        || ["搜索引擎","搜索算法","搜索功能","查询功能"].iter().any(|p|t.starts_with(p))
}
fn weather_topic(q: &str) -> bool {
    ["天气","气温","温度","下雨","降雨","空气质量","带伞","多少度"].iter().any(|p|q.contains(p))
        && !["为什么","原理","形成","是什么意思","什么是","心情","故事","烤箱","体温","发烧","开水","水温","空调","冰箱","显卡","电脑"].iter().any(|p|q.contains(p))
}
fn weather_parameters(q: &str) -> Option<AutoWeatherRequest> {
    weather_parameters_masked(q, None)
}
fn weather_parameters_masked(q: &str, place_hint: Option<&str>) -> Option<AutoWeatherRequest> {
    if !weather_topic(q) || q.chars().any(|c| c.is_ascii_digit()) {
        return None;
    }
    let masked = match place_hint.filter(|p| !p.is_empty() && (known_weather_place(p) || known_weather_province(p))) {
        Some(p) => std::borrow::Cow::Owned(q.replacen(p, "#", 1)),
        None => std::borrow::Cow::Borrowed(q),
    };
    let check = masked.as_ref();
    if ["后后天","大后天","下周","下一周","下周末","下礼拜","下个礼拜","礼拜","下星期","下个星期","下个月","下月","上个月","上月","下半夜","上半夜","半夜","周末","昨天","去年","小时","几点","今晚","早上","上午","下午","晚上","一周","未来","星期","周一","周二","周三","周四","周五","周六","周日","日出","日落","穿衣"].iter().any(|p|check.contains(p)) {
        return None;
    }
    if ["今天", "明天", "后天"].iter().filter(|day| check.contains(**day)).count() > 1 { return None; }
    let day=if check.contains("后天"){2}else if check.contains("明天"){1}else{0};
    let metric=if check.contains("空气质量") {if day!=0{return None;} "aqi"}else if check.contains("现在")||check.contains("实时"){if day!=0{return None;} "current"}else{"forecast"};
    Some(AutoWeatherRequest{day_offset:day,metric:metric.into()})
}
fn supported_weather(q: &str) -> Option<WeatherRequest> {
    let params=weather_parameters(q)?;
    let found: Vec<_>=CITIES.iter().filter(|(_,name)|q.contains(name)).collect();
    if found.len()!=1 {return None;}
    let (id,name)=found[0];
    // A known city name inside a district/foreign place is not an exact city match.
    let remainder=q.replace(&format!("{name}市"),"").replace(name,"");
    if !weather_without_place(&remainder) {return None;}
    Some(WeatherRequest{city_id:*id,city_name:format!("{name}市"),day_offset:params.day_offset,metric:params.metric})
}
fn weather_without_place(q: &str) -> bool {
    weather_place_words(q).is_empty()
}
// Only a complete, bounded weather postscript may be removed. Keep the original
// query for the task; this view is solely for extracting its location.
fn weather_request_core(q: &str) -> &str {
    let q = trim(q);
    for suffix in [
        "再告诉我需不需要带伞", "再告诉我要不要带伞",
        "再说一下需不需要带伞", "再说一下要不要带伞",
        "告诉我需不需要带伞", "告诉我要不要带伞",
        "告诉我会不会下雨", "告诉我下不下雨", "告诉我",
    ] {
        if let Some(core) = q.strip_suffix(suffix) {
            let core = trim(core);
            if weather_topic(core) { return core; }
        }
    }
    q
}
fn multiple_weather_places(place: &str) -> bool {
    ["以及", "还有", "和", "与", "、"].iter().any(|sep| {
        place.split_once(sep).is_some_and(|(a, b)|
            known_weather_place(a.trim()) && known_weather_place(b.trim()))
    })
}
fn weather_followup_question(params: &AutoWeatherRequest) -> String {
    let day = match params.day_offset { 1 => "明天", 2 => "后天", _ => "今天" };
    let topic = match params.metric.as_str() { "aqi" => "空气质量", "current" => "现在的天气", _ => "天气" };
    format!("{day}{topic}")
}
fn known_weather_province(t: &str) -> bool {
    matches!(
        t,
        "河北" | "河北省" | "山西" | "山西省" | "辽宁" | "辽宁省" | "吉林" | "吉林省"
            | "黑龙江" | "黑龙江省" | "江苏" | "江苏省" | "浙江" | "浙江省" | "安徽" | "安徽省"
            | "福建" | "福建省" | "江西" | "江西省" | "山东" | "山东省" | "河南" | "河南省"
            | "湖北" | "湖北省" | "湖南" | "湖南省" | "广东" | "广东省" | "广西" | "广西壮族自治区"
            | "海南" | "海南省" | "四川" | "四川省" | "贵州" | "贵州省" | "云南" | "云南省"
            | "陕西" | "陕西省" | "甘肃" | "甘肃省" | "青海" | "青海省" | "台湾" | "台湾省"
            | "内蒙古" | "内蒙古自治区" | "西藏" | "西藏自治区" | "宁夏" | "宁夏回族自治区"
            | "新疆" | "新疆维吾尔自治区"
    )
}

fn enumerate_weather_left_stems<'a>(core: &'a str) -> Vec<&'a str> {
    const LEAD_TOKENS: &[&str] = &[
        "我想请你", "我想让你", "请你告诉我", "请你提供一下", "请你提供", "请告诉我", "请提供一下", "请提供",
        "你只说说", "请帮我", "请你", "你能不能", "你可以", "你能", "能不能", "可不可以", "可以", "麻烦你", "麻烦", "请",
        "帮我在网上", "帮我上网", "帮我", "帮忙", "给我", "替我",
        "查询一下", "查找一下", "搜索一下", "播报一下", "提供一下", "了解一下",
        "查一下", "查一查", "查查", "查下", "查询", "查找", "就查", "查",
        "搜一下", "搜一搜", "搜搜", "搜下", "搜索", "搜",
        "看一下", "看一看", "看看", "看下", "看",
        "问一下", "问一问", "问问", "问",
        "说一下", "说说", "只说说", "播报", "告诉我", "提供", "想知道", "想了解", "了解",
        "小可小可", "小可", "那个", "呃", "额", "嗯", "唔", "诶", "唉", "噢", "哦", "啊",
        "今天", "明天", "后天", "现在", "实时", "一下",
    ];
    let mut seen = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    let start = core.trim_start_matches(|c: char| "，,:： ".contains(c));
    seen.insert(start);
    queue.push_back((start, 0u8));
    while let Some((cur, depth)) = queue.pop_front() {
        if depth >= 6 {
            continue;
        }
        for tok in LEAD_TOKENS {
            if let Some(rest) = cur.strip_prefix(tok) {
                let rest = rest.trim_start_matches(|c: char| "，,:： ".contains(c));
                if !rest.is_empty() && seen.insert(rest) {
                    queue.push_back((rest, depth + 1));
                }
            }
        }
    }
    let mut stems: Vec<&'a str> = seen.into_iter().collect();
    stems.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    stems
}

fn province_clarification(t: &str) -> Option<(&'static str, &'static str)> {
    match t {
        "河北" | "河北省" => Some(("河北", "想查河北哪个城市呀？比如石家庄还是唐山？")),
        "山西" | "山西省" => Some(("山西", "想查山西哪个城市呀？比如太原还是大同？")),
        "辽宁" | "辽宁省" => Some(("辽宁", "想查辽宁哪个城市呀？比如沈阳还是大连？")),
        "吉林省" => Some(("吉林", "想查吉林哪个城市呀？比如长春还是吉林市？")),
        "黑龙江" | "黑龙江省" => Some(("黑龙江", "想查黑龙江哪个城市呀？比如哈尔滨还是齐齐哈尔？")),
        "江苏" | "江苏省" => Some(("江苏", "想查江苏哪个城市呀？比如南京还是苏州？")),
        "浙江" | "浙江省" => Some(("浙江", "想查浙江哪个城市呀？比如杭州还是宁波？")),
        "安徽" | "安徽省" => Some(("安徽", "想查安徽哪个城市呀？比如合肥还是芜湖？")),
        "福建" | "福建省" => Some(("福建", "想查福建哪个城市呀？比如福州还是厦门？")),
        "江西" | "江西省" => Some(("江西", "想查江西哪个城市呀？比如南昌还是赣州？")),
        "山东" | "山东省" => Some(("山东", "想查山东哪个城市呀？比如济南还是青岛？")),
        "河南" | "河南省" => Some(("河南", "想查河南哪个城市呀？比如郑州还是洛阳？")),
        "湖北" | "湖北省" => Some(("湖北", "想查湖北哪个城市呀？比如武汉还是宜昌？")),
        "湖南" | "湖南省" => Some(("湖南", "想查湖南哪个城市呀？比如长沙还是株洲？")),
        "广东" | "广东省" => Some(("广东", "想查广东哪个城市呀？比如广州还是深圳？")),
        "广西" | "广西壮族自治区" => Some(("广西", "想查广西哪个城市呀？比如南宁还是桂林？")),
        "海南" | "海南省" => Some(("海南", "想查海南哪个城市呀？比如海口还是三亚？")),
        "四川" | "四川省" => Some(("四川", "想查四川哪个城市呀？比如成都还是绵阳？")),
        "贵州" | "贵州省" => Some(("贵州", "想查贵州哪个城市呀？比如贵阳还是遵义？")),
        "云南" | "云南省" => Some(("云南", "想查云南哪个城市呀？比如昆明还是大理？")),
        "陕西" | "陕西省" => Some(("陕西", "想查陕西哪个城市呀？比如西安还是咸阳？")),
        "甘肃" | "甘肃省" => Some(("甘肃", "想查甘肃哪个城市呀？比如兰州还是天水？")),
        "青海" | "青海省" => Some(("青海", "想查青海哪个城市呀？比如西宁还是海东？")),
        "台湾" | "台湾省" => Some(("台湾", "想查台湾哪个城市呀？比如台北还是高雄？")),
        "内蒙古" | "内蒙古自治区" => Some(("内蒙古", "想查内蒙古哪个城市呀？比如呼和浩特还是包头？")),
        "西藏" | "西藏自治区" => Some(("西藏", "想查西藏哪个城市呀？比如拉萨还是林芝？")),
        "宁夏" | "宁夏回族自治区" => Some(("宁夏", "想查宁夏哪个城市呀？比如银川还是中卫？")),
        "新疆" | "新疆维吾尔自治区" => Some(("新疆", "想查新疆哪个城市呀？比如乌鲁木齐还是喀什？")),
        _ => None,
    }
}

fn clean_weather_followup_tail(q: &str) -> String {
    if let Some(params) = weather_parameters(q) {
        return weather_followup_question(&params);
    }
    const VERB_PREFIXES: &[&str] = &[
        "我想请你", "我想让你", "请你告诉我", "请你提供一下", "请你提供", "请告诉我", "请提供一下", "请提供",
        "你只说说", "请帮我查一下", "请帮我看一下", "请帮我搜一下", "请帮我", "请你",
        "你能不能", "你可以", "你能", "能不能", "可不可以", "可以", "麻烦你", "麻烦",
        "帮我在网上", "帮我上网", "帮我查一下", "帮我查一查", "帮我查查", "帮我查下", "帮我查询", "帮我查",
        "帮我搜一下", "帮我搜一搜", "帮我搜搜", "帮我搜下", "帮我搜索", "帮我搜",
        "帮我看一下", "帮我看一看", "帮我看看", "帮我看下", "帮我看", "帮我问一下", "帮我问问",
        "帮我", "帮忙", "给我", "替我",
        "请查一下", "请查查", "请查下", "请查询", "请查", "请搜一下", "请搜下", "请搜",
        "请看一下", "请看看", "请看下", "请",
        "查询一下", "查找一下", "搜索一下", "播报一下", "提供一下", "了解一下",
        "查一下", "查一查", "查查", "查下", "查询", "查找", "就查", "查",
        "搜一下", "搜一搜", "搜搜", "搜下", "搜索", "搜",
        "看一下", "看一看", "看看", "看下", "看",
        "问一下", "问一问", "问问", "问",
        "说一下", "说说", "只说说", "播报", "告诉我", "提供", "想知道", "想了解", "了解",
        "小可小可", "小可", "那个", "呃", "额", "嗯", "唔", "诶", "唉", "噢", "哦", "啊", "一下",
    ];
    let mut rest = q.trim_start_matches(|c: char| "，,:： ".contains(c));
    loop {
        if let Some(next) = VERB_PREFIXES
            .iter()
            .filter_map(|p| rest.strip_prefix(p).map(|n| (p.len(), n.trim_start_matches(|c: char| "，,:： ".contains(c)))))
            .filter(|(_, n)| weather_topic(n))
            .max_by_key(|(len, _)| *len)
            .map(|(_, n)| n)
        {
            rest = next;
            continue;
        }
        break;
    }
    if rest.is_empty() { "天气".to_string() } else { rest.to_string() }
}

fn match_catalog_place_from_stem<'a>(stem: &'a str) -> Option<&'a str> {
    const SAFE_SUFFIXES: &[&str] = &[
        "天气预报", "需不需要带伞", "要不要带伞", "会不会下雨", "下不下雨", "会下雨", "空气质量",
        "会不会", "怎么样", "是多少", "多少度", "好不好", "你找不着", "你查不到", "快一点", "快点",
        "实时", "现在", "今天", "明天", "后天", "天气", "气温", "温度", "下雨", "降雨", "带伞",
        "需要", "怎么", "如何", "不会", "一下", "吧", "啊", "的", "吗", "呢", "呀",
        "？", "?", "。", "，", " ",
    ];
    const SINGLE_PARTICLES: &[&str] = &["会", "好", "不", "冷", "热", "有", "没"];
    let mut seen = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    seen.insert(stem);
    queue.push_back((stem, 0u8));
    while let Some((cur, depth)) = queue.pop_front() {
        if depth >= 6 {
            continue;
        }
        for w in SAFE_SUFFIXES.iter().chain(SINGLE_PARTICLES) {
            if let Some(next) = cur.strip_suffix(w) {
                if !next.is_empty() && seen.insert(next) {
                    queue.push_back((next, depth + 1));
                }
            }
        }
    }
    let mut cands: Vec<&'a str> = seen
        .into_iter()
        .filter(|c| weather_place_names().contains(*c) || known_weather_province(c))
        .collect();
    cands.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    cands.into_iter().next()
}

fn weather_place_words(q: &str) -> String {
    // Peel grammar only at the edges. Global replacement corrupts names such as
    // 冷水江/会同 and turns request words into fake places. First try exact
    // catalog-backed boundary resolution (longest remaining place wins, so
    // 看下花园天气 -> 下花园 and 新会下雨吗 -> 新会 without greedy corruption),
    // then fall back to edge peeling so unknown names stay intact for Brain validation.
    let core = weather_request_core(q);
    for stem in enumerate_weather_left_stems(core) {
        if let Some(matched) = match_catalog_place_from_stem(stem) {
            return matched.into();
        }
    }
    const WORDS:&[&str]=&["天气预报","需不需要带伞","要不要带伞","会不会下雨","下不下雨","会下雨","空气质量","会不会","怎么样","是多少","多少度","这里","这边","本地","当地","外面","外边","外头","室外","户外","窗外","实时","现在","今天","明天","后天","天气","气温","温度","下雨","降雨","带伞","需要","怎么","如何","好不好","不会","一下","小可","啊","的","会","吗","呢","呀","好","不","冷","热","有","没","？","?","。","，"," "];
    const PREFIXES:&[&str]=&["请你告诉我","请你提供一下","请你提供","请告诉我","请提供一下","请提供","你只说说","请帮我查一下","请帮我看一下","请帮我搜一下","帮我查一下","帮我查一查","帮我查查","帮我查下","帮我查询","帮我查","帮我搜一下","帮我搜一搜","帮我搜搜","帮我搜下","帮我搜索","帮我搜","帮我看一下","帮我看一看","帮我看看","帮我看下","帮我看","帮我问一下","帮我问问","请查一下","请查查","请查下","请查询","请查","请搜一下","请搜下","请搜","请看一下","请看看","请看下","告诉我","提供一下","播报一下","播报","说一下","只说说","想知道","想了解","了解一下","就查","查一下","查一查","查查","查下","查询","查","搜一下","搜一搜","搜搜","搜下","搜索","搜","看一下","看一看","看看","看下","看","问一下","问一问","问问","问","说说","说","那个","呃","额","嗯","唔","诶","唉","噢","哦"];
    const SUFFIXES:&[&str]=&["你找不着","你查不到","快一点","快点","吧"];
    let mut rest=core;
    loop {
        if weather_place_names().contains(rest) {break;}
        if let Some(next)=WORDS.iter().chain(SUFFIXES).filter_map(|w|rest.strip_suffix(w).map(|next|(w.len(),next))).max_by_key(|(n,_)|*n).map(|(_,next)|next) {rest=next;continue;}
        if let Some(next)=WORDS.iter().chain(PREFIXES).filter_map(|w|rest.strip_prefix(w).map(|next|(w.len(),next))).max_by_key(|(n,_)|*n).map(|(_,next)|next) {rest=next;continue;}
        break;
    }
    rest.into()
}
fn should_peel_leading_xia(raw_t: &str, q: &str) -> bool {
    if !(raw_t.contains("查下") || raw_t.contains("搜下")) || !weather_topic(raw_t) || !q.starts_with('下') {
        return false;
    }
    // 1. 「下花园 / 下陆区 / 下城区」等本身以「下」开头的地名，绝不剥除首字「下」
    if match_catalog_place_from_stem(weather_request_core(q)).is_some_and(|p| p.starts_with('下')) {
        return false;
    }
    // 2. 若剥除「下」后直接命中权威目录地名/省份（如「帮我查下周口/周宁/月湖区/个旧/雨花台天气」），优先判定为「查下 + 地名」
    let after_xia = q.strip_prefix('下').unwrap_or("").trim_start();
    if !after_xia.is_empty() && match_catalog_place_from_stem(weather_request_core(after_xia)).is_some() {
        return true;
    }
    // 3. 绝不把「下雨 / 下不下雨 / 下雪 / 下周 / 下礼拜 / 下星期 / 下午 / 下个月 / 下月」等天气或时间词首字「下」当成副词剥除
    if [
        "下雨", "下不下雨", "下大雨", "下小雨", "下暴雨", "下阵雨", "下冻雨", "下场雨",
        "下雪", "下大雪", "下冰雹", "下雾",
        "下周", "下一周", "下周末", "下礼拜", "下个礼拜", "下星期", "下个星期",
        "下午", "下个月", "下月", "下半夜",
    ]
    .iter()
    .any(|p| q.starts_with(p))
    {
        return false;
    }
    true
}

fn is_benign_leading_chat_clause(c: &str) -> bool {
    let p = strip_followup_modal(addressed(c));
    p.is_empty()
        || matches!(
            p,
            "你是谁" | "你叫什么" | "你叫什么名字" | "你好" | "你好呀" | "嗨" | "哈喽"
                | "在吗" | "你在吗" | "请问" | "请问一下" | "麻烦问一下" | "帮个忙"
                | "帮我一下" | "等一下" | "等等" | "对啦" | "对了"
                | "顺便问一下" | "顺便查一下" | "顺便看一下"
        )
}
fn trailing_weather_clause(q: &str) -> Option<&str> {
    if protected(addressed(q)) {
        return None;
    }
    let clauses: Vec<&str> = q
        .split([' ', '　', '，', ',', '。', '？', '?', '！', '!', '；', ';'])
        .map(trim)
        .filter(|s| !s.is_empty())
        .collect();
    if clauses.len() < 2 {
        return None;
    }
    let last = *clauses.last()?;
    if protected(addressed(last)) || !weather_topic(last) {
        return None;
    }
    if !clauses[..clauses.len() - 1].iter().all(|c| is_benign_leading_chat_clause(c)) {
        return None;
    }
    Some(last)
}
fn expanded_weather(q:&str)->Option<PlaceWeatherRequest>{
    let place=weather_place_words(q);
    if place.is_empty()||place.chars().count()>40||!place.chars().all(|c|('\u{4e00}'..='\u{9fff}').contains(&c)){return None;}
    let p=weather_parameters_masked(q, Some(&place))?;
    // A leftover request clause is not a location; never silently pick its first city.
    if !known_weather_place(&place) && !known_weather_province(&place) && ["告诉我","天气","帮我","要不要","需不需要","今天","明天","后天"].iter().any(|s|place.contains(s)) { return None; }
    Some(PlaceWeatherRequest{place,day_offset:p.day_offset,metric:p.metric})
}
fn strip_followup_modal(t: &str) -> &str {
    let mut s = t;
    for _ in 0..2 {
        if weather_place_names().contains(s) || known_weather_province(s) {
            break;
        }
        if let Some(rest) = ['啊', '嗯', '呃', '额', '哦', '噢'].iter().find_map(|c| s.strip_prefix(*c)) {
            s = rest.trim_start_matches(|c: char| "，,:： ".contains(c));
        } else {
            break;
        }
    }
    s
}
fn known_weather_place(t:&str)->bool {
    weather_place_names().contains(strip_followup_modal(t))
}
pub fn prepare_weather_places() -> usize { weather_place_names().len() }
fn weather_place_names() -> &'static HashSet<String> {
    static NAMES: std::sync::OnceLock<HashSet<String>> = std::sync::OnceLock::new();
    NAMES.get_or_init(|| {
        let catalog: serde_json::Value = serde_json::from_str(include_str!("weather-places.json")).expect("weather catalog");
        let mut names = HashSet::new();
        for row in catalog["places"].as_array().expect("weather places") {
            let p = row[0].as_str().unwrap(); let c = row[1].as_str().unwrap(); let n = row[2].as_str().unwrap();
            // Match Brain's authoritative aliases. Station resolution stays in Brain.
            let full = match p {
                "北京" | "上海" | "天津" | "重庆" => format!("{p}市"),
                "内蒙古" => "内蒙古自治区".into(), "广西" => "广西壮族自治区".into(),
                "宁夏" => "宁夏回族自治区".into(), "新疆" => "新疆维吾尔自治区".into(),
                "西藏" => "西藏自治区".into(), "香港" | "澳门" => format!("{p}特别行政区"),
                _ => format!("{p}省"),
            };
            let ps = [p.to_string(), full];
            let aliases: Vec<String> = row[4].as_array().unwrap().iter().map(|v|v.as_str().unwrap().to_string()).collect();
            let mut cs = vec![c.to_string(), format!("{c}市")]; cs.extend(aliases.clone());
            let mut ns = vec![n.to_string()];
            if n == c { ns.push(format!("{n}市")); ns.extend(aliases); }
            else { ns.extend([format!("{n}区"), format!("{n}县")]); }
            for n in ns {
                names.insert(n.clone());
                for p in &ps { names.insert(format!("{p}{n}")); }
                for c in &cs {
                    names.insert(format!("{c}{n}"));
                    for p in &ps { names.insert(format!("{p}{c}{n}")); }
                }
            }
        }
        names
    })
}
#[derive(Clone, Debug)]
struct PendingWeather {
    at: u64,
    question_tail: String,
    province: Option<String>,
    replace: bool,
}
#[derive(Default)]
pub struct RoutingSession { legacy: QueryIntent, pending_weather: Option<PendingWeather>, version: String }
impl RoutingSession {
    pub fn take_handoff(&mut self)->Option<String>{self.legacy.take_handoff()}
    pub fn clear(&mut self) {self.legacy.clear();self.pending_weather=None;}
    pub fn route(&mut self,text:&str,now:u64,config:Option<&RoutingConfig>,version:&str) -> Decision {
        self.legacy.take_handoff();
        if self.version!=version {self.clear();self.version=version.into();}
        let pending=self.pending_weather.take();
        // Known first-party game mechanics use the local Brain knowledge; no web task needed.
        if ark_resource_question(text) && !matches!(intent(addressed(text)), Some(Intent::Cancel | Intent::Resume | Intent::Replace(_))) { self.clear(); return Decision::new("chat", "ark-local-knowledge", "方舟资源用途由本地知识回答"); }
        let Some(config)=config else {return self.legacy_decision(text,now,None);};
        let t=addressed(text);
        // Control commands retain authority even if all editable rules are disabled.
        if let Some(mut control @ (Intent::Cancel|Intent::Resume|Intent::Replace(_)))=intent(t) {
            if let Intent::Replace(ref q) = control {
                if should_peel_leading_xia(t, q) {
                    let stripped = q.strip_prefix('下').unwrap().trim_start();
                    control = if stripped.is_empty() { Intent::Clarify } else { Intent::Replace(stripped.to_string()) };
                }
            }
            self.legacy.clear();return self.from_intent(control,"builtin-control",now,Some(config));
        }
        if t.is_empty() || t.chars().count()>128 || t.chars().any(char::is_control) || protected(t) {self.clear();return Decision::new("chat","protected","普通聊天或保护表达");}
        if let Some(pending)=pending {
            if now.saturating_sub(pending.at)<=10000 {
                let normalized_followup = strip_followup_modal(t);
                if config.baidu_weather_enabled {
                    let resolved_place = pending
                        .province
                        .as_deref()
                        .and_then(|prov| {
                            if normalized_followup.starts_with(prov) && weather_place_names().contains(normalized_followup) {
                                return Some(normalized_followup.to_string());
                            }
                            let full_prov = match prov {
                                "内蒙古" => "内蒙古自治区".to_string(),
                                "广西" => "广西壮族自治区".to_string(),
                                "宁夏" => "宁夏回族自治区".to_string(),
                                "新疆" => "新疆维吾尔自治区".to_string(),
                                "西藏" => "西藏自治区".to_string(),
                                _ => format!("{prov}省"),
                            };
                            let bare = normalized_followup
                                .strip_prefix(full_prov.as_str())
                                .or_else(|| normalized_followup.strip_prefix(prov))
                                .unwrap_or(normalized_followup);
                            if bare.is_empty() {
                                return None;
                            }
                            let scoped = format!("{prov}{bare}");
                            if weather_place_names().contains(&scoped) {
                                return Some(scoped);
                            }
                            if bare.chars().count() >= 3 {
                                for suffix in ['县', '区', '市', '州', '旗'] {
                                    if let Some(stem) = bare.strip_suffix(suffix) {
                                        let scoped_stem = format!("{prov}{stem}");
                                        if weather_place_names().contains(&scoped_stem) {
                                            return Some(scoped_stem);
                                        }
                                    }
                                }
                            }
                            None
                        })
                        .or_else(|| known_weather_place(t).then(|| normalized_followup.to_string()));
                    if let Some(place) = resolved_place {
                        let q = format!("{place}{}", pending.question_tail);
                        return self.from_intent(if pending.replace { Intent::Replace(q) } else { Intent::Search(q) }, "weather-city-followup", now, Some(config));
                    }
                } else {
                    let city=CITIES.iter().find(|(_,name)| normalized_followup==*name || normalized_followup==format!("{name}市") );
                    if let Some((_,name))=city {
                        let q=format!("{name}{}", pending.question_tail);
                        return self.from_intent(if pending.replace{Intent::Replace(q)}else{Intent::Search(q)},"weather-city-followup",now,Some(config));
                    }
                }
            }
        }
        if let Some(mut action)=self.legacy.route(text,now) {
            let fixed = match &action {
                Intent::Search(q) => Some((q.clone(), false)),
                Intent::Replace(q) => Some((q.clone(), true)),
                _ => None,
            };
            if let Some((q, is_rep)) = fixed {
                if should_peel_leading_xia(t, &q) {
                    let stripped = q.strip_prefix('下').unwrap().trim_start();
                    action = if stripped.is_empty() {
                        Intent::Clarify
                    } else if is_rep {
                        Intent::Replace(stripped.to_string())
                    } else {
                        Intent::Search(stripped.to_string())
                    };
                }
            }
            return self.from_intent(action,"builtin-explicit",now,Some(config));
        }
        let mut rules:Vec<_>=config.rules.iter().filter(|r|r.enabled).collect();
        rules.sort_by(|a,b|b.priority.cmp(&a.priority).then(a.id.cmp(&b.id)));
        for r in rules {
            if r.exclude.iter().any(|x|t.contains(x)) {continue;}
            let hit=match r.mode.as_str(){"prefix"=>r.triggers.iter().any(|x|t.starts_with(x)),"contains_all"=>r.triggers.iter().all(|x|t.contains(x)),_=>r.triggers.iter().any(|x|t.contains(x))};
            if !hit {continue;}
            if r.action=="chat" {return Decision::new("chat",&r.id,"命中普通聊天规则");}
            let q=if r.mode=="prefix" {r.triggers.iter().filter_map(|p|t.strip_prefix(p).map(|rest|(p.len(),rest))).max_by_key(|(len,_)|*len).map(|(_,s)|trim(s)).unwrap_or(t)} else {t};
            if r.action=="weather"&&!weather_topic(q){continue;}
            if q.is_empty() {self.legacy.route("帮我查一下",now);return Decision::new("clarify",&r.id,"缺少具体查询主题");}
            return self.from_intent(Intent::Search(q.into()),&r.id,now,Some(config));
        }
        Decision::new("chat","default-chat","未命中查询规则")
    }
    fn legacy_decision(&mut self,t:&str,now:u64,config:Option<&RoutingConfig>)->Decision {
        match self.legacy.route(t,now){Some(i)=>self.from_intent(i,"builtin-fallback",now,config),None=>Decision::new("chat","builtin-fallback","使用保守内置规则")}
    }
    fn from_intent(&mut self,action:Intent,rule:&str,now:u64,config:Option<&RoutingConfig>)->Decision {
        let (name,query)=match action {Intent::Search(q)=>("search",Some(q)),Intent::Replace(q)=>("replace",Some(q)),Intent::Cancel=>("cancel",None),Intent::Resume=>("resume",None),Intent::Clarify=>("clarify",None)};
        let mut d=Decision::new(name,rule,"命中路由");d.query=query;
        if let Some(q)=d.query.as_ref().cloned() {
            let eff_q = if config.is_some() && weather_topic(&q) && !weather_without_place(&q) && expanded_weather(&q).is_none() {
                trailing_weather_clause(&q).unwrap_or(&q)
            } else {
                &q
            };
            if config.is_some() && weather_topic(eff_q) {
                if config.is_some_and(|c| c.weather_enabled) && multiple_weather_places(&weather_place_words(eff_q)) {
                    if let Some(params) = weather_parameters(eff_q) {
                        self.pending_weather = Some(PendingWeather { at: now, question_tail: weather_followup_question(&params), province: None, replace: name == "replace" });
                        d.action = "clarify_city".into(); d.reason = "包含多个地点，请确认要查的城市".into();
                        d.query = None; return d;
                    }
                }
                // An ASR fragment must not become the invented place "天预报".
                if ["天天气","天天气预报"].contains(&addressed(eff_q)) {
                    self.pending_weather=Some(PendingWeather{at:now,question_tail:"天气".into(),province:None,replace:name=="replace"});d.action="clarify_city".into();d.reason="天气片段不完整，请确认城市".into();d.query=None;return d;
                }
                let extracted_place = weather_place_words(eff_q);
                if config.is_some_and(|c| c.weather_enabled) {
                    if let Some((canon_prov, prompt)) = province_clarification(&extracted_place) {
                        if let Some(params) = weather_parameters_masked(eff_q, Some(&extracted_place)) {
                            self.pending_weather = Some(PendingWeather { at: now, question_tail: weather_followup_question(&params), province: Some(canon_prov.into()), replace: name == "replace" });
                            d.action = "clarify_city".into();
                            d.reason = prompt.into();
                            d.query = None;
                            return d;
                        }
                    }
                }
                if weather_without_place(eff_q) {
                    let automatic=config.is_some_and(|c|c.weather_enabled&&c.auto_location_enabled);
                    if automatic {d.auto_weather=weather_parameters(eff_q);d.reason="后台按本轮设备网络定位城市，不等待前台聊天".into();}
                    if d.auto_weather.is_none(){self.pending_weather=Some(PendingWeather{at:now,question_tail:clean_weather_followup_tail(eff_q),province:None,replace:name=="replace"});d.action="clarify_city".into();d.reason="天气查询缺少城市".into();d.query=None;}
                }
                else if config.is_some_and(|c|c.baidu_weather_enabled&&c.weather_enabled){d.place_weather=expanded_weather(eff_q);if d.place_weather.is_some(){d.reason="后台校验省市与天气站后查询百度天气".into();}else{d.reason="日期或指标未由天气适配器支持，使用通用搜索".into();}}
                else {d.weather=supported_weather(eff_q);if d.weather.is_none(){d.reason="城市或日期未由天气适配器支持，使用通用搜索".into();}}
            }
        } d
    }
}

#[cfg(test)]
mod routing_weather_regression_tests {
    use super::*;
    fn config() -> RoutingConfig {
        let mut c = RoutingConfig::default();
        c.weather_enabled = true;
        c.baidu_weather_enabled = true;
        c
    }
    #[test]
    fn routing_weather_catalog_contract_matches_authoritative_names() {
        let fixture:serde_json::Value = serde_json::from_str(include_str!("../tests/fixtures/weather-place-contract.json")).unwrap();
        for c in fixture["cases"].as_array().unwrap() {
            let place=c["input"].as_str().unwrap();
            let known=!c["stations"].as_array().unwrap().is_empty();
            assert_eq!(known_weather_place(place),known,"{place}");
            if known { assert_eq!(weather_place_words(&format!("{place}明天天气")),place); }
        }
    }
    #[test]
    fn routing_weather_compound_clause_preserves_place_and_day() {
        let c = config();
        for (text, place, day) in [
            ("帮我查一下深圳今天的天气告诉我要不要带伞", "深圳", 0),
            ("深圳今天的天气，告诉我要不要带伞", "深圳", 0),
            ("深圳明天的天气，再说一下需不需要带伞", "深圳", 1),
            ("深圳今天的天气告诉我", "深圳", 0),
            ("告诉我深圳今天的天气", "深圳", 0),
            ("深圳明天要不要带伞", "深圳", 1),
            ("冷水江今天的天气，告诉我会不会下雨", "冷水江", 0),
            ("会同县后天的天气告诉我", "会同县", 2),
        ] {
            let d = RoutingSession::default().route(text, 0, Some(&c), "weather-fix");
            assert_eq!(d.action, "search", "{text}");
            assert_eq!(d.place_weather, Some(PlaceWeatherRequest { place: place.into(), day_offset: day, metric: "forecast".into() }), "{text}");
            assert!(d.query.as_deref().is_some_and(|q| q.contains("天气") || q.contains("带伞")), "original intent retained");
            assert!(d.auto_weather.is_none());
        }
        let mut legacy = c.clone(); legacy.baidu_weather_enabled = false;
        let d = RoutingSession::default().route("深圳明天的天气告诉我要不要带伞", 0, Some(&legacy), "legacy");
        assert_eq!(d.weather.unwrap().city_id, 892);
    }
    #[test]
    fn routing_weather_conflicting_days_and_multiple_places_do_not_choose_one() {
        let c = config();
        for text in ["深圳今天明天的天气", "深圳明天后天天气", "现在深圳明天多少度"] {
            let d = RoutingSession::default().route(text, 0, Some(&c), "weather-fix");
            assert!(d.place_weather.is_none() && d.weather.is_none() && d.auto_weather.is_none(), "{text}");
        }
        let mut s = RoutingSession::default();
        let d = s.route("北京和上海明天天气告诉我", 0, Some(&c), "weather-fix");
        assert_eq!(d.action, "clarify_city");
        assert!(d.query.is_none() && d.place_weather.is_none());
        let next = s.route("深圳", 1, Some(&c), "weather-fix");
        assert_eq!(next.place_weather, Some(PlaceWeatherRequest { place: "深圳".into(), day_offset: 1, metric: "forecast".into() }));
        assert!(!next.query.unwrap().contains("北京"));
    }
    #[test]
    fn routing_weather_suffix_does_not_strip_other_requests_or_negation() {
        let c = config();
        for text in ["不要查深圳天气", "他说查深圳天气告诉我", "天气预报是什么意思", "空调多少度", "体温多少度", "为什么会下雨"] {
            assert_eq!(RoutingSession::default().route(text, 0, Some(&c), "weather-fix").action, "chat", "{text}");
        }
        for text in ["深圳今天的天气告诉我北京要不要带伞", "深圳今天天气告诉我北京冷不冷", "深圳明天的天气告诉我后天要不要带伞", "深圳天气告诉我为什么会下雨", "深圳天气告诉我别的故事", "深圳下周天气告诉我"] {
            let d = RoutingSession::default().route(text, 0, Some(&c), "weather-fix");
            assert!(d.place_weather.is_none() && d.weather.is_none() && d.auto_weather.is_none(), "{text}");
        }
    }
}

#[cfg(test)]
mod p1_weather_hotfix_tests {
    use super::*;
    fn route(text: &str) -> Decision {
        let mut config=RoutingConfig::default();
        config.weather_enabled=true;config.baidu_weather_enabled=true;config.auto_location_enabled=true;
        RoutingSession::default().route(text,0,Some(&config),"p1-weather-hotfix")
    }
    #[test]
    fn p1_weather_spoken_requests_extract_only_the_place() {
        for (text,place) in [
            ("请你告诉我今天北京经开区的天气","北京经开区"),
            ("小可请你提供一下北京的天气预报","北京"),
            ("就查哈尔滨的天气吧","哈尔滨"),
            ("你只说说北京的天气吧快点","北京"),
            ("呃北京天气你找不着","北京"),
            ("请查查冷水江今天的天气","冷水江"),
            ("请查会同县天气","会同县"),
            ("查北京今天的天气","北京"),
            ("啊北京天气","北京"),
            ("啊哈尔滨天气","哈尔滨"),
            ("北京市朝阳区后天天气预报","北京市朝阳区"),
        ] {
            let d=route(text);assert_eq!(d.action,"search","{text}");
            assert_eq!(d.place_weather.as_ref().map(|p|p.place.as_str()),Some(place),"{text}");
            assert!(d.auto_weather.is_none(),"{text}");
        }
    }
    #[test]
    fn p1_weather_forecast_without_city_uses_location() {
        for text in [
            "天气预报",
            "今天天气预报",
            "请你告诉我明天的天气预报",
            "这里今天会不会下雨",
            "嗯今天天气",
            "嗯明天天气怎么样",
            "外面天气怎么样",
            "外边今天多少度",
            "窗外会不会下雨",
            "室外空气质量怎么样",
            "那个今天天气",
        ] {
            let d=route(text);assert_eq!(d.action,"search","{text}");
            assert!(d.auto_weather.is_some(),"{text}");assert!(d.place_weather.is_none(),"{text}");
        }
        for (text, place) in [
            ("嗯北京今天天气", "北京"),
            ("那个上海明天天气", "上海"),
            ("那曲明天天气", "那曲"),
        ] {
            let d=route(text);assert_eq!(d.action,"search","{text}");
            assert_eq!(d.place_weather.as_ref().map(|p|p.place.as_str()),Some(place),"{text}");
            assert!(d.auto_weather.is_none(),"{text}");
        }
        assert_eq!(route("天天气预报").action,"clarify_city");
    }
    #[test]
    fn p1_weather_never_replaces_unknown_or_multiple_places_with_local_weather() {
        assert_eq!(route("北京和上海天气").action, "clarify_city");
        for (text,place) in [("东京天气预报","东京"),("查北京大学天气","北京大学"),("天预报天气","天预报")] {
            let d=route(text);assert!(d.auto_weather.is_none(),"{text}");
            assert_eq!(d.place_weather.as_ref().map(|p|p.place.as_str()),Some(place),"{text}");
        }
        for text in ["不要查北京天气","他说查北京天气","天气预报是什么意思","我今天心情像阴天"] {
            let d=route(text);assert_eq!(d.action,"chat","{text}");assert!(d.auto_weather.is_none());
        }
        assert_eq!(route("取消搜索").action,"cancel");
        assert_eq!(route("改查哈尔滨天气").action,"replace");
    }
    #[test]
    fn v540_oral_prefixes_merged_clauses_and_tricky_catalog_places_never_corrupt() {
        for (text, place) in [
            ("看一下北京的天气吧", "北京"),
            ("帮我看一下西安明天的天气", "西安"),
            ("看看上海现在多少度", "上海"),
            ("看下深圳天气", "深圳"),
            ("查下杭州今天的天气", "杭州"),
            ("帮我查下北京天气", "北京"),
            ("帮我查下花园天气", "下花园"),
            ("看下花园天气", "下花园"),
            ("看下陆天气", "下陆"),
            ("看一下新会天气", "新会"),
            ("看一下四会天气", "四会"),
            ("看一下禹会天气", "禹会"),
            ("看一下友好天气", "友好"),
            ("问一下大同后天天气", "大同"),
            ("想知道中山今天的天气", "中山"),
            ("你是谁 看一下北京的天气吧", "北京"),
            ("小可，帮我看一下西安明天天气", "西安"),
            ("嗯，问一下上海现在多少度", "上海"),
            ("新会下雨吗", "新会"),
            ("四会下雨吗", "四会"),
            ("禹会下雨吗", "禹会"),
            ("看一下周口天气", "周口"),
            ("查下周宁天气", "周宁"),
            ("看下周至明天天气", "周至"),
            ("比如县明天天气", "比如县"),
        ] {
            let d = route(text);
            assert_eq!(d.action, "search", "{text}");
            assert_eq!(d.place_weather.as_ref().map(|p| p.place.as_str()), Some(place), "{text}");
            assert!(d.auto_weather.is_none(), "{text}");
        }
        // Oral "看一下天气", "帮我查下天气", "帮我查下雨吗", "搜下天气" without place must use auto_weather, never place="看"/"下"/"搜下"
        for no_place in ["看一下天气", "看看今天天气", "问一下明天天气", "看下外面多少度", "帮我查下天气", "帮我查下明天天气", "帮我查下雨吗", "搜下天气"] {
            let d = route(no_place);
            assert_eq!(d.action, "search", "{no_place}");
            assert!(d.auto_weather.is_some(), "{no_place}");
            assert!(d.place_weather.is_none(), "{no_place}");
        }
        assert_eq!(route("帮我查下雨吗").query.as_deref(), Some("下雨吗"));
        // Unsupported timeframe "下周" in "帮我查下周北京天气" must NOT strip '下' into fake place "周北京"
        let d_next_week = route("帮我查下周北京天气");
        assert!(d_next_week.place_weather.is_none() && d_next_week.auto_weather.is_none());
        // Leading time/place clauses must NEVER be discarded as benign chat
        let d_weekend = route("周末 看一下北京天气");
        assert!(d_weekend.place_weather.is_none() && d_weekend.auto_weather.is_none());
        let d_loc = route("我在上海 看看天气");
        assert!(d_loc.auto_weather.is_none(), "must not silently drop '我在上海' and fall back to IP");
        // Bare province multi-turn closed loop across natural, "帮我查下", and "搜下" prefixes!
        let mut config = RoutingConfig::default();
        config.weather_enabled = true;
        config.baidu_weather_enabled = true;
        for ask in ["查一下海南明天的天气", "帮我查下海南明天天气", "搜下海南明天天气", "请帮我查下广东省后天天气"] {
            let mut sp = RoutingSession::default();
            let c1 = sp.route(ask, 100, Some(&config), "v540");
            assert_eq!(c1.action, "clarify_city", "{ask}");
            let (city, expected_place) = if ask.contains("广东") { ("深圳", "广东深圳") } else { ("海口", "海南海口") };
            let expected_day = if ask.contains("后天") { 2 } else { 1 };
            let c2 = sp.route(city, 1500, Some(&config), "v540");
            assert_eq!(c2.action, "search", "{ask}");
            assert_eq!(c2.place_weather, Some(PlaceWeatherRequest { place: expected_place.into(), day_offset: expected_day, metric: "forecast".into() }), "{ask}");
        }
        // Follow-up city starting with modal-like character ('额') must not lose its first character
        let mut s = RoutingSession::default();
        assert_eq!(s.route("明天天气", 0, Some(&config), "v540").action, "clarify_city");
        let f = s.route("额济纳", 500, Some(&config), "v540");
        assert_eq!(f.place_weather.as_ref().map(|p| p.place.as_str()), Some("额济纳"));
        // Ordinary non-weather chat with 看/问 must remain chat
        for chat in ["看你表演", "问你一个问题", "看看我的新书包", "如果北京天气好就出去玩", "不要看一下北京天气"] {
            assert_eq!(route(chat).action, "chat", "{chat}");
        }
    }
}

#[cfg(test)]
mod style_ark_tests {
    use super::*;
    #[test]
    fn style_ark_resource_usage_never_starts_web_search() {
        for config in [None, Some(RoutingConfig::default())] {
            for text in ["帮我查方舟里的星尘有什么用", "搜索补勤卡怎么用", "家族币有什么作用"] {
                let d = RoutingSession::default().route(text, 0, config.as_ref(), "test");
                assert_eq!(d.action, "chat", "{text}");
                assert!(d.query.is_none());
            }
            for text in ["不要查了，聊聊星尘有什么用", "不用查了 我们聊星尘有什么用", "换查星尘有什么用", "改为查询星尘有什么用"] {
                let expected = RoutingSession::default().legacy_decision(text,0,config.as_ref()).action;
                assert_eq!(RoutingSession::default().route(text,0,config.as_ref(),"test").action,expected,"{text}");
            }
            assert_eq!(RoutingSession::default().route("帮我查天文学里星尘有什么作用",0,config.as_ref(),"test").action,"search");
            assert_eq!(RoutingSession::default().route("帮我查火星为什么是红色的",0,config.as_ref(),"test").action,"search");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn r17_result_resume_survives_reconnect_config_and_pending_clarification(){
        let mut c=RoutingConfig::default();
        c.rules=vec![Rule{id:"broad-chat".into(),enabled:true,priority:1000,action:"chat".into(),mode:"contains_any".into(),triggers:vec!["继续".into()],exclude:vec![]}];
        let mut r=RoutingSession::default();
        assert_eq!(r.route("明天天气",0,Some(&RoutingConfig::default()),"old").action,"clarify_city");
        r.clear(); // A new room must not need old in-memory routing state.
        let d=r.route("从继续刚才的搜索结果",1000,Some(&c),"new");
        assert_eq!(d.action,"resume");assert_eq!(d.rule_id,"builtin-control");
        assert_eq!(d.intent(),Some(Intent::Resume));assert!(d.query.is_none());
        assert_eq!(r.route("请把刚才查的结果继续播报",1100,None,"fallback").action,"resume");
        for t in ["请不要继续刚才的搜索结果","他说继续刚才的搜索结果","继续刚才的小猫故事","奶茶中国","加微信叫什么"] {
            assert_eq!(r.route(t,1200,Some(&c),"new").action,"chat","{t}");
        }
        assert_eq!(r.route("北京",1300,Some(&c),"new").action,"chat");
    }
    #[test] fn r10_expanded_weather_preserves_places_and_control_without_stealing_chat(){
        let mut value=serde_json::to_value(RoutingConfig::default()).unwrap();value["baidu_weather_enabled"]=serde_json::json!(true);value["weather_enabled"]=serde_json::json!(true);
        let config:Result<RoutingConfig,_>=serde_json::from_value(value);
        assert!(config.is_ok(),"new source switch must be accepted by the actual routing engine");let config=config.unwrap();
        for (text,place,day) in [("成都明天天气","成都",1),("北京市朝阳区后天天气","北京市朝阳区",2),("辽宁朝阳今天天气","辽宁朝阳",0),("泉州现在多少度","泉州",0)] {
            let d=RoutingSession::default().route(text,0,Some(&config),"r10");let j=serde_json::to_value(d).unwrap();
            assert_eq!(j["action"],"search","{text}");assert_eq!(j["place_weather"]["place"],place,"{text}");assert_eq!(j["place_weather"]["day_offset"],day);
        }
        let mut s=RoutingSession::default();assert_eq!(s.route("明天天气",0,Some(&config),"r10").action,"clarify_city");
        assert_eq!(serde_json::to_value(s.route("成都",1000,Some(&config),"r10")).unwrap()["place_weather"]["place"],"成都");
        for t in ["天气为什么变化","烤箱温度怎么调","我今天画了一只猫","我今天看了新闻"]{assert_eq!(RoutingSession::default().route(t,0,Some(&config),"r10").action,"chat","{t}");}
        assert_eq!(RoutingSession::default().route("改查成都明天天气",0,Some(&config),"r10").action,"replace");
        assert!(serde_json::to_value(RoutingSession::default().route("成都明天天气",0,Some(&RoutingConfig::default()),"old")).unwrap()["place_weather"].is_null());
        let mut disabled=config.clone();disabled.weather_enabled=false;
        assert!(serde_json::to_value(RoutingSession::default().route("成都明天天气",0,Some(&disabled),"off")).unwrap()["place_weather"].is_null());
    }
    #[test] fn r8_implicit_city_uses_background_device_location_and_explicit_city_wins(){
        let mut value=serde_json::to_value(RoutingConfig::default()).unwrap();value["auto_location_enabled"]=serde_json::json!(true);value["weather_enabled"]=serde_json::json!(true);
        let c:RoutingConfig=serde_json::from_value(value).expect("R8 auto location configuration");
        for (text,day) in [("今天天气怎么样",0),("明天会下雨吗",1),("这里后天天气怎么样",2)] {
            let d=RoutingSession::default().route(text,0,Some(&c),"r8");assert_eq!(d.action,"search","{text}");assert!(d.weather.is_none());
            assert_eq!(serde_json::to_value(d).unwrap()["auto_weather"]["day_offset"],day);
        }
        let explicit=RoutingSession::default().route("改查上海明天天气",0,Some(&c),"r8");assert_eq!(explicit.action,"replace");assert_eq!(explicit.weather.as_ref().unwrap().city_id,39);assert!(serde_json::to_value(explicit).unwrap()["auto_weather"].is_null());
        for text in ["天气为什么会变化","不要查天气","我今天心情像阴天"] {assert_eq!(RoutingSession::default().route(text,0,Some(&c),"r8").action,"chat");}
        assert_eq!(RoutingSession::default().route("取消搜索",0,Some(&c),"r8").action,"cancel");
    }
    fn route(t:&str)->Decision{RoutingSession::default().route(t,0,Some(&RoutingConfig::default()),"v1")}
    #[test] fn r7_natural_weather_must_create_task_without_explicit_search_verb(){
        for text in ["今天北京的天气","北京明天会下雨吗","小可，上海现在多少度","杭州的空气质量"] {
            let d=route(text);assert_eq!(d.action,"search","{text}");assert!(d.weather.is_some(),"{text}");
        }
        assert_eq!(route("北京明天会下雨吗").weather.unwrap().day_offset,1);
    }
    #[test] fn clarification_preserves_day_but_does_not_capture_chat_or_expired_reply(){
        let c=RoutingConfig::default();let mut r=RoutingSession::default();
        assert_eq!(r.route("明天天气",0,Some(&c),"v1").action,"clarify_city");
        assert_eq!(r.route("北京",1000,Some(&c),"v1").weather.unwrap().day_offset,1);
        for next in ["我画了一只猫","不用查了","天气为什么会变化"] {
            r.route("天气",2000,Some(&c),"v1");assert!(r.route(next,2100,Some(&c),"v1").weather.is_none());
            assert_eq!(r.route("北京",2200,Some(&c),"v1").action,"chat");
        }
        r.route("天气",3000,Some(&c),"v1");assert_eq!(r.route("北京",13001,Some(&c),"v1").action,"chat");
        r.route("天气",15000,Some(&c),"v1");assert_eq!(r.route("北京",15001,Some(&c),"v2").action,"chat");
    }
    #[test] fn hard_controls_and_negatives_survive_editable_rules(){
        for t in ["我今天心情像阴天","天气为什么会变化","不要查北京天气","他说查北京天气","如果北京下雨怎么办","查询功能怎么实现","我今天看了最新新闻","帮我查一下天气，不要真的查"] {assert_eq!(route(t).action,"chat","{t}");}
        for(t,a)in[("取消搜索","cancel"),("继续刚才的搜索结果","resume"),("改查上海天气","replace"),("帮我查火星为什么是红色的","search")] {assert_eq!(route(t).action,a,"{t}");}
        assert!(route("帮我查天气为什么变化").weather.is_none());
    }
    #[test] fn unsupported_places_dates_and_metrics_never_borrow_supported_city_weather(){
        for t in ["北京海淀天气","北京大学天气","北京和上海天气","成都明天天气","北京昨天的天气","北京下周天气","北京明天的空气质量","北京晚上天气","北京2026年10月23日天气"] {let d=route(t);assert_eq!(d.action,"search","{t}");assert!(d.weather.is_none(),"{t}");}
    }
    #[test] fn config_is_bounded_and_new_rule_really_changes_decision(){
        let mut c=RoutingConfig::default();c.validate().unwrap();
        assert_eq!(route("打听一下故宫开放时间").action,"chat");
        c.rules.push(Rule{id:"custom".into(),enabled:true,priority:200,action:"search".into(),mode:"prefix".into(),triggers:vec!["打听一下".into()],exclude:vec![]});
        let d=RoutingSession::default().route("打听一下故宫开放时间",0,Some(&c),"v2");assert_eq!(d.query.unwrap(),"故宫开放时间");
        c.rules[0].mode="regex".into();assert!(c.validate().is_err());
        c=RoutingConfig::default();c.rules[0].triggers=vec![" ".into()];assert!(c.validate().is_err());
    }
    #[test] fn no_config_keeps_old_contract_and_does_not_enable_natural_route(){
        let mut r=RoutingSession::default();assert_eq!(r.route("北京天气",0,None,"").action,"chat");assert_eq!(r.route("帮我查北京天气",1,None,"").action,"search");
    }
    #[test] fn province_clarification_scopes_ambiguous_city_and_no_auto_loc_strips_verb(){
        let mut c = RoutingConfig::default();
        c.weather_enabled = true;
        c.baidu_weather_enabled = true;
        c.auto_location_enabled = false;
        let mut s = RoutingSession::default();
        assert_eq!(s.route("搜下海南明天天气", 0, Some(&c), "v1").action, "clarify_city");
        let d_changjiang = s.route("昌江", 1000, Some(&c), "v1");
        assert_eq!(d_changjiang.action, "search");
        assert_eq!(d_changjiang.place_weather.as_ref().unwrap().place, "海南昌江");
        assert_eq!(d_changjiang.place_weather.as_ref().unwrap().day_offset, 1);

        for (idx, reply) in ["昌江县", "海南昌江县", "海南省昌江县"].into_iter().enumerate() {
            let t0 = 1200 + (idx as u64) * 200;
            assert_eq!(s.route("海南明天天气", t0, Some(&c), "v1").action, "clarify_city", "{reply}");
            let d_cj = s.route(reply, t0 + 100, Some(&c), "v1");
            assert_eq!(d_cj.action, "search", "{reply}");
            assert_eq!(d_cj.place_weather.as_ref().unwrap().place, "海南昌江", "{reply}");
        }

        for (q, expected) in [
            ("帮我查下月湖区天气", "月湖区"),
            ("帮我查下周宁天气", "周宁"),
            ("帮我查下周口天气", "周口"),
            ("帮我查下个旧天气", "个旧"),
            ("帮我查下雨花台天气", "雨花台"),
            ("帮我查下花园天气", "下花园"),
        ] {
            let d = RoutingSession::default().route(q, 0, Some(&c), "v1");
            assert_eq!(d.action, "search", "{q}");
            assert_eq!(d.place_weather.as_ref().map(|p| p.place.as_str()), Some(expected), "{q}");
        }

        assert_eq!(s.route("搜下天气", 2000, Some(&c), "v1").action, "clarify_city");
        let d_bj = s.route("北京", 2500, Some(&c), "v1");
        assert_eq!(d_bj.action, "search");
        assert_eq!(d_bj.place_weather.as_ref().unwrap().place, "北京");

        assert_eq!(s.route("搜下明天空气质量", 3000, Some(&c), "v1").action, "clarify_city");
        let d_tmr_aqi = s.route("北京", 3500, Some(&c), "v1");
        assert_eq!(d_tmr_aqi.action, "search");
        assert_eq!(d_tmr_aqi.query.as_deref(), Some("北京明天空气质量"));
        assert!(d_tmr_aqi.place_weather.is_none(), "tomorrow AQI must stay general search, never silently query today's AQI");

        for q in ["帮我查下礼拜北京天气", "帮我查下星期北京天气", "搜下下周北京天气", "帮我查下月北京天气", "帮我查下个月北京天气", "帮我查下半夜北京天气"] {
            let d = RoutingSession::default().route(q, 0, Some(&c), "v1");
            assert_eq!(d.action, "search", "{q}");
            assert!(d.place_weather.is_none(), "{q} must fall back to general search, not fake place");
        }
    }
}
