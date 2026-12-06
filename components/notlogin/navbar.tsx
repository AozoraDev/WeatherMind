import { CircleUserRound, LogIn } from "lucide-react"
import Image from "next/image"
import { getTranslations } from "next-intl/server"

import icon from "@/assets/imgs/WeatherMind.png"
import { ButtonBlue } from "@/components/ui-preset/button"
import { LanguageToggle } from "@/components/ui-preset/language-toggle"
import { Link } from "@/i18n/navigation"

// 顶部导航栏：窄屏将登录和注册入口放在第二行，宽屏合并为一行。
export async function Navbar() {
  const t = await getTranslations("nav")

  return (
    <header className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b px-4 py-2 sm:h-14 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:py-0">
      <div className="flex min-w-0 items-center gap-2">
        <Image
          src={icon}
          alt=""
          width={28}
          height={28}
          className="size-7 shrink-0"
        />
        <span className="text-xl font-bold wrap-anywhere text-[#2563eb] sm:text-2xl">
          WeatherMind
        </span>
      </div>

      <LanguageToggle />
      <nav className="col-span-2 flex flex-wrap items-center justify-end gap-2 sm:col-span-1">
        {/* 登录入口：渲染成 Link 跳转登录页，保持按钮样式与语义 */}
        <ButtonBlue
          size="lg"
          nativeButton={false}
          render={<Link href="/login" />}
        >
          <CircleUserRound aria-hidden="true" />
          {t("login")}
        </ButtonBlue>
        {/* 注册入口：渲染成 Link 跳转注册页，保持按钮样式与语义 */}
        <ButtonBlue
          size="lg"
          nativeButton={false}
          render={<Link href="/register" />}
        >
          <LogIn aria-hidden="true" />
          {t("register")}
        </ButtonBlue>
      </nav>
    </header>
  )
}
