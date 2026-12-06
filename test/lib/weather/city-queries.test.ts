import { createClient } from "@supabase/supabase-js"
import { describe, expect, it, vi } from "vitest"

import { listActiveCities } from "@/lib/weather/city-queries"
import type { CityRow } from "@/lib/weather/view-types"

const CITY: CityRow = {
  id: "tokyo",
  name_ja: "東京",
  name_en: "Tokyo",
  latitude: 35.68,
  longitude: 139.76,
  timezone: "Asia/Tokyo",
  is_active: true,
}

// 保留 Supabase 的真实查询构造，只模拟发送请求与接收响应。
function createTestSession(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response)
  const session = createClient("https://supabase.example", "test-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch },
  })

  return { session, fetch }
}

describe("listActiveCities", () => {
  it("读取启用城市的全部字段，并按英文名升序查询", async () => {
    const { session, fetch } = createTestSession(Response.json([CITY]))

    await expect(listActiveCities(session)).resolves.toEqual([CITY])

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url] = fetch.mock.calls[0]
    const request = new URL(String(url))
    expect(request.pathname).toBe("/rest/v1/cities")
    expect(Object.fromEntries(request.searchParams)).toEqual({
      select: "*",
      is_active: "eq.true",
      order: "name_en.asc",
    })
  })

  it("查询失败时返回空列表", async () => {
    const error = Response.json({ message: "unavailable" }, { status: 500 })
    const { session } = createTestSession(error)

    await expect(listActiveCities(session)).resolves.toEqual([])
  })
})
