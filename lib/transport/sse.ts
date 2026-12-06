// SSE 帧解析纯函数，由上游模型流和消费应用 SSE 的前端 Hook 共用。
// 切分完整事件、合并同一事件的 data 行并识别 [DONE]，由调用方解析数据。
// 纯函数、无副作用，便于单测与 stryker 定向变异。

// 把字节缓冲按 \n\n 拆成完整事件块；末尾未以 \n\n 收尾的部分原样返回，由调用方保留继续累积。
// 容错：接受 \r\n 行尾（window.fetch 读回的文本可能带 \r），先规整 \r\n → \n
export function splitSseEvents(buffer: string): { blocks: string[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n")
  const idx = normalized.lastIndexOf("\n\n")
  if (idx === -1) return { blocks: [], rest: normalized }
  const complete = normalized.slice(0, idx)
  const rest = normalized.slice(idx + 2)
  const blocks = complete.split("\n\n").filter((b) => b.length > 0)
  return { blocks, rest }
}

// 一个事件只产生一条消息。多行数据之间保留换行，仅去掉冒号后的一个可选空格。
export function extractDataPayload(block: string): string | null {
  const lines: string[] = []
  for (const line of block.split("\n")) {
    if (!line.startsWith("data:")) continue
    const value = line.slice("data:".length)
    lines.push(value.startsWith(" ") ? value.slice(1) : value)
  }
  return lines.length === 0 ? null : lines.join("\n")
}

// 判断 payload 是否为流结束哨兵（OpenAI 兼容接口用 data: [DONE] 收尾）
export function isDonePayload(payload: string): boolean {
  return payload.trim() === "[DONE]"
}
