import { fileURLToPath } from 'node:url';
import { defineConfig, configDefaults } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^k6$/, replacement: new URL('./tests/stubs/k6.js', import.meta.url).pathname },
      { find: /^k6\/http$/, replacement: new URL('./tests/stubs/k6-http.js', import.meta.url).pathname },
      { find: /^k6\/metrics$/, replacement: new URL('./tests/stubs/k6-metrics.js', import.meta.url).pathname },
      { find: /^k6\/data$/, replacement: new URL('./tests/stubs/k6-data.js', import.meta.url).pathname },
      { find: /^k6\/execution$/, replacement: new URL('./tests/stubs/k6-execution.js', import.meta.url).pathname },
    ],
  },
  // app/backend is its own package with its own Vitest config. Fixture repos run through test-repo.mjs, and the
  // absolute path keeps a staged scenario repo's own tests/fixtures tests in.
  test: {
    include: ['tests/**/*.test.js'],
    exclude: [...configDefaults.exclude, fileURLToPath(new URL('./tests/fixtures/**', import.meta.url))],
  },
});
