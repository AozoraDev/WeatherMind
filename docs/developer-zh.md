# WeatherMind 模块开发文档

按模块查阅文件职责和关键函数。
需要了解跨模块的完整流程时，参阅 `quickstart-zh.md`。

> 文档同步规则见 `AGENTS.md`。实现细节以源码和测试为准。

---

## 0. 总览

```
app/[locale]/          页面（zh 默认无前缀 / en 走 /en）
app/api/               Next.js 路由入口，负责导出各接口的 HTTP 方法
api/ai-agent/          聊天、预报的接口实现与共用工具
components/             组件（dashboard/auth/notlogin/ui-preset/ui）
hooks/                  React hooks（流式预报 / 模型配置 / 元素高度）
i18n/                   next-intl 路由与消息
lib/weather/            天气源适配、采集与城市查询
lib/transport/          天气源与模型请求共用的 HTTP 封装及 SSE 解析
lib/agent-core/         通用 AI/ReAct 基建（chat 调用 + ReAct 循环 + 多 agent 编排 + SSRF，两个 Agent 共用）
lib/forecast-agent/     确定性集成引擎 + AI 解读（ReAct 流式）
lib/ai-agent/           AI 助手对话（主 Agent 提示词/工具 + 会话库操作 + 聊天 SSE）
lib/schemas/            Zod 信任边界 schema（前后端共用）
lib/model-config.ts     AI 模型配置（localStorage 按邮箱隔离）
supabase/               Supabase 客户端（会话/受信写/代理刷新）与认证动作
supabase/migrations/    数据库迁移（0001~0014）
scripts/weather-cron.ts GitHub Actions 每日采集入口
proxy.ts                根中间件（intl 协商 + 会话刷新 + 路由守卫）
```

---

### `lib/transport/` — 共享 HTTP 与 SSE 传输

#### `http.ts` — 唯一网络封装
天气数据源、服务端模型调用和浏览器模型列表查询共用这一层。
- `fetchJson(url, init?, timeoutMs?, onHttpError?)` — 请求并解析 JSON，使用 `cache: "no-store"`，支持可选超时。请求或 JSON 解析失败返回 `network`。非 2xx 响应先交给可选的诊断回调，再返回 `http`。
- `fetchStream(url, init?, timeoutMs?)` — 返回响应供调用方流式读取。使用 `redirect: "manual"` 禁止跟随重定向，响应体缺失时返回 `network`。
- 信号合并：外部 `init.signal`（客户端断线）与 `timeoutMs` 用 `AbortSignal.any` 合并，任一触发即取消；仅其一/都缺省时直接透传/省略（`fetchJson` 同规则）

#### `sse.ts` — SSE 帧解析纯函数
- `splitSseEvents(buffer)` — 按 `\n\n` 切完整事件块（容错 `\r\n`），返回 `{blocks, rest}`
- `extractDataPayload(block)` 把同一事件的 `data:` 行用换行符拼成一条消息，由调用方统一解析 JSON。
- `isDonePayload(payload)` — 判 `[DONE]` 哨兵

---

## 1. `lib/weather/` — 天气采集管道

采集管道将 Open-Meteo、OpenWeatherMap 和 WeatherAPI.com 的数据归一化后写入数据库。`runWeatherPipeline` 负责采集，`runWeatherBackfill` 回填每日历史快照。

### `pipeline.ts` — 采集管道主流程

常规采集和历史回填共用启用城市查询、城与数据源的并发调度、失败统计和 `weather_runs` 记录。

- `runWeatherPipeline(trigger)` — 并发采集启用城市的各数据源，写入快照，清理 7 天前的快照，并记录 `weather_runs`。单个组合失败时，将错误记录到 `RunSummary`，其他组合继续采集。
- `runWeatherBackfill(days)` — 历史回填：只写 `weather_daily`（temperature 取高低温均值）、按城市时区窗口过滤、不做窗口清理
- `runWeatherJob` 运行两条流程。`writeCell` 写入实时天气，缺少当天预报时用实时数据生成当日快照。两条流程都通过 `writeDailyRow` 写入每日快照。
- 类型：`RunSummary`、`RunStatus`（success/partial/failed）、`CellError`

### `providers/request.ts` — 上游请求诊断

OpenWeather 和 WeatherAPI 共用 `fetchProviderJson`，每个请求最多等待 15 秒。失败时记录数据源、城市、接口路径、回填日期和错误分类。HTTP 错误还记录状态码及响应中可识别的数字错误码。日志只保留这些字段，适配器仍返回 `AdapterErrorCode`。

### `daily.ts` — 城市时区日期工具（纯函数）
- `toLocalDateKey(iso, timeZone)` — UTC ISO → 指定时区本地 `YYYY-MM-DD`（`Intl.formatToParts` 实现，跨环境稳定）
- `aggregateDailyForecast(timeZone, forecast)` — 预报 slot 按城市本地日分桶聚合（高/低/降水，condition 取最高温 slot）
- `todayAggregate(timeZone, fetchedAt, forecast, current)` — 当日快照聚合，预报缺当天 slot 时用实时数据兜底
- `daysAgoLocalDateKey(timeZone, days, now?)` / `recentWindow(timeZone, days, now?)` — 距今 N 天本地日期键 / 回填窗口

### `mapping.ts` — 条件码 → 归一粗分类（纯函数）
- `mapWmoCode(code)` — Open-Meteo/WMO 码 → `clear/partlyCloudy/cloudy/fog/rain/snow/storm/other`
- `mapOwmCode(code)` — OpenWeatherMap 码（按 id 前缀分区）
- `mapWeatherApiCode(code)` — WeatherAPI.com 码（枚举表粗分）
- `kphToMps(kph)` — WeatherAPI 风速 km/h → m/s

### `view-types.ts` — 展示层 DB 行类型
仅类型，无运行逻辑。定义 `CityRow`/`CurrentRow`/`DailyRow`/`RunRow`/`TruthRow`（snake_case，对应迁移表结构），`ForecastRow` re-export 自 `schemas/forecast-agent.ts`（单一来源防漂移）。

### `city-queries.ts` — 预报与历史页共用的城市查询
- `listActiveCities(session)` — 使用页面的 Supabase 会话读取启用城市，按英文名升序排列。无数据时返回空列表。

### `resolve-city.ts` — 城市参数解析（服务端）
- `resolveCityParam(cities, rawCity, pathname)` — 解析 `?city=` 为唯一城市：name_en 不区分大小写匹配，回退东京再退第一个；缺失/无效时 `redirect` 补齐规范 URL

### `pagination.ts` — Supabase 分页取数（服务端）
- `fetchPage<T>(query, page, pageSize)` — 对已配置 `select("*", { count: "exact" })` 与 `order` 的查询追加 `range`，返回该页 `rows` 与 `total`/`totalPages`（类型 `PageMeta`/`PageResult<T>`）；count 缺失用行数兜底
- 只依赖 `range` 的结构化类型：项目无生成 DB 类型（untyped client），避免写死 Postgrest 泛型
- 城市/日志页用它做服务端 URL 分页（页长固定每页 20 条）；历史页数据量小不走这里

### `actions.ts` — 手动触发 Server Actions（"use server"）
- `refreshWeatherAction()` — 管理员手动刷新，跑全量管道返回摘要
- `backfillWeatherAction(days=7)` — 管理员手动回填，days 钳制 1~30
- 均先 `getUser` + `isAdminEmail` 白名单，失败返回受限错误码不抛错

