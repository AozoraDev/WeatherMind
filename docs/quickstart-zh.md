# WeatherMind 开发速览

先看「核心链路」，了解天气数据如何采集、预报如何生成、请求如何鉴权。需要定位实现时，查阅「代码地图」。

## 项目是什么

WeatherMind 将多个天气数据源汇集到一个仪表盘，提供当日预报和对话查询。

- 每天从 Open-Meteo、OpenWeatherMap 和 WeatherAPI.com 采集天气数据，归一化后写入 Supabase。
- 按城市和数据源展示实时天气与最近 7 天的记录。
- **ForecastAgent** 通过确定性加权集成计算当日预报指标，再用 AI 生成自然语言解读。相同输入可复现计算结果。
- **AI 助手**与 ForecastAgent 共享模型调用与工具执行逻辑。用户可用自然语言查询实时天气、历史或预报。服务端取得成功预报后可发送 a2ui 指标卡。

应用使用 Next.js 16.5（App Router）、React 19、TypeScript 严格模式和 pnpm。界面基于 Tailwind 4 与 shadcn/ui（`@base-ui/react`），采用浅色主题。
Supabase 提供认证、Postgres 和行级安全（RLS）。数据请求、表单与校验分别使用 TanStack Query、TanStack Form 和 Zod。next-intl 使用无前缀的中文路由和 `/en` 英文路由，测试使用 Vitest。
本地验证语言路由时，可用 `pnpm dev --hostname 127.0.0.1` 启动，再访问 `/` 和 `/en` 检查双向切换。

## 核心链路

### 1. 天气采集：数据从哪来

两个触发入口，共用同一管道 `runWeatherPipeline(trigger)`：

- **定时采集**由 GitHub Actions 每日 15:00 UTC（日本时间次日 0 点）直接运行 `scripts/weather-cron.ts`。
- **手动刷新**由管理员在预报页点击「刷新」，调用 `refreshWeatherAction`。

```mermaid
flowchart LR
    A["GitHub Actions 每日定时<br/>weather-cron.yml → scripts/weather-cron.ts"] --> P
    B["管理员点「刷新」<br/>refreshWeatherAction"] --> P
    P["runWeatherPipeline<br/>lib/weather/pipeline.ts"] --> C["读启用城市 cities.is_active"]
    C --> F["城 × 源 并发拉取<br/>providers/*"]
    F --> H["fetchJson 统一请求<br/>lib/transport/http.ts<br/>不抛错 / no-store / 可超时"]
    H --> Z["Zod safeParse 源响应"]
    Z --> M["归一化 NormalizedWeather<br/>mapping 条件码→粗分类<br/>daily 按城市时区归日"]
    M --> W["落库<br/>weather_current 实时 upsert<br/>weather_daily 每日快照 upsert"]
    W --> Cl["清理 7 天前快照"]
    Cl --> R["写 weather_runs 运行记录"]
```

要点：

- **添加数据源**。实现 `ProviderAdapter` 的 `source`、`fetchCurrentAndForecast` 和 `fetchDailyHistory`，再注册到 `providers` 数组。
- **失败隔离**。按城市和数据源记录失败原因（`missingKey`、`network`、`http`、`parse`、`noData`、`db`），继续处理其他组合。整轮结果以 `success`、`partial` 或 `failed` 写入 `weather_runs`。
- **排查部分失败**。在服务端运行日志或 GitHub Actions 采集步骤中搜索「天气源请求失败」。OpenWeather 和 WeatherAPI 的日志包含接口路径、城市、适用的回填日期和错误分类。收到 HTTP 错误时也会记录状态码及可识别的供应商错误码。日志省略密钥、查询参数和原始响应。
- **权限**。采集使用服务端 `service_role` 客户端写入（`supabase/service.ts`），可绕过 RLS。手动触发时，服务端用 `lib/weather/admin.ts` 校验管理员身份。

### 2. ForecastAgent：当日预报怎么生成

**确定性计算与 AI 解读各自负责一部分。** 集成引擎计算可复现、可测试的预报指标。主管 Agent 在受限的只读流程中调用专家核对数据或解读风险，再以 `temperature=0` 流式生成 Markdown。服务端会校验文档结构和关键数值。

**流式管道**按城市、日期和语言去重。首个请求认领生成任务，客户端通过 SSE 接收进度、工具步骤和 Markdown 正文。后续请求可复用已有结果。

