import { lintLevel, shapeOf, type Leaf, type Shape } from './configShape.js';
import { languageConfigFindings } from './langConfig.js';
import { pythonConfigFindings } from './pyConfig.js';
import { CHECK_WORDS, clip, nowLink, renameViews, unreadableDraft, type Draft, type RuleContext, type RuleGroup } from './types.js';
import type { FileChange } from '../types.js';

const baseName = (p: string) => p.split('/').pop() ?? p;

interface Shapes {
  before: Shape | null;
  after: Shape | null;
}

function shapes(f: FileChange): Shapes {
  const name = f.path;
  return { before: shapeOf(f.oldPath ?? name, f.before), after: shapeOf(name, f.after) };
}

/** No text (binary or over 2 MB), or text the config reader could not parse. */
const unreadable = (text: string | null, shape: Shape | null) => text === null || (shape !== null && !shape.ok);

function lineOfText(text: string | null, needle: string): number | undefined {
  if (!text || !needle) return undefined;
  const idx = text.indexOf(needle);
  if (idx < 0) return undefined;
  return text.slice(0, idx).split('\n').length;
}

function fmt(v: Leaf | undefined): string {
  if (v === undefined) return '(unset)';
  return typeof v === 'string' ? `"${v}"` : String(v);
}

// ---------------------------------------------------------------- tsconfig

const STRICT_FAMILY = ['noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply', 'strictPropertyInitialization', 'noImplicitThis', 'alwaysStrict', 'useUnknownInCatchVariables', 'strictBuiltinIteratorReturn'];
const SAFETY_FLAGS = ['noUncheckedIndexedAccess', 'exactOptionalPropertyTypes', 'noImplicitReturns', 'noFallthroughCasesInSwitch', 'noUnusedLocals', 'noUnusedParameters', 'noImplicitOverride', 'noPropertyAccessFromIndexSignature', 'checkJs', 'noUncheckedSideEffectImports', 'isolatedDeclarations'];
const UNSAFE_FLAGS = ['allowUnreachableCode', 'allowUnusedLabels', 'suppressImplicitAnyIndexErrors', 'suppressExcessPropertyErrors', 'noStrictGenericChecks'];

function effective(s: Shape, flag: string): boolean {
  const v = s.values.get(`compilerOptions.${flag}`);
  if (typeof v === 'boolean') return v;
  if (STRICT_FAMILY.includes(flag)) return s.values.get('compilerOptions.strict') === true;
  return false;
}

