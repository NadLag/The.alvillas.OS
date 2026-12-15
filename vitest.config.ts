import { fileURLToPath } from "node:url";
import { totalmem } from "node:os";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url))
    }
  },
  test: {
    // On local machines with limited memory, loading the generated client in
    // one worker per CPU can exhaust memory before the owner workflows run.
    ...(!process.env.CI && totalmem() <= 16 * 1024 ** 3 ? { maxWorkers: 2 } : {}),
    globals: false,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 120000
  }
});