```mermaid
flowchart LR
    U["用户点「预报当日」<br/>forecast-view.tsx → useForecastStream"] --> POST["POST /api/ai-agent/forecast<br/>预报接口鉴权 createClient + getUser"]
    POST --> ST["runForecastAgentStream<br/>lib/forecast-agent/stream/stream.ts"]
    ST --> R["readForecast<br/>城×日×语言"]
    R -->|"success / pending"| DUP["duplicate 事件<br/>直接返回，不重复生成"]
    R -->|"无"| CL["claimPending<br/>唯一键 城×日×语言"]
    R -->|"failed"| CD["冷却判定<br/>isWithinRetryCooldown<br/>失败后 5 分钟内禁重试"]
    CD -->|"冷却期"| CDERR["error: retry-cooldown"]
    CD -->|"已过冷却"| CL
    CL --> SI["buildSourceInputs<br/>各源快照（weather_daily + weather_current）"]
    SI --> W["computeWeights<br/>先验 + 一致性 + 真值MAE（α/β/γ）"]
    W --> PRED["predict 确定性集成<br/>engine/ensemble.ts"]
    PRED --> P["buildSupervisorMessages<br/>指标表 + 铁律 + 委托指令"]
    P --> RL["runSupervisedStream<br/>lib/agent-core/orchestrator.ts<br/>主管 + 专家 reconcile/risk ≤4 步"]
    RL --> VAL["validateMarkdownDoc<br/>两段齐全 + 数值容差"]
    VAL -->|"过"| OK["settle success<br/>指标 + markdown_body + react_trace + token"]
    VAL -->|"拒"| ERR["落 failed + failed_at<br/>error 事件"]
```

**逐步拆解**（核心流式状态机见 `lib/forecast-agent/stream/stream.ts`，DB 原语见 `db/db.ts`）：

1. **读既有**（`readForecast`）——按 城×日×语言 查预测行：success/pending 直接返回 duplicate 事件，不重复生成；
2. **失败冷却**（`db/db.ts` 的 `isWithinRetryCooldown`）。失败后 5 分钟内返回 `retry-cooldown`，期满后可重新认领。已有成功结果直接从数据库读取，正常使用无次数上限。
3. **认领生成任务**（`claimPending`）。按 `(city_id, day, locale)` 唯一键插入 `pending` 行。遇到 `23505` 冲突时读取现有行。重试时将 `failed` 行重置为 `pending`，清空 `failed_at` 和 `error_code`。
4. **取当日各源快照**（`buildSourceInputs`）——高/低/降水/条件取 `weather_daily`，湿度/风取 `weather_current` 当日快照（缺则 null，集成自动跳过）；
5. **源数校验**——当日数据源 <2 视为无效，返回 `insufficient-data`，不给出确定性结论；
6. **权重合成**（`engine/weights.ts` `computeWeights`）——`先验 PRIOR + 近 6 天一致性分（留一法偏离度）+ 真值 MAE` 三层合成，按真值天数用 α/β/γ 过渡：<7 天几乎全依赖先验 + 一致性，≥30 天 MAE 主导；
7. **确定性集成**（`engine/ensemble.ts` `predict`，全部纯函数、可单测）——
   - 加权均值：高温 / 低温 / 降水 / 风 / 湿度；
   - 降水概率：报雨（日降水 ≥0.1mm）源的权重占比（0-100）；
   - 天气状况：加权多数投票（跳过条件缺失的源）；
   - 预测区间：均值 ± 1.28×加权标准差（≈80% 置信）；
   - 置信度：多数派权重占比（high ≥75% / medium ≥50% / low），不依赖历史真值；
   - 风险标记：阈值（高温 ≥35°C / 低温 ≤0°C / 强降水 ≥25mm / 风 ≥6 级 / 雷暴 / 降雪 / 温差 ≥10°C）+ 至少 2 源一致才标，防单源误报；
8. **按 Agent 构建提示词**。实现见 `agent/prompt.ts` 和下文「提示词组装」。
9. **多 Agent 流式编排**（`lib/agent-core/orchestrator.ts` 的 `runSupervisedStream`）。主管在 ReAct 循环中用 `delegate_<agentId>` 委托专家核对数据或解读风险，专家的最终内容作为工具结果返回。`chatCompletionStream` 使用 `temperature=0` 并支持超时，模型服务未提供 SSE 时可读取单帧 JSON。对外发送的是主管的 `delta` 和 `rollback`，取消信号同时传给主管和专家。
10. **信任边界校验**（`lib/schemas/forecast-agent.ts` `validateMarkdownDoc`）——全文流完后跑轻量文本校验（见下）；
11. **保存终态**。成功时写入指标、`markdown_body`、`react_trace` 和 token 用量。生成失败时记录 `failed` 和 `failed_at`，并通过 SSE 发出 `error`。断线等中断由 `finally` 清理仍待处理的 `pending` 行，删除失败时尝试标记为 `failed`。