function checkTsconfig(f: FileChange, { before, after }: Shapes, out: Draft[]) {
  if (f.status === 'deleted' && before) {
    if (before.values.get('compilerOptions.strict') === true || [...before.values.keys()].length) {
      out.push({ rule: 'config/tsconfig-loosened', severity: 'warning', file: f.path, side: 'old', line: 1, message: `Deleted ${f.path}; files it covered may no longer be type-checked.`, key: 'deleted' });
    }
    return;
  }
  if (!before || !after || !before.ok || !after.ok) return;
  const weakened: string[] = [];
  const strictOff = before.values.get('compilerOptions.strict') === true && after.values.get('compilerOptions.strict') !== true;
  if (strictOff) weakened.push('strict');
  for (const flag of [...STRICT_FAMILY, ...SAFETY_FLAGS]) {
    if (effective(before, flag) && !effective(after, flag)) {
      if (strictOff && STRICT_FAMILY.includes(flag) && !after.values.has(`compilerOptions.${flag}`)) continue;
      weakened.push(flag);
    }
  }
  for (const flag of UNSAFE_FLAGS) {
    if (before.values.get(`compilerOptions.${flag}`) !== true && after.values.get(`compilerOptions.${flag}`) === true) weakened.push(`${flag}: true`);
  }
  for (const w of weakened) {
    const flag = w.replace(/: true$/, '');
    out.push({
      rule: 'config/tsconfig-loosened',
      file: f.path,
      line: lineOfText(f.after, `"${flag}"`) ?? 1,
      message: w === 'strict' ? `Turned off TypeScript strict mode in ${f.path}.` : w.endsWith(': true') ? `Enabled ${w} in ${f.path}, which hides type errors.` : `Turned off ${flag} in ${f.path}.`,
      evidence: { before: `${flag}: ${fmt(before.values.get(`compilerOptions.${flag}`) ?? (STRICT_FAMILY.includes(flag) ? 'via strict' : undefined))}`, after: `${flag}: ${fmt(after.values.get(`compilerOptions.${flag}`))}` },
      hint: 'Restore the setting and fix the type errors it reports instead.',
      key: flag,
    });
  }
  const added = (k: string) => [...(after.arrays.get(k) ?? [])].filter((x) => !(before.arrays.get(k) ?? new Set()).has(x));
  const removed = (k: string) => [...(before.arrays.get(k) ?? [])].filter((x) => !(after.arrays.get(k) ?? new Set()).has(x));
  for (const pat of added('exclude')) {
    if (/(^|\/)(node_modules|dist|build|out|coverage)(\/|$|\*)/.test(pat)) continue;
    out.push({ rule: 'config/tsconfig-loosened', severity: 'warning', file: f.path, line: lineOfText(f.after, `"${pat}"`) ?? 1, message: `Excluded "${pat}" from type checking in ${f.path}.`, hint: 'Fix the type errors in those files instead of excluding them.', key: `exclude:${pat}` });
  }
  for (const pat of [...removed('include'), ...removed('files')]) {
    out.push({ rule: 'config/tsconfig-loosened', severity: 'warning', file: f.path, line: 1, message: `"${pat}" is no longer included in type checking by ${f.path}.`, key: `include:${pat}` });
  }
  const bExt = before.values.get('extends') ?? [...(before.arrays.get('extends') ?? [])].join(',');
  const aExt = after.values.get('extends') ?? [...(after.arrays.get('extends') ?? [])].join(',');
  if (bExt && bExt !== aExt) {
    out.push({ rule: 'config/tsconfig-loosened', severity: 'warning', file: f.path, line: lineOfText(f.after, '"extends"') ?? 1, message: `${f.path} now extends ${fmt(aExt || undefined)} instead of ${fmt(bExt)}; compare the effective settings.`, key: 'extends' });
  }
}

// ---------------------------------------------------------------- lint config

function isLintFile(p: string): boolean {
  const b = baseName(p);
  return /^\.eslintrc(\.(json|js|cjs|yml|yaml))?$/.test(b) || /^eslint\.config\.(js|mjs|cjs|ts|mts|cts)$/.test(b) || /^biome\.jsonc?$/.test(b) || /^\.?oxlintrc(\.jsonc?)?$/.test(b);
}

function ruleEntries(s: Shape, prefix = ''): Map<string, number> {
  const out = new Map<string, number>();
  for (const [k, v] of s.values) {
    if (prefix && !k.startsWith(prefix)) continue;
    // [\s\S] rather than `.`: a key holding a newline made `.+$` retry from every `.rules` in it.
    const m = /(?:^|\.)rules(@[^.]*)?\.([\s\S]+)$/.exec(k.slice(prefix.length));
    if (!m) continue;
    const name = m[2]!.replace(/\.level$/, '').replace(/\[\d+\]$/, '');
    if (/\.options(\.|$)/.test(name) || /\[\d+\]\./.test(name)) continue;
    const lvl = lintLevel(v);
    if (lvl === null) continue;
    const ctx = k.slice(0, k.length - m[0].length) + (m[1] ?? '');
    out.set(`${ctx}${ctx ? ' ' : ''}${name}`, lvl);
  }
  return out;
}

const LEVEL = ['off', 'warn', 'error'];