### `city-actions.ts` — 城市增删 Server Actions（"use server"）
- `createCityAction(values)` — schema 先验 → 管理员门禁 → service 客户端写入；唯一冲突映射 `duplicate`
- `deleteCityAction(values)` — 硬删，FK cascade 清该城天气；删 0 行映射 `notFound`
- 内部 `requireAdmin()` — 会话 + 白名单门禁

### `admin.ts` — 管理员白名单
- 常量 `ADMIN_EMAIL`；`isAdminEmail(email)` — 小写去空格比较

### `errors.ts` — 受限错误码
- 类型 `WeatherErrorCode` / `CityErrorCode`；类 `WeatherError` / `CityError`（携带 `code` 供客户端取 i18n 文案）

### `providers/index.ts` — 适配器契约与注册表
- 类型 `ProviderAdapter`（`source`/`fetchCurrentAndForecast`/`fetchDailyHistory`）、`AdapterErrorCode`、`HistoryDay`
- 常量 `providers` = [openMeteo, openWeather, weatherApi]；新增源实现契约并注册即可

### `providers/open-meteo.ts` — Open-Meteo 适配器
免 key、单次调用 current+hourly。内部：`toUtcIso`（naive 本地时间按偏移转 UTC，不依赖运行环境时区）、`mapCurrentPoint`/`mapForecastItems`（缺必需字段跳过/置 null）、`buildParams`；`fetchDailyHistory` 用 `past_days` 拉回历史逐小时再按日聚合。

### `providers/openweather.ts` — OpenWeatherMap 适配器
实时 `/weather` + 预报 `/forecast` 并行请求（units=metric）；历史回填用 One Call 3.0 `day_summary` 逐天查（该端点无天气状况，condition* 置 null）。

### `providers/weatherapi.ts` — WeatherAPI.com 适配器
实时 `/current` + 预报 `/forecast(days=3)` 并行请求；风速 km/h 转 m/s；历史用 `history.json` 逐天查，day 取请求传入的本地日期键（不信任源 naive 日期）。

---

## 2. `lib/agent-core/` — 通用 AI/ReAct 基建（两个 Agent 共用）

两个 Agent 共用这里的 OpenAI 兼容模型调用、ReAct 循环和服务端请求防护。

### `chat.ts` — OpenAI 兼容 chat 共享原语
- `assertPublicBaseUrl(baseUrl)` — SSRF 前置（字面量白名单 + DNS 复核），返回错误码或 null
- `buildChatRequestBody(params, stream)` — wire 请求体（`temperature:0`、可选 tools、stream 标志）
- `toWireMessage`/`toWireTool` — 内部消息/工具 → OpenAI wire 形态
- `parseChatMessage(msg)` — wire 响应扁平化为 `{content, toolCalls}`
- 类型：`ChatMessage`（system/user/assistant/tool）、`ChatTool`、`ProviderErrorCode`

### `chat-stream.ts` — 流式 chat 调用
- `chatCompletionStream(params, opts?)` — 检查模型端点，根据 Content-Type 解析 SSE 或单帧 JSON，产出 `delta`、`tool` 和 `done` 事件。将 `opts.signal` 传给请求，以支持取消。
- 内部 `readSseChatStream` — 逐块读上游流、tool_calls 按 index 累计（**id/name 首现赋值、arguments 跨帧追加**——部分兼容端点每帧重复完整 id/name，按追加会拼出重复）、usage 从任意帧取；坏帧静默跳过；reader 提前 cancel 关流

### `react.ts` — ReAct 共享内核
- `safeParseJson(s)` — JSON.parse 严格封装
- `mergeUsage(a, b)` — 跨步 usage 累计
- `executeToolCalls(tools, toolCalls)` — 异步执行工具调用并构造 tool 消息（`ReactTool.execute` 可返回 Promise，主 Agent 的 generate_forecast 委托子 Agent 是耗时操作）；坏调用不中止（错误观察喂回模型自纠错）；参数为空串/字面 null 按空对象 `{}` 调用（无参 delegate 工具兜底）
- 类型：`ReactTool`/`ReactAction`/`ReactTrace`/`ReactLoopResult`

### `react-stream.ts` — 流式 ReAct 循环
- `runReActLoopStream(params)` — 循环至多 `maxSteps`（默认 4）：每步调 chat 流、delta 即时透传、工具步发 `thought`+`rollback`（思考文字回滚出正文）+`tool`（间隔展示），步序 `onTrace` 回调写实时轨迹；最终步无工具调用 → `result`（含 content/usage/trace）。步数耗尽/空响应归 `react-loop`，断流归 `network`。参数 `signal?` 透传给每次上游调用、每轮开头已中止直接归 `network`（断线省 token）；工具步历史 assistant 消息 `content` 回传思考文字（模型续思路用，空串仍落 null 兼容部分 provider）

### `orchestrator.ts` — 通用主管+专家编排层（领域无关）
- `runSupervisedStream({model, ctx, supervisor, specialists, onTrace?, signal?})` — AsyncGenerator 产出 `OrchestratorStreamEvent`：主管一个 ReAct 循环，每位专家被包装成 `delegate_<agentId>` 工具注入主管工具列表，主管调 delegate 即触发专家完整执行，观察=专家最终内容；`signal` 透传给主管与专家各自的循环（断线取消在途委托）
- 类型：`SpecialistAgent`（agentId/工具/提示词构建 + maxSteps/timeoutMs）、`SupervisorConfig`（buildTools 收到 delegate 工具可再追加）、`OrchestratorStreamEvent`（`agent_start`/`agent_end`/`delta`/`thought`/`rollback`/`tool`/`result`，前五者带 agentId）、`OrchestratorResult`（ok 时 content/usage/trace，trace 每步带 `agent_id`）
- 实现要点：channel 泵解耦主管任务与生成器消费（防事件丢失/死锁）；只有主管的 delta/rollback 对外发出，专家 delta/rollback 丢弃（以 delegate 观察呈现）；usage 跨 agent `mergeUsage` 聚合；轨迹按事件发生全局时间序扁平化；断线后 `channel.end()` 收敛无悬挂

### `ssrf.ts` — SSRF 防护（纯函数）
- `isAllowedBaseUrl(url)` — 仅 https + host 不在私网/保留名单
- `isPrivateHost(host)` — IPv4/IPv6 字面量私网判定（含内嵌 IPv4 映射、6to4、ULA、link-local 等）、`.local`/`.internal` 保留 TLD
- `hostResolvesToPublic(host)` — 解析出的全部 A/AAAA 必须公网，防「公共域名解析到内网」

### `dns.ts` — DNS 解析隔离
- `resolveHostAll(host)` — 封装 `node:dns/promises.lookup`，使用 `{ all: true }`。测试可 mock `@/lib/agent-core/dns`。

---

## 3. `lib/forecast-agent/` — 确定性集成 + AI 解读

`engine/` 计算可复现的预报指标，`agent/` 定义提示词与工具，`stream/` 组织 SSE 流程，`db/` 负责持久化。模型通过 `lib/agent-core/` 的共享调用与 ReAct 循环解读指标，生成的 Markdown 经校验后才保存为成功结果。