**工具**（`agent/tools.ts`）提供一个只读入口，供模型核对指标表之外的源级数据。对外参数契约与实际执行分别使用 JSON Schema 和 Zod。

- `query_source(source)` 返回指定数据源的预报快照，包括高低温、降水、天气状况、湿度和风。集成后的指标直接随用户消息提供。

**源间分歧检测**（`engine/divergence.ts`）检查降水是否分为有雨和无雨两组、天气状况是否存在多个类别，以及最高温或最低温的源间差值是否达到 3°C。发现分歧时，提示词要求逐个调用 `query_source` 核对相关数据源。

**提示词组装**（`agent/prompt.ts`）为主管和两个专家分别构建消息。指标表、权重、ReAct 协议、分歧说明和约束都使用当前语言。

- **主管 `buildSupervisorMessages(ctx)`**——任务层硬性要求先调 `delegate_reconcile`/`delegate_risk` 再定稿（确定性委托）；输出契约仅 `## 推理过程` + `## 预报` 两段；
- **源核对专家 `buildReconcileMessages(ctx)`**——只读约束 + 分歧块强制 `query_source` 逐源核对；输出供主管引用的结论；
- **风险解读专家 `buildRiskMessages(ctx)`**——只解读 risk_flags、不得虚构；无工具；
- **输出契约**：只输出一份 Markdown 文档，含且仅含两个二级标题段、顺序固定——`## 推理过程`（en 为 `## Reasoning`）在前，`## 预报`（en 为 `## Forecast`）在后；预报正文用 2~3 句叙述（总览 + 行动建议），必须包含预测高温/低温（°C）与降水概率（%），但不逐条罗列指标表；
- **铁律**：数值只来自指标表（绝不编造/改口径）；有风险标记必须提及、无风险不得虚构或使用「高风险/预警」措辞；不质疑/贬低平台指标，只解释与建议。

**Markdown 校验**（`validateMarkdownDoc`）在全文生成后执行。校验失败时将预报标记为 `failed`，并发出 `error` 事件，错误码为 `consistency`。

- 推理段和预报段均有正文，且推理在前。
- 预报段需包含与集成最高温和最低温相差不超过 2.5°C 的温度值。降水概率非零时，需有与集成结果相差不超过 10 个百分点的百分比值。
- 预报段识别出的温度须在 −40 至 60°C 之间，百分比最高为 100%。
- 默认要求整份文档至少 80 个字符。

**编排边界**。集成引擎负责计算，专家通过只读工具核对源级数据。主管最多执行 4 步，可用工具限于委托两个专家。需要扩展可用数据时，工具入口在 `buildTools`。

其他要点：

- **权重自校准**：真值由每日 cron 拉三源历史观测取中位数落 `weather_truth`（`engine/truth.ts` `backfillTruth`，只保留近 31 天），攒够天数后权重自动偏向 MAE 更小的源；
- **模型配置**：用户自带 OpenAI 兼容 baseUrl/key，按邮箱存 localStorage（`lib/model-config.ts`），服务端每次调用前做 SSRF 防护（仅 https + IPv4/IPv6 私网/保留段拦截 + DNS 复核，见 `lib/agent-core/ssrf.ts` + `dns.ts`）；
- **时区不变量**（迁移 `0011_city_timezone_check.sql`）：权重窗口 / 真值轮换均按 Asia/Tokyo 硬编码，故 `cities.timezone` 用 CHECK 约束为 `'Asia/Tokyo'`，防未来新增非东京城市破坏日期对齐；
- **断线处理**。SSE 生成器传递客户端的 `AbortSignal`。断线或意外中断时，`finally` 清理仍待处理的行，释放对应城市、日期和语言的生成任务。

### 2.5 AI 助手对话（ai-agent）：自然语言问天气

**AI 助手负责天气问答。** 主 Agent 查询城市和天气数据，通过 `generate_forecast` 将当日预报生成委托给 ForecastAgent。两者共用 `lib/agent-core/` 的模型调用和 ReAct 循环。得到成功预报后，服务端可生成 a2ui 指标卡，回复正文负责解释和建议。

