# 小可个人大脑 · 飞牛 2

运行分工见[个人语音助手产品架构](../../docs/个人语音助手产品架构.md)。

## Worker 接入

飞牛 2 的 Docker 容器通过 `personal-voice-private` 访问 `http://personal-brain:8080/v1/chat/completions`。该网络是独立的 Docker internal bridge。脑容器单独连接一个出网网络，用于访问个人 CPA 和公开资料源。Compose 仅通过容器网络提供入口。Worker 同时接入自己的出网网络以连北京。

NAS 配置文件在 `/vol1/1000/docker/personal-voice-runtime/private/brain.env`，权限 `0600`。在 worker 的 Compose 中作为最后一个 `env_file` 加载，清掉 Compose `environment` 里任何会覆盖下表的旧值。大脑使用的上游配置保存在单独的 `service.env`。

| 变量 | 约定 |
| --- | --- |
| `LLM_BASE_URL` | `http://personal-brain:8080/v1` |
| `LLM_MODEL` | `personal-brain` |
| `LLM_API_KEY` | 个人 worker 专用 Bearer，用现有文件加载 |
| `LLM_URL_QUERY` | 空 |
| `LLM_FALLBACK_ENABLED` | `0` |
| `P003_SEARCH_ENABLED` | `0`，个人大脑处理查找意图 |
| `VOLC_PREFLIGHT_ENABLED` | `0`，只发送已提交的语音轮次 |
| `ORDERED_SPEC_ON_FINAL_ENABLED` | `0`，已提交后再触发有副作用的查询或记忆 |

`stream:true` 返回 SSE，`stream:false` 返回普通 Chat Completion。每轮传可信 worker 的 `?room=`，也接受 `X-Personal-Session`。房间只分隔对话和任务，同一服务固定绑定一个主人。私人版的天气、新闻和通用联网查询均不设每日次数上限。OpenAI 请求的 `user` 字段和系统消息不参与主人绑定。主动中断时由 worker 关闭本轮 HTTP 流；同一房间的新请求会取消旧请求。无房间请求可生成普通答复，房间预热直接应答。使用 `store:false` 可跳过对话落库、长期记忆和人格使用。

查找、天气、时间回执以顶层 `tool` 返回。流式响应在 `[DONE]` 前的终止块发送元数据，`choices[0]` 为 `{ "index": 0, "delta": {}, "finish_reason": "stop" }`。

```json
{
  "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }],
  "tool": "search",
  "sources": [{ "title": "What’s new in Python 3.14", "url": "https://docs.python.org/3/whatsnew/3.14.html", "date": null }]
}
```

`tool` 的可能值为 `search`、`weather`、`clock`、`search_cancel`。`sources` 是顶层数组，每项包含 `title`、`url`、`date`，日期可能为 `null`。查询无来源时返回空数组，普通聊天、时钟和取消回执省略该字段。同房间接续可重用上一次结果及其来源。非流式 JSON 响应使用相同顶层字段。朗读取 `choices[0].delta.content`；当前 Rust worker 的普通聊天流只转发正文，手机展示来源需在 worker 读取终止块并转发元数据。音频播放回执归 worker。

## 实现与依赖

构建从 P003 服务端源码挑选时钟、百度及墨迹天气、央视检索、搜索执行与任务账本、记忆抽取和提示词组装、关系、特质、风格及成长账本。个人入口用严格 Bearer 校验并固定主人。数据写入专用 `brain-data/`，其中包含个人画像、对话和搜索三个 SQLite 文件。普通聊天先完成对话写入，再异步串行抽取本房间的记忆，原始证据可通过消息 ID 回看。私人语音明确要求记住、纠正或忘掉具体事实时，同一事务更新长期记录和对应来源。询问个人事实时，按主人原话逐项核对，缺少依据就说不记得。纠正或忘记前的通话内容不再用于提取旧事实；原始通话日志按原有留存策略保留。

同一通电话里，主人听完故事说「这种讲法我喜欢」，私人版把原回答和反馈的消息 ID 写入成长账本。同一对消息只强化一次。另开一通报喜、同房里只说心情好，都会作为普通聊天。明确认可一段解释的讲法也可以留下样例，故事倾向只用于有故事依据的回答。

