import { defineConfig } from "vitest/config";

export default defineConfig({
  // JSX in the UI tests: Preact's automatic runtime, as in tsconfig.json.
  oxc: { jsx: { runtime: "automatic", importSource: "preact" } },
  test: {
    passWithNoTests: true,
  },
});
