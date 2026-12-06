# WeatherMind — Developer Overview

Start with Core Flows to see how WeatherMind collects data, generates forecasts, and authenticates requests. Use the Code Map to find the implementation.

## What This Is

WeatherMind brings several weather providers into one dashboard, with daily forecasts and a chat assistant.

- WeatherMind collects data daily from Open-Meteo, OpenWeatherMap, and WeatherAPI.com, normalizes it, and stores it in Supabase.
- The dashboard shows current conditions and the past seven days of weather by city and provider.
- **ForecastAgent** calculates the day's metrics with a deterministic weighted ensemble, then uses AI to explain the result in plain language. The calculations are reproducible from the same inputs.
- The **chat assistant** shares model calls and tool execution with ForecastAgent. It answers questions about current weather, history, and forecasts. The server can send an a2ui metric card when a forecast succeeds.

The app uses Next.js 16.5 (App Router), React 19, strict TypeScript, and pnpm. Its light theme uses Tailwind 4 and shadcn/ui (`@base-ui/react`).
Supabase provides authentication, Postgres, and row-level security (RLS). TanStack Query, TanStack Form, and Zod handle data requests, forms, and validation. next-intl serves Chinese at unprefixed routes and English under `/en`. Tests use Vitest.
To verify locale routing locally, run `pnpm dev --hostname 127.0.0.1`, then visit `/` and `/en` and switch in both directions.

## Core Flows

### 1. Weather Ingestion — where the data comes from

Two triggers share one pipeline, `runWeatherPipeline(trigger)`:

- **Scheduled ingestion.** GitHub Actions runs `scripts/weather-cron.ts` directly each day at 15:00 UTC (midnight the following day in Japan).
- **Manual refresh.** When an admin selects Refresh on the forecast page, the app calls `refreshWeatherAction`.

```mermaid
flowchart LR
    A["GitHub Actions daily<br/>weather-cron.yml → scripts/weather-cron.ts"] --> P
    B["Admin clicks Refresh<br/>refreshWeatherAction"] --> P
    P["runWeatherPipeline<br/>lib/weather/pipeline.ts"] --> C["Read active cities cities.is_active"]
    C --> F["Concurrent fetch city × source<br/>providers/*"]
    F --> H["fetchJson single wrapper<br/>lib/transport/http.ts<br/>never throws / no-store / timeout"]
    H --> Z["Zod safeParse provider response"]
    Z --> M["Normalize to NormalizedWeather<br/>mapping codes→category<br/>daily group by city-local day"]
    M --> W["Persist<br/>weather_current realtime upsert<br/>weather_daily snapshot upsert"]
    W --> Cl["Prune snapshots older than 7 days"]
    Cl --> R["Write weather_runs record"]
```

Key points:

- **Adding a provider.** Implement `source`, `fetchCurrentAndForecast`, and `fetchDailyHistory` from `ProviderAdapter`, then register it in the `providers` array.
- **Isolating failures.** The pipeline records errors by city and provider (`missingKey`, `network`, `http`, `parse`, `noData`, `db`) and continues with the other pairs. It writes the final status (`success`, `partial`, or `failed`) to `weather_runs`.
- **Diagnosing partial failures.** Search for `天气源请求失败` in server runtime logs or the GitHub Actions ingestion step. Entries for OpenWeather and WeatherAPI include the endpoint path, city, backfill date when applicable, and error category. HTTP failures also include the status and any recognized provider error code. The logs omit API keys, query parameters, and raw responses.
- **Write access.** Ingestion uses the server-side `service_role` client in `supabase/service.ts`, which bypasses RLS. Manual triggers check admin access through `lib/weather/admin.ts`.

### 2. ForecastAgent — how the day forecast is produced

**The ensemble calculates the forecast and the model explains it.** The engine produces reproducible, testable metrics. In a bounded, read-only workflow, the supervisor delegates source checks and risk interpretation to specialists, then streams a Markdown explanation with `temperature=0`. The server validates its structure and key numbers.

**The streaming pipeline** deduplicates work by city, date, and locale. The first request claims generation, and the client receives progress, tool steps, and Markdown over SSE. Later requests can reuse the stored result.