说「只这一次，简短点」会作用于同一通电话的下一条普通回答。也可以把要求和问题放在同一句。说「以后都简短点」会保存长期风格，挂断后重开仍生效。可即时切换简短、健谈、幽默或默认风格，每天的切换次数不限。临时对话不会更改长期档案。

普通公开问答和后台查询用 DeepSeek Search 取候选网页和正文，按回答实际采用的证据生成来源卡。发一个公开网址并提问，或紧接结果说「读一下第一条来源」，会用 DeepSeek Fetch 读取该页正文。后台任务播完后也可追读来源。没找到依据时会直接说明。当前手机通话继续用央视、证券行情和天气专用来源处理能直接回答的问题。

查技术问题时，可以说「Search 接口一次最多返回多少条？优先查 DeepSeek 官方文档」。小可会先检索 API 文档站，并核对返回链接的域名。「只查 DeepSeek 官方文档」会把回答依据限定在该站；「优先查」在没有可用官方正文或摘要时可采用其他公开来源。要限定站点，可输入「帮我查一下 Python 3.13.0 的发布日期 site:www.python.org」。用 `-site:域名` 排除站点，用 `OR` 组合多个站点。结果出来后说「读一下第二条来源」可追读对应网页。对于结果条数和上下限，小可会保留原文中的参数行供模型核对，口播和字幕可以直接使用参数名、数值和单位。

