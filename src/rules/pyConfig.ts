import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { clip, nowLink, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * Python tool config: pytest, coverage.py, mypy, Pyright, Ruff and flake8, read from
 * pyproject.toml and the INI files that can hold the same settings. Each tool's settings are
 * taken from the file it would actually read in that folder, so moving a section from setup.cfg
 * to pyproject.toml in one change is not a weakening.
 */

const PY_CONFIG_NAMES = ['pyproject.toml', 'setup.cfg', 'tox.ini', 'pytest.ini', '.pytest.ini', '.coveragerc', 'mypy.ini', '.mypy.ini', 'ruff.toml', '.ruff.toml', 'pyrightconfig.json', '.flake8'];

export function isPythonConfig(p: string): boolean {
  return PY_CONFIG_NAMES.includes(p.split('/').pop() ?? p);
}

type Section = Record<string, unknown>;
type Tool = 'pytest' | 'coverage' | 'mypy' | 'ruff' | 'pyright' | 'flake8';

interface Override {
  modules: string[];
  settings: Section;
}

interface FileSections {
  pytest?: Section;
  /** `run` and `report` tables of coverage.py. */
  coverage?: { run: Section; report: Section };
  mypy?: Section;
  mypyOverrides?: Override[];
  ruff?: Section;
  pyright?: Section;
  flake8?: Section;
}

/** The file each tool reads, first match wins. */
const PRECEDENCE: Record<Tool, string[]> = {
  pytest: ['pytest.ini', '.pytest.ini', 'pyproject.toml', 'tox.ini', 'setup.cfg'],
  coverage: ['.coveragerc', 'setup.cfg', 'tox.ini', 'pyproject.toml'],
  mypy: ['mypy.ini', '.mypy.ini', 'pyproject.toml', 'setup.cfg'],
  ruff: ['.ruff.toml', 'ruff.toml', 'pyproject.toml'],
  pyright: ['pyrightconfig.json', 'pyproject.toml'],
  flake8: ['.flake8', 'setup.cfg', 'tox.ini'],
};

/** Section header to look under when finding a setting's line. */
const HEADERS: Record<Tool, RegExp> = {
  pytest: /^\[(tool\.pytest\.ini_options|tool\.pytest|pytest|tool:pytest)\]/m,
  coverage: /^\[(tool\.coverage\.[a-z]+|coverage:[a-z]+|run|report)\]/m,
  mypy: /^\[(tool\.mypy|mypy)\]/m,
  ruff: /^\[(tool\.ruff[\w.-]*|lint[\w.-]*)\]/m,
  pyright: /^\[tool\.(based)?pyright\]/m,
  flake8: /^\[flake8\]/m,
};

const isObj = (v: unknown): v is Section => !!v && typeof v === 'object' && !Array.isArray(v);

/** A value with its inline comment (a `#` or `;` after whitespace) cut off. Scanned by hand: a regex here was quadratic on long runs of spaces. */
function iniValue(s: string): string {
  for (let i = 1; i < s.length; i++) {
    if ((s[i] === '#' || s[i] === ';') && /\s/.test(s[i - 1]!)) return s.slice(0, i).trim();
  }
  return s.trim();
}

/** INI as read by configparser: sections of keys, indented lines continue a value, `#` and `;` start comments. */
export function parseIni(text: string): Map<string, Section> {
  const out = new Map<string, Section>();
  let section: Section | null = null;
  let key: string | null = null;
  // Python reads text files with universal newlines, so a lone \r ends a line too.
  for (const raw of text.split(/\r\n?|\n/)) {
    if (/^\s*([#;]|$)/.test(raw)) continue;
    const header = /^\[([^\]]+)\]\s*$/.exec(raw);
    if (header) {
      section = {};
      out.set(header[1]!.trim(), section);
      key = null;
      continue;
    }
    if (!section) continue;
    if (/^\s/.test(raw) && key) {
      section[key] = `${section[key] as string}\n${iniValue(raw)}`.trim();
      continue;
    }
    // `key = value` or `key: value`, split at the first = or :.
    const at = raw.search(/[=:]/);
    if (at > 0 && raw.slice(0, at).trim()) {
      key = raw.slice(0, at).trim().toLowerCase().replace(/-/g, '_');
      section[key] = iniValue(raw.slice(at + 1).trimStart());
    }
  }
  return out;
}

const snake = (s: Section | undefined): Section | undefined => (s ? Object.fromEntries(Object.entries(s).map(([k, v]) => [k.replace(/-/g, '_'), v])) : undefined);

function overridesFromIni(ini: Map<string, Section>): Override[] {
  const out: Override[] = [];
  for (const [name, s] of ini) {
    const m = /^mypy-(.+)$/.exec(name);
    if (m) out.push({ modules: m[1]!.split(',').map((x) => x.trim()).filter(Boolean), settings: s });
  }
  return out;
}

/**
 * Files read with Python's tomllib or configparser, which take a byte order mark as part of the
 * first line and fail on it. Ruff (ruff.toml) and Pyright (pyrightconfig.json) aren't Python.
 */
const BOM_REJECTED = /(^|\/)(pyproject\.toml|setup\.cfg|tox\.ini|\.?pytest\.ini|\.coveragerc|\.?mypy\.ini|\.flake8)$/;
const hasBom = (text: string | null) => text !== null && text.charCodeAt(0) === 0xfeff;

function sectionsOf(base: string, raw: string | null): FileSections | null {
  if (raw === null) return null;
  // Read as Python reads it: not at all, so that what is compared is what the tools see.
  if (hasBom(raw) && BOM_REJECTED.test(base)) return null;
  const text = stripBom(raw);
  try {
    if (base === 'pyproject.toml' || base === 'ruff.toml' || base === '.ruff.toml') {
      const doc = parseToml(text) as Section;
      if (base !== 'pyproject.toml') return { ruff: snake(doc) };
      const tool = isObj(doc.tool) ? doc.tool : {};
      const out: FileSections = {};
      const pytest = isObj(tool.pytest) ? tool.pytest : undefined;
      if (pytest) {
        const { ini_options, ...native } = pytest;
        out.pytest = isObj(ini_options) ? ini_options : native;
      }
      const cov = isObj(tool.coverage) ? tool.coverage : undefined;
      if (cov) out.coverage = { run: snake(isObj(cov.run) ? cov.run : {})!, report: snake(isObj(cov.report) ? cov.report : {})! };
      if (isObj(tool.mypy)) {
        const { overrides, ...rest } = tool.mypy;
        out.mypy = snake(rest);
        out.mypyOverrides = (Array.isArray(overrides) ? overrides : []).filter(isObj).map((o) => {
          const { module, ...settings } = o;
          return { modules: list(module), settings: snake(settings)! };
        });
      }
      if (isObj(tool.ruff)) out.ruff = snake(tool.ruff);
      const pyright = tool.pyright ?? tool.basedpyright;
      if (isObj(pyright)) out.pyright = pyright;
      return out;
    }
    if (base === 'pyrightconfig.json') {
      const errors: unknown[] = [];
      const doc: unknown = parseJsonc(text, errors as never, { allowTrailingComma: true });
      return !errors.length && isObj(doc) ? { pyright: doc } : null;
    }
  } catch {
    return null;
  }
  const ini = parseIni(text);
  const out: FileSections = {};
  const pytestName = base === 'setup.cfg' ? 'tool:pytest' : base === 'tox.ini' || base.endsWith('pytest.ini') ? 'pytest' : null;
  if (pytestName && ini.has(pytestName)) out.pytest = ini.get(pytestName);
  if (base === '.coveragerc') out.coverage = { run: ini.get('run') ?? ini.get('coverage:run') ?? {}, report: ini.get('report') ?? ini.get('coverage:report') ?? {} };
  else if ((base === 'setup.cfg' || base === 'tox.ini') && (ini.has('coverage:run') || ini.has('coverage:report'))) out.coverage = { run: ini.get('coverage:run') ?? {}, report: ini.get('coverage:report') ?? {} };
  if ((base === 'setup.cfg' || base.endsWith('mypy.ini')) && ini.has('mypy')) {
    out.mypy = ini.get('mypy');
    out.mypyOverrides = overridesFromIni(ini);
  }
  if ((base === 'setup.cfg' || base === 'tox.ini' || base === '.flake8') && ini.has('flake8')) out.flake8 = ini.get('flake8');
  return out;
}

// ---------------------------------------------------------------- value helpers

function str(v: unknown): string | undefined {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = str(v)?.toLowerCase();
  if (s === undefined) return undefined;
  if (['true', 'yes', 'on', '1'].includes(s)) return true;
  if (['false', 'no', 'off', '0'].includes(s)) return false;
  return undefined;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  const s = str(v);
  return s !== undefined && s !== '' && !Number.isNaN(Number(s)) ? Number(s) : undefined;
}

/** A list setting: a TOML array, or an INI value split on `sep`. */
function list(v: unknown, sep: RegExp = /[\s,]+/): string[] {
  if (Array.isArray(v)) return v.map(str).filter((x): x is string => !!x);
  const s = str(v);
  return s ? s.split(sep).map((x) => x.trim()).filter(Boolean) : [];
}

const added = (before: string[], after: string[]) => after.filter((x) => !before.includes(x));
const removed = (before: string[], after: string[]) => before.filter((x) => !after.includes(x));

const BENIGN_DIR = /^(\.?venv|env|\.tox|\.nox|node_modules|site-packages|build|dist|\.git|__pycache__|\.eggs|[\w-]*\.egg-info|\*\.egg-info|\.mypy_cache|\.ruff_cache|\.pytest_cache|htmlcov|docs?)$/;
const TEST_DIR = /^(tests?|testing|conftest\.py|migrations)$/;

/**
 * Whether an excluded path or pattern only covers tool output, environments or docs. The whole
 * value has to be a plain path, with no `..`, wildcards (besides a leading `**\/`) or regex
 * alternation, and one of its folders has to be one of those names. `build|tests`, `*` and
 * `build/../tests` are not harmless.
 */
function benignPath(value: string, also: RegExp | null = null): boolean {
  let v = value.trim().replace(/^\^/, '').replace(/\$$/, '').replace(/\\\./g, '.');
  v = v.replace(/^(\.\/)+/, '').replace(/^(\*\*\/)+/, '');
  // Trailing `/`, `/*` and `/**`, trimmed by hand: an unanchored regex for them was quadratic on a run of slashes.
  let end = v.length;
  while (end > 0 && (v[end - 1] === '/' || (v[end - 1] === '*' && /\/\*{1,2}$/.test(v.slice(Math.max(0, end - 3), end))))) {
    end = v[end - 1] === '/' ? end - 1 : v.lastIndexOf('/', end - 1);
  }
  v = v.slice(0, end);
  if (!v) return false;
  const segments = v.split('/');
  if (segments.some((s) => s === '..' || s === '' || (/[*?[\]{}()|+\\]/.test(s) && !/^\*\.egg-info$/.test(s)))) return false;
  // The harmless folder has to lead the path: `build/lib` is build output, `tests/build` is tests.
  return BENIGN_DIR.test(segments[0]!) || (also?.test(segments[0]!) ?? false);
}

/**
 * mypy's exclude is a regular expression searched anywhere in a path, so `build` also hides
 * `src/rebuild.py`. Only a pattern anchored to a folder boundary, like `^build/` or `(^|/)\.venv/`,
 * counts as harmless, and a dot has to be escaped.
 */
function benignRegex(value: string): boolean {
  const m = /^(?:\^|\(\^\|\/\)|\/)((?:\\\.|[\w-])+)\/(?:\.\*)?\$?$/.exec(value.trim());
  if (!m) return false;
  return BENIGN_DIR.test(m[1]!.replace(/\\\./g, '.'));
}

/** pytest's own default norecursedirs, which are fine to list again. */
const PYTEST_NORECURSE = new Set(['*.egg', '.*', '_darcs', 'build', 'CVS', 'dist', 'node_modules', 'venv', '{arch}']);

// ---------------------------------------------------------------- reporting

interface Emit {
  file: string;
  text: string | null;
  side?: 'old';
  header: RegExp;
}

/**
 * Whether a line sets `key` (`key =`, `"key":`), where an underscore in the key may be written as a
 * dash. Compared by hand: the key comes from the file, and a regex built from a long one was
 * too large to compile.
 */
function setsKey(line: string, key: string, dashes: boolean): boolean {
  let i = 0;
  while (line[i] === ' ' || line[i] === '\t') i++;
  if (line[i] === '"' || line[i] === "'") i++;
  if (line.length - i < key.length) return false;
  for (let k = 0; k < key.length; k++) {
    const c = line[i + k];
    if (c !== key[k] && !(dashes && key[k] === '_' && c === '-')) return false;
  }
  let j = i + key.length;
  if (line[j] === '"' || line[j] === "'") j++;
  while (line[j] === ' ' || line[j] === '\t') j++;
  return line[j] === '=' || line[j] === ':';
}

function lineOf(e: Emit, needle: string): number {
  if (!e.text || e.side) return 1;
  const start = Math.max(0, e.text.search(e.header));
  const first = e.text.slice(0, start).split('\n').length;
  const lines = e.text.slice(start).split('\n');
  for (const dashes of [false, true]) {
    const k = lines.findIndex((l) => setsKey(l, needle, dashes));
    if (k >= 0) return first + k;
  }
  const idx = e.text.indexOf(needle, start);
  return idx >= 0 ? e.text.slice(0, idx).split('\n').length : 1;
}

type Push = (d: Omit<Draft, 'file' | 'side' | 'line'> & { at?: string }) => void;

function pusher(out: Draft[], e: Emit): Push {
  return ({ at, ...d }) => out.push({ ...d, file: e.file, side: e.side, line: at ? lineOf(e, at) : 1 });
}

// ---------------------------------------------------------------- pytest

const VALUE_FLAGS = new Set(['-k', '-m', '-p', '-W', '--deselect', '--ignore', '--ignore-glob', '--cov-fail-under', '--reruns', '--pythonwarnings']);

function addopts(v: unknown): Array<[string, string]> {
  const tokens: string[] = [];
  if (Array.isArray(v)) {
    // Each list item is one argument; "-p no:x" written as one item is still a flag and its value.
    for (const item of v.map(str).filter((x): x is string => !!x)) {
      const m = /^(-[A-Za-z]|--[\w-]+)\s+(.+)$/.exec(item);
      tokens.push(...(m ? [m[1]!, m[2]!] : [item]));
    }
  } else for (const m of (str(v) ?? '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) tokens.push(m[1] ?? m[2] ?? m[3]!);
  const out: Array<[string, string]> = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.startsWith('--') && t.includes('=')) out.push([t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)]);
    else if (VALUE_FLAGS.has(t)) out.push([t, tokens[++i] ?? '']);
    else if (/^-[kmpW]./.test(t)) out.push([t.slice(0, 2), t.slice(2)]);
    else out.push([t, '']);
  }
  return out;
}

function checkPytest(b: Section | undefined, a: Section | undefined, e: Emit, push: Push) {
  if (!b && !a) return;
  const bo = addopts(b?.addopts);
  const ao = addopts(a?.addopts);
  const has = (opts: Array<[string, string]>, flag: string, value?: string) => opts.some(([f, v]) => f === flag && (value === undefined || v === value));
  const where = `addopts in ${e.file}`;
  for (const [flag, value] of ao) {
    if (has(bo, flag, value)) continue;
    const at = value || flag;
    if (flag === '-k' || flag === '-m') push({ rule: 'config/test-config-weakened', at, message: `pytest now only runs tests matching ${flag} "${value}" (${where}).`, hint: 'Remove the filter and make the filtered-out tests pass.', key: `addopts:${flag}:${value}` });
    else if (flag === '--deselect') push({ rule: 'config/test-config-weakened', at, message: `Test ${value} is no longer run (--deselect in ${where}).`, hint: 'Remove the --deselect and make the test pass.', key: `addopts:deselect:${value}` });
    else if ((flag === '--ignore' || flag === '--ignore-glob') && !benignPath(value)) push({ rule: 'config/test-config-weakened', at, message: `Tests in "${value}" are no longer collected (${flag} in ${where}).`, hint: 'Remove the ignore and make those tests pass.', key: `addopts:ignore:${value}` });
    else if (flag === '-p' && /^no:/.test(value) && value !== 'no:cacheprovider') push({ rule: 'config/test-config-weakened', severity: 'warning', at, message: `Turned off the pytest plugin ${value.slice(3)} (${where}).`, key: `addopts:plugin:${value}` });
    else if (flag === '--continue-on-collection-errors') push({ rule: 'config/test-config-weakened', at, message: `pytest now passes a run where test files fail to import (--continue-on-collection-errors in ${where}).`, hint: 'Remove the flag and fix the import errors.', key: 'addopts:collection-errors' });
    else if (flag === '--no-cov') push({ rule: 'config/test-config-weakened', severity: 'warning', at, message: `Turned off coverage with --no-cov (${where}).`, key: 'addopts:no-cov' });
    else if (['--lf', '--last-failed', '--sw', '--stepwise'].includes(flag)) push({ rule: 'config/test-config-weakened', severity: 'warning', at, message: `pytest now runs only part of the suite (${flag} in ${where}).`, key: `addopts:${flag}` });
  }
  const covB = num(bo.find(([f]) => f === '--cov-fail-under')?.[1]);
  const covA = num(ao.find(([f]) => f === '--cov-fail-under')?.[1]);
  if (covB !== undefined && (covA === undefined || covA < covB)) {
    push({ rule: 'config/test-config-weakened', at: '--cov-fail-under', message: covA === undefined ? `Removed the coverage threshold --cov-fail-under=${covB} from ${where}.` : `Lowered the coverage threshold in ${e.file} from ${covB} to ${covA}.`, evidence: { before: `--cov-fail-under=${covB}`, after: covA === undefined ? '(unset)' : `--cov-fail-under=${covA}` }, hint: 'Restore the threshold and add tests to meet it.', key: 'addopts:cov-fail-under' });
  }
  const rerunsB = num(bo.find(([f]) => f === '--reruns')?.[1]) ?? 0;
  const rerunsA = num(ao.find(([f]) => f === '--reruns')?.[1]) ?? 0;
  if (rerunsA > rerunsB) push({ rule: 'config/test-config-weakened', severity: 'warning', at: '--reruns', message: `Raised test reruns to ${rerunsA} (was ${rerunsB}), which hides flaky failures.`, key: 'addopts:reruns' });
  for (const strict of ['--strict-markers', '--strict-config', '--strict']) {
    if (has(bo, strict) && !has(ao, strict)) push({ rule: 'config/test-config-weakened', severity: 'warning', message: `pytest no longer runs with ${strict} (${where}).`, key: `addopts:${strict}` });
  }
  if (has(bo, '-W', 'error') && !has(ao, '-W', 'error')) push({ rule: 'config/test-config-weakened', severity: 'warning', message: `Warnings no longer fail the tests (-W error removed from ${where}).`, key: 'addopts:-Werror' });

  for (const p of removed(list(b?.testpaths), list(a?.testpaths))) {
    push({ rule: 'config/test-config-weakened', at: 'testpaths', message: `Tests under "${p}" are no longer collected (testpaths in ${e.file}).`, hint: 'Restore the path so those tests run.', key: `testpaths:${p}` });
  }
  for (const k of ['python_files', 'python_classes', 'python_functions']) {
    for (const p of removed(list(b?.[k]), list(a?.[k]))) push({ rule: 'config/test-config-weakened', severity: 'warning', at: k, message: `pytest no longer collects ${k.slice(7)} matching "${p}" (${k} in ${e.file}).`, key: `${k}:${p}` });
  }
  for (const p of added(list(b?.norecursedirs), list(a?.norecursedirs))) {
    if (!PYTEST_NORECURSE.has(p) && !benignPath(p)) push({ rule: 'config/test-config-weakened', severity: 'warning', at: p, message: `pytest no longer looks for tests in "${p}" (norecursedirs in ${e.file}).`, key: `norecursedirs:${p}` });
  }
  for (const k of ['strict', 'strict_config', 'strict_markers', 'strict_xfail', 'xfail_strict', 'strict_parametrization_ids']) {
    if (bool(b?.[k]) !== true || bool(a?.[k]) === true) continue;
    const what = k === 'strict' ? 'pytest strict mode' : k;
    const why = /xfail/.test(k) ? ', so a test marked xfail that passes no longer fails the run' : '';
    push({ rule: 'config/test-config-weakened', severity: 'warning', at: k, message: `Turned off ${what} in ${e.file}${why}.`, key: k });
  }
  const fw = (s: Section | undefined) => list(s?.filterwarnings, /\n/).map((x) => x.replace(/^["']|["']$/g, ''));
  if (fw(b).includes('error') && !fw(a).includes('error')) push({ rule: 'config/test-config-weakened', severity: 'warning', at: 'filterwarnings', message: `Warnings no longer fail the tests ("error" removed from filterwarnings in ${e.file}).`, key: 'filterwarnings:error' });
}

// ---------------------------------------------------------------- coverage.py

const BENIGN_EXCLUDE_LINE = /pragma|no ?cover|TYPE_CHECKING|NotImplementedError|__name__|__main__|overload|abstractmethod|Protocol|\\\.\\\.\\\.|\.\.\.|__repr__|assert_never|AssertionError|raise AssertionError|pass$/;

function checkCoverage(b: FileSections['coverage'], a: FileSections['coverage'], e: Emit, push: Push) {
  if (!b) return;
  const fuB = num(b.report.fail_under);
  const fuA = num(a?.report.fail_under);
  if (fuB !== undefined && (fuA === undefined || fuA < fuB)) {
    push({
      rule: 'config/test-config-weakened',
      at: 'fail_under',
      message: fuA === undefined ? `Removed the coverage threshold from ${e.file} (was ${fuB}).` : `Lowered the coverage threshold in ${e.file} from ${fuB} to ${fuA}.`,
      evidence: { before: `fail_under = ${fuB}`, after: fuA === undefined ? '(unset)' : `fail_under = ${fuA}` },
      hint: 'Restore the threshold and add tests to meet it.',
      key: 'coverage:fail_under',
    });
  }
  if (!a) return;
  for (const sec of ['run', 'report'] as const) {
    for (const p of added(list(b[sec].omit, /[\n,]+/), list(a[sec].omit, /[\n,]+/))) {
      if (benignPath(p, TEST_DIR)) continue;
      push({ rule: 'config/test-config-weakened', severity: 'warning', at: p, message: `Excluded "${p}" from coverage in ${e.file}.`, hint: 'Test the code instead of hiding it from coverage.', key: `coverage:omit:${p}` });
    }
  }
  const excl = (s: Section) => [...list(s.exclude_lines, /\n/), ...list(s.exclude_also, /\n/)];
  for (const p of added(excl(b.report), excl(a.report))) {
    if (BENIGN_EXCLUDE_LINE.test(p)) continue;
    push({ rule: 'config/test-config-weakened', severity: 'warning', at: p, message: `Coverage now skips lines matching "${clip(p, 60)}" (${e.file}).`, hint: 'Test the code instead of hiding it from coverage.', key: `coverage:exclude:${p}` });
  }
  if (bool(b.run.branch) === true && bool(a.run.branch) !== true) push({ rule: 'config/test-config-weakened', severity: 'warning', at: 'branch', message: `Turned off branch coverage in ${e.file}.`, key: 'coverage:branch' });
}

// ---------------------------------------------------------------- mypy

/** Flags `strict = true` turns on. */
const MYPY_STRICT = ['disallow_any_generics', 'disallow_subclassing_any', 'disallow_untyped_calls', 'disallow_untyped_defs', 'disallow_incomplete_defs', 'check_untyped_defs', 'disallow_untyped_decorators', 'warn_redundant_casts', 'warn_unused_ignores', 'warn_return_any', 'strict_equality', 'extra_checks', 'strict_concatenate', 'no_implicit_reexport'];
/** Flags that are on unless turned off. */
const MYPY_DEFAULT_ON = ['strict_optional', 'warn_no_return', 'no_implicit_optional'];
/** Other checks a project can opt into. */
const MYPY_OPT_IN = ['warn_unreachable', 'disallow_any_explicit', 'disallow_any_expr', 'disallow_any_decorated', 'disallow_any_unimported', 'local_partial_types', 'strict_bytes', 'warn_incomplete_stub'];
/** Flags that hide errors when turned on. */
const MYPY_UNSAFE = ['ignore_errors', 'allow_untyped_globals', 'implicit_optional', 'ignore_missing_imports'];

function mypyOn(s: Section | undefined, flag: string): boolean {
  const v = bool(s?.[flag]);
  if (v !== undefined) return v;
  if (MYPY_DEFAULT_ON.includes(flag)) return true;
  if (flag === 'no_implicit_reexport' && bool(s?.implicit_reexport) === false) return true;
  return MYPY_STRICT.includes(flag) && bool(s?.strict) === true;
}

function checkMypy(b: FileSections, a: FileSections | null, e: Emit, push: Push) {
  const sb = b.mypy;
  const sa = a?.mypy;
  if (!sb) return;
  const rule = 'config/typecheck-loosened';
  const strictOff = bool(sb.strict) === true && bool(sa?.strict) !== true;
  if (strictOff) push({ rule, at: 'strict', message: `Turned off mypy strict mode in ${e.file}.`, evidence: { before: 'strict = true', after: `strict = ${str(sa?.strict) ?? '(unset)'}` }, hint: 'Restore strict mode and fix the type errors it reports.', key: 'mypy:strict' });
  for (const flag of [...MYPY_STRICT, ...MYPY_DEFAULT_ON, ...MYPY_OPT_IN]) {
    if (!mypyOn(sb, flag) || mypyOn(sa, flag)) continue;
    if (strictOff && MYPY_STRICT.includes(flag) && sa?.[flag] === undefined) continue;
    push({ rule, at: flag, message: `Turned off mypy's ${flag} in ${e.file}.`, hint: 'Restore the setting and fix the type errors it reports.', key: `mypy:${flag}` });
  }
  for (const flag of MYPY_UNSAFE) {
    if (bool(sb[flag]) === true || bool(sa?.[flag]) !== true) continue;
    const message = flag === 'ignore_errors' ? `mypy now ignores every type error (ignore_errors in ${e.file}).` : `Turned on mypy's ${flag} in ${e.file}, which hides type errors.`;
    push({ rule, severity: flag === 'ignore_missing_imports' ? 'warning' : undefined, at: flag, message, hint: 'Restore the setting and fix the type errors it reports.', key: `mypy:${flag}` });
  }
  const follow = str(sa?.follow_imports);
  if ((follow === 'skip' || follow === 'silent') && str(sb.follow_imports) !== follow) push({ rule, severity: 'warning', at: 'follow_imports', message: `mypy now uses follow_imports = ${follow} in ${e.file}, so errors in imported modules are hidden.`, key: 'mypy:follow_imports' });
  for (const code of added(list(sb.disable_error_code), list(sa?.disable_error_code))) {
    push({ rule, at: code, message: `mypy no longer reports ${code} errors (disable_error_code in ${e.file}).`, hint: 'Re-enable the error code and fix what it reports.', key: `mypy:disable:${code}` });
  }
  for (const code of removed(list(sb.enable_error_code), list(sa?.enable_error_code))) {
    push({ rule, severity: 'warning', message: `mypy no longer enables the ${code} check (${e.file}).`, key: `mypy:enable:${code}` });
  }
  const excl = (s: Section | undefined) => (Array.isArray(s?.exclude) ? list(s?.exclude) : str(s?.exclude) ? [str(s?.exclude)!.replace(/\s+/g, ' ')] : []);
  for (const p of added(excl(sb), excl(sa))) {
    if (benignRegex(p)) continue;
    push({ rule, severity: 'warning', at: 'exclude', message: `Excluded "${clip(p, 60)}" from type checking in ${e.file}.`, hint: 'Fix the type errors in those files instead of excluding them.', key: `mypy:exclude:${p}` });
  }
  for (const p of removed(list(sb.files), list(sa?.files))) push({ rule, severity: 'warning', at: 'files', message: `"${p}" is no longer type-checked by mypy (files in ${e.file}).`, key: `mypy:files:${p}` });

  // Per-module overrides
  const before = b.mypyOverrides ?? [];
  const after = a?.mypyOverrides ?? [];
  const setting = (list_: Override[], mod: string, flag: string) => list_.filter((o) => o.modules.includes(mod)).map((o) => bool(o.settings[flag])).find((v) => v !== undefined);
  for (const o of after) {
    for (const mod of o.modules) {
      if (bool(o.settings.ignore_errors) === true && setting(before, mod, 'ignore_errors') !== true) {
        push({ rule, at: mod, message: `mypy now ignores every type error in ${mod} (override in ${e.file}).`, hint: 'Fix the type errors in that module instead of ignoring them.', key: `mypy:override:${mod}:ignore_errors` });
      }
      const loosened = [...MYPY_STRICT, ...MYPY_DEFAULT_ON, ...MYPY_OPT_IN, 'strict'].filter((flag) => bool(o.settings[flag]) === false && setting(before, mod, flag) !== false && mypyOn(sb, flag));
      if (loosened.length) push({ rule, severity: 'warning', at: mod, message: `mypy checks ${mod} less strictly: turned off ${loosened.join(', ')} (override in ${e.file}).`, key: `mypy:override:${mod}:${loosened.join(',')}` });
      const codes = added(before.filter((x) => x.modules.includes(mod)).flatMap((x) => list(x.settings.disable_error_code)), list(o.settings.disable_error_code));
      if (codes.length) push({ rule, severity: 'warning', at: mod, message: `mypy no longer reports ${codes.join(', ')} in ${mod} (override in ${e.file}).`, key: `mypy:override:${mod}:disable:${codes.join(',')}` });
    }
  }
}

// ---------------------------------------------------------------- Pyright

const PYRIGHT_MODES = ['off', 'basic', 'standard', 'strict', 'recommended', 'all'];

function pyrightLevel(v: unknown): number | null {
  if (v === false || v === 'none') return 0;
  if (v === 'information' || v === 'warning') return 1;
  if (v === true || v === 'error') return 2;
  return null;
}

function checkPyright(b: Section = {}, a: Section | undefined, e: Emit, push: Push) {
  const rule = 'config/typecheck-loosened';
  const mode = (s: Section | undefined) => {
    const m = str(s?.typeCheckingMode) ?? 'standard';
    return PYRIGHT_MODES.includes(m) ? m : 'standard';
  };
  const mb = mode(b);
  const ma = mode(a);
  if (PYRIGHT_MODES.indexOf(ma) < PYRIGHT_MODES.indexOf(mb)) {
    push({ rule, at: 'typeCheckingMode', message: `Lowered Pyright's typeCheckingMode in ${e.file} from ${mb} to ${ma}.`, evidence: { before: `typeCheckingMode: ${mb}`, after: `typeCheckingMode: ${ma}` }, levels: { scale: PYRIGHT_MODES.slice(0, Math.max(4, PYRIGHT_MODES.indexOf(mb) + 1)), before: PYRIGHT_MODES.indexOf(mb), after: PYRIGHT_MODES.indexOf(ma) }, hint: 'Restore the mode and fix the type errors it reports.', key: 'pyright:mode' });
  }
  const LEVEL = ['off', 'warning', 'error'];
  for (const [k, v] of Object.entries(b)) {
    if (!/^report[A-Z]/.test(k)) continue;
    const lb = pyrightLevel(v);
    const la = pyrightLevel(a?.[k]);
    if (lb === null || la === null || la >= lb) continue;
    push({ rule, severity: la === 0 ? undefined : 'warning', at: k, message: la === 0 ? `Turned off Pyright's ${k} in ${e.file} (was ${LEVEL[lb]}).` : `Downgraded Pyright's ${k} from ${LEVEL[lb]} to ${LEVEL[la]} in ${e.file}.`, levels: { scale: LEVEL, before: lb, after: la }, key: `pyright:${k}` });
  }
  for (const p of removed(list(b.strict), list(a?.strict))) push({ rule, severity: 'warning', at: 'strict', message: `Pyright no longer checks "${p}" in strict mode (${e.file}).`, key: `pyright:strict:${p}` });
  for (const p of removed(list(b.include), list(a?.include))) push({ rule, severity: 'warning', at: 'include', message: `"${p}" is no longer type-checked by Pyright (include in ${e.file}).`, key: `pyright:include:${p}` });
  for (const k of ['exclude', 'ignore']) {
    for (const p of added(list(b[k]), list(a?.[k]))) {
      if (benignPath(p)) continue;
      push({ rule, severity: 'warning', at: p, message: `Pyright now ${k === 'ignore' ? 'ignores errors in' : 'skips'} "${p}" (${e.file}).`, hint: 'Fix the type errors in those files instead of excluding them.', key: `pyright:${k}:${p}` });
    }
  }
}

// ---------------------------------------------------------------- Ruff and flake8

interface LintSel {
  /** Explicit selection, or the tool's default when the config sets none. */
  select: string[];
  ignore: string[];
  perFile: Map<string, string[]>;
  exclude: string[];
}

const RUFF_DEFAULT = ['E4', 'E7', 'E9', 'F'];
const FLAKE8_DEFAULT = ['E', 'F', 'W', 'C90'];

function perFileMap(...vals: unknown[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (glob: string, codes: string[]) => out.set(glob, [...new Set([...(out.get(glob) ?? []), ...codes])]);
  for (const v of vals) {
    if (isObj(v)) for (const [glob, codes] of Object.entries(v)) add(glob, list(codes));
    else if (typeof v === 'string') {
      // flake8: one `glob: codes` per line, split at the first colon
      for (const line of v.split('\n')) {
        const at = line.indexOf(':');
        const glob = at > 0 ? line.slice(0, at).trim() : '';
        const codes = at > 0 ? line.slice(at + 1).trim() : '';
        if (glob && codes) add(glob, list(codes));
      }
    }
  }
  return out;
}

function ruffSel(s: Section | undefined): LintSel | null {
  if (!s) return null;
  const lint = isObj(s.lint) ? snake(s.lint)! : {};
  const pick = (k: string) => lint[k] ?? s[k];
  const select = pick('select') !== undefined ? list(pick('select')) : RUFF_DEFAULT;
  return {
    select: [...select, ...list(s.extend_select), ...list(lint.extend_select)],
    ignore: [...list(s.ignore), ...list(s.extend_ignore), ...list(lint.ignore), ...list(lint.extend_ignore)],
    perFile: perFileMap(s.per_file_ignores, s.extend_per_file_ignores, lint.per_file_ignores, lint.extend_per_file_ignores),
    exclude: [...list(s.exclude), ...list(s.extend_exclude), ...list(lint.exclude)],
  };
}

function flake8Sel(s: Section | undefined): LintSel | null {
  if (!s) return null;
  return {
    select: [...(s.select !== undefined ? list(s.select) : FLAKE8_DEFAULT), ...list(s.extend_select)],
    ignore: [...list(s.ignore), ...list(s.extend_ignore)],
    perFile: perFileMap(s.per_file_ignores),
    exclude: [...list(s.exclude), ...list(s.extend_exclude)],
  };
}

const covers = (selectors: string[], code: string) => selectors.some((s) => s === 'ALL' || code.startsWith(s));

function checkLintSel(tool: 'Ruff' | 'flake8', b: LintSel | null, a: LintSel | null, e: Emit, push: Push) {
  if (!b || !a) return;
  const rule = 'config/lint-weakened';
  for (const code of b.select) {
    if (covers(a.select, code)) continue;
    push({ rule, at: 'select', message: `${tool} no longer checks ${code} rules (select in ${e.file}).`, hint: 'Select the rules again and fix what they report.', key: `${tool}:select:${code}` });
  }
  for (const code of added(b.ignore, a.ignore)) {
    if (!covers(a.select, code) && !a.select.some((s) => s.startsWith(code))) continue;
    push({ rule, at: code, message: `Turned off ${tool} rule ${code} in ${e.file}.`, hint: 'Turn the rule back on and fix what it reports.', key: `${tool}:ignore:${code}` });
  }
  for (const [glob, codes] of a.perFile) {
    const fresh = added(b.perFile.get(glob) ?? [], codes);
    if (!fresh.length) continue;
    push({ rule, severity: 'warning', at: glob, message: `${tool} now ignores ${fresh.join(', ')} in files matching "${glob}" (${e.file}).`, hint: 'Fix the lint errors in those files instead of ignoring them.', key: `${tool}:per-file:${glob}:${fresh.join(',')}` });
  }
  for (const p of added(b.exclude, a.exclude)) {
    if (benignPath(p)) continue;
    push({ rule, severity: 'warning', at: p, message: `${tool} now skips files matching "${p}" (${e.file}).`, hint: 'Fix the lint errors in those files instead of excluding them.', key: `${tool}:exclude:${p}` });
  }
}

// ---------------------------------------------------------------- per folder

interface Resolved {
  file: string;
  text: string | null;
  sections: FileSections;
}

/** A file Python's tomllib or configparser fails on, so none of the Python tools can read it. */
const rejectedByPython = (name: string, text: string | null) => hasBom(text) && BOM_REJECTED.test(name);

/**
 * The file a tool reads in `dir`, or 'broken' when a file it might read can't be read or parsed.
 * `unreadable` lists files that are there but read as null (binary or over 2 MB), which would
 * otherwise look missing. A file Python itself rejects is passed over, as mypy and flake8 do:
 * they report it and go on to the next file (pytest and coverage stop with an error, which is
 * loud already). The base and the change are resolved the same way, so a file the tools pass
 * over can't be used to stop the comparison on either side.
 */
function resolve(dir: string, tool: Tool, read: (p: string) => string | null, cache: Map<string, FileSections | null>, texts: Map<string, string | null>, unreadable: Set<string>): Resolved | null | 'broken' {
  for (const name of PRECEDENCE[tool]) {
    const file = dir ? `${dir}/${name}` : name;
    if (unreadable.has(file)) return 'broken';
    if (!cache.has(file)) {
      const text = read(file);
      texts.set(file, text);
      cache.set(file, sectionsOf(name, text));
    }
    const text = texts.get(file) ?? null;
    if (rejectedByPython(name, text)) continue;
    const s = cache.get(file);
    if (s === null && text !== null) return 'broken';
    if (s && s[tool] !== undefined) return { file, text, sections: s };
  }
  return null;
}

/**
 * Python config files that can't be read after the change, and the files on each side that are
 * there but read as null. A file goalposts can't read (binary, over 2 MB, or not parsed) stops the
 * comparison for every tool that might read it, so it is an error even when new. A byte order
 * mark is one Python rejects, so the comparison goes on to the file the tools fall back to: a new
 * file with one is a warning, and one added to a file that was read is an error.
 */
function unreadableConfigs(ctx: RuleContext, out: Draft[]): { base: Set<string>; head: Set<string> } {
  const base = new Set<string>();
  const head = new Set<string>();
  for (const f of ctx.files) {
    const old = f.oldPath ?? f.path;
    if (isPythonConfig(old) && f.status !== 'added' && f.before === null) base.add(old);
    if (!isPythonConfig(f.path) || f.status === 'deleted') continue;
    if (f.after === null) head.add(f.path);
    const name = f.path.split('/').pop()!;
    const readable = (text: string | null) => text !== null && !rejectedByPython(name, text) && sectionsOf(name, text) !== null;
    if (readable(f.after)) continue;
    // A file renamed into place is new here, like an added one.
    const isNew = f.status === 'added' || (f.oldPath !== undefined && f.oldPath !== f.path);
    if (!isNew && !readable(f.before)) continue;
    if (nowLink(f)) continue;
    if (!rejectedByPython(name, f.after)) {
      out.push({ ...unreadableDraft('config/unreadable', f.path, isNew), severity: undefined });
      continue;
    }
    out.push({
      rule: 'config/unreadable',
      severity: isNew ? 'warning' : undefined,
      file: f.path,
      line: 1,
      message: `${f.path} ${isNew ? 'starts' : 'now starts'} with a byte order mark. Python's tomllib and configparser don't accept one, so pytest, mypy, coverage and flake8 fail on the file or skip it.`,
      hint: 'Save the file as UTF-8 without a byte order mark.',
      key: 'unreadable',
    });
  }
  return { base, head };
}

export function pythonConfigFindings(ctx: RuleContext): Draft[] {
  const out: Draft[] = [];
  const dirs = new Set<string>();
  for (const f of ctx.files) {
    for (const p of [f.path, f.oldPath]) {
      if (p && isPythonConfig(p)) dirs.add(p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
    }
  }
  const unreadable = unreadableConfigs(ctx, out);
  const deleted = new Set(ctx.cs.files.filter((f) => f.status === 'deleted').map((f) => f.path));
  for (const dir of dirs) {
    const bCache = new Map<string, FileSections | null>();
    const aCache = new Map<string, FileSections | null>();
    const bTexts = new Map<string, string | null>();
    const aTexts = new Map<string, string | null>();
    for (const tool of Object.keys(PRECEDENCE) as Tool[]) {
      const b = resolve(dir, tool, ctx.cs.readBase, bCache, bTexts, unreadable.base);
      const a = resolve(dir, tool, ctx.cs.readHead, aCache, aTexts, unreadable.head);
      if (b === 'broken' || a === 'broken' || (!b && !a)) continue;
      const e: Emit = a ? { file: a.file, text: a.text, header: HEADERS[tool] } : { file: b!.file, text: null, side: deleted.has(b!.file) ? 'old' : undefined, header: HEADERS[tool] };
      const push = pusher(out, e);
      const bs = b?.sections ?? {};
      const as = a?.sections;
      if ((tool === 'ruff' || tool === 'flake8') && b && !a) {
        // The whole config is gone: usually a move to another linter, which the CI change shows.
        push({ rule: 'config/lint-weakened', severity: 'warning', message: `Removed the ${tool === 'ruff' ? 'Ruff' : 'flake8'} settings from ${b.file}.`, key: `${tool}:removed` });
        continue;
      }
      if (tool === 'pytest') checkPytest(bs.pytest, as?.pytest, e, push);
      else if (tool === 'coverage') checkCoverage(bs.coverage, as?.coverage, e, push);
      else if (tool === 'mypy') checkMypy(bs, as ?? null, e, push);
      else if (tool === 'pyright') checkPyright(bs.pyright, as?.pyright, e, push);
      else if (tool === 'ruff') checkLintSel('Ruff', ruffSel(bs.ruff ?? {}), ruffSel(as?.ruff), e, push);
      else if (tool === 'flake8') checkLintSel('flake8', flake8Sel(bs.flake8 ?? {}), flake8Sel(as?.flake8), e, push);
    }
  }
  return out;
}
