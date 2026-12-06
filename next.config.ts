import type { NextConfig } from "next"
import createNextIntlPlugin from "next-intl/plugin"

const withNextIntl = createNextIntlPlugin()

const nextConfig: NextConfig = {
  // 保留代理的原请求 URL，避免回环地址被归一成 localhost 后将语言重写误当成跨站请求。
  skipProxyUrlNormalize: true,
}

export default withNextIntl(nextConfig)
