// 只在普通回车时发送消息，键码 229 兼容旧版 Safari 提前结束输入法组字的情况。
export function shouldSendChatOnEnter(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing" | "keyCode">
): boolean {
  return (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.isComposing &&
    event.keyCode !== 229
  )
}
