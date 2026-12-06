import { describe, expect, it } from "vitest"

import { shouldSendChatOnEnter } from "@/lib/ai-agent/common/chat-keyboard"

describe("shouldSendChatOnEnter", () => {
  it.each([
    ["Enter", false, false, 13, true],
    ["Enter", true, false, 13, false],
    ["Enter", false, true, 13, false],
    ["Enter", false, false, 229, false],
    ["a", false, false, 65, false],
  ])(
    "处理 %s（Shift=%s，输入法组字=%s，键码=%s）",
    (key, shiftKey, isComposing, keyCode, expected) => {
      expect(shouldSendChatOnEnter({ key, shiftKey, isComposing, keyCode })).toBe(
        expected
      )
    }
  )
})