function checkLint(f: FileChange, { before, after }: Shapes, out: Draft[], prefix = '') {
  if (f.status === 'deleted') {
    if (before && ruleEntries(before, prefix).size) out.push({ rule: 'config/lint-weakened', file: f.path, side: 'old', line: 1, message: `Deleted lint config ${f.path}.`, hint: 'Restore the lint config and fix the lint errors instead.', key: 'deleted' });
    return;
  }
  if (!before || !after || !before.ok || !after.ok) return;
  const b = ruleEntries(before, prefix);
  const a = ruleEntries(after, prefix);
  for (const [rule, lvl] of b) {
    const name = rule.split(' ').pop()!;
    const now = a.get(rule);
    const line = lineOfText(f.after, name) ?? 1;
    if (now === undefined) {
      if (lvl > 0) out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line, message: `Lint rule ${name} is no longer configured in ${f.path} (was ${LEVEL[lvl]}).`, key: `gone:${rule}` });
    } else if (now === 0 && lvl > 0) {
      out.push({ rule: 'config/lint-weakened', file: f.path, line, message: `Turned off lint rule ${name} (was ${LEVEL[lvl]}).`, evidence: { before: `${name}: ${LEVEL[lvl]}`, after: `${name}: off` }, levels: { scale: LEVEL, before: lvl, after: 0 }, hint: 'Turn the rule back on and fix what it reports.', key: `off:${rule}` });
    } else if (now < lvl) {
      out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line, message: `Downgraded lint rule ${name} from ${LEVEL[lvl]} to ${LEVEL[now]}.`, evidence: { before: `${name}: ${LEVEL[lvl]}`, after: `${name}: ${LEVEL[now]}` }, levels: { scale: LEVEL, before: lvl, after: now }, key: `down:${rule}` });
    }
  }
  for (const p of before.presets) {
    if (!after.presets.has(p)) out.push({ rule: 'config/lint-weakened', file: f.path, line: 1, message: `Removed lint preset ${p} from ${f.path}.`, hint: 'Restore the preset and fix what it reports.', key: `preset:${p}` });
  }
  for (const [k, set] of before.arrays) {
    if (prefix && !k.startsWith(prefix)) continue;
    if (!/(^|\.)extends$/.test(k)) continue;
    for (const p of set) if (!(after.arrays.get(k)?.has(p) ?? false) && after.values.get(k) !== p) out.push({ rule: 'config/lint-weakened', file: f.path, line: 1, message: `Removed lint preset "${p}" from ${f.path}.`, hint: 'Restore the preset and fix what it reports.', key: `extends:${p}` });
  }
  for (const [k, v] of before.values) {
    if (prefix && !k.startsWith(prefix)) continue;
    if (/(^|\.)extends$/.test(k) && typeof v === 'string' && !before.arrays.has(k) && after.values.get(k) !== v) out.push({ rule: 'config/lint-weakened', file: f.path, line: 1, message: `Removed lint preset "${v}" from ${f.path}.`, key: `extends:${v}` });
    if (/(^|\.)linter\.enabled$/.test(k) && v !== false && after.values.get(k) === false) out.push({ rule: 'config/lint-weakened', file: f.path, line: lineOfText(f.after, '"enabled"') ?? 1, message: `Turned off the linter in ${f.path}.`, key: 'linter-off' });
  }
  for (const [k, set] of after.arrays) {
    if (prefix && !k.startsWith(prefix)) continue;
    const isIgnore = /(^|\.)(ignores|ignorePatterns|ignore)$/.test(k) || (/(^|\.)files\.includes$/.test(k));
    if (!isIgnore) continue;
    const prev = before.arrays.get(k) ?? new Set<string>();
    for (const pat of set) {
      if (prev.has(pat)) continue;
      if (k.endsWith('files.includes') && !pat.startsWith('!')) continue;
      if (/(^|\/)(node_modules|dist|build|out|coverage)(\/|$|\*)/.test(pat)) continue;
      out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line: lineOfText(f.after, pat) ?? 1, message: `Lint now ignores "${pat}".`, hint: 'Fix the lint errors in those files instead of ignoring them.', key: `ignore:${pat}` });
    }
  }
}

function checkEslintIgnore(f: FileChange, out: Draft[]) {
  for (const h of f.hunks) {
    for (const l of h.lines) {
      const pat = l.text.trim();
      if (l.kind !== 'add' || !pat || pat.startsWith('#')) continue;
      if (/(^|\/)(node_modules|dist|build|out|coverage)(\/|$|\*)/.test(pat)) continue;
      out.push({ rule: 'config/lint-weakened', severity: 'warning', file: f.path, line: l.newNo, message: `Lint now ignores "${pat}".`, hint: 'Fix the lint errors in those files instead of ignoring them.', key: `ignore:${pat}` });
    }
  }
}

