// Usage: node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url> [--runner-image <image>]
// Writes an empty scenario repo (marker, Dockerfile, CI, README) into <dir>, built for this repo's runner version.
// Exit codes: 0 ok, 1 a template could not be read or a file written, 2 usage or refusal.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RUNNER_IMAGE = 'ghcr.io/shimoncohen/restless-runner';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const USAGE = 'usage: node scripts/new-scenario-repo.mjs <dir> --name <name> --git-url <url> [--runner-image <image>]';
const NAME = /^[a-z0-9][a-z0-9-]*$/;
// Both values land in YAML, a Dockerfile and a shell step, so anything those treat specially is refused.
const GIT_URL = /^[A-Za-z0-9][^\s"'`$\\#]*$/;
const IMAGE = /^[a-z0-9][a-z0-9._/:@-]*$/;

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { name: { type: 'string' }, 'git-url': { type: 'string' }, 'runner-image': { type: 'string' } },
  });
  if (positionals.length !== 1 || !values.name || !values['git-url']) {
    throw new Error('<dir>, --name and --git-url are required');
  }
  if (!NAME.test(values.name)) throw new Error(`--name "${values.name}" must match ${NAME}`);
  const gitUrl = values['git-url'];
  const image = values['runner-image'] ?? DEFAULT_RUNNER_IMAGE;
  if (!GIT_URL.test(gitUrl) || gitUrl.includes('@@')) throw new Error(`--git-url "${gitUrl}" must match ${GIT_URL}`);
  if (!IMAGE.test(image) || image.includes('@@')) throw new Error(`--runner-image "${image}" must match ${IMAGE}`);
  const [dir] = positionals;
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`${dir} is a file, not a directory`);
  if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`${dir} exists and is not empty`);
  return { dir, name: values.name, gitUrl, image };
}

const TEMPLATE_FILES = {
  Dockerfile: 'Dockerfile',
  'ci.yml': '.github/workflows/ci.yml',
  'README.md': 'README.md',
  '.gitignore': '.gitignore',
};

// Every file is built before the first write, so a failure reading a template leaves nothing behind.
function render({ name, gitUrl, image }) {
  const vals = { NAME: name, GIT_URL: gitUrl, RUNNER_IMAGE: image };
  const fill = (text) => text.replace(/@@(NAME|GIT_URL|RUNNER_IMAGE)@@/g, (_, key) => vals[key]);
  const templates = join(ROOT, 'templates/scenario-repo');
  const runner = readFileSync(join(ROOT, 'scenarios/version.txt'), 'utf8').trim();
  return [
    ['restless-scenarios.yaml', `name: ${name}\ngitUrl: ${gitUrl}\nrunner: ${runner}\n`],
    ['scenarios/.gitkeep', ''],
    ['tests/.gitkeep', ''],
    ...Object.entries(TEMPLATE_FILES).map(([from, to]) => [to, fill(readFileSync(join(templates, from), 'utf8'))]),
  ];
}

function create(options) {
  const files = render(options);
  for (const [rel, text] of files) {
    const path = join(options.dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

function main(argv) {
  let options;
  try {
    options = parse(argv);
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    create(options);
  } catch (err) {
    console.error(`could not create the repo: ${err.message}`);
    return 1;
  }
  console.log(`created scenario repo ${options.name} in ${options.dir}`);
  return 0;
}

// Importable for DEFAULT_RUNNER_IMAGE without running.
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
