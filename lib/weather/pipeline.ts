import type { SupabaseClient } from "@supabase/supabase-js"

import type {
  CityPoint,
  NormalizedWeather,
  WeatherSource,
} from "@/lib/schemas/weather"
import { createServiceClient } from "@/supabase/service"
import {
  daysAgoLocalDateKey,
  recentWindow,
  todayAggregate,
} from "@/lib/weather/daily"
import {
  providers,
  type AdapterErrorCode,
  type HistoryDay,
  type ProviderAdapter,
} from "@/lib/weather/providers"

export type RunStatus = "success" | "partial" | "failed"
export type RunTrigger = "manual" | "cron"
// 单格失败原因：adapter 层错误码 + DB 落库错误
export type CellError = AdapterErrorCode | "db"

export type RunSummary = {
  runId: string
  status: RunStatus
  trigger: RunTrigger
  totalCells: number
  succeeded: number
  failed: number
  errors: { city: string; source: WeatherSource; error: CellError }[]
}

// cities 表行（snake_case）类型来源；无生成 Database 类型，边界处本地断言
type CityRow = {
  id: string
  name_ja: string
  name_en: string
  latitude: number
  longitude: number
  timezone: string
}

function toCityPoint(row: CityRow): CityPoint {
  return {
    id: row.id,
    nameJa: row.name_ja,
    nameEn: row.name_en,
    latitude: row.latitude,
    longitude: row.longitude,
    timezone: row.timezone,
  }
}

// 单格落库：实时 upsert + 每日快照 upsert；任一失败抛错，由外层降级为该格 db 失败
async function writeCell(
  supabase: SupabaseClient,
  city: CityPoint,
  data: NormalizedWeather
): Promise<void> {
  const now = new Date().toISOString()

  const { error: currentError } = await supabase.from("weather_current").upsert(
    {
      city_id: city.id,
      source: data.source,
      observed_at: data.current.observedAt,
      temperature: data.current.temperature,
      feels_like: data.current.feelsLike ?? null,
      humidity: data.current.humidity ?? null,
      pressure: data.current.pressure ?? null,
      wind_speed: data.current.windSpeed,
      wind_direction: data.current.windDirection ?? null,
      precipitation: data.current.precipitation,
      condition_code: data.current.conditionCode,
      condition_label: data.current.conditionLabel,
      condition_category: data.current.conditionCategory,
      raw: data.raw,
      updated_at: now,
    },
    { onConflict: "city_id,source" }
  )
  if (currentError) throw new Error(currentError.message)

  // 预报缺当天数据时以实时数据兜底，temperature 始终取实时温度。
  const day = todayAggregate(
    city.timezone,
    data.fetchedAt,
    data.forecast,
    data.current
  )
  await writeDailyRow(
    supabase,
    city,
    data.source,
    day,
    data.current.temperature
  )
}

// 单日天气快照按城市、数据源和日期覆盖已有记录。
async function writeDailyRow(
  supabase: SupabaseClient,
  city: CityPoint,
  source: WeatherSource,
  day: HistoryDay,
  temperature: number
): Promise<void> {
  const { error } = await supabase.from("weather_daily").upsert(
    {
      city_id: city.id,
      source,
      day: day.day,
      high_temp: day.highTemp,
      low_temp: day.lowTemp,
      temperature,
      precipitation: day.precipitation,
      condition_code: day.conditionCode,
      condition_label: day.conditionLabel,
      condition_category: day.conditionCategory,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "city_id,source,day" }
  )
  if (error) throw new Error(error.message)
}

// 运行收尾维护：清理 7 天前的每日快照维持窗口，保持表有界。
// 尽力而为：失败由调用方 catch 记录，不影响运行终态与 weather_runs
async function cleanupAfterRun(
  supabase: SupabaseClient,
  cities: CityPoint[]
): Promise<void> {
  for (const city of cities) {
    const cutoff = daysAgoLocalDateKey(city.timezone, 6)
    const { error } = await supabase
      .from("weather_daily")
      .delete()
      .eq("city_id", city.id)
      .lt("day", cutoff)
    if (error) throw new Error(error.message)
  }
}

// 回填窗口内逐日落库，非空的 temperature 列取高低温均值。
async function writeBackfill(
  supabase: SupabaseClient,
  city: CityPoint,
  source: WeatherSource,
  days: HistoryDay[]
): Promise<void> {
  for (const day of days) {
    await writeDailyRow(
      supabase,
      city,
      source,
      day,
      (day.highTemp + day.lowTemp) / 2
    )
  }
}