```mermaid
flowchart LR
    U["User clicks Generate<br/>forecast-view.tsx → useForecastStream"] --> POST["POST /api/ai-agent/forecast<br/>handler authenticates with createClient + getUser"]
    POST --> ST["runForecastAgentStream<br/>lib/forecast-agent/stream/stream.ts"]
    ST --> R["readForecast<br/>city×day×locale"]
    R -->|"success / pending"| DUP["duplicate event<br/>return as-is, no regeneration"]
    R -->|"none"| CL["claimPending<br/>unique key city×day×locale"]
    R -->|"failed"| CD["cooldown check<br/>isWithinRetryCooldown<br/>5-min ban after failure"]
    CD -->|"cooling"| CDERR["error: retry-cooldown"]
    CD -->|"cooldown elapsed"| CL
    CL --> SI["buildSourceInputs<br/>per-source snapshot (weather_daily + weather_current)"]
    SI --> W["computeWeights<br/>prior + consistency + truth MAE (α/β/γ)"]
    W --> PRED["predict deterministic ensemble<br/>engine/ensemble.ts"]
    PRED --> P["buildSupervisorMessages<br/>metric table + hard rules + delegation"]
    P --> RL["runSupervisedStream<br/>lib/agent-core/orchestrator.ts<br/>supervisor + specialists reconcile/risk ≤4 steps"]
    RL --> VAL["validateMarkdownDoc<br/>two sections + number tolerance"]
    VAL -->|"pass"| OK["settle success<br/>metrics + markdown_body + react_trace + tokens"]
    VAL -->|"reject"| ERR["settle failed + failed_at<br/>error event"]
```

**Step by step** (core streaming state machine in `lib/forecast-agent/stream/stream.ts`, DB primitives in `db/db.ts`):

1. **Read existing** (`readForecast`) — query the prediction row by city×day×locale: success/pending is returned as a `duplicate` event, no regeneration;
2. **Apply the failure cooldown.** `isWithinRetryCooldown` in `db/db.ts` returns `retry-cooldown` during the five minutes after a failure. After that, the request can claim the row again. Successful forecasts are read from the database, and regular usage has no quota.
3. **Claim generation** with `claimPending`. Insert a `pending` row under the unique key `(city_id, day, locale)`. On conflict `23505`, read the existing row. To retry a failed row, reset it to `pending` and clear `failed_at` and `error_code`.
4. **Build today's per-source snapshot** (`buildSourceInputs`) — high/low/precip/condition from `weather_daily`, humidity/wind from today's `weather_current` snapshot (null when missing; the ensemble just skips them);
5. **Source-count check** — fewer than 2 sources for the day is treated as invalid → `insufficient-data`, no deterministic conclusion;
6. **Weight synthesis** (`engine/weights.ts` `computeWeights`) — `prior PRIOR + last-6-days consistency (leave-one-out deviation) + truth MAE`, blended by α/β/γ against the number of truth days: <7 days relies almost entirely on prior + consistency; ≥30 days MAE dominates;
7. **Deterministic ensemble** (`engine/ensemble.ts` `predict`, all pure functions, unit-tested) —
   - weighted mean: high / low / precip / wind / humidity;
   - precipitation probability: weight share of sources reporting rain (daily precip ≥0.1mm), 0-100;
   - condition: weighted majority vote (sources with a missing condition are skipped);
   - prediction interval: mean ± 1.28 × weighted std (≈80% confidence);
   - confidence: majority weight share (high ≥75% / medium ≥50% / low), independent of historical truth;
   - risk flags: thresholds (high ≥35°C / low ≤0°C / heavy rain ≥25mm / wind ≥Bft 6 / storm / snow / diurnal ≥10°C) + at least 2 agreeing sources, to avoid a single-source false alarm;
8. **Build the prompt** for each agent in `agent/prompt.ts`. See Prompt assembly below.
9. **Stream the multi-agent workflow.** In `lib/agent-core/orchestrator.ts`, `runSupervisedStream` lets the supervisor delegate source checks or risk review through `delegate_<agentId>` tools. Each specialist returns its final text as a tool result. `chatCompletionStream` uses `temperature=0`, supports a timeout, and accepts a single JSON response if the provider skips SSE. The supervisor's `delta` and `rollback` events stream to the client. The abort signal reaches both the supervisor and specialists.
10. **Trust-boundary validation** (`lib/schemas/forecast-agent.ts` `validateMarkdownDoc`) — after the full document streams in, a lightweight text check runs (below);
11. **Save the result.** On success, write the metrics, `markdown_body`, `react_trace`, and token usage. On generation failure, record `failed` and `failed_at`, then send an SSE `error` event. On interruption, `finally` attempts to delete the pending row and falls back to marking it `failed` if the deletion fails.

