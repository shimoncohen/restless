// tsc-alias leaves an alias as is when its target is missing from dist, and its baseUrl replacer can turn a package
// import into a relative path to a local folder; node then fails only at runtime.
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const ALIAS = /(?:require\(|import\(|from\s*)["']@(src|common|openapi)[/"']/;
// Stops before a query string: Prisma's generated edge loaders import `x.wasm?module` for bundlers.
const RELATIVE = /(?:require\(|import\(|from\s*)["'](\.{1,2}\/[^"'?]*)/g;

function unresolvedRelative(file, source) {
  const require = createRequire(file);
  return [...source.matchAll(RELATIVE)]
    .map(([, spec]) => spec)
    .filter((spec) => {
      try {
        require.resolve(spec);
        return false;
      } catch {
        return true;
      }
    });
}

function problems(file) {
  const source = readFileSync(join('dist', file), 'utf8');
  const alias = ALIAS.test(source) ? ['unresolved path alias'] : [];
  const relative = unresolvedRelative(resolve('dist', file), source).map((spec) => `cannot resolve ${spec}`);
  return [...alias, ...relative].map((problem) => `${file}: ${problem}`);
}

function main() {
  const files = readdirSync('dist', { recursive: true }).filter((f) => /\.m?js$/.test(f));
  const bad = files.flatMap(problems);
  if (bad.length > 0) {
    console.error(`broken imports in dist:\n${bad.join('\n')}`);
    process.exit(1);
  }
}

main();