```mermaid
flowchart LR
    U["用户在聊天框提问<br/>chat-panel → useChatStream<br/>(useSseStream 传输层)"] --> POST["POST /api/ai-agent/chat<br/>聊天接口鉴权 requireUser"]
    POST --> A["append_conversation_message RPC<br/>用户消息原子追加落库<br/>（单条 UPDATE，防多标签页并发丢消息）"]
    A --> RL["主 Agent ReAct 循环<br/>runReActLoopStream maxSteps 6<br/>tools：query_city / query_sources /<br/>query_weather_history / query_forecast / generate_forecast"]
    RL --> OB["reduceToolEvent 累积工具观察<br/>（城市名 + 预报指标）"]
    OB --> CARD["取得成功预报后构建 a2ui 卡片消息"]
    CARD --> SAVE["用同一 RPC 保存回复、用量和可用卡片<br/>再发送 a2ui 与 done"]
    SAVE --> SSE["SSE 事件流回前端<br/>delta / rollback / a2ui / done / error"]
```

**要点**：

- **共享底层**：主 Agent 与 ForecastAgent 都用 `lib/agent-core/` 的 chat 原语、ReAct 循环与 SSRF 防护，工具定义不重复；
- **五个工具**（`lib/ai-agent/agent/tools.ts`）：`query_city`（ILIKE 搜城市，转义 PostgREST 分隔符）、`query_sources`（当日各源快照）、`query_weather_history`（近 7 天历史，上限与平台保留窗口一致）、`query_forecast`（读今日权威预报）、`generate_forecast`（**异步委托子 Agent**，消费 `runForecastAgentStream`，无 email 拒绝——认领需 created_by）；
- **会话持久化**：`ai_conversations` 表（user_id 隔离 + messages jsonb），消息经 RPC `append_conversation_message` 原子追加（单条 UPDATE 行级追加，防多标签页读改写丢消息）；工具过程不落库，历史只含 user/assistant；
- **流式回复**。路由向前端发送 `delta`、`rollback`、`a2ui`、`done` 和 `error`。工具事件由服务端处理，`rollback` 撤回工具步骤的临时文本。`request.signal` 传给模型调用，生成中断时已保存的用户消息仍可读取。
- **回复语言**。助手正文跟随本轮提问，标题、表头和天气描述使用同一语言。简短输入无法判定语言时，先参考最近一次明确的提问语言，再使用界面语言。
- **a2ui 卡片**：`lib/ai-agent/a2ui/forecast-card.ts` 把工具观察模板化成 v0.9 卡片消息（createSurface → updateComponents → updateDataModel），前端 `A2uiCard` 渲染 MetricTile 指标磁贴；模型不生成 UI、不转述数值，卡片只回读工具观察。

### 3. 请求与认证：谁能看什么

```mermaid
flowchart LR
    REQ["浏览器请求"] --> PROXY["proxy.ts 根中间件<br/>next-intl locale 协商"]
    PROXY --> SESS["supabase/proxy.ts updateSession<br/>刷新认证 Cookie（过期自动续期）"]
    SESS --> GUARD{"登录态?"}
    GUARD -->|"未登录且非白名单（/ login /register /forgot-password）"| REDIR["303 重定向到落地页"]
    GUARD -->|"已登录"| DASH["/dashboard 及子页"]
    DASH --> RSC["Server Component 会话读<br/>supabase/server.ts createClient"]
    DASH --> ACT["Server Action<br/>二次鉴权（管理员 / 邮箱）"]
```

- 写路径统一 service_role 绕过 RLS（`supabase/service.ts`，**仅服务端 import**）；读路径走 authenticated 角色 + RLS（0003_rls.sql）；
- 管理员门禁双保险：展示层隐藏按钮 + 动作层拒绝直调（`lib/weather/admin.ts`）；
- `/api` 路由不经过会话 proxy。聊天和预报接口用共用的 `requireUser`（`createClient` + `getUser`）自行鉴权，并在流开始前重新校验模型配置。流开始前的错误返回非 2xx JSON，开始后的错误通过 SSE 发送。

## 代码地图（路径 — 功能）

### 认证

- `proxy.ts` — 根中间件：locale 协商 + 会话刷新 + 路由守卫
- `supabase/proxy.ts` — `updateSession`：在响应上同步认证 Cookie、过期自动续期
- `supabase/server.ts` — `createClient`：服务端会话客户端（RSC / Server Action）
- `supabase/service.ts` — `createServiceClient`：service_role 客户端，绕过 RLS（服务端专用）
- `supabase/auth/actions.ts` — 登录 / 两段式注册 / 忘记密码 Server Action
- `supabase/auth/errors.ts` — `mapAuthError`：Supabase 错误 → 受限错误码
- `lib/schemas/auth.ts` — 认证表单 Zod schema