### `stream/stream.ts` — 流式编排（唯一生成入口）
- `runForecastAgentStream(session, service, params)` — AsyncGenerator 产出 `ForecastAgentStreamEvent`：
  读既有→success/pending 直接 `duplicate`；failed 走 5 分钟冷却判定后重试；`claimPending` 认领唯一键 城×日×语言 → `predict` 集成 → `runSupervisedStream` 多 agent 编排 → `validateMarkdownDoc` 轻量校验 → `settleRow` 落库。
  事件类型：`status`（阶段）/`delta`/`thought`/`rollback`/`tool`（均带 `agentId`，delta 仅主管到达前端）/`agent_start`/`agent_end`（边界）/`duplicate`/`done`/`error`。
  生成失败时记录 `failed` 和 `failed_at`。生成中断时，`finally` 尝试删除 `pending` 行，删除失败则尝试标记为 `failed`。

### `agent/tools.ts` — ReAct 工具注册表
- `buildTools({result, locale})` — 单个只读工具：
  - `query_source(source)` — 读取数据源快照，用于核对分歧。集成后的指标已随提示词提供。
  - 参数校验 JSON-schema 与 execute 内 zod 校验器同形；工具描述跟随 locale

### `agent/specialists.ts` — 预报生成的专家团注册
- 类型 `ForecastAgentCtx`（city/日期/确定性 result/语言）——各 agent 提示词与工具组装共用
- 常量 agent id：`SUPERVISOR_AGENT_ID`/`RECONCILE_AGENT_ID`/`RISK_AGENT_ID`
- `buildReconcileSpecialist(ctx)` — 源核对专家：复用 `buildTools`（query_source），maxSteps=3
- `buildRiskSpecialist(ctx)` — 风险解读专家：无工具，maxSteps=1
- `buildSupervisorConfig(ctx)` — 统筹主管：buildTools 原样透传 delegate 工具，maxSteps=4
- `toolDescription` 随 locale（en 模式 delegate 工具文档必须英文）

### `agent/prompt.ts` — AI 提示词组装（按 agent 拆分）
- 类型 `ForecastAgentCtx` — 各 agent 共享上下文（见 specialists.ts）
- `buildSupervisorMessages(ctx)` — 主管：任务层硬性要求先调 `delegate_reconcile`/`delegate_risk` 再定稿（确定性委托）；输出契约仅 `## 推理过程` + `## 预报` 两段
- `buildReconcileMessages(ctx)` — 源核对专家：只读约束 + 分歧块强制 `query_source` 逐源核对；输出供主管引用的结论
- `buildRiskMessages(ctx)` — 风险解读专家：只解读 risk_flags、不得虚构；无工具
- `formatMetricValue(locale, result, metricId)` — 指标值唯一格式化来源（提示词指标表组装用）
- `buildContext`/`divergenceBlock` — 导出供各 agent 的 user 数据段复用
- 常量 `METRIC_ROW_IDS` — 指标表顺序单一来源

### `agent/prompt-text.ts` — 提示词本地化文案表
- 常量 `TEXTS` — zh/en 两套文案（指标表模板、条件/等级/可信度标签、风险行、分歧块模板），占位符 `{key}` 由 prompt.ts 的 fill 替换
- 类型 `LocaleText` / `MetricMeta` / `AgentRoleText`；`LocaleText.agentRoles` — supervisor/reconcile/risk 三份 system 五层文本；`supervisorUserOutput` — 主管 user 尾部两段输出契约

### `engine/ensemble.ts` — 确定性集成引擎（纯函数）
- `predict(inputs, weights)` — 主入口：加权均值（高/低/降水/风/湿度）→ poP → 条件投票 → 蒲福风级 → 预测区间 → 置信度 → 风险标记 → 完整 `PredictionResult`
- 子函数：`weightedMean`/`weightedStd`/`precipitationProbability`/`precipLevel`/`conditionVote`/`beaufort`/`predictionInterval`/`confidence`/`riskFlags`
- 常量 `FORMULA_VERSION`（随行落库）、`RAIN_THRESHOLD_MM`、`RISK_THRESHOLDS`

### `engine/weights.ts` — 源权重动态校准
- `computeWeights(supabase)` — 每日重算入口：并行取一致性分 + 真值 MAE → 三层合成
- 纯函数：`scoreConsistency`（源偏离另两源中位数的平均绝对偏差）、`computeMae`（对 weather_truth 对账算平均绝对误差）、`blendWeights`/`blendParams`（α/β/γ 按真值天数过渡）、`median`
- 常量 `PRIOR`（先验权重）、`SOURCES`；类型 `Weights`（Record + `detail` 明细）

### `engine/divergence.ts` — 源间分歧检测（纯函数）
- `detectSourceDivergences(inputs)` — 降水分歧（湿/干两组）→ 条件分歧（>1 组）→ 温差分歧（spread ≥ 3°C）；供 prompt 注入强制核对指令

### `engine/truth.ts` — 参考真值采集
- `backfillTruth(supabase)` — 逐城逐源拉近 2 天历史取「昨天」观测，三源中位数 upsert `weather_truth`；随后轮换清理超 31 天旧行
- 内部 `pruneOldTruth` — 真值表有界（按东京日截止线删除）

### `db/db.ts` — ForecastAgent 持久化原语
- `readForecast(supabase, cityId, day, locale)` — 按 城×日×语言 读既有行
- `readForecastForCity(supabase, cityId, locale)` — 只读入口，本地日按城市时区实时计算（供轮询共用）
- `claimPending(service, cityId, day, locale, email)` — insert 认领 pending；23505 冲突读回现有行，failed 转回 pending 重试
- `settleRow(service, rowId, patch)` — 写终态（success 全指标 / failed 兜底）
- `clearPredictions(service)` — 整表清空预测（每日 cron 调用）
- `buildSourceInputs(supabase, cityId, day)` — 组装当日各源输入（daily 为主 + current 补湿度/风）
- `isWithinRetryCooldown(failedAt, now)` — 失败 5 分钟冷却判定；常量 `RETRY_COOLDOWN_MS`

### `common/forecast-events.ts` — 预报 SSE 事件类型

`ForecastAgentPhase` 和 `ForecastAgentStreamEvent` 定义预报编排和前端 Hook 共用的阶段与事件。

### `common/errors.ts` — ForecastAgent 错误码
- 类型 `ForecastAgentErrorCode`：`no-model`/`retry-cooldown`/`insufficient-data`/`provider`/`parse`/`consistency`/`react-loop`/`generic`。编排与前端 hook/视图共享，避免 UI 反向依赖编排模块
- `FORECAST_ERROR_CODES`（集合）+ `isForecastErrorCode(code)` — 已知码判定（UI 取 i18n 文案前过滤非法码，防御外部 error_code 漂移）

---

## 4. `lib/schemas/` — Zod 信任边界 schema（前后端共用）

在信任边界校验不可信数据。前后端共享同一份 schema，通过 `z.infer` 推导类型。

### `weather.ts` — 天气 canonical schema
- `sourceSchema` / `conditionCategorySchema` — 数据源枚举 / 归一粗分类枚举
- `cityPointSchema` / `weatherPointSchema` / `forecastItemSchema` / `normalizedWeatherSchema` — 城市入参、单点天气、预报项、单源归一化结果；类型 `CityPoint`/`WeatherPoint`/`ForecastItem`/`NormalizedWeather`
- 约定：时间统一 UTC ISO；conditionCode/Label 保留源值，跨源只比 conditionCategory

