import type { WeatherSource } from "@/lib/schemas/weather"

// 预报卡片和历史图表共用的天气源文字配色与展示顺序。
export const SOURCE_COLORS: Record<WeatherSource, string> = {
  "open-meteo": "text-emerald-600",
  openweather: "text-sky-600",
  weatherapi: "text-amber-600",
}

export const WEATHER_SOURCES: WeatherSource[] = [
  "open-meteo",
  "openweather",
  "weatherapi",
]
