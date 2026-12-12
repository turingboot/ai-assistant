import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Local data and build outputs may contain copied third-party test suites.
    exclude: [...configDefaults.exclude, "{data,.tmp,tmp,dist,.venv}/**"],
  },
});
