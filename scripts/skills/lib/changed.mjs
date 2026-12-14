// Every smoke run loads these, so a change to one affects every scenario.
const SHARED = [/^scenarios\/_lib\//, /^scenarios\/_schema\//, /^scenarios\/_profiles\/(_shared|smoke)\.js$/];

/** What a branch's changed files touch, by the names that exist now; deleted scenarios and suites drop out. */
export function affected(files, { scenarios, suites }) {
  const out = { all: false, scenarios: new Set(), suites: new Set(), profiles: new Set() };
  for (const file of files) {
    if (SHARED.some((re) => re.test(file))) out.all = true;
    let m = /^scenarios\/_suites\/([^/]+)\.yaml$/.exec(file);
    if (m && suites.includes(m[1])) out.suites.add(m[1]);
    m = /^scenarios\/_profiles\/([^_/][^/]*)\.js$/.exec(file);
    if (m && m[1] !== 'index') out.profiles.add(m[1]);
    m = /^scenarios\/([^_/][^/]*)\//.exec(file);
    if (m && scenarios.includes(m[1])) out.scenarios.add(m[1]);
  }
  const sorted = (set) => [...set].sort();
  return { all: out.all, scenarios: out.all ? [...scenarios].sort() : sorted(out.scenarios), suites: sorted(out.suites), profiles: sorted(out.profiles) };
}