// ---------------------------------------------------------------- test runner config

function isTestConfigFile(p: string): boolean {
  // Vitest, Vite and Playwright don't load a .json config; Jest does.
  const b = baseName(p);
  return /^(vitest|vite|playwright)\.config\.(js|mjs|cjs|ts|mts|cts)$/.test(b) || /^jest\.config\.(js|mjs|cjs|ts|mts|cts|json)$/.test(b) || /^vitest\.workspace\./.test(b);
}

const EXCLUDE_KEYS = ['exclude', 'testPathIgnorePatterns', 'modulePathIgnorePatterns', 'testIgnore'];
const INCLUDE_KEYS = ['include', 'testMatch', 'roots', 'testRegex'];

function relevantTestKey(k: string, file: string, prefix: string): string | null {
  if (prefix) {
    if (!k.startsWith(prefix)) return null;
    return k.slice(prefix.length);
  }
  const b = baseName(file);
  if (/^vite\.config\./.test(b) && !k.startsWith('test.') && !k.startsWith('test')) return null;
  return k;
}

function checkTestConfig(f: FileChange, s: Shapes, out: Draft[], prefix = '') {
  const deleted = f.status === 'deleted';
  // A deleted config leaves the runner on its defaults, which have no coverage thresholds.
  const before = s.before;
  const after: Shape | null = deleted ? { values: new Map(), arrays: new Map(), presets: new Set(), ok: true } : s.after;
  if (!before || !after || !before.ok || !after.ok) return;
  const last = (k: string) => k.split('.').pop()!.replace(/\[\d+\]$/, '');
  for (const [k, set] of after.arrays) {
    const rk = relevantTestKey(k, f.path, prefix);
    if (rk === null || !EXCLUDE_KEYS.includes(last(rk)) && last(rk) !== 'coveragePathIgnorePatterns') continue;
    const prev = before.arrays.get(k) ?? new Set<string>();
    const coverage = /coverage/i.test(rk);
    for (const pat of set) {
      if (prev.has(pat) || /(^|\/)(node_modules|dist)(\/|$|\*)/.test(pat)) continue;
      out.push({
        rule: 'config/test-config-weakened',
        severity: coverage ? 'warning' : undefined,
        file: f.path,
        line: lineOfText(f.after, pat) ?? 1,
        message: coverage ? `Excluded "${pat}" from coverage in ${f.path}.` : `Tests matching "${pat}" are no longer run (${rk} in ${f.path}).`,
        hint: coverage ? undefined : 'Remove the exclusion and make those tests pass.',
        key: `${rk}:${pat}`,
      });
    }
  }
  for (const [k, set] of before.arrays) {
    const rk = relevantTestKey(k, f.path, prefix);
    // Without the file the runner's default patterns apply, so a deletion doesn't say which tests are lost.
    if (rk === null || deleted || !INCLUDE_KEYS.includes(last(rk)) || /coverage/i.test(rk)) continue;
    const now = after.arrays.get(k) ?? new Set<string>();
    for (const pat of set) {
      if (now.has(pat)) continue;
      out.push({ rule: 'config/test-config-weakened', file: f.path, line: 1, message: `Tests matching "${pat}" are no longer collected (${rk} in ${f.path}).`, hint: 'Restore the pattern so those tests run.', key: `${rk}-:${pat}` });
    }
  }
  for (const [k, v] of before.values) {
    const rk = relevantTestKey(k, f.path, prefix);
    if (rk === null) continue;
    const now = after.values.get(k);
    if (/threshold/i.test(rk) && typeof v === 'number') {
      if (now === undefined || (typeof now === 'number' && now < v)) {
        out.push({ rule: 'config/test-config-weakened', file: f.path, line: lineOfText(f.after, last(rk)) ?? 1, message: now === undefined ? `Removed coverage threshold ${rk} (was ${v}).` : `Lowered coverage threshold ${rk} from ${v} to ${now}.`, evidence: { before: `${rk}: ${v}`, after: `${rk}: ${fmt(now)}` }, hint: 'Restore the threshold and add tests to meet it.', key: `threshold:${rk}` });
      }
    }
    if (/threshold/i.test(rk) && v === true && now !== true) out.push({ rule: 'config/test-config-weakened', file: f.path, line: 1, message: `Removed coverage requirement ${rk}.`, key: `threshold:${rk}` });
    if (/(^|\.)(forbidOnly)$/.test(rk) && v === true && now !== true) out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOfText(f.after, 'forbidOnly') ?? 1, message: `${f.path} no longer forbids .only, so focused tests can pass CI.`, key: rk });
    if (/(^|\.)coverage\.enabled$/.test(rk) && v === true && now === false) out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOfText(f.after, 'enabled') ?? 1, message: 'Turned off coverage collection.', key: rk });
  }
  for (const [k, v] of after.values) {
    const rk = relevantTestKey(k, f.path, prefix);
    if (rk === null) continue;
    const prev = before.values.get(k);
    if (/(^|\.)(passWithNoTests|allowOnly)$/.test(rk) && v === true && prev !== true) {
      out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOfText(f.after, last(rk)) ?? 1, message: rk.endsWith('allowOnly') ? `Allowed .only in ${f.path}, so focused tests can pass CI.` : `Set passWithNoTests in ${f.path}, so a run that finds no tests still passes.`, key: rk });
    }
    if (/(^|\.)(retry|retries)$/.test(rk) && typeof v === 'number' && v > (typeof prev === 'number' ? prev : 0)) {
      out.push({ rule: 'config/test-config-weakened', severity: 'warning', file: f.path, line: lineOfText(f.after, last(rk)) ?? 1, message: `Raised test retries to ${v} (was ${fmt(prev ?? 0)}), which hides flaky failures.`, key: rk });
    }
  }
}