### `forecast-agent.ts` — ForecastAgent 信任边界 schema
- 常量 `METRICS`（指标 id，AI 引用/工具校验单一来源）与 `isMetricId`
- 类型 `SourceInput`/`PredictionResult`/`RiskFlag`（内核输出，内部可信）
- `reactTraceSchema` 等 — ReAct 轨迹（卡片读 jsonb 时 safeParse 兜底）；步骤含可选 `agent_id`（多 agent 编排后标记所属 agent，旧行 null 前端回落单组时间线）
- `ForecastDbRow` — 预测行 snake_case 类型（对应 0006~0012 迁移）
- `REASONING_HEADINGS`/`FORECAST_HEADINGS`/`splitMarkdownDoc` — Markdown 两段切分
- `validateMarkdownDoc(md, result, opts?)` — 检查段落顺序、正文是否为空、最小长度，以及最高温、最低温和降水概率与集成结果的一致性。同时校验预报段的温度和百分比范围。
- 通用 AI wire schema（`chatResponseSchema`/`chatUsageSchema`）已挪至 `agent-core.ts`

### `agent-core.ts` — 通用 AI wire schema（OpenAI 兼容 chat 响应）
- `chatUsageSchema`/`ChatUsage` — usage 计费字段（prompt/completion/total），部分代理缺省故整块可选
- `chatResponseSchema` — choices[].message（content + 可选 tool_calls）+ 可选 usage；外部 AI 响应，运行时校验

### `ai.ts` — AI 模型配置 schema
- `connectionSchema` — URL 合法 + API Key 非空（测试链接用）
- `modelConfigSchema` — 连接 + 必选模型（确定保存用）
- `modelsResponseSchema` — OpenAI 兼容 `/models` 响应

### `ai-agent.ts` — AI 助手对话 schema
- `conversationMessageSchema` / `conversationMessagesSchema` — 消息对象 / 数组（role user|assistant + content + created_at + 可选 usage 复用 `chatUsageSchema` + 可选 `a2ui` 复用 `a2uiMessageSchema`，服务端生成的卡片消息串 jsonb 持久化）；类型 `ConversationMessage`
- `chatRequestBodySchema` — 聊天请求体：conversationId uuid + content 非空 + locale zh/en + model 复用 `modelConfigSchema`
- `deleteConversationSchema` — 仅接受合法 uuid；类型 `ConversationRow`（id/title/updated_at）
- DB 读回的 messages jsonb 在边界 safeParse 兜底

### `a2ui.ts` — a2ui 卡片消息 schema（聊天卡片持久化共用）
- 常量 `BASIC_CATALOG_ID` — @a2ui/react basicCatalog 的 catalogId 字符串（服务端引用不 import React）
- `a2uiComponentSchema` / `a2uiMessageSchema` — v0.9 消息信封（createSurface/updateComponents/updateDataModel/deleteSurface）与组件结构校验；类型 `A2uiComponent`/`A2uiMessage`
- `a2uiMessagesSchema` — 消息数组（DB 读回 jsonb 在边界 safeParse 兜底，配合 `conversationMessageSchema.a2ui`）
- catalog 组件 schema（MetricTile）在 `a2ui-catalog.ts`：web_core 运行时固定 zod ^3.25.76，组件 schema 必须与其同源（v3 zod，经 npm 别名 zod-v3 引入），故与消息信封（v4 zod）分文件

### `a2ui-catalog.ts` — a2ui catalog 组件 schema（客户端渲染器严格校验）
- `metricTileSchema` — MetricTile 预报指标磁贴组件 schema（zod v3 与 web_core 运行时同源；icon/chip 语义键 + label 静态文案 + value/sub 复用 web_core 导出的 `DynamicStringSchema`，`{path}` 绑定 / `{call}` 函数调用 / 字面量；`.strict()` 拒绝未知字段）；服务端模板（forecast-card.ts）发出的磁贴消息必须与其对齐；类型 `MetricTileProps`
- 用 v3 的原因：GenericBinder 靠 `_def.typeName` 识别动态字符串（v4 zod 移除）、校验失败靠 `error.errors` 取路径（v4 只有 issues）

### `auth.ts` — 认证 schema
- `loginSchema` / `registerSchema`（两段式：step1 密码+确认密码、step2 验证码）/ `verifySchema` / `forgotSchema` / `verifyResetSchema`
- 错误 message 均为 `auth.errors.*` i18n key；`zod v4 .check()` 做确认密码一致性

### `city.ts` — 城市表单 schema
- `createCitySchema` — 名称必填、经纬度字符串校验（避免空串静默成 0°）+ 范围、时区必填
- `deleteCitySchema` — 仅接受合法 uuid

### `pagination.ts` — 分页查询参数 schema（前后端共用）
- `paginationParamsSchema` — `?page=` 归一校验：字符串转数字、page≥1，缺省给默认值（页长固定每页 20 条，不随 URL 变化）
- `parsePagination(params)` — safeParse 成功返回归一结果，非法回退默认 `{ page: 1 }`
- 常量 `DEFAULT_PAGE_SIZE`（20）；`totalPages(total, pageSize)` — 至少 1 页
- 纯前后端共用（无服务端依赖），前端分页条与 `totalPages` 也用它

---

## 5. `lib/` 其他

### `model-config.ts` — AI 模型配置存储（客户端，按邮箱隔离）
- `getModelConfig(email)`/`saveModelConfig(email, config)`/`clearModelConfig(email)` — localStorage 读写，带 SSR 守卫与 JSON/schema 兜底；快照缓存供 `useSyncExternalStore`
- `configKey(email)` — 存储键（邮箱小写归一）
- `subscribeModelConfig(listener)` — 订阅集合，变更时通知
- `buildModelsUrl(baseUrl)` — 拼 `/models` 地址（去尾斜杠、防重复）
- `loadModels(baseUrl, apiKey)` — 调 OpenAI 兼容 `/models`（走 fetchJson），返回模型 id 列表
- 错误类 `ModelConfigError`

### `utils.ts` — 通用工具
- `cn(...inputs)` — clsx + tailwind-merge 合并 className
- `formatWeatherNumber(value)` — 天气数值统一展示口径：默认一位小数，微量（一位小数显示成 0.0 的非零值）降级两位小数

### `ai-agent/` — AI 助手对话模块

`agent/` 定义聊天提示词和工具，`common/` 提供路由共用的错误码、事件类型和 SSE 工具，`db/` 存放创建和删除会话的 Server Actions。