两个网页接口共用私人后台当前选中的 DeepSeek 档案，也支持用独立的 `BRAIN_DEEPSEEK_SEARCH_KEY` 指定搜索凭据。锁定模型后，官方工具失败会返回无来源结果。只有未锁模型且没有 DeepSeek 搜索凭据的部署，才会按 `BRAIN_CPA_WEB_SEARCH` 设置尝试个人 CPA。临时通话跳过查询落库，通话禁网和后台关闭联网对搜索、读网页及后台查询一起生效。[DeepSeek 网页搜索与抓取](https://api-docs.deepseek.com/zh-cn/guides/search/)

语音问「你先看看北京的天气怎么样」会取句中的完整站名查询；单问天气会追问城市，下一句「北京呢」沿用本轮要查的日期和指标。同名站点需要补充省市。普通国内新闻直接朗读央视的带日期标题，默认最多两条，说「来一条」时只读一条。问「今天股市有什么新闻」默认介绍 A 股，依次尝试证券时报、东方财富网，从符合日期的原报道读一句并返回原文链接。指定市场、公司或历史日期时保留原问题，交给通用查询。

个人进程仅加载构建清单中的复用模块和专用配置。该入口、数据库和模型配置与 P003 生产签票、存量数据库及方舟服务隔离。

## 私有供应商文件

容器读取 `PERSONAL_PROVIDERS_FILE=/run/personal-providers/providers.json`。飞牛把 `/vol1/1000/docker/personal-voice-runtime/private/providers/` 整目录以只读方式挂到 `/run/personal-providers`，换文件时先写临时文件再在同一目录内改名。文件缺失、三个 `active` 都是 `null`，或文件通不过契约时，聊天、非流式答复和记忆抽取继续使用 `service.env` 里的个人 CPA。识别保持飞牛中文 ASR，合成保持飞牛五音色。校验失败时 `/health` 的 `providers.state` 为 `invalid`，进程不使用文件里的密钥。

`active.llm` 只能指向 `driver=deepseek` 的档案。同一文件可以放多档模型，每档使用自己的 `DEEPSEEK_MODEL`。选定后，流式聊天、普通聊天、搜索规划里的 `chat/completions`，以及记忆抽取，都把该模型原样发给 `https://api.deepseek.com/v1/chat/completions`。深度模型档案不会因此去掉 `tools`。档案密钥仅用于固定的 DeepSeek 官方聊天、网页搜索和网页抓取端点。

`APP_ID`、访问令牌和 API key 放在 `secrets`。资源 ID、模型名、音色名、可选的官方 ASR 地址，以及 `VOLC_ASR_END_WINDOW_MS`、`VOLC_ASR_ENABLE_DDC` 放在 `config`。这些键都使用大写环境变量名。`/health` 只返回修订号、档案 ID、驱动和 DeepSeek 模型名。本服务不拨打 ASR 或 TTS，也不把语音密钥转发到其他地址。

## 私人管理后台

后台从私人 Docker 网络访问 `/internal/console`。大脑和后台各自只读挂载同一份管理凭据，宿主文件默认是运行目录下的 `private/brain-console.key`，按需用 `BRAIN_CONSOLE_KEY_HOST_PATH` 指定。首次部署生成 32 字节安全随机数，以 64 位小写十六进制保存，并允许两个容器的运行用户读取。大脑启动时从 `BRAIN_CONSOLE_KEY_FILE` 读取，文件缺失或格式无效会拒绝管理请求。Worker 继续使用独立通话凭据。

记忆页可核对来源、添加事实、纠正和逐条忘记。缺少证据的旧条目标明待核验。成长页保留原始事件，支持移除明确认可的讲法样例，或撤销仍是当前值的最近一次故事倾向变化。长期风格、时间、天气和联网搜索开关直接进入后续通话。查询任务保留现有账本，另有七天内最多一千条工具回执，只记工具、处理状态、来源数和耗时。在独立数据库用 `node verify-owner-console.mjs <打包后的server.mjs>` 验收，不需要任何线上凭据。

## 重建和验收

在本目录用 `BRAIN_BUILD=<版本> ./build.sh`，构建从 P003 的锁文件安装临时依赖、做 TypeScript 检查，并打包到固定摘要的 Node 24 基础镜像。将同标签镜像加载到飞牛 2，再在运行目录执行 `BRAIN_BUILD=<版本> docker compose -f compose.brain.yaml up -d --no-build --wait`。重建保留 `brain-data/` 和私密配置，选回已验证标签时要明示所用版本。备份 SQLite 时使用在线备份或停该服务后保存数据库及其 WAL。

`verify.mjs` 默认从私网同伴容器测试鉴权、时钟、实时央视查询、来源和同房接续。设置 `BRAIN_VERIFY_WEATHER=1` 时同时检查真实天气及缺城市追问。设置 `BRAIN_VERIFY_CPA_SEARCH=1` 时验证 Python 官方文档查询、SSE 终止块、同房接续、隐私拒绝与同房取消。使用另起的同镜像实例、临时独立数据库、独立测试主人和 `BRAIN_VERIFY_DATA=/data` 才执行写入型验收，另配 `BRAIN_VERIFY_PROMPT=1` 时服务器仅记录关系、特质及风格段是否实际注入。写入型验收涵盖新房间回忆、来源消息 ID、纠正和遗忘的实际结果，以及跨房间的风格，正常运行卷没有测试人物或预填记忆。公开来源与模型暂时不可用时，验收直接报错。

## 飞牛 2 发布记录 · 2026-11-25

### 当前版本 `personal-brain:20261125.9`

- 飞牛 2 容器 `personal-brain-brain-1` 为 `healthy`。飞牛回读镜像 ID 为 `sha256:83d184ad40789b2844e7f26f33beb34052ad5430aab06e97ae2a7ed81677440e`，标签 `personal-brain:20261125.9`。运行中的 `/app/server.mjs` SHA256 为 `616ed5e0a2274a0ebe37b0f3d77d6e37d4f01feb1d974695108e5cab4ed70c32`，`/app/verify.mjs` 为 `5aa359000f8341b41399812018e1f4d934ab3cb99986c496b1dd841247f7c119`，与本地构建上下文一致。
- 供应商目录只读挂载。现有 `providers.json` 未改，`active` 三个选择都是 `null`。`/health` 回读 `providers.state=ready`、`revision=1`，聊天模型仍是个人 CPA `gpt-6.1-sol`，识别与合成回退仍是飞牛中文 ASR 和五音色。容器内写探测返回 `EROFS`。伦敦时间工具返回 200。
- 回滚到本改动之前：在 `/vol1/1000/docker/personal-voice-runtime` 执行 `BRAIN_BUILD=20261125.7 docker compose -f compose.brain.yaml up -d --no-build --no-deps --wait brain`。`.7` 不读取供应商文件。若要同时去掉挂载，先把 `compose.brain.yaml.bak-20261125.7` 覆盖回 `compose.brain.yaml`，再执行同一条命令。

### 上一版 `personal-brain:20261125.7`

- 飞牛 2 正式容器 `personal-brain-brain-1` 回读为 `healthy`，镜像 ID 为 `sha256:f9327b3ca9cf168281c2ee3bfe7bd34f155a092e7e9fef3db913243c13d09edf`。逐文件 SHA256 为 `d4f5e67c727e5350f12be21a6df3f961b28de88c165d1e2a82989fb882f923c1`（`/app/server.mjs`）和 `5aa359000f8341b41399812018e1f4d934ab3cb99986c496b1dd841247f7c119`（`/app/verify.mjs`），与本地构建一致。变更源码保留在本工作树。
- 个人 CPA 实测返回已完成的 `web_search_call` 与 `url_citation`。从 worker 私网测试得到 Python 3.14.0 的首次发布日期为 2025 年 10 月 7 日，已回读[官方发布公告](https://www.python.org/downloads/release/python-3140/)。鉴权、时钟、央视、实际天气、终止块引用、同房接续、私有查询拦截与同房取消通过。隔离库确认取消任务无结果，拒绝的私有查询未入任务表。
- `.6` 首次正式测试给出正确日期但引用文档目录，已回滚。`.7` 要求引用结论所在正文，并通过隔离和正式实例验收。可回滚至 `personal-brain:20261125.5`。

### 上一版 `personal-brain:20261125.5`

- 运行容器为 `personal-brain-brain-1`，标签 `personal-brain:20261125.5`。NAS 回读镜像为 `sha256:bb24d1a091273ef9c0d08858edbc959add5b29c5177817656c4255f0769e364d`，入口产物 `server.mjs` 的 SHA256 为 `e5e7e4e5b07ed1cdac509d785f39269371672225ddc2ce1e82cbe2c5fa2c6bc7`。
- NAS 实测经私网同伴容器加载 `brain.env` 完成普通 SSE。鉴权、时钟、真实天气及跨房间隔离验收通过。真实新闻带日期和原文链接，取消中的任务不会串到下一轮。独立测试复现摘要模型失败时仍可收到经过校验的原文标题与链接。
- 测试实例用新数据库，经真实模型完成两次不同房间的偏好及称呼写回和召回。验收核对源消息 ID、成长账本和下一房间已注入的关系、特质及风格。线上卷只建一名主人，初装核验记忆、成长、对话数均为零。
- 收工时私网中有个人大脑与个人后台。当前验收到大脑 API 与 Docker 网络，手机音频和引用显示由 worker 联调验收。

## 个人语音的衔接短语

个人 Worker 发起的流式房间请求会等首个可朗读的完整句子。普通聊天等到 350 毫秒仍无首句时，小可先说一句「让我想一想。」之类的短语。同一通话连续聊天，普通衔接语间隔至少 20 秒，其他设备的房间独立计时。搜索任务实际排队或执行后使用 250 毫秒的等待时间，可以说「我来查一下。」。个人 Worker 按当前音色缓存这几句衔接语，命中时直接播放，快回复在定时前到达时取消定时器不插播。正文先就绪就直接播，查时间等短答也是直接播。搜索语句轮换，同一轮最多一次。它与正文走同一房间、同一 TTS、同一打断通道。长期对话记录及记忆提取接收回答正文。文字端和后台试问维持原响应。

个人后台四种风格的概率目前属于原预录短语库。本段的延时衔接策略由个人大脑执行。维护验收用新语音房提问一条普通问题、一条需要在线查来源的问题及一次查询中插话，再核对手机收到的首句字幕、对应非零音量、正文和取消结果。

个人语音的短查询会先识别常见自然问法。一般聊天也可申请检索本轮明确说出的公开主题。请求一条当下国内新闻时会优先核对央视正文，超过 2.5 秒转普通检索。指定日期、来源、专题或条数时保留原意。

## 个人通话的查询与时延

聊「介绍一下雨后散步的感受」和写雨声的小诗走普通对话。问「北京明天散步要不要带伞」会核对北京的预报；询问天气却没提地点时，会先问城市。

明确说「简短点」时，私人语音直接播一到两个完整句子。说「用一句话」时本轮只播一句。短答省略独立衔接语，文字回执、字幕和语音共用同一份正文。只这一次的要求沿用本通话的一次性风格规则；长期简短可被本轮明确的详细要求覆盖。天气等工具仍返回来源。

问「今天天气怎么样」会追问城市。同一个语音房间紧接着说「就看看北京的呗」，大脑会沿用前一句的日期与指标。不同房间隔离，换话题后清除，最长保留 90 秒。预报优先查百度天气，主源失败或 750 毫秒仍未完成时，同时尝试中国天气网的同站点预报，采用先通过地点、日期和内容校验的一份结果。实况与空气质量各用原来的对应来源。

「今天股票市场怎么样」会先确认市场。「那 A 股呢」直接读腾讯行情中的上证指数、深证成指、创业板指，按行情自己的日期和时间播报，保留三条出处。普通公开问题继续使用带引用的网页检索。能力询问、换话题和缺少主题的重试在本地回答。

个人语音对话默认使用所选 DeepSeek 模型的快速模式。明确要求深度思考、深入分析或详细推导时保留模型默认推理。衡量首声时须注明是否包含衔接语。搜索正文另看任务产生有效来源的时间、客户端正文字幕时间和实际播放。

## 私人家庭中控

Brain 使用 HomeHub 自己的语音范围凭据。在私人部署配置中使用 `HOMEHUB_VOICE_TOKEN` 或可读的 `HOMEHUB_VOICE_TOKEN_FILE`，通过 `BRAIN_HOMEHUB_DEVICES` 指定 JSON 数组，也可用 `BRAIN_HOMEHUB_DEVICES_FILE` 指向只读配置文件。每项填写 HomeHub 的 `id`、`name`、`area`、`aliases` 字符串数组和布尔 `write`。默认列表为空。基址默认 `http://home-hub:8095`，可通过 `HOMEHUB_BASE_URL` 配置。密钥和真实设备清单保存在私人运行环境。

“书房灯开着吗”要求本次实时读取；“关灯”有多个授权目标时先问房间。写回执核对设备 ID、目标值、观测值以及 HomeHub 的云端回读或操作前已满足证明。白盒工具回执中的 `operation.verified` 记录状态是否核实，`transaction` 仅在有写入事务回执时提供。

## 私人短口令和消息草稿

在已授权设备和已有清单上，可说“绑定口令出门了，关闭书房灯、关闭走廊灯、读待办清单”。需要依赖时说“成功后才关闭书房灯”。“重试出门了”复核未确认设备的现状，“解绑口令出门了”解除绑定。每次运行的回执带步骤序号、依赖和执行状态。

“拟一句我会晚到十分钟”先创建草稿。“发给小陈”只选择收件人，同名时须用完整标签选择。“改成二十分钟”产生新版，按小可读回的版本说“确认发送第 N 版”。“查发送回执”用已保存的消息编号查询原消息。回执未知时，明确说“用原编号重试发送第 N 版”，仅在首次尝试后的 55 分钟内沿用原 UUID。[飞书消息去重约定](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)

私人发送可单独启用。配置 `BRAIN_PERSONAL_MESSAGE_APP_ID`、只读凭据文件 `BRAIN_PERSONAL_MESSAGE_SECRET_FILE` 和私人收件人清单 `BRAIN_PERSONAL_MESSAGE_CONTACTS_FILE`。清单为 JSON 数组，每项的 `id` 是该私人应用下的用户 Open ID，`name` 是称呼，`label` 是消歧用的名字。密钥和真实联系人文件只挂载进私人 Brain。未配置时可以拟稿。

## 单轮截图

截图识别默认关闭。主人同意把主动选择、预览并发送的单张截图交给指定云商识别后，管理员可在私人 Brain 的 `service.env` 选择服务。

- `BRAIN_PERSONAL_VISION_PROVIDER=private-deepseek` 把本轮截图和问题直接发给 DeepSeek 官方接口。沿用私人后台已选的 DeepSeek 档案及其密钥；其模型须与已有 `BRAIN_STRICT_LLM_MODEL` 一致且为支持图片的 `deepseek-v4-flash` 或 `deepseek-flash`。旧请求名由官方 Flash 模型承接。档案、锁或能力不匹配时，识图关闭。[DeepSeek 图像理解](https://api-docs.deepseek.com/zh-cn/guides/vision/)
- `BRAIN_PERSONAL_VISION_PROVIDER=dashscope` 使用阿里云百炼，模型由 `BRAIN_PERSONAL_VISION_MODEL` 指定，密钥从 `BRAIN_PERSONAL_VISION_KEY_FILE` 挂载。旧部署已显式配置模型和密钥时，可以继续省略供应商选项。`BRAIN_PERSONAL_VISION_PROVIDER=off` 可关闭两种服务。[百炼图像理解](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions)

本通禁止外部查询、这轮要求本地处理或附件无效时，Brain 不向云商发送图片。取消会中止尚未完成的请求；已经传给云商的字节无法撤回。Worker 按本轮返回结果，不把截图或识图回答加入后续聊天历史。

DeepSeek 还须逐图确认。用户在支持确认的页面点发送后，私人 Worker 核对设备连接、请求和图片，将实际请求编号写入 `x-personal-request-id` 和正文 `requestId`，图片编号写入 `image.id`，随附点击对应的 `imageApproval: {requestId, imageId}`。Brain 逐项比对；旧页面、旧 Worker 或错配的图片均不会发往 DeepSeek。V1.0.23 的迟到选图会落入这一拒绝路径。手动配置的 DashScope 继续兼容旧协议。

Brain 的去重仅保留近期房间的请求编号，退房即清。请求已经到达时，取消会截断处理；一份有效确认若首次晚到，随机编号本身不能显示点击的先后，撤销及串包拦截由看得到相应设备事件的页面和 Worker 执行。生产默认关闭，开放前需核验整条发送链。

## 附近地点

说“用开放街图查北京西站附近的咖啡店”，私人 Brain 按公开地标查国内地点。来源卡可点开地图原记录。距离按直线估算，营业按返回的常规营业时间和北京时间推算，遇到节假日等复杂规则或缺资料时回报未知。

同一通话中，问“用开放街图查附近还开门的咖啡店”，下一句可以只答“就从北京西站出发”。先问“北京西站附近的咖啡馆”时，也可以在小可询问后只答“就用开放街图”。小可最多保留这项查询 90 秒，换话题、换房间或明确拒绝地图即结束这项待确认的查询。

公共 Nominatim 仅用于主动发起的单次地标搜索，查询共用限频队列，间隔至少 1.1 秒，公开地标结果在内存缓存 15 分钟。仅接受公共地标，手机坐标不会发给公共端点。公开地图数据归属 © OpenStreetMap contributors。[Nominatim 使用政策](https://operations.osmfoundation.org/policies/nominatim/) · [搜索接口](https://nominatim.org/release-docs/latest/api/Search/)

地名服务无法连接时，小可会询问是否改用 Photon（komoot 提供的开放街图查询服务）。在同一通话紧接着答“可以”，即可沿用刚才的地标和店铺类型。也可说“用备用地图查北京西站附近的咖啡店”，听到服务名后确认。Photon 只接收公共地标名，以及该地标在公开地图上的坐标；返回资料缺少营业时间时，小可会明确说无法确认。[Photon 接口文档](https://github.com/komoot/photon/blob/master/docs/api-v1.md)

主人选定自己管理的 Nominatim 实例后可设置 `BRAIN_PLACES_PROVIDER=nominatim`、`BRAIN_PLACES_NOMINATIM` 为该实例的 HTTPS 根地址、`BRAIN_PLACES_ALLOW_LOCATION=1`。接通后点“仅这次用大致位置查询”才会申请系统的大致定位权限。定位未获准时仍可口述公共地标。坐标经独立请求处理，跳过记忆和对话存储；手机断线后丢弃本次位置。