### 共享 HTTP 与 SSE 传输

- `lib/transport/http.ts` — `fetchJson` 和 `fetchStream` 检查 `res.ok`，使用 `cache: "no-store"`，支持可选超时，失败时返回错误码。`fetchStream` 使用 `redirect: "manual"`，由调用方流式读取响应体。
- `lib/transport/sse.ts` 供模型流和前端 Hook 共用。`splitSseEvents` 切分事件，`extractDataPayload` 合并同一事件的多行 `data:`，`isDonePayload` 识别 `[DONE]`。

### 天气采集管道

- `lib/weather/pipeline.ts` — `runWeatherPipeline`（采集）和 `runWeatherBackfill`（历史回填）共用城市查询、并发调度和运行记录。常规采集负责清理过期快照。
- `lib/weather/providers/index.ts` — `ProviderAdapter` 契约 + 三源注册表
- `lib/weather/providers/open-meteo.ts` — 免 key 源 adapter（naive 本地时间转 UTC）
- `lib/weather/providers/openweather.ts` — OpenWeatherMap adapter
- `lib/weather/providers/weatherapi.ts` — WeatherAPI.com adapter（km/h → m/s）
- `lib/weather/mapping.ts` — 各源条件码 → 8 个粗分类、单位换算
- `lib/weather/daily.ts` — 按城市时区归日、当日快照聚合、窗口工具
- `lib/weather/actions.ts` — `refreshWeatherAction` / `backfillWeatherAction`（管理员手动触发）
- `lib/weather/admin.ts` — 管理员白名单（`isAdminEmail`）
- `lib/weather/city-actions.ts` — 城市增删（管理员 + service 写入，FK cascade 清数据）
- `lib/weather/city-queries.ts` — `listActiveCities`：预报页和历史页共用的启用城市查询，按英文名排序
- `lib/weather/resolve-city.ts` — `?city=` 参数解析为唯一城市并补齐重定向
- `lib/weather/pagination.ts` — `fetchPage`：对 Supabase 查询追加 `range` 返回该页 rows + total（城市/日志服务端 URL 分页）
- `lib/weather/view-types.ts` — 展示层 DB 行类型断言（无生成的 Database 类型）
- `lib/weather/errors.ts` — 动作错误码类（WeatherError / CityError）

### 共享 AI/ReAct 基建（`lib/agent-core/`，两个 Agent 共用）

- `chat.ts` — OpenAI 兼容 chat 原语：`assertPublicBaseUrl`（SSRF 前置）、wire 消息/工具互转、请求体构建、响应解析
- `chat-stream.ts` — `chatCompletionStream`：流式 chat（SSE / 单帧 JSON 降级）+ 事件 delta/tool/done
- `react.ts` — ReAct 内核：`safeParseJson` / `mergeUsage` / `executeToolCalls`（坏调用喂回自纠错）
- `react-stream.ts` — `runReActLoopStream`：流式 ReAct 循环（delta / thought / rollback / tool / result，支持 signal 取消）
- `orchestrator.ts` — `runSupervisedStream`：通用「主管 + 专家」多 agent 编排（专家包装成 `delegate_<agentId>` 工具，事件带 agentId，只流式主管 delta）
- `ssrf.ts` — SSRF 防护（仅 https + 私网/保留段拦截 + DNS 复核）
- `dns.ts` — DNS 解析唯一入口（`resolveHostAll`，供测试 mock）

### 数据模型（前后端共享 Zod）

- `lib/schemas/weather.ts` — canonical `NormalizedWeather`（时间 UTC ISO、单位公制、条件码保留原值 + 粗分类）
- `lib/schemas/city.ts` — 城市表单 schema
- `lib/schemas/forecast-agent.ts` — 预测行类型、`METRICS` 指标 id 常量、ReAct 轨迹 schema（含 agent_id）、Markdown 校验（`validateMarkdownDoc`）
- `lib/schemas/agent-core.ts` — 通用 AI wire schema（`chatResponseSchema` / `chatUsageSchema`，外部 AI 响应）
- `lib/schemas/ai.ts` — 模型配置 schema、`/models` 响应 schema
- `lib/schemas/ai-agent.ts` — 会话消息 / 聊天请求体 / 删除会话 schema
- `lib/schemas/a2ui.ts` — a2ui v0.9 卡片消息信封 schema（zod v4）
- `lib/schemas/a2ui-catalog.ts` — MetricTile 组件 schema（zod v3，与 @a2ui/web_core 运行时同源）
- `lib/schemas/pagination.ts` — `?page=` 归一化 schema + `totalPages`（前后端共用）

