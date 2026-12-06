import type { AgentId } from "@/lib/agent-core/orchestrator"
import type { ForecastDbRow } from "@/lib/schemas/forecast-agent"

import type { ForecastAgentErrorCode } from "./errors"

// 预报流式编排、API 和前端 Hook 共用的 SSE 事件契约。
export type ForecastAgentPhase =
  "start" | "read" | "claim" | "ensemble" | "agent" | "validate" | "settle"

export type ForecastAgentStreamEvent =
  | { type: "status"; phase: ForecastAgentPhase }
  | { type: "delta"; text: string; agentId: AgentId } // Markdown 增量（仅主管 final 步到达前端）
  | { type: "thought"; text: string; agentId: AgentId } // 某 agent 工具步思考文字
  | { type: "rollback"; chars: number; agentId: AgentId } // 思考文字已按 delta 透传，客户端据此从 Markdown 回滚
  | { type: "tool"; name: string; args: string; result: string; agentId: AgentId } // 某 agent 的工具已执行（含观察结果）
  | { type: "agent_start"; agentId: AgentId } // 某 agent 开始（时间线开组）
  | { type: "agent_end"; agentId: AgentId; ok: boolean } // 某 agent 结束
  | { type: "duplicate"; row: ForecastDbRow } // 已存在行，不重复生成
  | { type: "done"; row: ForecastDbRow } // 成功落库后回读的行
  | { type: "error"; code: ForecastAgentErrorCode }