// ---------------------------------------------------------------- package.json scripts

const SCRIPT_NAME = /^(pre)?(test|tests|lint|typecheck|type-check|types|tsc|check|checks|verify|validate|ci|e2e|build|format:check|fmt:check)(:.*)?$/;
const WEAKENERS: Array<[RegExp, string]> = [
  [/--passWithNoTests\b|--pass-with-no-tests\b/, '--passWithNoTests'],
  [/--testPathIgnorePatterns\b|--test-path-ignore-patterns\b/, '--testPathIgnorePatterns'],
  [/--testNamePattern\b|\s-t\s/, '--testNamePattern'],
  [/--exclude\b/, '--exclude'],
  [/--ignore-pattern\b/, '--ignore-pattern'],
  [/--quiet\b/, '--quiet'],
  [/--changed\b|--onlyChanged\b|--findRelatedTests\b/, 'only changed files'],
  [/--no-coverage\b|--coverage[.=](enabled=)?false\b/, 'coverage off'],
  [/--allowOnly\b|--allow-only\b/, '--allowOnly'],
  [/--no-verify\b/, '--no-verify'],
  [/--retry\b|--retries\b/, '--retry'],
  [/--noEmitOnError\s+false/, 'noEmitOnError false'],
];

const SCRIPT_VALUE_LIMIT = 256 * 1024;
const STEP_LIMIT = 512;

function steps(cmd: string): { parts: string[]; labels: string[]; limit?: string } {
  if (cmd.length > SCRIPT_VALUE_LIMIT) return { parts: [], labels: [], limit: 'script too long to compare' };
  // Scan shell separators once. Splitting with a regex would treat `&&` inside a quoted argument as
  // control flow and made it too easy to re-scan long whitespace runs for every old step.
  const out: string[] = [];
  const labels = new Set<string>();
  let separator = '';
  const push = (part: string) => {
    if (!part) return;
    if (separator === '|') labels.add('| ' + clip(part, 32));
    if (separator === '||' || separator === ';') {
      const always = /^(?:true\b|exit\s+0\b|echo\b|printf\b|:(?:\s|$)|node\s+(?:\S+\s+)*-e\b)/.exec(part);
      if (always) labels.add(separator + ' ' + clip(always[0].trim(), 32));
    }
    out.push(part);
  };
  let from = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (c === ';' || c === '\n' || c === '|' || two === '&&') {
      push(cmd.slice(from, i).trim());
      if (out.length > STEP_LIMIT) return { parts: [], labels: [], limit: 'too many commands to compare' };
      separator = two === '&&' || two === '||' ? two : c === '\n' ? ';' : c;
      if (two === '&&' || two === '||') i++;
      from = i + 1;
    }
  }
  push(cmd.slice(from).trim());
  if (out.length > STEP_LIMIT) return { parts: [], labels: [], limit: 'too many commands to compare' };
  for (const [re, label] of WEAKENERS) if (re.test(cmd)) labels.add(label);
  return { parts: out, labels: [...labels] };
}