### 流式 API 共用工具

- `app/api/ai-agent/` — Next.js 路由入口，从根目录 `api/ai-agent/` 导出对应的 `POST` 处理函数
- `api/ai-agent/shared/route-helpers.ts` — `requireUser` / `readJsonBody` / `createSseResponse` / `SSE_RESPONSE_HEADERS`

### ForecastAgent

- `api/ai-agent/forecast/handler.ts` 处理 `POST /api/ai-agent/forecast`，验证会话和请求体，透传客户端 `AbortSignal`，将预报事件转换为 SSE。
- `lib/forecast-agent/stream/stream.ts` — `runForecastAgentStream` 是生成预报的 SSE 入口，负责去重、认领、集成、Agent 编排、校验和终态写入。
- `lib/forecast-agent/common/forecast-events.ts` — 预报 SSE 事件类型，流式编排与前端 Hook 共用
- `lib/forecast-agent/db/db.ts` — 持久化原语：`readForecast` / `claimPending`（23505 读回；存量 failed 转 pending）/ `settleRow` / `buildSourceInputs` / `isWithinRetryCooldown`（5 分钟）
- `lib/forecast-agent/engine/ensemble.ts` — 确定性集成：加权均值 / 降水概率 / 多数投票 / 区间 / 置信度 / 风险标记
- `lib/forecast-agent/engine/weights.ts` — 源权重：先验 + 一致性 + 真值 MAE 合成与 α/β/γ 过渡（窗口按 Asia/Tokyo 对齐）
- `lib/forecast-agent/engine/divergence.ts` — 源间分歧检测（降水 / 条件 / 温差），提示词强制 query_source 核对
- `lib/forecast-agent/engine/truth.ts` — 参考真值回填（三源历史中位数 → `weather_truth`，只留近 31 天）
- `lib/forecast-agent/agent/prompt.ts` — 按 agent 拆分：`buildSupervisorMessages` / `buildReconcileMessages` / `buildRiskMessages` + 共享 `buildContext` / `divergenceBlock` / `formatMetricValue`
- `lib/forecast-agent/agent/prompt-text.ts` — 提示词本地化文案表 `TEXTS`（zh/en）
- `lib/forecast-agent/agent/specialists.ts` — 专家团注册：`buildSupervisorConfig` / `buildReconcileSpecialist` / `buildRiskSpecialist`
- `lib/forecast-agent/agent/tools.ts` — 只读工具注册表：`query_source`（参数 JSON-schema + Zod 双校验）
- `lib/forecast-agent/common/errors.ts` — `ForecastAgentErrorCode` 外部契约（no-model / retry-cooldown / insufficient-data / provider / parse / consistency / react-loop / generic）
- `lib/model-config.ts` — 模型配置 localStorage 读写（按邮箱隔离）+ 调 `/models` 列表

### AI 助手对话

- `api/ai-agent/chat/handler.ts` — 处理 `POST /api/ai-agent/chat`，鉴权并校验请求，原子追加用户消息，再运行主 Agent 的 ReAct 循环并收集工具结果。回复和卡片落库后发送终态 SSE 事件
- `lib/ai-agent/agent/prompt.ts` — 主 Agent 系统提示词（身份 / 意图分流 / 铁律）+ 历史转 wire
- `lib/ai-agent/agent/tools.ts` — 主 Agent 工具：`query_city` / `query_sources` / `query_weather_history` / `query_forecast` / `generate_forecast`（委托子 Agent）
- `lib/ai-agent/a2ui/forecast-card.ts` — 权威工具观察 → a2ui 卡片消息模板化（`buildForecastCardMessages`）
- `lib/ai-agent/a2ui/capture.ts` — 流式循环内工具观察累积（`reduceToolEvent`）
- `lib/ai-agent/common/chat-events.ts` — 聊天 SSE 事件契约 `ChatSseEvent`
- `lib/ai-agent/common/errors.ts` — 会话动作错误码（`ConversationActionErrorCode`）
- `lib/ai-agent/db/conversation-actions.ts` — 会话增删 Server Action

### 页面与组件

