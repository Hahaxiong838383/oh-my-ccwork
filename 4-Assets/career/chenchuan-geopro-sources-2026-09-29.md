# GeoPro申请研究来源与事实边界

用途：本人准备材料时核对依据，不作为申请邮件附件。所有研究限公开资料；原帖薪酬不是已经获批的报价。

## 履历真源

`chenchuan-resume-reference-2026-09-27.md`：古点点单/经营后台两地商业运营；公司经营决策与飞书管理AI内部使用；消费AI硬件6个月量产交付。没有商业Shopify SaaS运营、P&L、SQL熟练度、ASO或付费增长实绩证据。

## 招聘原文已核字段

[WWR原帖](https://weworkremotely.com/remote-jobs/geopro-labs-inc-head-of-operations-shopify-app-portfolio)：15–25h/week、65–85USD/hour、any timezone；3–5分钟Loom讲前90天，假设已有一周入职了解；10/11截止。09/29已用本人浏览器回读全文。


---

# Geo:Pro / Easy Lockdown — application research

Retrieved: 2026-09-29 (Asia/Shanghai). Public web only, via HTTP GET. No app installation, store registration, trial, or customer account access. Current store listings and pricing were readable. Help articles describe the documented workflow; the application UI was not exercised, and older documentation may lag the product. The WWR JD requirements noted below are supplied by the coordinating agent; my independent GET was blocked with HTTP 403.

## 1. Geo:Pro activation has a documented theme step after installation

**Public fact:** Geo:Pro supports location/IP redirects, Shopify Markets/language routing, three presentation modes (instant, popup, banner), and country/IP blocking. The install help article says: choose the store theme → open Theme settings → enable the app → Save → refresh status. It explicitly says activation is required separately for each theme. The article shows an update string `07/02/2024`.

Sources:
- https://apps.shopify.com/easylocation
- https://help.geoproapp.com/en/article/how-to-install-geopro-1590987/

**JD fact (coordinating agent):** improve onboarding/activation for Geo:Pro and Easy Lockdown.

**Hypothesis to verify:** Some installs may not reach enabled-on-current-theme or first working redirect. The public documentation proves the extra step exists in the documented workflow, NOT that merchants commonly abandon there.

**90-day-plan use:** first establish a funnel of install → active on current theme → first rule configured → successful intended storefront outcome, segmented by merchant use case. Validate missing events and support history before prioritizing an activation checklist. Check theme-switch handling. An active setting is not itself proof the redirect worked.

## 2. Geo:Pro testing needs location AND session state

**Public fact:** official testing instructions call for changing apparent country and opening a fresh incognito window; they warn that an existing session/cache can affect testing. The Markets document describes routing to sections with country-specific language/currency; countries can be assigned to markets and other countries sent to a specified fallback market. Geo testing article update string: `07/02/2024`; Markets: `20/03/2026`.

Sources:
- https://help.geoproapp.com/en/article/how-to-test-your-settings-1difjxn/
- https://help.geoproapp.com/en/article/how-markets-work-u03dij/

**Hypothesis to verify:** merchants may struggle to distinguish configuration errors from session/location effects. No prevalence or support-ticket volume is known.

**90-day-plan use:** a small acceptance matrix with in-target/out-of-target countries, first/repeat visit, each redirect presentation used, and intended Market/language outcome. Use an approved test store and test setup only after joining. This gives the QA team a reproducible verification path and can inform in-product test guidance if support evidence justifies it.

## 3. Geo:Pro is already priced by unique visitors; Easy Lockdown is publicly flat-price today

**Public fact:** Geo:Pro official pricing says the store is charged at the end of each 30 days based on unique visitors during that period. Tiers: up to 100 free; 500 $4.99; 1,000 $7.99; 2,500 $9.99; 5,000 $14.99; 10,000 $19.99; 25,000 $29.99; 50,000 $49.99; unlimited $99.99. Shopify listing only displays the first three and links to the complete table.

**Public fact:** Easy Lockdown listing title is currently **Easy Wholesale Lock for B2B**. Pricing: development stores free (including paid features), Premium **$9/month**, **14-day free trial**. The generic Shopify footer text about recurring/usage-based charges is NOT evidence that this app currently charges by usage.

Sources:
- https://geoproapp.com/pricing
- https://apps.shopify.com/easylocation
- https://apps.shopify.com/easylockdown

**JD fact (coordinating agent):** a usage-based pricing change is planned for Easy Lockdown.

**Hypothesis to verify:** Geo:Pro may provide internal billing/merchant-communication lessons, but its meter is not automatically the right value measure for Easy Lockdown.

**90-day-plan use:** reconstruct existing Easy Lockdown revenue, retention, usage distribution, and support load by merchant cohort; compare candidate meters against customer value and predictability; simulate actual customer bills before recommending tiers. Define meter counting/deduplication, threshold messaging, grandfathering/migration options, and rollout/rollback checks with the team. Do not name a new price or claim revenue uplift before this work.

## 4. Easy Lockdown has distinct access models; activation should include allow AND deny checks

**Public fact:** official wizard documentation describes: tutorial → Create First Lock → name/schedule → select access audience → select content → choose denied-visit behavior → enable → save. Audience options include logged-in customers, selected customers, country-based visitors, and a password/access link. Customer selection rules include order count, money spent, tags, and combinations. Crucially, the rule named **Located in** under selected-customer filters uses the customer's **shipping address**, while location-based visitor options are a separate concept. Document update string: `10/29/2025`.

Source:
- https://help.easylockdownapp.com/en-us/article/how-to-lock-your-store-content-ytijd2/

**Hypothesis to verify:** templates organized by merchant goal (e.g., tagged wholesale customer access vs hide all public prices) might help first-time setup. We have not confirmed whether such templates already exist in the current UI or whether rule complexity causes abandonment.

**90-day-plan use:** interview/support-code by actual goal, then validate whether a template/checklist is needed. Proposed activation definition: first intended lock saved/enabled AND tested with an allowed customer and a denied visitor; verify correct content access and denied behavior. Avoid defining activation as merely creating a rule or installing the app.

## 5. A concrete review suggests complex access use cases; it does not establish a population trend

**Public review sample:** an Easy Lockdown review dated July 15, 2026 describes a setup with nine locks: signed-in access, separate company-specific pages, and oversight access; the merchant praises patient support configuring the setup. Developer response dated July 16 confirms working through these access levels. The main listing also showed a July 6, 2026 review praising responsive support and features, and an August 3, 2026 short positive review. This is a small, page-selected sample, not random research.

**Public review sample:** Geo:Pro main listing showed a merchant review dated August 20, 2026 saying they use it on both their websites; another August 28 simply says it works great. These support possible multi-site use but do not quantify demand or identify a defect.

Sources:
- https://apps.shopify.com/easylockdown
- https://apps.shopify.com/easylocation

**Hypothesis to verify:** complexity may make support-assisted configuration a meaningful cost/value segment; multi-store users may need cross-store clarity. Neither is established by these comments.

**90-day-plan use:** inspect anonymized support tickets, help usage, time to resolve, plan, lock/rule complexity, retention, and revenue together. Prioritize a setup template or support macro only when recurrent evidence appears. Do not state that support is poor; the observed samples praise it.

## Suggested concise Loom wording

“I would start by separating installation from successful activation. Geo:Pro’s public guide includes a theme activation step, and Easy Lockdown requires an access rule to be configured and enabled. I would verify those flows with your team, check where merchants actually stop, and define activation around the intended storefront result. For Easy Lockdown’s planned usage-based pricing, I would model existing customer bills and retention risk before proposing tiers. Geo:Pro’s existing visitor-based pricing is useful context, but I would not assume that the same meter fits a different product.”

## Boundaries for the parent application pack

- Say “from your public documentation” and “I would verify,” not “I tested your app” or “your users are dropping here.”
- Current pricing is a public snapshot on September 29, 2026; planned change is JD evidence, not shipped state.
- Do not claim Shopify operating experience, revenue uplift, activation uplift, or access to analytics.
- No precise uplift targets or sample sizes are justified by public evidence alone.
- No review author identities or full review texts are needed in the applicant-facing materials.

---

# TrackiPal / Shopify 运营研究：GeoPro 申请准备

核查日期：2026-09-29（Asia/Shanghai）。来源均为公开官网 / Shopify 官方文档；未登录后台、安装应用、注册账号或联系任何人。以下区分「公开页面可确认」与「拟议的入职动作」。公开描述不是实测，不能证明目前可靠性、营收或客户投诉水平。

## 可用于申请的 5 组事实

### 1. 产品核心是把 Shopify 订单追踪信息同步到 PayPal

- 来源：[Shopify App Store：TrackiPal](https://apps.shopify.com/trackipal)，[TrackiPal 官网](https://trackipal.com/)。网页未标注内容更新时间；本次访问日期为 2026-09-29。
- 短摘：“Automatic PayPal tracking sync app to track PayPal orders”。官网进一步列出：“Sends carrier name and tracking number”。
- 可确认：公开定位是同步追踪信息；官网描述新订单自动同步、旧订单批量同步和状态看板。商店当前展示 Built for Shopify 标识、4.7 分 / 108 条评分；这些都是本次页面快照，不是未来稳定值。
- 计划建议（待入职验证）：先走通「安装 → 连接 PayPal → 第一笔符合条件的订单同步成功」旅程，和团队一起定义什么是符合条件的订单、成功与延迟。从真实日志建立基线后，才决定是否优先优化连接、首次价值实现或异常恢复。
- 不得写成：当前存在同步失败 / 重试缺陷；使用产品保证 PayPal 更快放款；已经验证其 PayPal Partner 资格。官网“10X faster”与资金保障收益为营销陈述，本次不采为实效证据。

### 2. 正式价格页按每 30 天处理的 PayPal 订单量分档，存在可验证的公开文案不一致

- 来源：[官方价格页](https://www.trackipal.com/pricing)，[Shopify listing](https://apps.shopify.com/trackipal)，[官方 FAQ](https://www.trackipal.com/trackipal-faq)。均 2026-09-29 访问，未标注更新时间。
- 价格页短摘：“Pay only for what you use.”；“Prices are per 30 day billing period.”
- 当前公开价阶：0–10 单 $4.99；11–20 单 $9.99；21–50 单 $19.99；51–100 单 $39.99；101–200 单 $69.99；201–500 单 $99.99；501–1,000 单 $129.99；Unlimited $149.99。页面写 7 天免费试用。
- 商店页另显示开发及合作伙伴店铺可免费使用。不要将其写成普通生产店铺永久免费。
- 明确的内容差异：FAQ 仍使用 “Basic, Premium or Advanced plans” 的称呼；现价格页则为订单量阶梯。只能确认命名/描述不同，不能据此推断真实账单错误、退款率或转化损失。
- 计划建议：入职后核对 Shopify 实际计费实现、商店展示、价格页和 FAQ 是否一致；如确为旧文案，再统一。之后才基于试用 → 付费、不同用量段留存与支持工单研究定价，而不是入职即改价。

### 3. FAQ 已描述缺追踪号的用户自助处理，也提供客服入口

- 来源：[官方 FAQ](https://www.trackipal.com/trackipal-faq)，2026-09-29 访问，无内容更新时间。
- 短摘：“MISSING TRACKING NUMBER”；“UPDATE TRACKING INFO”。FAQ 对缺追踪号的处理是回店铺履约，或在应用内手动补追踪号；对找不到承运商的情况，要求邮件联系 support@trackipal.com，也描述 Routing Policy 承运商映射功能。
- FAQ 写已履约订单同步最多两小时；首次导入默认覆盖过去 60 天、可能最多六小时。这是文档所述时限，未实测，不等于可对客户承诺的当前 SLA。首页同时强调 real time / instant，可作为入职后核对文案与实际行为的主题。
- 官方价格页 / 商店页标示 “24x7 customer support”。这只说明公开服务承诺，不证明每班人手、响应时长或申请者需本人 24 小时在线。
- 计划建议：用客服工单确认真实高频问题，再挑一个高量/高影响场景改善自助说明、状态提示或处理流程；观测重复联系率和解决时长。不能提前断言缺追踪号就是目前最大痛点。
- 链接注意：FAQ 集合页能完整读取正文；此次两个 `/faqs/...` 详情页面只返回短标题正文，因此引用应使用完整 FAQ 集合页。

### 4. Built for Shopify 是持续维护的资格，非一次性获证

- 来源：[Shopify 官方：About Built for Shopify](https://shopify.dev/docs/apps/launch/built-for-shopify)，2026-09-29 访问，文档未给明确更新时间。
- 短摘：“Apps are reviewed annually”；“will have 60 days to rectify any failures that arise.”
- 官方明确：存在年度复审；发现不符合标准会邮件通知，并有 60 天整改。BFS 影响 App Store 标识、筛选与排名等分发权益；并不保证首页曝光。TrackiPal 当前商店页显示此标识。
- 计划建议：先从 Partner Dashboard 检查每个应用当前资格、告警及到期事项，明确负责人与核查节奏。对已获资格的应用写“维护资格”，不要一概写“申请 BFS”。只凭公开页面不能判断其他两款应用状态。

### 5. API 生命周期应纳入运营日历，当前有可核对的 2026 年 10 月时间点

- 来源：[Shopify 官方：API versioning](https://shopify.dev/docs/api/usage/versioning)，2026-09-29 访问；页面时间线显示 September 29, 2026。
- 短摘：“Each stable version is supported for a minimum of 12 months”；“We recommend updating to the latest stable version each quarter”。
- 官方当日表格：最新稳定版 2026-07；2026-10 为 release candidate，10 月 1 日发布；2025-10 的 accessible-until 是 **2026-10-16 15:00 UTC**。不要把“10 月 1 日发布新版本”误写为“10 月 1 日旧版立刻停止可访问”。
- 官方警示：在升级截止期后仍使用不支持的资源，可能导致 App Store 下架与安装受阻。官方支持自动 fall-forward 的描述不能替代迁移测试。
- 计划建议：前三十天与工程确认三款应用实际调用版本、webhook 版本、deprecated-call 告警和责任人，将必要迁移与验证放进季度发布计划。**未见应用内部数据，不能断言 GeoPro 任何应用正在使用过期版本或面临下架。**

## 可直接用于 90 天演讲的简短英文（建议，不冒充已验证成果）

“For TrackiPal, I would start with the merchant's first successful tracking sync, then use support tickets and product data to see where help is actually needed. I noticed that the public pricing page uses order-volume tiers while the FAQ still refers to older plan names. I would confirm the actual billing behavior before updating that content. Across the portfolio, I would keep Built for Shopify requirements and API deadlines in the same operating calendar as product releases.”

避免先许诺固定的转化提升、故障下降百分比或 PayPal 放款收益。上述 first successful sync、success rate、retries、support metrics 均为计划中待共同定义和测量的指标；没有任何当前性能基线。