### `ai-agent/agent/prompt.ts` — 主 Agent 提示词（上下文 + 委托策略）
- `buildMainAgentSystemPrompt(locale, today)` — 系统提示词按语言输出：身份（WeatherMind 天气主 Agent）、今日参考日期（JST）、平台背景（3 源数据 + 近 7 天历史快照 + 多源确定性集成）、意图分流（一般对话 / 没问权威预报的今天天气默认走 query_sources 给 3 源 / 历史天气走 query_weather_history / 问今日预报走 query_forecast→无数据则 generate_forecast / 超出覆盖如实说明）、铁律（数值必须来自工具、语言跟随用户、**预报去重复：拿到权威预报时 a2ui 图标卡片自动展示关键指标，正文只写简洁叙述、不输出指标表格**）。工具定义由请求的 tools 字段提供，提示词只给策略流程、不复述工具描述（省 token）
- `buildMainAgentMessages(history, locale, today)` — 库内历史 → wire ChatMessage（前置 system；工具过程不落库，历史只含 user/assistant）
- 主 Agent 回复正文、标题、表头和天气描述使用本轮提问的语言，用户明确指定时按指定语言。语言无法判断时，先参考最近一次能判定的用户提问，再使用界面语言。城市名称、工具结果和以前的助手回复都视为上下文。