- `components/notlogin/` 的落地页导航在窄屏分为两行。页首和页脚按显示尺寸加载装饰图标，并用相邻文字显示品牌名称。
- 登录、注册和找回密码页共用 `components/auth/presets/auth-card.tsx`，品牌工具条通过可见文字显示 WeatherMind。
- 三种认证表单共用 `components/auth/presets/email-field.tsx`，注册和找回密码在验码时锁定邮箱。
- `app/[locale]/layout.tsx` — 正文使用 Geist，图表、表格和代码块用到 Geist Mono 时按需加载
- `app/[locale]/dashboard/ai-agent/page.tsx` — AI 助手页 RSC：会话列表 + 当前会话初始消息，`?id=` 补齐重定向
- `app/[locale]/dashboard/ai-agent/setup/page.tsx` — 未配置模型提示页（客户端重定向至此）
- `components/dashboard/ai-agent/` — 聊天视图：`ai-agent-view`（主视图）/ `conversation-list`（会话栏）/ `chat-panel`（消息流 + 输入）/ `message-bubble` / `a2ui-card`（渲染 a2ui 卡片）/ `a2ui-catalog`（MetricTile catalog）
- 聊天输入支持普通 Enter 发送和 Shift+Enter 换行，输入法选字时按 Enter 会保留草稿。
- `app/[locale]/dashboard/forecast/page.tsx` — 预报页 RSC：查单城当前天气 + 最近运行（不预载预报行——由客户端流式拉取）
- `components/dashboard/forecast/forecast-view.tsx` — 预报页客户端视图：城市切换 / 刷新 / 经 SSE 流触发 ForecastAgent
- `components/dashboard/forecast/forecast-agent-card.tsx` — 结果卡片：指标图标卡 + 流式 Markdown 正文（`## 推理过程` / `## 预报`）；旧结构化行兜底 summary/points/advice
- `components/dashboard/forecast/forecast-metrics-grid.tsx` — 9 张权威指标图标卡（高/低/降水概率/等级/状况/风/湿度/置信度/风险）
- `components/dashboard/forecast/forecast-reasoning-card.tsx` — 多 agent 推理轨迹卡（按 `agent_id` 分组渲染），流式实时出现
- `components/dashboard/forecast/forecast-card-shell.tsx` — 共用卡片外壳（色调 / 状态圆点 / 阶段指示）
- `components/dashboard/forecast/weather-city-card.tsx` — 城市三源当前天气卡
- `components/dashboard/weather-source-display.ts` — 预报卡片和历史页共用的天气源配色与顺序
- `components/ui-preset/markdown.tsx` — Markdown 渲染预设（react-markdown + remark-gfm），shadcn token 样式
- `hooks/use-sse-stream.ts` — 通用 SSE 传输层 hook（状态机 + AbortController + 错误码映射），`useForecastStream` / `useChatStream` 共用
- `hooks/use-forecast-stream.ts` — 预报流 hook（`delta`→Markdown、`thought`/`tool`→轨迹步、`rollback` 回滚、`duplicate`/`done` 定稿重分组）
- `hooks/use-chat-stream.ts` — 聊天流 hook（`delta` 累积 / `rollback` 回滚 / `a2ui` 暂存 / `done` 收尾）
- `hooks/use-model-config.ts` / `hooks/use-element-height.ts` — 模型配置订阅 / 左卡高度观测
- `hooks/use-paginated-navigation.ts` — 服务端 URL 分页导航（写查询串后 router.push，保留 baseQuery）
- `app/[locale]/dashboard/history/page.tsx` — 历史页 RSC：近 7 天每日快照
- `components/dashboard/history/history-view.tsx` — 历史表格 + 图表
- `components/dashboard/history/history-charts.tsx` — 温度和降水按城市本地日期分组，根据各日可用数据源计算均值。
- `app/[locale]/dashboard/cities/page.tsx` — 城市列表页（`?page=` 分页）；`components/dashboard/cities/*` — 列表 + 增删对话框
- `app/[locale]/dashboard/logs/page.tsx` — 采集日志页（管理员，`weather_runs` 分页）；`components/dashboard/logs/logs-view.tsx`
- `app/[locale]/dashboard/settings/page.tsx` — 设置页；`components/dashboard/settings/model-config-card.tsx` — 模型配置表单
- `app/[locale]/dashboard/page.tsx` + `components/dashboard/home/dashboard-home-view.tsx` — 首页总览（欢迎横幅 + 功能入口卡片）
- `components/ui-preset/data-table.tsx` / `table-pagination.tsx` — 通用只读表格 + 分页条（固定每页 20）
- `app/[locale]/dashboard/layout.tsx` — 仪表盘布局（侧边导航 + 登录守卫）
- `i18n/routing.ts` — next-intl 路由（zh 默认 / en）