**Tools** in `agent/tools.ts` provide one read-only lookup for provider data beyond the metric table. JSON Schema describes the arguments to the model, and Zod validates them during execution.

- `query_source(source)` returns a provider's high, low, precipitation, conditions, humidity, and wind. The ensemble metrics are already in the user message.

**Divergence detection** in `engine/divergence.ts` checks whether providers disagree on rain, report more than one weather category, or give highs or lows at least 3°C apart. When a check finds a disagreement, the prompt requires a `query_source` call for each relevant provider.

**Prompt assembly** in `agent/prompt.ts` builds separate messages for the supervisor and the two specialists. The metric table, weights, ReAct protocol, divergence notes, and constraints all follow the current locale.

- **Supervisor `buildSupervisorMessages(ctx)`** — the task layer hard-requires calling `delegate_reconcile` / `delegate_risk` before finalizing (deterministic delegation); the output contract is exactly `## Reasoning` + `## Forecast`;
- **Reconcile specialist `buildReconcileMessages(ctx)`** — read-only constraint + divergence block forcing `query_source` per diverging source; outputs a conclusion for the supervisor to cite;
- **Risk specialist `buildRiskMessages(ctx)`** — interprets only risk_flags, never fabricates; no tools;
- **Output contract**: exactly one Markdown document with two H2 sections in order — `## Reasoning` (`## 推理过程` in zh) then `## Forecast` (`## 预报` in zh); the forecast is a 2–3 sentence narrative (overview + action advice) that must include the predicted high/low (°C) and PoP (%), but does not re-list the metric table;
- **Hard rules**: numbers only from the metric table (never invent or re-round); risk_flags must be mentioned when non-empty and never fabricated otherwise; never question or belittle the platform metrics — only explain and advise.

**Markdown validation** runs after the full document arrives. If `validateMarkdownDoc` fails, the stream marks the forecast as `failed` and emits an `error` event with code `consistency`.

- Both sections must contain text, with Reasoning before Forecast.
- The forecast must include temperatures within 2.5°C of the ensemble high and low. When the ensemble's precipitation probability is above zero, it must include a percentage within 10 percentage points of that value.
- Detected temperatures in the forecast must fall between −40 and 60°C, and percentages may be at most 100%.
- The full document must contain at least 80 characters by default.

**Workflow limits.** The ensemble handles calculations, and specialists verify provider data through a read-only tool. The supervisor can take up to four steps and can call the two specialist tools. `buildTools` is the entry point for extending the data available to agents.

Other points:

- **Self-calibrating weights**: truth comes from the daily cron taking the median of the three sources' observed history into `weather_truth` (`engine/truth.ts` `backfillTruth`, pruned to 31 days); once enough days accumulate, weights automatically shift toward the lower-MAE sources;
- **Model config**: users bring their own OpenAI-compatible baseUrl/key, stored per-email in localStorage (`lib/model-config.ts`); every server-side call runs an SSRF guard first (https only + private-network block for IPv4/IPv6 + DNS re-check, `lib/agent-core/ssrf.ts` + `dns.ts`);
- **Timezone invariant** (migration `0011_city_timezone_check.sql`): the weight window / truth rotation are hard-coded to Asia/Tokyo, so `cities.timezone` is constrained by a CHECK to `'Asia/Tokyo'` — a guard against future non-Tokyo cities breaking day alignment;
- **Disconnect handling.** The SSE generator forwards the client's `AbortSignal`. On disconnect or unexpected interruption, `finally` cleans up the outstanding row to release the generation claim for that city, date, and locale.

### 2.5 AI assistant chat (ai-agent) — ask the weather in natural language

**The chat assistant answers weather questions.** The main agent looks up cities and reads weather data, then uses `generate_forecast` to delegate the day's forecast to ForecastAgent. Both use the model calls and ReAct loop in `lib/agent-core/`. When a forecast succeeds, the server can send an a2ui metric card alongside the explanation and advice.

