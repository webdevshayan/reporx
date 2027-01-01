import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  // Next's tsconfig uses jsx:"preserve"; vitest's esbuild needs the automatic
  // runtime to execute page components in the render test (SEO meta test).
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // The real package throws outside a react-server bundling context.
      "server-only": path.resolve(import.meta.dirname, "test/helpers/empty-module.ts"),
      "client-only": path.resolve(import.meta.dirname, "test/helpers/empty-module.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    environment: "node",
    pool: "forks",
    setupFiles: ["test/helpers/vitest-setup.ts"],
    // Each test file gets its own forked worker + module graph, so DB env
    // mutation in one file cannot leak into another.
    isolate: true,
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