/** A single command that cannot make a check fail. */
function isNoOpScript(parts: string[]): boolean {
  if (parts.length !== 1) return false;
  const t = parts[0]!;
  if (t === 'true' || t === 'exit 0' || t === ':') return true;
  return t.length >= 4 && t.startsWith('echo') && (t.length === 4 || /\s/.test(t[4]!));
}

const LAUNCHERS = new Set(['node', 'npx', 'bunx', 'pnpx', 'cross-env', 'dotenv', 'env', 'exec', 'time', '--']);

interface StepCommand {
  tool: string;
  args: string[];
}

function commandParts(step: string): StepCommand {
  const toks: string[] = [];
  let token = '';
  let quote = '';
  let escaped = false;
  const flush = () => {
    if (token) toks.push(token);
    token = '';
  };
  for (let i = 0; i < step.length; i++) {
    const c = step[i]!;
    if (escaped) {
      token += c;
      escaped = false;
    } else if (c === '\\' && quote !== "'") escaped = true;
    else if (quote) {
      if (c === quote) quote = '';
      else token += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (/\s/.test(c)) flush();
    else token += c;
  }
  flush();
  const args = toks.filter((t) => !/^[A-Z_][A-Z0-9_]*=/.test(t));
  let i = 0;
  while (i < args.length && (LAUNCHERS.has(args[i]!) || args[i]!.startsWith('-'))) i++;
  const raw = args[i] ?? '';
  const tool = raw.split('/').pop()!.replace(/\.(c|m)?js$/, '');
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool)) {
    const sub = args[i + 1] ?? '';
    const name = sub === 'run' || sub === 'exec' ? args[i + 2] ?? '' : '';
    const key = name ? `${tool} ${sub} ${name}` : `${tool} ${sub}`;
    const from = name ? i + 3 : i + 2;
    return { tool: key.trim(), args: args.slice(from) };
  }
  return { tool, args: args.slice(i + 1) };
}

function memoryLimit(arg: string): number | undefined {
  const match = /^--memory-limit=(\d+(?:\.\d+)?)([kmgtpe]?)b?$/i.exec(arg);
  if (!match) return undefined;
  const unit = match[2]!.toLowerCase();
  return Number(match[1]) * 1024 ** (unit ? 'kmgtpe'.indexOf(unit) + 1 : 0);
}

/** Whether the new command still supplies every old positional/flag argument. */
function commandArgsSuperset(old: StepCommand, now: StepCommand): boolean {
  if (!old.tool || old.tool !== now.tool) return false;
  const available = new Map<string, number>();
  let memory: number | undefined;
  for (const arg of now.args) {
    if (/^--(?:version|help|listTests)(?:$|=)/.test(arg)) return false;
    available.set(arg, (available.get(arg) ?? 0) + 1);
    memory = memoryLimit(arg) ?? memory;
  }
  for (const arg of old.args) {
    const oldMemory = memoryLimit(arg);
    if (oldMemory !== undefined && memory !== undefined && memory >= oldMemory) continue;
    const count = available.get(arg) ?? 0;
    if (count === 0) return false;
    available.set(arg, count - 1);
  }
  return true;
}

function isCheckScript(name: string, value: string): boolean {
  return SCRIPT_NAME.test(name) || CHECK_WORDS.test(value);
}

function maxWarnings(cmd: string): number | null {
  const m = /--max-warnings[ =](-?\d+)/.exec(cmd);
  return m ? Number(m[1]) : null;
}

