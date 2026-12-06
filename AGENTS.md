<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know
This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## 提交规范

所有 Git 提交标题统一使用 `fix(模块): 中文说明` 格式，括号内填写实际改动的模块，冒号后空一格，用简体中文概括改动，例如 `fix(weather): 修正天气采集时间`。

## 项目与源码入口

WeatherMind 使用 Next.js App Router、React 19、TypeScript strict、Tailwind 4、shadcn/ui、Supabase 和 pnpm。跨目录导入使用 `@/*`。

- `app/[locale]/` 存放本地化页面。中文默认无前缀，英文使用 `/en`。文案维护在 `i18n/messages/`，本地化导航使用 `@/i18n/navigation`。
- `app/api/` 存放 Next.js 路由入口，接口实现在根目录 `api/` 下按业务组织。`api/ai-agent/chat/` 和 `api/ai-agent/forecast/` 分别处理聊天和预报，`api/ai-agent/shared/` 存放共用的鉴权、请求解析与 SSE 响应工具。
- `lib/weather/` 负责天气源适配、采集、聚合与天气数据查询，定时任务入口是 `scripts/weather-cron.ts`。`lib/transport/` 存放天气源和模型请求共用的 HTTP 封装与 SSE 帧解析。
- `lib/agent-core/` 提供两个 Agent 共用的模型调用、ReAct 和编排。`lib/forecast-agent/` 负责确定性集成与流式解读，`lib/ai-agent/` 负责助手对话、工具与会话持久化。
- `supabase/` 管理会话、认证、受信写入与数据库迁移。`lib/schemas/` 存放前后端共用的 Zod schema。
- 逻辑注释用简体中文。函数或组件的职责用一句话概括，复杂算法、边界和转换写清原因。更新逻辑时同步修订注释，临时方案说明原因与后续处理。

## 请求、鉴权与表单

- 统一使用原生 `fetch`。天气源与模型端点请求走 `lib/transport/http.ts` 的 `fetchJson` 或 `fetchStream`，新数据源按 `lib/weather/providers/` 的适配器契约注册。先判断 `res.ok`，捕获网络异常并返回明确的错误或兜底。客户端查询走 TanStack Query 的 `queryFn`，服务端按接口时效设置缓存或 `next.revalidate`、`next.tags`。
- `/api` 路由自行鉴权，按预报接口的做法使用会话 `createClient()` 和 `getUser()`。`createServiceClient()` 持有 `service_role`，仅在服务端用于受信写入。
- 在外部 API、环境变量、路由参数、表单和远程配置等信任边界使用 Zod。优先 `safeParse`，允许直接抛错时用 `parse`。在 `lib/schemas/` 维护共享 schema，通过 `z.infer` 推导类型，校验一次后将结果传入内部逻辑。
- 表单在 `QueryClientProvider` 下使用 TanStack Form 和 TanStack Query。将共享 schema 传给 `useForm` 的 `validators`，通过 `useMutation` 提交，用 `isPending` 和 `isError` 控制反馈。编辑表单通过 `useQuery` 获取并映射初始值，显式处理加载状态。

## 界面与交互

- 保持现有浅色主题。优先复用 `components/ui/` 的 shadcn/ui 原语和 `components/ui-preset/` 的项目组件。常规调整用 `variant`、`size` 和 `className`，用 `cn()` 合并类名。共享变体定义在组件内，颜色与明暗样式使用 `app/globals.css` 的主题变量。
- 天气界面优先呈现地点、时间、关键数值与单位，以及实际需要关注的警报。文案服务于理解或操作，强调色用来提示状态和主要操作。新增交互时核对小屏布局、键盘焦点、对比度及适用的加载、空数据和错误状态。

## Agent 提示词

按角色、背景、任务、约束、输出的顺序组织所需小节。说明能力边界、上下文来源和执行顺序，把限制集中在约束层。用短指令定义可验证的输出语言、格式和长度，完成后检查任务目标是否明确、约束是否可执行、输出是否可验证。

## 测试与验证

- 使用 Vitest。测试在根目录 `test/` 镜像源码路径，例如 `test/lib/transport/http.test.ts` 对应 `lib/transport/http.ts`。共享夹具和初始化文件也放在 `test/`，测试环境和入口由 `vitest.config.ts` 管理。
- 覆盖复杂纯函数、Zod 边界、请求失败与兜底，以及关键链路。组件测试用 Testing Library 验证用户行为，优先 `getByRole`，等待元素时用 `findBy*`。集成测试按需挂载 `QueryClientProvider`，使用 `vi.mock` 和 `vi.fn` 模拟边界，在 `beforeEach` 清理 mock 调用记录。
- 提交前运行 `pnpm test`，按改动运行 `pnpm lint` 和 `pnpm typecheck`。修改 `lib/` 业务逻辑时运行 `pnpm test:coverage`。覆盖率统计 `lib/`、`supabase/` 与 `api/ai-agent/shared/route-helpers.ts`，Codecov 按 `codecov.yml` 的 `target: auto` 和 `threshold: 1%` 检查回归。
- 本地 Stryker 仅在用户明确要求时运行。为源码新增测试时更新 `stryker.config.json` 的 `mutate` 白名单。PR 流程仅检查白名单内、发生变更且在 `test/` 下有对应测试的源码，门槛为 80%。变异存活时补关键断言或拆分用例。

## 开发文档同步

改动应用源码、数据库迁移、采集脚本、`proxy.ts`、Next.js 或测试配置、GitHub Actions 时，同步维护 `docs/developer-zh.md`、`docs/developer-en.md`、`docs/quickstart-zh.md` 和 `docs/quickstart-en.md` 的对应条目。以源码、测试和本地框架指南为编码依据。中英文保持对应，记录模块职责、关键接口、依赖与数据流等稳定信息。