```mermaid
flowchart LR
    U["User asks in the chat box<br/>chat-panel → useChatStream<br/>(useSseStream transport)"] --> POST["POST /api/ai-agent/chat<br/>handler authenticates with requireUser"]
    POST --> A["append_conversation_message RPC<br/>user message atomically appended<br/>(single UPDATE, no lost writes under concurrent tabs)"]
    A --> RL["Main-agent ReAct loop<br/>runReActLoopStream maxSteps 6<br/>tools: query_city / query_sources /<br/>query_weather_history / query_forecast / generate_forecast"]
    RL --> OB["reduceToolEvent accumulates tool observations<br/>(city names + forecast metrics)"]
    OB --> CARD["Build a2ui card messages from a successful forecast"]
    CARD --> SAVE["Save the reply, usage, and any card with the same RPC<br/>then send a2ui and done"]
    SAVE --> SSE["SSE events back to the client<br/>delta / rollback / a2ui / done / error"]
```

Key points:

- **Shared base layer**: the main agent and ForecastAgent both use `lib/agent-core/` chat primitives, the ReAct loop, and SSRF protection — no duplicated tool plumbing;
- **Five tools** (`lib/ai-agent/agent/tools.ts`): `query_city` (ILIKE city search, escapes PostgREST separators), `query_sources` (today's per-source snapshot), `query_weather_history` (last 7 days, capped to the platform retention window), `query_forecast` (read today's authoritative forecast), `generate_forecast` (**asynchronously delegates to the sub-agent**, consumes `runForecastAgentStream`, rejects without an email — the claim needs created_by);
- **Conversation persistence**: the `ai_conversations` table (user_id isolation + messages jsonb); messages are atomically appended via the `append_conversation_message` RPC (single UPDATE at the row level, guarding against lost messages under concurrent tabs); tool process is not persisted — history holds only user/assistant;
- **Streaming the reply.** The route sends `delta`, `rollback`, `a2ui`, `done`, and `error` to the client. It handles tool events on the server and uses `rollback` to remove provisional tool-step text. It passes `request.signal` to the model call, and the saved user message remains available if generation is interrupted.
- **Reply language.** The assistant uses the current question's language for its text, headings, table headers, and weather descriptions. When a short message is ambiguous, it uses the most recent clear user language, then the interface locale.
- **a2ui card**: `lib/ai-agent/a2ui/forecast-card.ts` templates the tool observation into v0.9 card messages (createSurface → updateComponents → updateDataModel), rendered client-side by `A2uiCard` with MetricTile tiles; the model generates no UI and transcribes no numbers — the card only reads back the tool observation.

### 3. Requests & Auth — who sees what

```mermaid
flowchart LR
    REQ["Browser request"] --> PROXY["proxy.ts root middleware<br/>next-intl locale negotiation"]
    PROXY --> SESS["supabase/proxy.ts updateSession<br/>refresh auth cookies (auto-renew expired)"]
    SESS --> GUARD{"Authenticated?"}
    GUARD -->|"not logged in & not whitelisted<br/>(/ login /register /forgot-password)"| REDIR["303 redirect to landing page"]
    GUARD -->|"logged in"| DASH["/dashboard and subpages"]
    DASH --> RSC["Server Component session reads<br/>supabase/server.ts createClient"]
    DASH --> ACT["Server Action<br/>second gate (admin / email)"]
```

- Writes go through the service_role client bypassing RLS (`supabase/service.ts`, **server-only import**); reads go through the authenticated role + RLS (0003_rls.sql);
- Admin gating is double: the UI hides the buttons and the actions reject direct calls (`lib/weather/admin.ts`);
- Requests to `/api` bypass the session proxy. The chat and forecast handlers authenticate with the shared `requireUser` (`createClient` + `getUser`) and validate model configuration before streaming. Errors return non-2xx JSON before streaming starts and SSE events afterward.

## Code Map (path — what it does)

### Auth

