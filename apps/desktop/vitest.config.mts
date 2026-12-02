import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.spec.ts"],
    environment: "node",
    pool: "forks",
    maxWorkers: 4,
    testTimeout: 30_000,
  },
});
