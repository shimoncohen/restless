const MARKER = /^\s*\/\/ restless:(begin|end) (.+?)\s*$/;
const ENDPOINT = /^(GET|HEAD|POST|PUT|PATCH|DELETE) \//;
const NAME = /^[a-z][a-z0-9-]*$/;

/** The generated sections of a requests.js: `// restless:begin <key>` to `// restless:end <key>`, not nested, each key once. */
export function parseSections(source) {
  const sections = [];
  const problems = [];
  let open;
  source.split('\n').forEach((text, i) => {
    const m = MARKER.exec(text);
    if (!m) {
      if (/restless:(begin|end)/.test(text)) problems.push(`line ${i + 1}: malformed marker "${text.trim()}" (expected "// restless:begin <key>")`);
      return;
    }
    const [, kind, key] = m;
    const line = i + 1;
    if (!ENDPOINT.test(key) && !NAME.test(key)) problems.push(`line ${line}: "${key}" is neither an endpoint ("GET /path") nor a name`);
    if (kind === 'begin') {
      if (open) {
        problems.push(`line ${line}: restless:begin ${key} inside ${open.key} (opened at line ${open.begin})`);
        problems.push(`line ${open.begin}: restless:begin ${open.key} is never closed`);
      } else if (sections.some((s) => s.key === key)) problems.push(`line ${line}: section ${key} appears twice`);
      open = { key, begin: line };
    } else if (!open) {
      problems.push(`line ${line}: restless:end ${key} without restless:begin`);
    } else if (open.key !== key) {
      problems.push(`line ${line}: restless:end ${key} closes ${open.key} (opened at line ${open.begin})`);
      open = undefined;
    } else {
      sections.push({ ...open, end: line });
      open = undefined;
    }
  });
  if (open) problems.push(`line ${open.begin}: restless:begin ${open.key} is never closed`);
  return { sections, problems };
}

export function checkSections(name, source, manifest) {
  const file = `${name}/requests.js`;
  const { sections, problems } = parseSections(source);
  const endpoints = new Set(manifest.endpoints.map((e) => `${e.method} ${e.path}`));
  for (const s of sections) {
    if (ENDPOINT.test(s.key) && !endpoints.has(s.key)) problems.push(`line ${s.begin}: section ${s.key} is not in manifest.yaml endpoints`);
  }
  const flow = sections.find((s) => s.key === 'flow');
  if (flow && !manifest.flowSteps) problems.push(`line ${flow.begin}: a flow section needs flowSteps in manifest.yaml, the number of requests one flow sends`);
  if (!flow && manifest.flowSteps) problems.push('manifest.yaml sets flowSteps but requests.js has no flow section');
  return problems.map((p) => `${file}: ${p}`);
}