- `proxy.ts` — root middleware: locale negotiation + session refresh + route guard
- `supabase/proxy.ts` — `updateSession`: syncs auth cookies on the response, auto-renews expired tokens
- `supabase/server.ts` — `createClient`: server session client (RSC / Server Action)
- `supabase/service.ts` — `createServiceClient`: service_role client, bypasses RLS (server-only)
- `supabase/auth/actions.ts` — login / two-step register / forgot-password server actions
- `supabase/auth/errors.ts` — `mapAuthError`: Supabase errors → restricted codes
- `lib/schemas/auth.ts` — auth form Zod schemas

### Shared HTTP and SSE transport

- `lib/transport/http.ts` — `fetchJson` and `fetchStream` check `res.ok`, use `cache: "no-store"`, support optional timeouts, and return error codes on failure. `fetchStream` uses `redirect: "manual"` and leaves the response body for the caller to stream.
- `lib/transport/sse.ts` serves the model stream and the browser hook. `splitSseEvents` splits events, `extractDataPayload` joins `data:` lines in one event, and `isDonePayload` recognizes `[DONE]`.

### Weather ingestion pipeline

- `lib/weather/pipeline.ts` — `runWeatherPipeline` (ingestion) and `runWeatherBackfill` (history backfill) share the city query, concurrent scheduling, and run logging. Ingestion prunes expired snapshots.
- `lib/weather/providers/index.ts` — `ProviderAdapter` contract + 3-provider registry
- `lib/weather/providers/open-meteo.ts` — keyless provider adapter (naive local time → UTC)
- `lib/weather/providers/openweather.ts` — OpenWeatherMap adapter
- `lib/weather/providers/weatherapi.ts` — WeatherAPI.com adapter (km/h → m/s)
- `lib/weather/mapping.ts` — provider condition codes → 8 coarse categories, unit conversions
- `lib/weather/daily.ts` — group by city-local day, today-snapshot aggregation, window helpers
- `lib/weather/actions.ts` — `refreshWeatherAction` / `backfillWeatherAction` (admin manual trigger)
- `lib/weather/admin.ts` — admin whitelist (`isAdminEmail`)
- `lib/weather/city-actions.ts` — city create/delete (admin + service write, FK cascade clears data)
- `lib/weather/city-queries.ts` — `listActiveCities` reads active cities in English-name order for the forecast and history pages
- `lib/weather/resolve-city.ts` — resolve `?city=` to a unique city and normalize the URL
- `lib/weather/pagination.ts` — `fetchPage`: appends `range` to a Supabase query and returns that page's rows + total (server-side URL pagination for cities/logs)
- `lib/weather/view-types.ts` — DB row types asserted at the view boundary (no generated Database types)
- `lib/weather/errors.ts` — action error classes (WeatherError / CityError)

### Shared AI/ReAct base (`lib/agent-core/`, used by both agents)

