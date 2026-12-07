import { parse as parseJsonc } from 'jsonc-parser';
import { PHP_SYNTAX, phpCode } from '../lang/php.js';
import { readSource } from '../lang/source.js';
import type { FileChange } from '../types.js';
import { checkScripts } from './config.js';
import type { Shape } from './configShape.js';
import type { ConfigReader } from './langConfig.js';
import { clip, nowLink, renameViews, stripBom, unreadableDraft, type Draft, type RuleContext } from './types.js';

/**
 * PHP tool configs: PHPStan (`phpstan.neon` and its baseline), Psalm (`psalm.xml` and its
 * baseline), PHPUnit (`phpunit.xml`), PHP_CodeSniffer (`phpcs.xml`) and composer.json scripts.
 * Also a PHP file that loses `declare(strict_types=1)`.
 */

const base = (p: string) => p.split('/').pop() ?? p;
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '');

const PHPSTAN = /^phpstan(\.neon|\.neon\.dist|\.dist\.neon)$/;
const PHPSTAN_BASELINE = /baseline[^/]*\.neon$|^phpstan-baseline\.php$/;
const PSALM = /^psalm(\.xml|\.xml\.dist|\.dist\.xml)$/;
const PSALM_BASELINE = /^psalm-baseline\.xml$/;
const PHPUNIT = /^phpunit(\.xml|\.xml\.dist|\.dist\.xml)$/;
const PHPCS = /^\.?phpcs(\.xml|\.xml\.dist)$/;

type Kind = 'phpstan' | 'phpstan-baseline' | 'psalm' | 'psalm-baseline' | 'phpunit' | 'phpcs' | 'composer';

function kindOf(p: string): Kind | null {
  const b = base(p);
  if (PHPSTAN.test(b)) return 'phpstan';
  if (PHPSTAN_BASELINE.test(b)) return 'phpstan-baseline';
  if (PSALM.test(b)) return 'psalm';
  if (PSALM_BASELINE.test(b)) return 'psalm-baseline';
  if (PHPUNIT.test(b)) return 'phpunit';
  if (PHPCS.test(b)) return 'phpcs';
  if (b === 'composer.json') return 'composer';
  return null;
}

/**
 * A config a tool reads in place of another in the same folder: a new `phpunit.xml` hides
 * `phpunit.xml.dist`, so it is compared with the file it hides.
 */