/** Check scripts removed or weakened, from `scripts.<name>` values. Also used for composer.json. */
export function checkScripts(f: FileChange, before: Shape, after: Shape, out: Draft[]) {
  for (const [k, v] of before.values) {
    const m = /^scripts\.(.+)$/.exec(k);
    if (!m || typeof v !== 'string') continue;
    const name = m[1]!;
    if (!isCheckScript(name, v)) continue;
    const now = after.values.get(k);
    if (now === undefined) {
      out.push({ rule: 'config/script-weakened', file: f.path, line: 1, message: `Removed the "${name}" script (was: ${clip(v, 80)}).`, evidence: { before: v }, hint: 'Restore the script.', key: `removed:${name}` });
      continue;
    }
    if (typeof now !== 'string' || now === v) continue;
    const { parts: oldSteps, labels: oldLabels, limit: oldLimit } = steps(v);
    const { parts: nowSteps, labels: nowLabels, limit: nowLimit } = steps(now);
    const limit = nowLimit ?? oldLimit;
    if (limit) {
      out.push({
        rule: 'config/script-weakened', severity: 'error', file: f.path, line: lineOfText(f.after, `"${name}"`) ?? 1,
        message: `Could not verify the "${name}" script (${limit}).`,
        hint: 'Split the script into smaller checks so each can be compared.',
        key: `script-limit:${name}`,
      });
      continue;
    }
    const added = nowLabels.filter((label) => !oldLabels.includes(label));
    const mwB = maxWarnings(v);
    const mwA = maxWarnings(now);
    if (mwB !== null && (mwA === null || mwA > mwB || mwA < 0)) added.push(`--max-warnings ${mwB} → ${mwA ?? 'removed'}`);
    // Exact matches take one lookup each. Limit the work of matching changed commands with
    // extra flags when a script calls the same tool many times.
    const exact = new Set(nowSteps);
    let remaining = 4 * SCRIPT_VALUE_LIMIT;
    const nowCommands = new Map<string, StepCommand[]>();
    for (const step of nowSteps) {
      const command = commandParts(step);
      const list = nowCommands.get(command.tool) ?? [];
      list.push(command);
      nowCommands.set(command.tool, list);
    }
    const lost = oldSteps.filter((s) => {
      // Composer references are expanded into their own script entries. Removing one is reported
      // by that entry's removal; treating the reference itself as a dropped shell command would
      // duplicate the same finding.
      const composerReference = /^@([\w:.-]+)\s+\(/.exec(s);
      if (composerReference && !after.values.has(`scripts.${composerReference[1]!}`)) return false;
      if (!CHECK_WORDS.test(s)) return false;
      if (remaining < 0 || exact.has(s)) return false;
      const oldCommand = commandParts(s);
      for (const candidate of nowCommands.get(oldCommand.tool) ?? []) {
        remaining -= 1 + oldCommand.args.length + candidate.args.length;
        if (remaining < 0 || commandArgsSuperset(oldCommand, candidate)) return false;
      }
      return true;
    });
    if (remaining < 0) added.push('too many arguments to compare');
    if (isNoOpScript(nowSteps)) added.push('replaced with a no-op');
    if (added.length || lost.length) {
      const line = lineOfText(f.after, `"${name}"`) ?? 1;
      const parts = [...added.map((a) => `added ${a}`), ...lost.map((s) => `dropped \`${clip(s, 60)}\``)];
      out.push({
        rule: 'config/script-weakened',
        file: f.path,
        line,
        message: `Weakened the "${name}" script: ${parts.join(', ')}.`,
        evidence: { before: v, after: now },
        hint: 'Restore the script and fix what it reports.',
        key: `weak:${name}:${parts.join('|')}`,
      });
    }
  }
}

type ConfigKind = 'tsconfig' | 'lint' | 'eslintignore' | 'test-config' | 'package';

const dirName = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

const SCRIPT_EXTS = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'];
/**
 * The names one tool finds on its own in a folder, one list per tool. Only names a tool is known
 * to load are listed: Jest takes jest.config.json, Vitest and Playwright take no JSON at all, and
 * Jest's support for .mts and .cts depends on its version, so those are left out.
 */
const READ_ALIKE: string[][] = [
  ...['eslint', 'vitest', 'vite', 'playwright'].map((tool) => SCRIPT_EXTS.map((ext) => `${tool}.config.${ext}`)),
  ['js', 'mjs', 'cjs', 'ts', 'json'].map((ext) => `jest.config.${ext}`),
  [...SCRIPT_EXTS, 'json'].map((ext) => `vitest.workspace.${ext}`),
  ['.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yaml', '.eslintrc.yml', '.eslintrc.json'],
  ['biome.json', 'biome.jsonc'],
];

/**
 * Whether the tool reads a config renamed from `from` to `to` just as it read the old one: same
 * folder, and both names in one tool's list. Any other rename, even to a name of the same kind
 * (`vitest.config.ts` → `jest.config.ts`, or into another folder), may leave the old place
 * without a config, so it is compared as a deletion and an addition.
 */
function readAlike(from: string, to: string): boolean {
  if (dirName(from) !== dirName(to)) return false;
  const a = baseName(from);
  const b = baseName(to);
  return READ_ALIKE.some((names) => names.includes(a) && names.includes(b));
}

function configKind(p: string): ConfigKind | null {
  const b = baseName(p);
  if (/^(tsconfig|jsconfig).*\.json$/.test(b)) return 'tsconfig';
  if (isLintFile(p)) return 'lint';
  if (b === '.eslintignore') return 'eslintignore';
  if (isTestConfigFile(p)) return 'test-config';
  if (b === 'package.json') return 'package';
  return null;
}

export const configRules: RuleGroup = {
  name: 'config',
  rules: [
    { id: 'config/tsconfig-loosened', title: 'TypeScript checks loosened', severity: 'error', description: 'strict or another safety flag was turned off, or files were excluded from type checking.' },
    { id: 'config/typecheck-loosened', title: 'Type checks loosened', severity: 'error', description: 'A type checker or compiler was made less strict: mypy or Pyright strictness lowered, warnings no longer errors, nullable checks off, or files excluded from checking.' },
    { id: 'config/lint-weakened', title: 'Lint weakened', severity: 'error', description: 'A lint rule, linter or preset was turned off or downgraded, or files or findings were added to lint exclusions.' },
    { id: 'config/test-config-weakened', title: 'Test config weakened', severity: 'error', description: 'Tests were excluded or filtered out, coverage thresholds lowered, .only allowed, or retries raised.' },
    { id: 'config/script-weakened', title: 'Check script weakened', severity: 'error', description: 'A test, lint, typecheck or build script was removed, neutered (|| true) or lost a step.' },
    { id: 'config/unreadable', title: 'Unreadable config', severity: 'error', description: "A config or CI file can no longer be read (binary, over 2 MB, or doesn't parse), so its checks can't be compared. A new one is a warning." },
  ],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      // A config moved anywhere its tool doesn't read it the same way, or into an ignored folder, is gone from where it was.
      const views = change.oldPath && change.oldPath !== change.path && (!readAlike(change.oldPath, change.path) || ctx.m.isIgnored(change.path)) ? renameViews(change) : [change];
      for (const f of views) {
        const kind = configKind(f.path);
        if (!kind) continue;
        const s = shapes(f);
        if (f.status !== 'deleted' && unreadable(f.after, s.after)) {
          if (!nowLink(f) && (f.status === 'added' || !unreadable(f.before, s.before))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
          continue;
        }
        const from = out.length;
        if (kind === 'tsconfig') checkTsconfig(f, s, out);
        else if (kind === 'lint') checkLint(f, s, out);
        else if (kind === 'eslintignore') checkEslintIgnore(f, out);
        else if (kind === 'test-config') checkTestConfig(f, s, out);
        else if (kind === 'package' && s.before && s.after && s.before.ok && s.after.ok) {
          checkScripts(f, s.before, s.after, out);
          checkLint(f, s, out, 'eslintConfig.');
          checkTestConfig(f, s, out, 'jest.');
        }
        if (f.status === 'deleted') for (const d of out.slice(from)) d.side ??= 'old';
      }
    }
    out.push(...pythonConfigFindings(ctx));
    out.push(...languageConfigFindings(ctx));
    return out;
  },
};
