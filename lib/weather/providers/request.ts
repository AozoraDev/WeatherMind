import { z } from "zod"

import type { CityPoint, WeatherSource } from "@/lib/schemas/weather"
import { fetchJson } from "@/lib/transport/http"

import type { AdapterErrorCode } from "./index"

// 供应商的自由文本可能含密钥，只接受数字形式的受限错误码。
const providerCode = z
  .union([
    z.number(),
    z
      .string()
      .regex(/^\d{3,6}$/)
      .transform(Number),
  ])
  .pipe(z.number().int().min(100).max(999_999))
const providerErrorSchema = z.union([
  z.object({ cod: providerCode }).transform(({ cod }) => cod),
  z
    .object({ error: z.object({ code: providerCode }) })
    .transform(({ error }) => error.code),
])

// 请求天气数据，并为 HTTP、网络及后续数据校验失败提供同一组脱敏日志字段。
export async function fetchProviderJson(
  source: WeatherSource,
  city: CityPoint,
  url: string,
  date?: string
) {
  const context = {
    source,
    city: city.nameEn,
    endpoint: new URL(url).pathname,
    ...(date && { date }),
  }

  function fail(
    error: AdapterErrorCode,
    http?: { httpStatus: number; providerCode?: number }
  ) {
    console.warn("天气源请求失败", { ...context, error, ...http })
    return { ok: false, error } as const
  }

  // 限制读取错误响应体的耗时，避免诊断拖住单城采集。
  const result = await fetchJson(url, undefined, 15_000, async (response) => {
    const body: unknown = await response.json().catch(() => undefined)
    const parsed = providerErrorSchema.safeParse(body)
    fail("http", {
      httpStatus: response.status,
      ...(parsed.success && { providerCode: parsed.data }),
    })
  })
  if (!result.ok) {
    if (result.error === "network") fail(result.error)
    return result
  }
  return { ...result, fail }
}
