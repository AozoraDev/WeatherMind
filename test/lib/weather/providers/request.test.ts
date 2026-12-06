import { afterEach, expect, it, vi } from "vitest"

import { fetchProviderJson } from "@/lib/weather/providers/request"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("丢弃错误码字段中的非数字内容和请求查询参数", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ cod: "response-secret" }, { status: 403 })
    )
  )

  await expect(
    fetchProviderJson(
      "openweather",
      {
        id: "c1",
        nameJa: "東京",
        nameEn: "Tokyo",
        latitude: 35.6762,
        longitude: 139.6503,
        timezone: "Asia/Tokyo",
      },
      "https://api.openweathermap.org/data/2.5/weather?appid=request-secret"
    )
  ).resolves.toEqual({ ok: false, error: "http" })

  expect(warn.mock.calls.map(([, context]) => context)).toEqual([
    {
      source: "openweather",
      city: "Tokyo",
      endpoint: "/data/2.5/weather",
      error: "http",
      httpStatus: 403,
    },
  ])
  expect(JSON.stringify(warn.mock.calls)).not.toContain("-secret")
})