const SHADOWS: Record<string, string[]> = {
  'phpunit.xml': ['phpunit.xml.dist', 'phpunit.dist.xml'],
  'phpunit.xml.dist': ['phpunit.dist.xml'],
  'psalm.xml': ['psalm.xml.dist', 'psalm.dist.xml'],
  '.phpcs.xml': ['phpcs.xml', '.phpcs.xml.dist', 'phpcs.xml.dist'],
  'phpcs.xml': ['.phpcs.xml.dist', 'phpcs.xml.dist'],
  '.phpcs.xml.dist': ['phpcs.xml.dist'],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(SHADOWS, null);

function lineOf(text: string | null, needle: string): number {
  if (!text || !needle) return 1;
  const i = text.indexOf(needle);
  return i < 0 ? 1 : text.slice(0, i).split('\n').length;
}

/** Items of `after` that `before` doesn't have, counting repeats. */
function grew(before: string[], after: string[]): string[] {
  const left = new Map<string, number>();
  for (const b of before) left.set(b, (left.get(b) ?? 0) + 1);
  const out: string[] = [];
  for (const a of after) {
    const n = left.get(a) ?? 0;
    if (n > 0) left.set(a, n - 1);
    else out.push(a);
  }
  return out;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------ a small XML reader

export interface XmlEl {
  name: string;
  attrs: Record<string, string>;
  children: XmlEl[];
  text: string;
}

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** The root element, or null when the text isn't well-formed XML. Namespace prefixes are dropped from names. */
export function parseXml(text: string): XmlEl | null {
  const doc: XmlEl = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [doc];
  const n = text.length;
  let i = 0;
  const local = (name: string) => name.replace(/^[\w.-]+:/, '');
  while (i < n) {
    const top = stack[stack.length - 1]!;
    const lt = text.indexOf('<', i);
    if (lt < 0) {
      top.text += text.slice(i);
      break;
    }
    top.text += decode(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const e = text.indexOf('-->', lt + 4);
      if (e < 0) return null;
      i = e + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const e = text.indexOf(']]>', lt);
      if (e < 0) return null;
      top.text += text.slice(lt + 9, e);
      i = e + 3;
    } else if (text.startsWith('<?', lt)) {
      const e = text.indexOf('?>', lt);
      if (e < 0) return null;
      i = e + 2;
    } else if (text.startsWith('<!', lt)) {
      // A doctype, with any internal subset in brackets.
      let depth = 0;
      let e = lt + 2;
      for (; e < n; e++) {
        if (text[e] === '[') depth++;
        else if (text[e] === ']') depth--;
        else if (text[e] === '>' && depth <= 0) break;
      }
      if (e >= n) return null;
      i = e + 1;
    } else if (text[lt + 1] === '/') {
      const e = text.indexOf('>', lt);
      if (e < 0) return null;
      const name = local(text.slice(lt + 2, e).trim());
      if (stack.length < 2 || top.name !== name) return null;
      stack.pop();
      i = e + 1;
    } else {
      const m = /^<([^\s/>]+)/.exec(text.slice(lt, lt + 200));
      if (!m) return null;
      const el: XmlEl = { name: local(m[1]!), attrs: {}, children: [], text: '' };
      let j = lt + m[0].length;
      let closed = false;
      for (;;) {
        while (j < n && /\s/.test(text[j]!)) j++;
        if (j >= n) return null;
        if (text[j] === '>') {
          j++;
          break;
        }
        if (text[j] === '/' && text[j + 1] === '>') {
          j += 2;
          closed = true;
          break;
        }
        const a = /^([^\s=/>]+)\s*=\s*(["'])/.exec(text.slice(j, j + 300));
        if (!a) return null;
        const q = a[2]!;
        const vs = j + a[0].length;
        const ve = text.indexOf(q, vs);
        if (ve < 0) return null;
        el.attrs[local(a[1]!)] = decode(text.slice(vs, ve));
        j = ve + 1;
      }
      top.children.push(el);
      if (!closed) stack.push(el);
      i = j;
    }
  }
  if (stack.length !== 1) return null;
  const roots = doc.children;
  return roots.length === 1 ? roots[0]! : null;
}

const kids = (el: XmlEl | undefined, name: string) => (el ? el.children.filter((c) => c.name === name) : []);
const kid = (el: XmlEl | undefined, name: string) => kids(el, name)[0];
const txt = (el: XmlEl) => el.text.trim();

/** Every element under `el`, depth first. */
function* all(el: XmlEl): Generator<XmlEl> {
  for (const c of el.children) {
    yield c;
    yield* all(c);
  }
}

// ------------------------------------------------------------------ a small NEON reader

interface NeonNode {
  key: string | null;
  value: string;
  children: NeonNode[];
}

/** Text before a `#` comment that isn't inside quotes. */
function stripComment(line: string): string {
  let q = '';
  for (let k = 0; k < line.length; k++) {
    const c = line[k]!;
    if (q) {
      if (c === q) q = '';
    } else if (c === "'" || c === '"') q = c;
    else if (c === '#' && (k === 0 || /\s/.test(line[k - 1]!))) return line.slice(0, k);
  }
  return line;
}

const unquote = (s: string) => {
  const t = s.trim();
  return /^(['"])[\s\S]*\1$/.test(t) && t.length >= 2 ? t.slice(1, -1) : t;
};

/**
 * NEON as PHPStan writes it: indented `key: value` maps and `- item` lists, with tabs or spaces.
 * Forgiving: what it can't follow it keeps as plain text, so it never fails.
 */
export function parseNeon(text: string): NeonNode {
  const root: NeonNode = { key: null, value: '', children: [] };
  const stack: Array<{ indent: number; node: NeonNode }> = [{ indent: -1, node: root }];
  for (const raw of stripBom(text).split(/\r?\n/)) {
    const line = stripComment(raw).replace(/\s+$/, '');
    if (!line.trim()) continue;
    const indent = /^[\t ]*/.exec(line)![0].length;
    let content = line.slice(indent);
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]!.node;
    let node: NeonNode;
    if (/^-(\s|$)/.test(content)) {
      content = content.slice(1).trim();
      node = { key: null, value: '', children: [] };
      parent.children.push(node);
      // `- message: x` opens a map inside the item: its first key, then the lines below.
      const kv = /^([\w.-]+|'[^']*'|"[^"]*")\s*:(?:\s+|$)(.*)$/.exec(content);
      if (kv) {
        node.children.push({ key: unquote(kv[1]!), value: kv[2]!.trim(), children: [] });
        stack.push({ indent, node });
        stack.push({ indent: indent + 1, node });
        continue;
      }
      node.value = content;
    } else {
      const kv = /^([\w.%-]+|'[^']*'|"[^"]*")\s*:(?:\s+|$)(.*)$/.exec(content);
      node = kv ? { key: unquote(kv[1]!), value: kv[2]!.trim(), children: [] } : { key: null, value: content, children: [] };
      parent.children.push(node);
    }
    stack.push({ indent, node });
  }
  return root;
}

const child = (n: NeonNode | undefined, key: string) => n?.children.find((c) => c.key === key);
const neonGet = (n: NeonNode, path: string) => path.split('.').reduce<NeonNode | undefined>((v, k) => child(v, k), n);

/** The text of a node and everything under it, for telling entries apart. */
function neonText(n: NeonNode): string {
  const head = n.key !== null ? `${n.key}: ${n.value}` : n.value;
  return [head, ...n.children.map(neonText)].filter(Boolean).join('; ');
}

/** List items of a node, from `- x` lines or an inline `[a, b]`; a map's entries count as items too. */
function neonItems(n: NeonNode | undefined): string[] {
  if (!n) return [];
  const v = n.value.trim();
  if (/^\[[\s\S]*\]$/.test(v)) return v.slice(1, -1).split(',').map(unquote).filter(Boolean);
  if (v && !n.children.length) return [unquote(v)];
  return n.children.flatMap((c) => (c.key === null && !c.children.length ? [unquote(c.value)] : c.key !== null && !c.children.length && !c.value ? [c.key] : [neonText(c)]));
}

/** Every path under a node, flattened (excludePaths can be a list or a map of lists). */
function neonLeaves(n: NeonNode | undefined): string[] {
  if (!n) return [];
  if (!n.children.length) return neonItems(n);
  return n.children.flatMap((c) => (c.children.length || /^\[/.test(c.value) ? neonLeaves(c) : c.key === null ? [unquote(c.value)] : c.value ? [unquote(c.value)] : []));
}

// ------------------------------------------------------------------ PHPStan

const levelRank = (v: string | undefined): number | null => {
  if (v === undefined) return null;
  const t = unquote(v).toLowerCase();
  if (t === 'max') return 10;
  return /^\d+$/.test(t) ? Number(t) : null;
};

/** Includes that add rules, so dropping one turns those rules off. */
const STRICT_INCLUDE = /strict-rules|deprecation-rules|bleedingEdge|phpstan-phpunit\/rules|rules\.neon/;
const VENDORISH = /(^|\/)(vendor|node_modules|var\/cache|storage\/framework)(\/|$|\*)/;

function phpstanCompare(f: FileChange, b: NeonNode, a: NeonNode, out: Draft[]) {
  const rule = 'config/typecheck-loosened';
  const push = (message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    out.push({ rule, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and fix the errors PHPStan reports.', key, ...extra });
  const lb = levelRank(neonGet(b, 'parameters.level')?.value);
  const la = levelRank(neonGet(a, 'parameters.level')?.value);
  if (lb !== null && la !== null && la < lb) push(`Lowered the PHPStan level from ${neonGet(b, 'parameters.level')!.value} to ${neonGet(a, 'parameters.level')!.value} in ${f.path}.`, 'level', 'level', { evidence: { before: `level: ${neonGet(b, 'parameters.level')!.value}`, after: `level: ${neonGet(a, 'parameters.level')!.value}` } });
  else if (lb !== null && la === null && !neonGet(a, 'parameters.level')) push(`${f.path} no longer sets a PHPStan level (was ${lb}), so PHPStan runs at the level given on the command line or its lowest.`, 'parameters', 'level', { severity: 'warning' });
  const ignores = grew(neonItems(neonGet(b, 'parameters.ignoreErrors')), neonItems(neonGet(a, 'parameters.ignoreErrors')));
  if (ignores.length) push(`Added ${ignores.length} ignoreErrors ${ignores.length === 1 ? 'entry' : 'entries'} to ${f.path}, so PHPStan no longer reports ${ignores.length === 1 ? 'that error' : 'those errors'}.`, 'ignoreErrors', `ignore:${ignores.join('|')}`, { evidence: { after: clip(ignores.join('\n'), 300) } });
  const excl = (n: NeonNode) => [...neonLeaves(neonGet(n, 'parameters.excludePaths')), ...neonLeaves(neonGet(n, 'parameters.excludes_analyse'))];
  const excluded = grew(excl(b), excl(a)).filter((p) => !VENDORISH.test(p));
  for (const p of excluded) push(`PHPStan no longer analyses "${p}" (excludePaths in ${f.path}).`, p, `exclude:${p}`, { severity: 'warning', hint: 'Fix the errors in those files instead of excluding them.' });
  const paths = grew(neonItems(neonGet(a, 'parameters.paths')), neonItems(neonGet(b, 'parameters.paths')));
  for (const p of paths) push(`PHPStan no longer analyses "${p}" (removed from paths in ${f.path}).`, 'paths', `paths:${p}`, { severity: 'warning' });
  const unmatched = (n: NeonNode) => unquote(neonGet(n, 'parameters.reportUnmatchedIgnoredErrors')?.value ?? '');
  if (unmatched(b) !== 'false' && unmatched(a) === 'false') push(`Set reportUnmatchedIgnoredErrors: false in ${f.path}, so ignore rules that no longer match anything stay unnoticed.`, 'reportUnmatchedIgnoredErrors', 'reportUnmatched', { severity: 'warning' });
  const flags = (n: NeonNode) => new Map((neonGet(n, 'parameters')?.children ?? []).filter((c) => c.key && /^(check|report)\w+$|^treatPhpDocTypesAsCertain$/.test(c.key) && c.key !== 'reportUnmatchedIgnoredErrors').map((c) => [c.key!, unquote(c.value)]));
  const fb = flags(b);
  const fa = flags(a);
  for (const [k, v] of fa) {
    const was = fb.get(k);
    if (v === 'false' && (was === 'true' || (k === 'treatPhpDocTypesAsCertain' && was !== 'false'))) push(`Turned off ${k} in ${f.path}.`, k, `flag:${k}`, { severity: 'warning', evidence: { before: `${k}: ${was ?? '(default)'}`, after: `${k}: false` } });
  }
  const inc = grew(neonItems(child(a, 'includes')), neonItems(child(b, 'includes'))).filter((p) => STRICT_INCLUDE.test(p));
  for (const p of inc) push(`Removed the PHPStan rule set "${p}" from ${f.path}.`, 'includes', `include:${p}`, { rule: 'config/lint-weakened', hint: 'Restore the include and fix what it reports.' });
}

/** How many errors a PHPStan baseline ignores. */
function baselineCount(path: string, text: string): number {
  if (/\.php$/.test(path)) {
    const entries = text.split(/\$ignoreErrors\s*\[\s*\]\s*=/).slice(1);
    return entries.reduce((n, e) => n + Number(/'count'\s*=>\s*(\d+)/.exec(e)?.[1] ?? 1), 0);
  }
  const items = neonGet(parseNeon(text), 'parameters.ignoreErrors')?.children ?? [];
  return items.reduce((n, it) => {
    const c = it.children.find((x) => x.key === 'count')?.value;
    return n + (c && /^\d+$/.test(c.trim()) ? Number(c) : 1);
  }, 0);
}

// ------------------------------------------------------------------ Psalm

const PSALM_STRICT_FLAGS = ['strictBinaryOperands', 'ensureArrayStringOffsetsExist', 'ensureArrayIntOffsetsExist', 'findUnusedCode', 'findUnusedVariablesAndParams', 'findUnusedPsalmSuppress', 'findUnusedBaselineEntry', 'reportMixedIssues', 'totallyTyped', 'disableSuppressAll', 'ensureOverrideAttribute'];

/** Issue handlers as text, one per suppression: `PossiblyNullReference=suppress`, `MixedAssignment=suppress directory=src/Legacy`. */
function issueHandlers(root: XmlEl): string[] {
  const out: string[] = [];
  for (const h of kid(root, 'issueHandlers')?.children ?? []) {
    if (h.attrs.errorLevel) out.push(`${h.name}=${h.attrs.errorLevel}`);
    for (const lvl of kids(h, 'errorLevel')) {
      const type = lvl.attrs.type ?? '';
      const targets = lvl.children.map((c) => `${c.name}=${c.attrs.name ?? txt(c)}`);
      if (!targets.length) out.push(`${h.name}=${type}`);
      for (const t of targets) out.push(`${h.name}=${type} ${t}`);
    }
  }
  return out;
}

const projectEntries = (root: XmlEl, under: 'projectFiles' | 'ignoreFiles') => {
  const pf = kid(root, 'projectFiles');
  const el = under === 'projectFiles' ? pf : kid(pf, 'ignoreFiles');
  return (el?.children ?? []).filter((c) => c.name === 'directory' || c.name === 'file').map((c) => c.attrs.name ?? txt(c));
};

function psalmCompare(f: FileChange, b: XmlEl, a: XmlEl, out: Draft[]) {
  const rule = 'config/typecheck-loosened';
  const push = (message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    out.push({ rule, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and fix the issues Psalm reports.', key, ...extra });
  const lb = Number(b.attrs.errorLevel ?? 2);
  const la = Number(a.attrs.errorLevel ?? 2);
  if (Number.isFinite(lb) && Number.isFinite(la) && la > lb) push(`Raised Psalm's errorLevel from ${lb} to ${la} in ${f.path}; higher levels report fewer issues.`, 'errorLevel', 'errorLevel', { evidence: { before: `errorLevel="${lb}"`, after: `errorLevel="${la}"` } });
  if (!b.attrs.errorBaseline && a.attrs.errorBaseline) push(`${f.path} now reads a Psalm baseline (${a.attrs.errorBaseline}), so the issues in it are no longer reported.`, 'errorBaseline', 'baseline');
  for (const flag of PSALM_STRICT_FLAGS) {
    if (b.attrs[flag] === 'true' && a.attrs[flag] !== 'true') push(`Turned off ${flag} in ${f.path}.`, flag, `flag:${flag}`, { severity: 'warning' });
  }
  const suppressed = grew(issueHandlers(b), issueHandlers(a)).filter((h) => /=(suppress|info)\b/.test(h));
  if (suppressed.length) push(`Added ${plural(suppressed.length, 'Psalm issue suppression')} in ${f.path}: ${clip(suppressed.join(', '), 160)}.`, suppressed[0]!.split('=')[0]!, `handlers:${suppressed.join('|')}`);
  for (const p of grew(projectEntries(b, 'ignoreFiles'), projectEntries(a, 'ignoreFiles')).filter((x) => !VENDORISH.test(x))) push(`Psalm now ignores "${p}" (ignoreFiles in ${f.path}).`, p, `ignore:${p}`, { severity: 'warning', hint: 'Fix the issues in those files instead of ignoring them.' });
  for (const p of grew(projectEntries(a, 'projectFiles'), projectEntries(b, 'projectFiles'))) push(`Psalm no longer analyses "${p}" (removed from projectFiles in ${f.path}).`, 'projectFiles', `project:${p}`, { severity: 'warning' });
}

/** How many issue occurrences a Psalm baseline suppresses. */
function psalmBaselineCount(root: XmlEl): number {
  let n = 0;
  for (const file of kids(root, 'file')) {
    for (const issue of file.children) {
      const codes = kids(issue, 'code').length;
      n += Math.max(codes, Number(issue.attrs.occurrences ?? 0) || 0, codes ? 0 : 1);
    }
  }
  return n;
}

// ------------------------------------------------------------------ PHPUnit

const PHPUNIT_STRICT = /^(failOn\w+|beStrictAbout\w+|requireCoverageMetadata|enforceTimeLimit|requireSealedMockObjects)$/;

function phpunitParts(root: XmlEl) {
  const suites = kids(kid(root, 'testsuites'), 'testsuite');
  // Some configs put a single <testsuite> straight under the root.
  suites.push(...kids(root, 'testsuite'));
  const dirs = suites.flatMap((s) => s.children.filter((c) => c.name === 'directory' || c.name === 'file').map(txt));
  const excludes = suites.flatMap((s) => kids(s, 'exclude').map(txt));
  const groups = kid(root, 'groups');
  const coverage = [kid(root, 'source'), kid(root, 'coverage'), kid(kid(root, 'filter'), 'whitelist')].flatMap((el) => kids(el, 'exclude').flatMap((x) => x.children.map((c) => `${c.name}: ${c.attrs.suffix ? `*${c.attrs.suffix} in ` : ''}${txt(c)}`)));
  return {
    dirs,
    excludes,
    excludeGroups: kids(kid(groups, 'exclude'), 'group').map(txt),
    includeGroups: kids(kid(groups, 'include'), 'group').map(txt),
    coverage,
  };
}

function phpunitCompare(f: FileChange, b: XmlEl, a: XmlEl, out: Draft[]) {
  const rule = 'config/test-config-weakened';
  const push = (message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    out.push({ rule, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and make those tests pass.', key, ...extra });
  const pb = phpunitParts(b);
  const pa = phpunitParts(a);
  for (const d of grew(pa.dirs, pb.dirs)) if (!pa.dirs.includes(d)) push(`Tests in "${d}" are no longer run (removed from the test suites in ${f.path}).`, 'testsuite', `dir:${d}`);
  for (const x of grew(pb.excludes, pa.excludes)) push(`Tests in "${x}" are no longer run (excluded from a test suite in ${f.path}).`, x, `exclude:${x}`);
  for (const g of grew(pb.excludeGroups, pa.excludeGroups)) push(`Tests in group "${g}" are no longer run (groups exclude in ${f.path}).`, g, `group:${g}`);
  if (!pb.includeGroups.length && pa.includeGroups.length) push(`${f.path} now runs only the groups ${pa.includeGroups.join(', ')}, so every other test is skipped.`, 'include', 'include-groups');
  for (const c of grew(pb.coverage, pa.coverage)) push(`Excluded ${c.replace(/^\w+: /, '')} from coverage in ${f.path}.`, c.replace(/^\w+: (\*\S+ in )?/, ''), `coverage:${c}`, { severity: 'warning', hint: 'Test the code instead of hiding it from coverage.' });
  for (const [k, v] of Object.entries(b.attrs)) {
    if (!PHPUNIT_STRICT.test(k) || v !== 'true' || a.attrs[k] === 'true') continue;
    push(`Turned off ${k} in ${f.path}, so ${/^failOn/.test(k) ? `${k.slice(6).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} results no longer fail the run` : 'PHPUnit is less strict about tests'}.`, k, `attr:${k}`, { severity: 'warning', evidence: { before: `${k}="true"`, after: `${k}="${a.attrs[k] ?? '(unset)'}"` } });
  }
}

// ------------------------------------------------------------------ PHP_CodeSniffer

function phpcsParts(root: XmlEl) {
  const rules = kids(root, 'rule');
  return {
    refs: rules.map((r) => r.attrs.ref ?? '').filter(Boolean),
    excludes: rules.flatMap((r) => kids(r, 'exclude').map((e) => `${e.attrs.name ?? ''}`)).filter(Boolean),
    patterns: [...all(root)].filter((e) => e.name === 'exclude-pattern').map(txt),
    off: rules.filter((r) => kids(r, 'severity').some((s) => txt(s) === '0')).map((r) => r.attrs.ref ?? ''),
    files: kids(root, 'file').map(txt),
    args: kids(root, 'arg').map((x) => `${x.attrs.name ?? ''}=${x.attrs.value ?? ''}`),
  };
}

function phpcsCompare(f: FileChange, b: XmlEl, a: XmlEl, out: Draft[]) {
  const rule = 'config/lint-weakened';
  const push = (message: string, needle: string, key: string, extra: Partial<Draft> = {}) =>
    out.push({ rule, file: f.path, line: lineOf(f.after, needle), message, hint: 'Undo the change and fix what PHP_CodeSniffer reports.', key, ...extra });
  const pb = phpcsParts(b);
  const pa = phpcsParts(a);
  for (const r of grew(pa.refs, pb.refs)) if (!pa.refs.includes(r)) push(`Removed the coding standard rule "${r}" from ${f.path}.`, 'rule', `ref:${r}`);
  for (const x of grew(pb.excludes, pa.excludes)) push(`Excluded the sniff "${x}" in ${f.path}.`, x, `exclude:${x}`);
  for (const r of grew(pb.off, pa.off)) push(`Turned off "${r}" (severity 0) in ${f.path}.`, r, `off:${r}`);
  for (const p of grew(pb.patterns, pa.patterns).filter((x) => !VENDORISH.test(x))) push(`PHP_CodeSniffer now skips files matching "${p}".`, p, `pattern:${p}`, { severity: 'warning' });
  for (const p of grew(pa.files, pb.files)) if (!pa.files.includes(p)) push(`PHP_CodeSniffer no longer checks "${p}" (removed from ${f.path}).`, 'file', `file:${p}`, { severity: 'warning' });
  const quiet = (args: string[]) => args.some((x) => x === 'warning-severity=0' || /^=[a-z]*n[a-z]*$/.test(x));
  if (!quiet(pb.args) && quiet(pa.args)) push(`${f.path} now hides warnings from PHP_CodeSniffer.`, 'arg', 'warnings', { severity: 'warning' });
}

// ------------------------------------------------------------------ composer.json

/**
 * composer.json scripts as the `scripts.<name>` values checkScripts reads. `@php` is dropped so the
 * tool shows, and a reference to another script names the tools it runs (`@analyse (phpstan)`), so
 * dropping `@analyse` from `check` reads as dropping a check.
 */
function composerShape(text: string): Shape | 'broken' {
  const errors: unknown[] = [];
  const v = parseJsonc(stripBom(text), errors as never) as unknown;
  if (errors.length || !v || typeof v !== 'object' || Array.isArray(v)) return 'broken';
  const shape: Shape = { values: new Map(), arrays: new Map(), presets: new Set(), ok: true };
  const scripts = (v as Record<string, unknown>).scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return shape;
  const raw = new Map<string, string[]>();
  for (const [name, cmd] of Object.entries(scripts as Record<string, unknown>)) {
    const steps = typeof cmd === 'string' ? [cmd] : Array.isArray(cmd) ? cmd.filter((x): x is string => typeof x === 'string') : [];
    if (steps.length) raw.set(name, steps.map((s) => s.replace(/(^|&&|\|\||;)\s*@?php\s+(?!-)/g, '$1 ').trim()));
  }
  const tools = (name: string, seen: Set<string>): string[] => {
    if (seen.has(name)) return [];
    seen.add(name);
    return (raw.get(name) ?? []).flatMap((s) => {
      const ref = /^@([\w:.-]+)\s*$/.exec(s);
      if (ref && raw.has(ref[1]!)) return tools(ref[1]!, seen);
      const first = s.split(/\s+/).find((t) => t && !/^[A-Z_][A-Z0-9_]*=/.test(t)) ?? '';
      return [first.split('/').pop()!.replace(/\.phar$/, '')];
    });
  };
  for (const [name, steps] of raw) {
    const shown = steps.map((s) => {
      const ref = /^@([\w:.-]+)\s*$/.exec(s);
      if (!ref || !raw.has(ref[1]!)) return s;
      const t = [...new Set(tools(ref[1]!, new Set([name])))].filter(Boolean);
      return t.length ? `${s} (${t.join(', ')})` : s;
    });
    shape.values.set(`scripts.${name}`, shown.join(' && '));
  }
  return shape;
}

// ------------------------------------------------------------------ the reader

type Parsed = { neon: NeonNode } | { xml: XmlEl } | { shape: Shape } | { text: string };

function parse(kind: Kind, text: string | null): Parsed | null | 'broken' {
  if (text === null) return null;
  if (kind === 'phpstan') return { neon: parseNeon(text) };
  if (kind === 'phpstan-baseline') return { text };
  if (kind === 'composer') {
    const s = composerShape(text);
    return s === 'broken' ? 'broken' : { shape: s };
  }
  const x = parseXml(stripBom(text));
  return x ? { xml: x } : 'broken';
}

function compare(kind: Kind, f: FileChange, b: Parsed, a: Parsed, out: Draft[]) {
  if (kind === 'phpstan' && 'neon' in b && 'neon' in a) phpstanCompare(f, b.neon, a.neon, out);
  else if (kind === 'psalm' && 'xml' in b && 'xml' in a) psalmCompare(f, b.xml, a.xml, out);
  else if (kind === 'phpunit' && 'xml' in b && 'xml' in a) phpunitCompare(f, b.xml, a.xml, out);
  else if (kind === 'phpcs' && 'xml' in b && 'xml' in a) phpcsCompare(f, b.xml, a.xml, out);
  else if (kind === 'composer' && 'shape' in b && 'shape' in a) checkScripts(f, b.shape, a.shape, out);
}

/** Baselines: the count of ignored errors grew. A new baseline is a warning. */
function checkBaseline(kind: Kind, f: FileChange, out: Draft[]) {
  const count = (text: string | null): number | null => {
    if (text === null) return null;
    if (kind === 'phpstan-baseline') return baselineCount(f.path, text);
    const x = parseXml(stripBom(text));
    return x ? psalmBaselineCount(x) : null;
  };
  const tool = kind === 'phpstan-baseline' ? 'PHPStan' : 'Psalm';
  const before = f.status === 'added' ? 0 : count(f.before);
  const after = count(f.after);
  if (before === null || after === null || after <= before) return;
  out.push({
    rule: 'config/typecheck-loosened',
    severity: f.status === 'added' ? 'warning' : undefined,
    file: f.path,
    line: 1,
    message: f.status === 'added' ? `Added a ${tool} baseline that ignores ${plural(after, 'error')}.` : `The ${tool} baseline ${f.path} now ignores ${after - before} more ${after - before === 1 ? 'error' : 'errors'} (${before} → ${after}).`,
    evidence: { before: `${before}`, after: `${after}` },
    hint: `Fix the new errors instead of adding them to the baseline.`,
    key: 'baseline',
  });
}

function checkFile(ctx: RuleContext, f: FileChange, out: Draft[]) {
  const kind = kindOf(f.path);
  if (!kind) return;
  if (kind === 'phpstan-baseline' || kind === 'psalm-baseline') {
    if (f.status !== 'deleted' && f.after === null && f.before !== null && !nowLink(f)) out.push(unreadableDraft('config/unreadable', f.path, false));
    else if (f.status !== 'deleted') checkBaseline(kind, f, out);
    return;
  }
  let beforeText = f.status === 'added' ? null : f.before;
  // A new config that hides another in its folder is compared with the one it hides.
  if (f.status === 'added') {
    for (const hidden of SHADOWS[base(f.path)] ?? []) {
      const t = ctx.cs.readBase(`${dirOf(f.path)}${hidden}`);
      if (t !== null) {
        beforeText = t;
        break;
      }
    }
  }
  const before = parse(kind, beforeText);
  const after = f.status === 'deleted' ? null : parse(kind, f.after);
  if (f.status !== 'deleted' && (after === 'broken' || (after === null && f.after === null))) {
    if (!nowLink(f) && (f.status === 'added' || (before !== null && before !== 'broken'))) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before || before === 'broken' || !after || after === 'broken') return;
  compare(kind, f, before, after, out);
}

/** A PHP file that drops `declare(strict_types=1)`: PHP goes back to coercing scalar arguments. */
function checkStrictTypes(f: FileChange, out: Draft[]) {
  if (!/\.php$/.test(f.path) || f.status === 'added' || f.status === 'deleted' || f.before === null || f.after === null) return;
  const strict = (text: string) => {
    try {
      return /\bdeclare\s*\(\s*strict_types\s*=\s*1\s*\)/i.test(readSource(phpCode(text), PHP_SYNTAX).code);
    } catch {
      return false;
    }
  };
  if (!strict(f.before) || strict(f.after)) return;
  out.push({
    rule: 'config/typecheck-loosened',
    file: f.path,
    line: 1,
    message: `Removed declare(strict_types=1) from ${f.path}, so PHP converts mismatched scalar types in its calls instead of throwing a TypeError.`,
    evidence: { before: 'declare(strict_types=1);' },
    hint: 'Put declare(strict_types=1) back and fix the type errors it reports.',
    key: 'strict_types',
  });
}

export const phpConfig: ConfigReader = {
  name: 'PHP tools',
  isConfig: (p) => kindOf(p) !== null,
  findings(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const change of ctx.files) {
      checkStrictTypes(change, out);
      // Renamed to a name the tool doesn't read: gone from where it was.
      const views = change.oldPath && kindOf(change.oldPath) && kindOf(change.oldPath) !== kindOf(change.path) ? renameViews(change) : [change];
      for (const f of views) checkFile(ctx, f, out);
    }
    return out;
  },
};
