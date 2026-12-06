import type { SupabaseClient } from "@supabase/supabase-js"

import type { CityRow } from "./view-types"

// 用页面的 Supabase 会话读取启用城市，按英文名排序，无数据时返回空列表。
export async function listActiveCities(
  session: SupabaseClient
): Promise<CityRow[]> {
  const { data } = await session
    .from("cities")
    .select("*")
    .eq("is_active", true)
    .order("name_en")

  return (data ?? []) as CityRow[]
}