### `ai-agent/agent/tools.ts` — 主 Agent 工具注册表
- `buildMainAgentTools({session, service, email, model, locale, signal})` — 五个工具（参数 zod 校验与发往 API 的 JSON-schema 同形；`signal` 透传给委托的子 Agent——主 Agent 断线时子 Agent 不再继续烧 token）：
  - `query_city(keyword)` — cities 表按日/英文 ILIKE 模糊搜（`%`/`_`/`\`/`,` 转义——逗号是 PostgREST `.or()` 分隔符，不转义会把 "Tokyo, Japan" 切成多个条件报错），is_active 过滤、limit 5
  - `query_sources(cityId)` — 定位城市取时区算本地今日（`toLocalDateKey`）后读 `weather_daily` 当日各源快照（高温/低温/降水/天气状况），逐源映射带显示名 label；无数据 no-data / 查询报错 error（城市 DB 故障与「不存在」区分）
  - `query_weather_history(cityId, days?)` — 读 `weather_daily` 近 days 天（默认 7、上限 7 与平台保留窗口一致，schema 越界拒绝）各源每日快照，按城市本地日分组（天内逐源、带显示名 label）；无数据 no-data / 查询报错 error
  - `query_forecast(cityId)` — `readForecastForCity` 读今日预报：无数据 no-data / failed error+error_code / success 指标观察
  - `generate_forecast(cityId)` — **异步委托子 Agent**：消费 `runForecastAgentStream`，done/duplicate 取行 → 指标观察，error 透传子 Agent 错误码；无 email 拒绝（认领需 created_by）

### `ai-agent/common/errors.ts` — 会话动作受限错误码（客户端共享，照 weather/errors 模式）
- `ConversationActionErrorCode` — `unauthorized`/`invalidInput`/`notFound`/`generic`
- `ConversationActionError` — 客户端 mutationFn 抛出的错误类，`code` 供 i18n 取文案；Server Actions 返回结果对象不抛错，错误码映射在此集中

### `ai-agent/common/chat-events.ts` — 聊天 SSE 事件类型（纯类型）
- `ChatSseEvent` — `{type:"delta",text}` / `{type:"rollback",chars}`（工具步思考文字回滚，不属于最终回答正文）/ `{type:"a2ui",messages}`（服务端模板化的卡片消息串，done 前到达）/ `{type:"done",content,usage}`（usage 为本次请求跨步累计 token 消耗，缺省 null）/ `{type:"error",code}`（code 取 `ProviderErrorCode` 或 "generic"）；聊天路由与客户端 hook 共用

### `ai-agent/db/conversation-actions.ts` — 会话增删 Server Actions（"use server"）
- `createConversationAction()` — `getUser` 取 user.id（无 → unauthorized）→ service 客户端新建会话返回 id
- `deleteConversationAction({id})` — schema 先验（失败 invalidInput）→ `getUser` → 按 id + user_id 删除；0 行 → notFound
- 均返回结果对象不抛错；错误码 `unauthorized`/`invalidInput`/`notFound`/`generic`；消息持久化由 chat 路由负责，actions 不碰 messages

### `ai-agent/a2ui/forecast-card.ts` — 天气结果卡模板化（纯函数，服务端）
- `buildForecastCardMessages(input, locale): A2uiMessage[]` — 把主 Agent 工具观察的权威指标（`ForecastCardMetrics`，与 tools.ts 观察同形）模板化成 a2ui v0.9 三条消息（createSurface → updateComponents → updateDataModel）：根 Column（无 Card，背景由宿主绿色渐变透出）→ 标题 Text + 每行两张 `MetricTile` 的 Row（icon/chip 语义键 + label 静态文案 + value/sub 绑 `{path:"/key"}` 与 `{path:"/keyInterval"}`）；容器 children 引用的 id 必须真实存在于组件表，否则渲染回退成 [Loading row-...] 占位；固定行序（最高/最低带区间说明→降水概率/等级→状况→风力→湿度→可信度→风险），末行单张；空值跳过磁贴、风险标记逐条「类型（级别）」拼接；数值取整显示，文案复用 forecast-agent 的 `TEXTS` 本地化表（口径与预报正文一致）；缺城市名标题用「今日预报」兜底。模型不生成 UI、不转述数值，卡片只回读工具观察

### `ai-agent/a2ui/capture.ts` — 工具观察收集器（纯函数，路由内增量调用）
- `createForecastCardAccumulator()` — 累积器初始态（cityNames/forecast/cityId）
- `reduceToolEvent(acc, ev, locale)` — 从 `tool` 事件提取：query_city 记 id→显示名（locale 取 name_ja/name_en，首选缺失回退另一语言）；query_forecast/generate_forecast 且 `status==="success"` 时记最新 metrics/cityId（后到覆盖）；no-data/error/pending 与其他工具忽略
- `toForecastCardInput(acc)` — 累积完转 `{cityName, metrics}`，无成功预报返回 null（调用方不发卡片）

---

## 6. `supabase/` — Supabase 客户端与认证

### `server.ts` — 服务端会话客户端
- `createClient()` — `createServerClient`（@supabase/ssr），认证 Cookie 与请求双向同步；供 Server Action / Route Handler 用；SSR 渲染期写 Cookie 异常吞掉交给 proxy 统一刷新

### `service.ts` — service_role 受信写客户端
- `createServiceClient()` — 创建仅供服务端使用的 `service_role` 客户端，可绕过 RLS。受信操作包括天气数据写入、城市增删、预报持久化和会话消息写入。

### `proxy.ts` — 会话刷新中间件
- `updateSession(request, supabaseResponse)` — 在 intl 已产出的响应上同步/续期认证 Cookie（必须复用传入 response，重建丢 rewrite）；返回 `{response, user}` 供根 proxy 路由守卫

### `auth/actions.ts` — 认证 Server Actions（"use server"）
- `loginAction(values)` — 登录建立会话
- `registerSendCodeAction(values, opts?)` — 注册 step1：`is_email_registered` 预检（可选）→ signUp 发验证码
- `registerVerifyCodeAction(values)` — 注册 step2：verifyOtp(type:"signup")
- `forgotSendCodeAction(values)` — 忘记密码 step1：先用新密码试登录判断「新旧密码相同」→ resetPasswordForEmail 发码
- `forgotVerifyCodeAction(values)` — step2：verifyOtp(type:"recovery") → updateUser 落新密码 → 重新登录兜底
- `logoutAction()` — 退出登录
- 均返回 `AuthResult` 结果对象不抛错；错误经 `mapAuthError` 映射为受限码

### `auth/errors.ts` — 认证错误映射
- `mapAuthError(err)` — Supabase 错误 → 受限 `AuthErrorCode`（network/限流/OTP/用户存在等）
- 类 `AuthError` — 客户端 mutation 抛错携带 code 取 i18n 文案

---

## 7. `app/[locale]/` — 页面

### `layout.tsx` — 根布局
`generateStaticParams`（zh/en 两套静态路由）、`generateMetadata`；注入 `NextIntlClientProvider`（消息）+ `QueryProvider` + `TooltipProvider` + `ToastProvider`。
正文使用 Geist。图表、表格和代码块用到 Geist Mono 时由浏览器按需加载。

### `page.tsx` — 落地页
`Navbar` + `Body` + `Footer` 纵向堆叠（未登录入口）。
窄屏导航首行显示品牌和语言切换，第二行显示登录和注册。页首和页脚的品牌图标由相邻文字提供名称。

### `login/page.tsx` / `register/page.tsx` / `forgot-password/page.tsx`
`AuthCard` 外壳包裹对应表单组件。
顶部工具条以可见文字显示 WeatherMind，AozoraDev 图标单独提供品牌名称。

### `dashboard/layout.tsx` — 仪表盘布局
服务端读会话取邮箱，未登录兜底重定向；`Sidenav`（管理员标志控制日志入口显隐）+ `DashboardNavbar` + 内容区。

### `dashboard/loading.tsx` — 子路由骨架加载
### `dashboard/page.tsx` — 首页总览（登录后跳转目标）
读会话判定管理员态 → `DashboardHomeView`（欢迎横幅 + 功能入口卡片，日志卡仅管理员）。
### `dashboard/ai-agent/page.tsx` — AI 助手聊天页
服务端取会话列表（按 updated_at 倒序）+ 当前会话初始消息（messages jsonb safeParse 兜底）；`?id=` 解析照 resolve-city（缺失/无效重定向到规范 URL）；未配置模型拦截在客户端（见 AiAgentView）。
### `dashboard/ai-agent/setup/page.tsx` — 未配置模型提示页
由 AiAgentView 客户端重定向至此；文案 + `SetupGuide`「去配置模型」按钮跳设置页。
### `dashboard/cities/page.tsx` — 服务端按 `?page=` 分页取城市（页长固定每页 20 条）+ 管理员标志 → `CitiesView`；页码越界重定向回最后一页
### `dashboard/history/page.tsx` — 解析 `?city=` → 取近 7 天 `weather_daily` → `HistoryView`（服务端一次取全量，表格前端切片分页）
### `dashboard/logs/page.tsx` — 管理员守卫；按 `?page=` 分页取 `weather_runs`（页长固定每页 20 条）→ `LogsView`（卡片撑满剩余高度、表内滚动，分页条钉在底部）；页码越界重定向回最后一页
### `dashboard/settings/page.tsx` — 渲染 `ModelConfigCard`（传入用户邮箱）
### `dashboard/forecast/page.tsx` — 预报页
解析 `?city=` 为唯一城市 → 取该城三源 `weather_current` + 最近一次 `weather_runs` → `ForecastView`。

---

## 8. `app/api/` 与 `api/` — 路由入口与接口实现

`app/api/ai-agent/chat/route.ts` 和 `app/api/ai-agent/forecast/route.ts` 分别从根目录 `api/` 导出对应的 `POST` 处理函数。`/api` 不经过会话 proxy，接口实现自行鉴权。

### `api/ai-agent/shared/route-helpers.ts` — 聊天与预报接口共用工具
- `requireUser()` — 自鉴权（`createClient` + `getUser`，未登录返回 401 Response），连同 session 一并返回供 RLS 查询/传参
- `readJsonBody(request)` — 解析 JSON body，失败按 400 "no-model" 口径返回
- `createSseResponse(run)` — SSE 响应构造（手动 `ReadableStream` start 模式逐事件编码、外层 catch 兜底带内 generic、finally close），返回带 `SSE_RESPONSE_HEADERS` 的 Response
- 常量 `SSE_RESPONSE_HEADERS` — 4 个 SSE 响应头

### `api/ai-agent/forecast/handler.ts` — 预报流式端点
- `POST(request)` 用公共 `requireUser` 鉴权（401），再用 `forecastRequestBodySchema` 校验城市、语言和模型配置。无效请求体返回 `400` 和 `no-model`，流开始后的错误通过 SSE `error` 事件返回。
- 流构造走公共 `createSseResponse`（手动 `ReadableStream` start 模式逐事件编码 + 断流兜底）；转发 `request.signal` 断线信号；Next 16 注意不设 `runtime="edge"`（node:dns 需 Node runtime）

### `api/ai-agent/chat/handler.ts` — 主 Agent 对话流式端点
- `POST(request)` — 用 `requireUser` 鉴权（401），用 `chatRequestBodySchema` 校验请求体（400），检查会话归属（404 `conversation-not-found`）。使用 `append_conversation_message` 原子追加用户消息，再用 `buildMainAgentMessages` 将返回的历史和当日参考日期组装成模型消息。`runReActLoopStream` 使用 `buildMainAgentTools` 提供的工具，最多运行 6 步，每步超时 300 秒，并传递 `request.signal`。`reduceToolEvent` 收集城市名与预报指标，`createSseResponse` 发送 `delta`、`rollback`、`a2ui`、`done` 和 `error`。通过同一 RPC 保存助手回复、用量及可用的卡片消息后，再发送卡片和 `done`。保存失败时发送 `error`。

---

## 9. `components/` — UI 组件

### `components/auth/`
- `login-form.tsx` — 登录表单：TanStack Form 校验 → `loginAction` mutation → 成功 toast + 跳转
- `register-form.tsx` — 两段式注册表单（step1 发码带 checkExists 预检、step2 验码），驱动 `registerSendCodeAction`/`registerVerifyCodeAction`
- `forgot-form.tsx` — 两段式忘记密码表单（新密码客户端暂存、验码后落库）

### `components/auth/presets/`
- `auth-card.tsx` — 认证页外壳（返回落地页按钮 + 语言切换 + 网格背景 + 磨砂玻璃卡）
- `auth-field.tsx` — 标签 + 输入框 + 内联错误容器
- `email-field.tsx` — 登录、注册和找回密码共用的邮箱字段，统一邮箱自动填充，注册和找回密码在验码时锁定邮箱
- `field-error.tsx` — 渲染 schema issue 信息（message 即 i18n key）

### `components/dashboard/forecast/`
- `forecast-card-shell.tsx` — 预报/推理卡共用外壳（tone 渐变 + 顶栏 + 状态点 + 阶段 + 滚动透传）
- `weather-city-card.tsx` — 城市三源当前天气卡
- `forecast-view.tsx` — 预报页视图：城市下拉切换（导航到新 `?city=`）、管理员手动刷新、最近运行状态、左列城市三源卡 + 右列推理卡（等高限高）、「预报当日」按钮（配模型才可点）→ `useForecastStream` 流式渲染
- `forecast-agent-card.tsx` — ForecastAgent 结果卡：流式 Markdown 渲染、指标网格 + Markdown（新行）/旧结构化行兜底、受限错误码展示
- `forecast-metrics-grid.tsx` — 9 个指标图标卡（高/低/poP/降水等级/条件/风/湿度/置信度/风险），值取权威 DB 字段
- `forecast-reasoning-card.tsx` — 多 agent 时间线卡：按 `agent_id` 分组渲染（组头 = `agentLabel` 本地化，未知 id 回落 raw；旧行无标记归单组不加组头），流式渲染或读 `react_trace`，自动滚动到最新步

### `components/dashboard/ai-agent/`
- `ai-agent-view.tsx` — 聊天页主视图（"use client"）：左会话栏 + 右聊天区；`useHydrated` 检测挂载后判 modelConfig（SSR 恒 null），null → `router.replace("/dashboard/ai-agent/setup")`（防首屏误跳）；聊天区按 conversationId 键控，切换会话即重挂载
- `conversation-list.tsx` — 会话栏：「新建对话」按钮 + 会话列表（active 高亮、hover 删除图标、Dialog 确认）；驱动 `createConversationAction`/`deleteConversationAction`，成功后 `router.refresh()` + 导航；空标题显示默认名
- `chat-panel.tsx` — 聊天面板：消息列表自动滚动，`useChatStream` 渲染流式回复。点击或按普通 Enter 发送，Shift+Enter 换行。草稿空白或回复仍在生成时禁用发送。`lib/ai-agent/common/chat-keyboard.ts` 识别输入法确认回车，保留草稿。完成时追加带 usage 和 a2ui 的回复并刷新，失败时灰显部分回复并显示本地化错误。
- `message-bubble.tsx` — 消息气泡：user 右对齐 primary 气泡、assistant 左对齐卡 `<Markdown>`；流式态显示指示点；带 usage 的 assistant 消息在下方渲染 token 消耗页脚（仿预报卡片 footer）；带 a2ui（服务端生成的卡片消息串）时在 markdown 下方渲染 `<A2uiCard>`
- `a2ui-card.tsx` — 渲染服务端下发的 a2ui 卡片（"use client"）：每条消息独立 `MessageProcessor([aiAgentCatalog])`（basicCatalog + 自定义 MetricTile，见下），订阅 surface 创建/删除同步列表，`<A2uiSurface>` 原生渲染；`injectStyles` 幂等注入结构样式（SSR 跳过）；`processMessages` 以消息引用变化守卫防 StrictMode 双挂载重复处理，异常整体降级为空渲染不阻塞聊天。外层借 forecast-agent 结果卡（ForecastCardShell 成功态）视觉语言：绿色渐变容器 + 顶部色条 + 圆角边框阴影；DB 里旧 Card 根节点消息自带不透明背景/边框，用 CSS 变量（--a2ui-card-*）归零让渐变透出
- `a2ui-catalog.tsx` — ai-agent 自定义 a2ui catalog（"use client"）：在 basicCatalog 上追加 `MetricTile` 组件（createComponentImplementation + `metricTileSchema`）；MetricTile 把服务端下发的 icon/chip 语义键映射到 lucide 图标 + 彩色图标块，与预报页 ForecastMetricsGrid 口径一致（图标表 ICONS、配色表 CHIPS，未知键兜底）
- `setup-guide.tsx` — 提示页「去配置模型」按钮 → 跳设置页（配置保存后 localStorage 订阅自动刷新）

### `components/dashboard/cities/`
- `cities-view.tsx` — 城市只读表格 + 管理员新增入口 + 内联删除（确认弹窗，硬删级联）
- `city-add-dialog.tsx` — 新增城市弹窗（驱动 `createCityAction`，字段级 i18n 错误）

### `components/dashboard/history/`
- `history-view.tsx` — 历史视图：城市选择器 + 管理员刷新/回填 + 图表 + 每日表格（前端切片分页，每页 20 条）
- `history-charts.tsx` — 展示四项概览指标、三源温度折线与跨源区间带、每日降水柱状图和天气分布。温度和降水共用城市本地日期分组，均值只用当日可用数据源，缺源时对应折线断开。

### `components/dashboard/`
- `weather-source-display.ts` — 预报卡片、历史图表和历史表格共享的天气源配色与排列顺序
- `logs/logs-view.tsx` — `weather_runs` 只读表格（状态 pill、触发方式、格数、JST 时间）
- `navbar.tsx` — 顶部栏：面包屑 + 语言切换 + 邮箱 + 退出
- `sidenav.tsx` — 固定侧栏：品牌 + 图标导航（日志项仅管理员，无 href 项渲染禁用态）
- `logout-button.tsx` — 退出：`logoutAction` + 清用户级模型配置 + toast + 跳转
- `home/dashboard-home-view.tsx` — 首页总览（服务端组件）：渐变欢迎横幅（今日日期，东京时区）+ 功能入口卡片网格；色带与各页主题对应，日志卡仅管理员
- `settings/model-config-card.tsx` — 模型配置卡：`loadModels` 测试连接 → 选模型 → 按邮箱存 localStorage；清除按钮

### `components/notlogin/`
- `body.tsx` — 落地页 hero + 两个特性卡 + 登录/GitHub 按钮
- `navbar.tsx` — 落地页顶栏（品牌 + 语言切换 + 登录/注册），品牌图标按 28 px 显示尺寸请求
- `footer.tsx` — 单行品牌页脚，两枚品牌图标按 12 px 显示尺寸请求

### `components/providers/`
- `query-provider.tsx` — 根 TanStack Query Provider，关闭 mutation 重试（防重复提交）

### `components/ui-preset/` — 项目品牌化预设
- `button.tsx` — `ButtonBlue`/`ButtonGreen` 品牌按钮
- `data-table.tsx` — 通用只读表格（蓝色强调栏、空态、可选吸顶滚动），导出 `DataTable`/`DataTableRow`；可选 `pagination` prop 在表底渲染分页条（单页不显示）；`scrollable` 时撑满父容器高度、表内滚动，分页条钉在底部
- `table-pagination.tsx` — 通用分页条（`TablePagination`）：共 N 条 · 每页 20 条（页长固定，不提供切换）、上一页/页码/下一页；不感知数据来源，城市/日志注入 URL 导航回调、历史页注入前端切片回调
- `grid-background.tsx` — 浅色网格背景
- `language-toggle.tsx` — zh/en 切换胶囊
- `liquid-glass-card.tsx` — 磨砂玻璃卡
- `markdown.tsx` — react-markdown + GFM 渲染，元素映射 shadcn 风格类
- `toast.tsx` — `ToastProvider` + `useToast()`（success/error/info）

### `components/ui/` — shadcn 原语
`breadcrumb`/`button`/`card`/`chart`/`dialog`/`input`/`label`/`select`/`skeleton`/`table`/`textarea`/`tooltip` —— 基于 `@base-ui/react` 的薄展示层封装（常规调整用 variant/className，不改源码）。

---

## 10. `hooks/` — React hooks

### `use-sse-stream.ts`
- `useSseStream({url, model, buildBody, onTransportError, onNoBodyError, onParseError, decodeError, onEvent, onReset, onError})` — 发送 POST 请求，用 `lib/transport/sse` 解析分块响应，将事件交给 `onEvent`，并提供 `markDone` 和 `fail` 回调。为两个流式 hook 统一管理取消、错误及 `idle` / `streaming` / `done` / `error` 状态。返回 `{status, errorCode, start(params), cancel, reset}`。请求期间忽略重复的 `start`，新请求通过 `onReset` 清空上次内容。流关闭时若没有终态事件，则调用 `onTransportError`。
- SSE 请求在此 hook 内调用 `fetch`，以便逐块读取响应。普通客户端查询使用 TanStack Query。

### `use-forecast-stream.ts`
- `useForecastStream({cityId, locale, model, onDone, onError})` — 预报流式 hook（useSseStream 薄封装，只做事件→内容分发）：`delta` 逐字追加 markdown、`agent_start` 开时间线分组、`thought`/`tool` 归入所属 agent 组、`rollback` 回滚思考文字、`duplicate`/`done` 定稿回读行并按 `react_trace` 重新分组；返回 `{state, start, cancel, reset}`
- `state.status`：idle/streaming/done/error
- `groupByAgent(trace)` — 按相邻 `agent_id` 分组保序（旧行归 `agentId:""` 单组）；`state.agents` — `TimelineGroup[]`，hook 与推理卡共用

### `use-chat-stream.ts`
- `useChatStream({model, locale, onA2ui, onDone, onError})` — 聊天流式 hook（useSseStream 薄封装）：`delta` 累积 assistantText、`rollback` 把工具步思考文字从尾部回滚、`a2ui` 暂存卡片消息串（`state.a2uiMessages` 供流式期气泡展示，`onDone(content, usage, a2ui)` 一并回传）、`done` 收尾（携带本次 token 消耗，供气泡下页脚展示）、`error` 带错误码；返回 `{state, start({conversationId, content}), cancel, reset}`；非 2xx `error` 字段映射受限码（`conversation-not-found` → `conversationNotFound`）；不持有消息列表（父组件持有）

### `use-model-config.ts`
- `useModelConfig(email)` — `useSyncExternalStore` 订阅本地模型配置；SSR 恒 null，挂载后读 localStorage，保存/清除自动刷新

### `use-element-height.ts`
- `useElementHeight()` — ResizeObserver 观测元素实时高度，返回 `{ref, height}`；`useLayoutEffect` 首帧前完成测量

### `use-paginated-navigation.ts`
- `usePaginatedNavigation(baseQuery={})` — 服务端分页导航：`goToPage(page)` 写查询串后 `router.push`（页长固定每页 20 条，不携带 pageSize）；`baseQuery` 保留既有参数（如历史页 `?city=`）；不读 `useSearchParams`，规避 client 组件 Suspense 构建约束

---

## 11. `i18n/` — 国际化

### `routing.ts`
- `routing` — `defineRouting({locales:["zh","en"], defaultLocale:"zh", localePrefix:"as-needed"})`（zh 无前缀，en 走 /en）

### `navigation.ts`
- 导出类型化 `Link`/`redirect`/`usePathname`/`useRouter`/`getPathname`（自动处理 locale 前缀，不手拼 URL）

### `request.ts`
- `getRequestConfig` — 从路由参数取 locale，未匹配支持语言走 404；加载 `messages/{locale}.json`

### `messages/zh.json` / `messages/en.json` — 文案资源（页面/表单/错误 i18n key）

---

## 12. `scripts/` 与根目录

### `scripts/weather-cron.ts` — GitHub Actions 每日采集入口
运行 `runWeatherPipeline("cron")` 并记录摘要，再尝试用 `clearPredictions` 清空预报，用 `backfillTruth` 回填参考观测。采集返回 `failed` 时，脚本以非零状态退出。清理和回填错误单独记录。

### `proxy.ts` — 根中间件（next-intl + Supabase）
先运行 `intlMiddleware` 确定语言，再在同一响应上调用 `updateSession`。未登录用户访问受保护页面时跳转到 `/`，已登录用户访问 `PUBLIC_PATHS` 中的页面时跳转到 `/dashboard`。测试覆盖 `localeOf`、`stripLocale` 和 `guardTarget`。

### `next.config.ts` — next-intl 与代理 URL

Next.js 16.5 默认提供 `next/root-params`。`skipProxyUrlNormalize` 保留代理收到的原始 URL，避免绑定 `127.0.0.1` 时默认语言重写被当作跨站请求。
### `vitest.config.ts` — 搜索 `test/` 下的测试，配置 jsdom 和 `@` 别名。v8 统计 `lib/`、`supabase/` 与 `api/ai-agent/shared/route-helpers.ts` 的覆盖率。
### `test/vitest.setup.ts` — 引入 jest-dom matcher
### `stryker.config.json` — 源码变异白名单，覆盖天气、Agent、Supabase 和 Agent API 共用路由工具。`high`、`low` 和 `break` 均为 80%。
### `codecov.yml` — 项目覆盖率和改动行覆盖率均至少为 80%，容差为 0%。项目检查统计 `lib/` 和 `supabase/`。
### `.github/workflows/ci.yml` — push/PR 到 main 时运行类型检查、Lint 和构建，覆盖率由独立任务上传 Codecov（OIDC）。
### `.github/workflows/stryker.yml` — 只对同时命中白名单并在 `test/` 下有对应测试的 PR 变更源文件运行定向变异。
### `.github/workflows/weather-cron.yml` — 每日 15:00 UTC 直跑 `scripts/weather-cron.ts`

---

## 13. `supabase/migrations/` — 数据库迁移

| 迁移 | 内容 |
| --- | --- |
| `0001_weather.sql` | `cities`（name_en 唯一，种子 8 个日本城市）、`weather_current`（upsert 键 城×源）、`weather_runs`（运行状态/计数）|
| `0002_weather_daily.sql` | `weather_daily`（城×源×日快照，upsert 键 城×源×日）|
| `0003_rls.sql` | 四表启用 RLS，authenticated 只读 select 策略 |
| `0004_remove_weather_forecast.sql` | 删遗留 hourly `weather_forecast` 表 |
| `0005_email_registered.sql` | security-definer 函数 `is_email_registered`（注册预检，仅 service_role 可执行）|
| `0006_forecast_agent.sql` | `forecast_agent_predictions`（唯一 城×日、确定性指标列、AI 文本列、error_code）+ `weather_truth`（观测中位数真值）|
| `0007_forecast_agent_locale.sql` | 加 `locale` 列，唯一键改 城×日×语言 |
| `0008_forecast_agent_tokens.sql` | 加 `prompt_tokens`/`completion_tokens` |
| `0009_forecast_agent_react_trace.sql` | 加 `react_trace` jsonb（ReAct 轨迹）|
| `0010_forecast_agent_markdown.sql` | 加 `markdown_body`（AI 纯 Markdown 输出全文）|
| `0011_city_timezone_check.sql` | `cities.timezone` 加 CHECK 约束 `'Asia/Tokyo'` |
| `0012_forecast_agent_failed_at.sql` | 加 `failed_at`（失败冷却计时，替代原每日配额）|
| `0013_ai_conversations.sql` | `ai_conversations`（user_id 无 FK、title、messages jsonb、created_at/updated_at；索引 user_id + updated_at 倒序；RLS select 按 user）|
| `0014_append_conversation_message.sql` | security-invoker 函数 `append_conversation_message(p_conversation_id, p_user_id, p_message, p_title)`：单条 UPDATE `messages || jsonb_build_array(p_message)` 原子追加（行级锁防多标签页并发丢消息），首条消息时用 `p_title` 填 title，`RETURNING messages` 返回权威数组；仅 service_role 可执行，owner 校验由 `where user_id = p_user_id` 承担 |
