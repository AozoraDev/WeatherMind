import { fileURLToPath } from "node:url"

import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

// Vitest 配置：jsdom 环境 + jest-dom 断言，@ 别名对齐 tsconfig
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["test/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    setupFiles: ["./test/vitest.setup.ts"],
    coverage: {
      // v8 覆盖率：lcov 供 codecov 上传，text 供 CI 日志查看
      provider: "v8",
      reporter: ["text", "lcov"],
      reportsDirectory: "./coverage",
      // 统计 lib/、supabase/ 与聊天和预报共用的流式路由工具。
      include: ["lib/**", "supabase/**", "api/ai-agent/shared/route-helpers.ts"],
      exclude: ["test/**", "**/*.d.ts", "**/*.config.*", "**/*.sql"],
    },
  },
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
  },
})
