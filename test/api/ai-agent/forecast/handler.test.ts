import { beforeEach, describe, expect, it, vi } from "vitest"

import { POST } from "@/app/api/ai-agent/forecast/route"
import { runForecastAgentStream } from "@/lib/forecast-agent/stream/stream"
import { createClient } from "@/supabase/server"
import { createServiceClient } from "@/supabase/service"

vi.mock("@/lib/forecast-agent/stream/stream", () => ({
  runForecastAgentStream: vi.fn(),
}))
vi.mock("@/supabase/server", () => ({ createClient: vi.fn() }))
vi.mock("@/supabase/service", () => ({ createServiceClient: vi.fn() }))

const model = {
  baseUrl: "https://api.example.com/v1",
  apiKey: "test-key",
  model: "test-model",
}
const email = "reader@example.com"
const getUser = vi.fn()
const session = { auth: { getUser } } as unknown as Awaited<
  ReturnType<typeof createClient>
>
const service = {} as ReturnType<typeof createServiceClient>

function createRequest(body: unknown) {
  return new Request("http://localhost/api/ai-agent/forecast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /api/ai-agent/forecast", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    getUser.mockResolvedValue({ data: { user: { email } } })
    vi.mocked(createClient).mockResolvedValue(session)
    vi.mocked(createServiceClient).mockReturnValue(service)
  })

  it.each([
    [null],
    [[]],
    [{}],
    [{ cityId: 1, locale: "zh", model }],
    [{ cityId: "tokyo", locale: "ja", model }],
    [{ cityId: "tokyo", locale: "en", model: null }],
  ])("拒绝无效请求体 %j，并且不启动预报", async (body) => {
    const response = await POST(createRequest(body))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "no-model" })
    expect(createServiceClient).not.toHaveBeenCalled()
    expect(runForecastAgentStream).not.toHaveBeenCalled()
  })

  it("JSON 解析失败时返回 400", async () => {
    const request = new Request("http://localhost/api/ai-agent/forecast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{",
    })

    const response = await POST(request)

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: "no-model" })
    expect(createServiceClient).not.toHaveBeenCalled()
  })

  it.each(["zh", "en"])("接受 %s 预报请求并返回进度流", async (locale) => {
    vi.mocked(runForecastAgentStream).mockImplementation(async function* () {
      yield { type: "status", phase: "start" }
    })
    const request = createRequest({ cityId: "tokyo", locale, model })

    const response = await POST(request)

    expect(response.status).toBe(200)
    expect(response.headers.get("Content-Type")).toContain("text/event-stream")
    await expect(response.text()).resolves.toBe(
      'data: {"type":"status","phase":"start"}\n\n'
    )
    expect(runForecastAgentStream).toHaveBeenCalledWith(session, service, {
      cityId: "tokyo",
      email,
      locale,
      model,
      signal: request.signal,
    })
  })

  it.each([null, { email: null }])(
    "用户 %j 缺少有效会话邮箱时返回 401",
    async (user) => {
      getUser.mockResolvedValue({ data: { user } })
      const response = await POST(
        createRequest({ cityId: "tokyo", locale: "en", model })
      )

      expect(response.status).toBe(401)
      await expect(response.json()).resolves.toEqual({ error: "unauthorized" })
      expect(createServiceClient).not.toHaveBeenCalled()
    }
  )
})