### 定时任务与 CI

- `scripts/weather-cron.ts` — Actions 每日采集入口：跑管道 + 清空预测 + 回填真值，全败退出非零标红
- `.github/workflows/weather-cron.yml` — 每日 15:00 UTC（JST 0 点）注入 secrets 跑采集
- `.github/workflows/ci.yml` 运行类型检查、Lint 和构建，并将覆盖率上报 Codecov。项目覆盖率和改动行覆盖率均至少为 80%。
- `test/` — Vitest 测试按源码目录组织，例如 `test/lib/transport/http.test.ts` 对应 `lib/transport/http.ts`。
- `.github/workflows/stryker.yml` 对白名单内有对应测试的 PR 变更源文件运行变异测试，包括 Agent API 共用路由工具。变异得分至少为 80%。

### 数据库（`supabase/migrations/`，按序执行）

- `0001_weather.sql` — cities / weather_current / weather_runs + 8 个日本城市种子
- `0002_weather_daily.sql` — 每日快照表（城×源×日唯一）
- `0003_rls.sql` — 启用 RLS：authenticated 只读
- `0004_remove_weather_forecast.sql` — 仅旧库：删除废弃的 weather_forecast 表
- `0005_email_registered.sql` — `is_email_registered` RPC（注册预检，service_role 可调）
- `0006_forecast_agent.sql` — 预测表（城×日唯一）+ 真值表
- `0007_forecast_agent_locale.sql` — 预测加 locale，唯一键改 城×日×语言
- `0008_forecast_agent_tokens.sql` — 预测加 token 用量列
- `0009_forecast_agent_react_trace.sql` — 预测加 `react_trace` jsonb（ReAct 思考/动作轨迹，步骤含 agent_id）
- `0010_forecast_agent_markdown.sql` — 预测加 `markdown_body` text（纯 Markdown 输出全文；旧结构化行保持 null）
- `0011_city_timezone_check.sql` — `cities.timezone` CHECK = `'Asia/Tokyo'`（时区不变量：权重窗口 / 真值轮换均按东京硬编码）
- `0012_forecast_agent_failed_at.sql` — 预测加 `failed_at`（失败冷却计时，替代原每日配额）
- `0013_ai_conversations.sql` — `ai_conversations` 会话表（user_id 隔离 + messages jsonb，RLS select 按 user）
- `0014_append_conversation_message.sql` — `append_conversation_message` 原子追加消息 RPC（单条 UPDATE 行级追加，防并发丢消息）

## 快速开始

```bash
pnpm install
cp .env.example .env.local   # 填 Supabase 连接与数据源 key，见下
```

1. 在 Supabase Dashboard 的 SQL Editor 中，按 `0001` 到 `0014` 的顺序执行 `supabase/migrations/` 下的迁移。
2. 运行 `pnpm dev` 并注册账号。进入仪表盘后，在「设置」配置 OpenAI 兼容模型，再打开预报页或「AI 助手」。
3. 运行 `pnpm typecheck`、`pnpm lint` 和 `pnpm test` 验证本地环境。CI 配置见 `.github/workflows/ci.yml`。

### 环境变量

| 变量 | 用途 |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase 连接（公开，受 RLS） |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role 服务端密钥，管道写入 / 城市增删用；**勿加 `NEXT_PUBLIC_`、勿在客户端 import** |
| `OPENWEATHER_API_KEY` | OpenWeatherMap 数据源（服务端） |
| `WEATHERAPI_API_KEY` | WeatherAPI.com 数据源（服务端） |

## 关键约定

- 错误模式：服务端动作 / 管道返回结果对象与受限错误码，**不抛错跨 RPC**；客户端 `!ok` 抛对应 Error 类驱动 toast
- Zod 只在信任边界（外部响应 / 表单 / 路由入参），`safeParse` 优先；内部可信数据不解析
- 天气源和模型端点请求使用 `lib/transport/http.ts` 的 `fetchJson` 或 `fetchStream`。浏览器通过 `hooks/use-sse-stream.ts` 连接应用的 SSE 接口。
- 写路径 service_role、读路径 authenticated + RLS；`supabase/service.ts` 仅服务端 import
- 文案进 `i18n/messages/{zh,en}.json`；URL 跳转用 `@/i18n/navigation` 的 `Link` / `useRouter`
- 逻辑代码配简体中文注释；提交用 Conventional Commits
