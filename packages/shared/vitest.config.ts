import { config } from "dotenv";
import { defineConfig } from "vitest/config";

config({ path: "../../.env" });

export default defineConfig({
  test: {
    dir: "./src",
    pool: "forks",
    maxWorkers: 1,
    include: ["**/__tests__/**/*.test.ts"],
    server: {
      deps: {
        inline: [],
      },
    },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts", "src/**/__tests__/**"],
    },
  },
});