// 处理一个城市和数据源的组合，保留适配器错误与落库错误的区别。
async function updateCell(
  supabase: SupabaseClient,
  city: CityPoint,
  provider: ProviderAdapter,
  backfillDays: number | null
): Promise<CellError | null> {
  try {
    let write: Promise<void>
    if (backfillDays === null) {
      const result = await provider.fetchCurrentAndForecast(city)
      if (!result.ok) return result.error
      write = writeCell(supabase, city, result.data)
    } else {
      const result = await provider.fetchDailyHistory(city, backfillDays)
      if (!result.ok) return result.error
      // 按城市本地日期过滤，防止数据源返回窗口之外的日期。
      const { from, to } = recentWindow(city.timezone, backfillDays)
      const days = result.daily.filter(
        (day) => day.day >= from && day.day <= to
      )
      write = writeBackfill(supabase, city, provider.source, days)
    }

    try {
      await write
      return null
    } catch {
      return "db"
    }
  } catch {
    return "parse"
  }
}

// 采集和回填共用城市查询、并发调度、结果统计与运行日志。
async function runWeatherJob(
  trigger: RunTrigger,
  backfillDays: number | null
): Promise<RunSummary> {
  // 定时任务没有用户会话，管理员和定时任务均通过受信客户端写入。
  const supabase = createServiceClient()
  const { data: cityRows, error: cityError } = await supabase
    .from("cities")
    .select("*")
    .eq("is_active", true)
    .order("name_en")

  const cities = cityError
    ? []
    : ((cityRows ?? []) as CityRow[]).map(toCityPoint)
  const runId = await openRun(supabase, trigger)
  const results = await Promise.all(
    cities.flatMap((city) =>
      providers.map(async (provider) => {
        const error = await updateCell(supabase, city, provider, backfillDays)
        return error === null
          ? null
          : { city: city.nameEn, source: provider.source, error }
      })
    )
  )
  const errors = results.filter((cell) => cell !== null)
  const total = results.length
  const failed = errors.length
  const succeeded = total - failed

  if (backfillDays === null && cities.length > 0) {
    // 仅常规采集清理过期快照，清理失败不影响运行终态。
    await cleanupAfterRun(supabase, cities).catch((error: unknown) => {
      console.error("清理历史天气数据失败，将于下一次运行重试", error)
    })
  }

  const status: RunStatus =
    cities.length === 0
      ? "failed"
      : failed === 0
        ? "success"
        : succeeded === 0
          ? "failed"
          : "partial"
  const firstFailure = errors[0]
  const firstError =
    cities.length === 0
      ? (cityError?.message ?? "no active cities")
      : firstFailure
        ? `${firstFailure.city}/${firstFailure.source}:${firstFailure.error}`
        : null
  await finalizeRun(supabase, runId, status, {
    total,
    succeeded,
    failed,
    firstError,
  })

  return {
    runId,
    status,
    trigger,
    totalCells: total,
    succeeded,
    failed,
    errors,
  }
}

// 采集每个启用城市的实时天气和当日快照。
export async function runWeatherPipeline(
  trigger: RunTrigger
): Promise<RunSummary> {
  return runWeatherJob(trigger, null)
}

// 手动回填近 days 天（含今天）的每日快照。
export async function runWeatherBackfill(days: number): Promise<RunSummary> {
  return runWeatherJob("manual", days)
}

// 登记一次运行（running 状态），返回 runId
async function openRun(
  supabase: SupabaseClient,
  trigger: RunTrigger
): Promise<string> {
  const { data } = await supabase
    .from("weather_runs")
    .insert({ status: "running", trigger })
    .select("id")
    .single()
  return data?.id ?? ""
}

// 更新运行终态与计数
async function finalizeRun(
  supabase: SupabaseClient,
  runId: string,
  status: RunStatus,
  counts: {
    total: number
    succeeded: number
    failed: number
    firstError: string | null
  }
): Promise<void> {
  if (!runId) return
  await supabase
    .from("weather_runs")
    .update({
      status,
      total_cells: counts.total,
      succeeded_cells: counts.succeeded,
      failed_cells: counts.failed,
      error: counts.firstError,
      finished_at: new Date().toISOString(),
    })
    .eq("id", runId)
}