- `chat.ts` — OpenAI-compatible chat primitives: `assertPublicBaseUrl` (SSRF preflight), wire message/tool conversion, request-body building, response parsing
- `chat-stream.ts` — `chatCompletionStream`: streaming chat (SSE / single-JSON degrade) + delta/tool/done events
- `react.ts` — ReAct kernel: `safeParseJson` / `mergeUsage` / `executeToolCalls` (bad calls fed back for self-correction)
- `react-stream.ts` — `runReActLoopStream`: streamed ReAct loop (delta / thought / rollback / tool / result, signal-cancellable)
- `orchestrator.ts` — `runSupervisedStream`: generic "supervisor + specialists" orchestration (specialists wrapped as `delegate_<agentId>` tools, events carry agentId, only the supervisor's delta streams out)
- `ssrf.ts` — SSRF protection (https only + private/reserved block + DNS re-check)
- `dns.ts` — single DNS-resolution entry (`resolveHostAll`, test-mockable)

### Data model (shared Zod, frontend + backend)

- `lib/schemas/weather.ts` — canonical `NormalizedWeather` (UTC ISO times, metric units, original condition codes + coarse category)
- `lib/schemas/city.ts` — city form schema
- `lib/schemas/forecast-agent.ts` — prediction row types, `METRICS` id constants, ReAct trace schema (with `agent_id`), Markdown validation (`validateMarkdownDoc`)
- `lib/schemas/agent-core.ts` — generic AI wire schemas (`chatResponseSchema` / `chatUsageSchema`, external AI responses)
- `lib/schemas/ai.ts` — model config schema, `/models` response schema
- `lib/schemas/ai-agent.ts` — conversation message / chat request body / delete-conversation schemas
- `lib/schemas/a2ui.ts` — a2ui v0.9 card message envelope schemas (zod v4)
- `lib/schemas/a2ui-catalog.ts` — MetricTile component schema (zod v3, same source as @a2ui/web_core's runtime)
- `lib/schemas/pagination.ts` — `?page=` normalization schema + `totalPages` (shared FE/BE)

### Shared streaming route helpers

- `app/api/ai-agent/` contains the Next.js entry points that export the corresponding `POST` handlers from the root `api/ai-agent/` directory.
- `api/ai-agent/shared/route-helpers.ts` — `requireUser` / `readJsonBody` / `createSseResponse` / `SSE_RESPONSE_HEADERS`

### ForecastAgent

- `api/ai-agent/forecast/handler.ts` handles `POST /api/ai-agent/forecast`, verifies the session and request body, forwards the client's `AbortSignal`, and sends forecast events as SSE.
- `lib/forecast-agent/stream/stream.ts` — `runForecastAgentStream` is the SSE entry point for forecast generation. It deduplicates and claims requests, runs the ensemble and agents, validates the result, and writes the final state.
- `lib/forecast-agent/common/forecast-events.ts` — forecast SSE event types shared by the orchestrator and browser hook
- `lib/forecast-agent/db/db.ts` — persistence primitives: `readForecast` / `claimPending` (23505 → read back; legacy failed → pending) / `settleRow` / `buildSourceInputs` / `isWithinRetryCooldown` (5 min)
- `lib/forecast-agent/engine/ensemble.ts` — deterministic ensemble: weighted mean / PoP / majority vote / range / confidence / risk flags
- `lib/forecast-agent/engine/weights.ts` — source weights: prior + consistency + truth MAE, α/β/γ blend (rolling window aligned to Asia/Tokyo)
- `lib/forecast-agent/engine/divergence.ts` — source-divergence detection (precip / condition / temperature spread), forces `query_source` verification in the prompt
- `lib/forecast-agent/engine/truth.ts` — reference-truth backfill (median of 3 providers' history → `weather_truth`, pruned to 31 days)
- `lib/forecast-agent/agent/prompt.ts` — split per agent: `buildSupervisorMessages` / `buildReconcileMessages` / `buildRiskMessages` + shared `buildContext` / `divergenceBlock` / `formatMetricValue`
- `lib/forecast-agent/agent/prompt-text.ts` — prompt localization table `TEXTS` (zh/en)
- `lib/forecast-agent/agent/specialists.ts` — specialist roster: `buildSupervisorConfig` / `buildReconcileSpecialist` / `buildRiskSpecialist`
- `lib/forecast-agent/agent/tools.ts` — read-only tool registry: `query_source` (arguments validated by JSON-schema + Zod)
- `lib/forecast-agent/common/errors.ts` — `ForecastAgentErrorCode` external contract (no-model / retry-cooldown / insufficient-data / provider / parse / consistency / react-loop / generic)
- `lib/model-config.ts` — per-email localStorage model config + `/models` listing

### AI assistant chat

- `api/ai-agent/chat/handler.ts` handles `POST /api/ai-agent/chat`, authenticates and validates the request, atomically appends the user message, and collects tool results from the main agent's ReAct loop. It sends the final SSE events after saving the reply and card.
- `lib/ai-agent/agent/prompt.ts` — main-agent system prompt (identity / intent routing / hard rules) + history → wire
- `lib/ai-agent/agent/tools.ts` — main-agent tools: `query_city` / `query_sources` / `query_weather_history` / `query_forecast` / `generate_forecast` (delegates to the sub-agent)
- `lib/ai-agent/a2ui/forecast-card.ts` — authoritative tool observation → a2ui card message templating (`buildForecastCardMessages`)
- `lib/ai-agent/a2ui/capture.ts` — tool-observation accumulation inside the streaming loop (`reduceToolEvent`)
- `lib/ai-agent/common/chat-events.ts` — chat SSE event contract `ChatSseEvent`
- `lib/ai-agent/common/errors.ts` — conversation-action error codes (`ConversationActionErrorCode`)
- `lib/ai-agent/db/conversation-actions.ts` — conversation create/delete server actions

### Pages & components

- `components/notlogin/` uses two rows for narrow landing navigation. The header and footer load decorative logos at their display sizes and show the brand names as adjacent text.
- The log-in, sign-up, and password recovery pages share `components/auth/presets/auth-card.tsx`, which shows WeatherMind as visible text in the toolbar.
- All three auth forms share `components/auth/presets/email-field.tsx`. Registration and password recovery lock the address during code verification.
- `app/[locale]/layout.tsx` uses Geist for body text and loads Geist Mono on demand for charts, tables, and code blocks.
- `app/[locale]/dashboard/ai-agent/page.tsx` — AI assistant page RSC: conversation list + current conversation's initial messages, `?id=` canonical redirect
- `app/[locale]/dashboard/ai-agent/setup/page.tsx` — unconfigured-model hint page (client-redirected here)
- `components/dashboard/ai-agent/` — chat views: `ai-agent-view` (main view) / `conversation-list` (sidebar) / `chat-panel` (message stream + input) / `message-bubble` / `a2ui-card` (renders a2ui cards) / `a2ui-catalog` (MetricTile catalog)
- Enter sends a chat message, Shift+Enter inserts a line break, and Enter during input method composition preserves the draft.
- `app/[locale]/dashboard/forecast/page.tsx` — forecast page RSC: single-city current weather + latest run (no preloaded forecast row — the client streams it)
- `components/dashboard/forecast/forecast-view.tsx` — forecast client view: city switch / refresh / trigger ForecastAgent via SSE stream
- `components/dashboard/forecast/forecast-agent-card.tsx` — result card: metric icon grid + streaming Markdown body (`## Reasoning` / `## Forecast`); legacy structured rows fall back to summary/points/advice
- `components/dashboard/forecast/forecast-metrics-grid.tsx` — 9 authoritative metric icon cards (high/low/PoP/precip level/condition/wind/humidity/confidence/risk)
- `components/dashboard/forecast/forecast-reasoning-card.tsx` — multi-agent reasoning timeline card (grouped by `agent_id`), streams live
- `components/dashboard/forecast/forecast-card-shell.tsx` — shared card shell (tone / status dot / phase label)
- `components/dashboard/forecast/weather-city-card.tsx` — current-weather card for the city's three providers
- `components/dashboard/weather-source-display.ts` — provider colors and display order shared by the forecast card and history page
- `components/ui-preset/markdown.tsx` — Markdown renderer (react-markdown + remark-gfm), styled with shadcn tokens
- `hooks/use-sse-stream.ts` — shared SSE transport hook (state machine + AbortController + error-code mapping), shared by `useForecastStream` / `useChatStream`
- `hooks/use-forecast-stream.ts` — forecast streaming hook (`delta` → Markdown, `thought`/`tool` → steps, `rollback` trims thought text, `duplicate`/`done` finalize and regroup)
- `hooks/use-chat-stream.ts` — chat streaming hook (`delta` accumulation / `rollback` trim / `a2ui` stash / `done` finalize)
- `hooks/use-model-config.ts` / `hooks/use-element-height.ts` — model-config subscription / left-card height observation
- `hooks/use-paginated-navigation.ts` — server-side URL pagination navigation (writes the query string then router.push, preserving baseQuery)
- `app/[locale]/dashboard/history/page.tsx` — history page RSC: last 7 days of daily snapshots
- `components/dashboard/history/history-view.tsx` — history table + charts
- `components/dashboard/history/history-charts.tsx` — groups temperature and precipitation by city-local date and averages the providers available on each day.
- `app/[locale]/dashboard/cities/page.tsx` — city list page (`?page=` pagination); `components/dashboard/cities/*` — list + add/delete dialog
- `app/[locale]/dashboard/logs/page.tsx` — run-logs page (admin, `weather_runs` pagination); `components/dashboard/logs/logs-view.tsx`
- `app/[locale]/dashboard/settings/page.tsx` — settings page; `components/dashboard/settings/model-config-card.tsx` — model config form
- `app/[locale]/dashboard/page.tsx` + `components/dashboard/home/dashboard-home-view.tsx` — home overview (welcome banner + feature entry cards)
- `components/ui-preset/data-table.tsx` / `table-pagination.tsx` — generic read-only table + pagination bar (fixed page size of 20)
- `app/[locale]/dashboard/layout.tsx` — dashboard layout (sidenav + login guard)
- `i18n/routing.ts` — next-intl routing (zh default / en)

### Scheduled tasks & CI

- `scripts/weather-cron.ts` — daily ingestion entry: run pipeline + clear predictions + backfill truth; exits non-zero when everything failed
- `.github/workflows/weather-cron.yml` — daily 15:00 UTC (JST midnight), injects secrets, runs collection
- `.github/workflows/ci.yml` runs type checks, lint, and build, and uploads coverage to Codecov. Project and changed-line coverage must each reach 80%.
- `test/` — Vitest tests mirror source paths. For example, `test/lib/transport/http.test.ts` covers `lib/transport/http.ts`.
- `.github/workflows/stryker.yml` runs PR mutation tests on changed files on the whitelist with a corresponding test, including the shared Agent API route helper. The mutation score must reach 80%.

### Database (`supabase/migrations/`, run in order)

- `0001_weather.sql` — cities / weather_current / weather_runs + 8 Japanese city seeds
- `0002_weather_daily.sql` — daily snapshot table (unique city×source×day)
- `0003_rls.sql` — enable RLS: authenticated read-only
- `0004_remove_weather_forecast.sql` — legacy only: drop the deprecated weather_forecast table
- `0005_email_registered.sql` — `is_email_registered` RPC (registration pre-check, service_role only)
- `0006_forecast_agent.sql` — predictions table (unique city×day) + truth table
- `0007_forecast_agent_locale.sql` — predictions gain locale; unique key becomes city×day×locale
- `0008_forecast_agent_tokens.sql` — predictions gain token-usage columns
- `0009_forecast_agent_react_trace.sql` — predictions gain `react_trace` jsonb (ReAct thought/action steps, with `agent_id`)
- `0010_forecast_agent_markdown.sql` — predictions gain `markdown_body` text (the pure-Markdown output; legacy structured rows keep null)
- `0011_city_timezone_check.sql` — `cities.timezone` CHECK = `'Asia/Tokyo'` (timezone invariant: weight window / truth rotation are hard-coded to Tokyo)
- `0012_forecast_agent_failed_at.sql` — predictions gain `failed_at` (failure-cooldown timer, replaces the removed daily quota)
- `0013_ai_conversations.sql` — `ai_conversations` conversation table (user_id isolation + messages jsonb, RLS select per user)
- `0014_append_conversation_message.sql` — `append_conversation_message` atomic message-append RPC (single UPDATE at the row level, no lost writes under concurrency)

## Getting Started

```bash
pnpm install
cp .env.example .env.local   # fill in Supabase connection and provider keys, see below
```

1. In the Supabase Dashboard SQL Editor, run the migrations in `supabase/migrations/` in order from `0001` to `0014`.
2. Run `pnpm dev` and register an account. In the dashboard, configure an OpenAI-compatible model in Settings, then open Forecast or AI Assistant.
3. Run `pnpm typecheck`, `pnpm lint`, and `pnpm test` to verify your local setup. See `.github/workflows/ci.yml` for the CI configuration.

### Environment Variables

| Variable | Purpose |
| --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Supabase connection (public, RLS-guarded) |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only service_role key for pipeline writes / city add-delete; **no `NEXT_PUBLIC_` prefix, never import in client code** |
| `OPENWEATHER_API_KEY` | OpenWeatherMap provider (server-side) |
| `WEATHERAPI_API_KEY` | WeatherAPI.com provider (server-side) |

## Conventions

- Error handling: server actions / the pipeline return result objects with restricted codes, **never throw across the RPC boundary**; clients throw the matching Error class on `!ok` to drive toasts
- Zod only at trust boundaries (external responses / forms / route params), prefer `safeParse`; trusted internal data is not parsed
- Weather provider and model requests use `fetchJson` or `fetchStream` in `lib/transport/http.ts`. The browser connects to the app's SSE endpoints through `hooks/use-sse-stream.ts`.
- Writes via service_role, reads via authenticated + RLS; `supabase/service.ts` is server-only import
- Copy lives in `i18n/messages/{zh,en}.json`; navigate with `Link` / `useRouter` from `@/i18n/navigation`
- Logic code uses concise Simplified-Chinese comments; commits use Conventional Commits
