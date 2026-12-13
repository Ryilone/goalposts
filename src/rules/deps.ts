import { decodeShapePath, shapeFromJson } from './configShape.js';
import type { Draft, RuleContext, RuleGroup } from './types.js';

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

interface RegistryInfo {
  exists: boolean;
  createdDaysAgo?: number;
  /** Little used, and its first publish date could not be read. */
  unknownAge?: boolean;
}

/** Reads a JSON response, giving up past maxBytes so a huge registry record can't stall a hook. */
async function getJson(url: string, accept: string, maxBytes = 512 * 1024, parentSignal?: AbortSignal): Promise<{ status: number; body?: unknown; tooBig?: boolean } | null> {
  const ctrl = new AbortController();
  const abortFromParent = () => ctrl.abort();
  if (parentSignal?.aborted) ctrl.abort();
  else parentSignal?.addEventListener('abort', abortFromParent, { once: true });
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept } });
    if (res.status === 404) return { status: 404 };
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        ctrl.abort();
        return { status: res.status, tooBig: true };
      }
      chunks.push(value);
    }
    return { status: res.status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abortFromParent);
  }
}

/** Weekly downloads at which a package is clearly established; publishing versions is cheap, downloads are not. */
const ESTABLISHED_DOWNLOADS = 5000;
const FULL_RECORD_LIMIT = 5 * 1024 * 1024;
const MAX_DEPENDENCIES_PER_FILE = 512;
const MAX_REGISTRY_LOOKUPS = 32;
const LOOKUP_CONCURRENCY = 4;
const LOOKUP_DEADLINE_MS = 5000;

async function lookup(name: string, signal?: AbortSignal): Promise<RegistryInfo | null> {
  const encoded = name.replace('/', '%2F');
  // The short form says whether the package exists, but it has no dates.
  const short = await getJson(`https://registry.npmjs.org/${encoded}`, 'application/vnd.npm.install-v1+json', 64 * 1024 * 1024, signal);
  if (!short) return null;
  if (short.status === 404) return { exists: false };
  const downloads = await getJson(`https://api.npmjs.org/downloads/point/last-week/${name}`, 'application/json', 512 * 1024, signal);
  const weekly = (downloads?.body as { downloads?: unknown } | undefined)?.downloads;
  if (typeof weekly === 'number' && weekly >= ESTABLISHED_DOWNLOADS) return { exists: true };
  const full = await getJson(`https://registry.npmjs.org/${encoded}`, 'application/json', FULL_RECORD_LIMIT, signal);
  const created = (full?.body as { time?: { created?: string } } | undefined)?.time?.created;
  if (!created || Number.isNaN(Date.parse(created))) return { exists: true, unknownAge: true };
  return { exists: true, createdDaysAgo: Math.floor((Date.now() - Date.parse(created)) / 86_400_000) };
}

// node-semver's range grammar, read loosely as npm does (a leading `v`, a prerelease without `-`).
const XR = '(?:[xX*]|0|[1-9]\\d*)';
const IDS = '[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*';
const PARTIAL = `[vV]?${XR}(?:\\.${XR}(?:\\.${XR}(?:-?${IDS})?(?:\\+${IDS})?)?)?`;
const COMPARATOR = new RegExp(`^(?:[<>]=?|=|~>?|\\^)?=?${PARTIAL}$`);
const BARE = new RegExp(`^${PARTIAL}$`);
/** npm installs a spec ending in one of these from that tarball, even when it would also read as a version or tag. */
const TARBALL = /[.](?:tgz|tar.gz|tar)$/i;
/** Dist-tags (`latest`, `next`): characters a URL keeps as they are, so never a path, URL or git remote. */
const DIST_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** A version, a range or nothing (any version). Checked token by token, so the time is linear in the spec. */
function isSemverRange(spec: string): boolean {
  if (spec.length > 256) return false;
  return spec.split('||').every((part) => {
    const range = part.trim();
    if (!range) return true;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(range);
    if (hyphen) return BARE.test(hyphen[1]!) && BARE.test(hyphen[2]!);
    return range
      .replace(/([<>]=?|=|~>?|\^)\s+/g, '$1')
      .split(/\s+/)
      .every((c) => COMPARATOR.test(c));
  });
}

/** A spec npm resolves on the registry by the dependency's name: a version, a range or a dist-tag. */
const isRegistrySpec = (spec: string) => !TARBALL.test(spec) && (isSemverRange(spec) || DIST_TAG.test(spec));

/**
 * Where a dependency spec installs from. An `npm:` alias installs the package it names, not the
 * key it is listed under. `workspace:` is a package in the same repository. Anything else that
 * isn't a version, a range or a dist-tag is treated as installing from outside the registry: npm
 * reads specs in many forms (git, GitHub shorthand, URLs, tarballs, POSIX and Windows paths), and
 * listing those would miss the next one.
 */
export function specSource(key: string, spec: string): { kind: 'registry'; name: string } | { kind: 'outside' } | { kind: 'workspace' } {
  const s = spec.trim();
  if (/^npm:/i.test(s)) {
    const target = s.slice(4);
    const at = target.indexOf('@', 1);
    const name = at < 0 ? target : target.slice(0, at);
    const range = at < 0 ? '' : target.slice(at + 1);
    return PACKAGE_NAME.test(name) && isRegistrySpec(range) ? { kind: 'registry', name } : { kind: 'outside' };
  }
  if (/^workspace:/i.test(s)) return { kind: 'workspace' };
  return isRegistrySpec(s) ? { kind: 'registry', name: key } : { kind: 'outside' };
}

type Source = ReturnType<typeof specSource>;

/** Whether two specs install the same thing: the same registry package, or the same outside source. */
function sameSource(a: Source, b: Source, specA: string, specB: string): boolean {
  if (a.kind === 'registry' && b.kind === 'registry') return a.name === b.name;
  if (a.kind === 'outside' && b.kind === 'outside') return specA === specB;
  return a.kind === b.kind;
}

interface DependencyEntry {
  section: string;
  name: string;
  spec: string;
  source: Source;
  prevSpec?: string;
}

interface PackageChange {
  file: NonNullable<RuleContext['files'][number]>;
  entries: DependencyEntry[];
  tooMany: boolean;
  lines: Map<string, number>;
}

/** Finds JSON object keys in one pass, so a dependency list never rescans the whole file. */
function dependencyLines(text: string): Map<string, number> {
  const lines = new Map<string, number>();
  const all = text.split('\n');
  for (let i = 0; i < all.length; i++) {
    const line = all[i]!;
    const keys = /"((?:\\.|[^"\\])*)"\s*:/g;
    for (let match = keys.exec(line); match; match = keys.exec(line)) {
      try {
        const key = JSON.parse(`"${match[1]!}"`);
        if (typeof key === 'string' && !lines.has(key)) lines.set(key, i + 1);
      } catch {
        // shapeFromJson already decides whether the document is readable. A malformed key here
        // cannot identify a dependency, so leave it out and use line one below.
      }
    }
  }
  return lines;
}

const TIMEOUT = Symbol('dependency lookup deadline');

/** Look up distinct package names with a small worker pool and one deadline for the whole run. */
async function lookupAll(names: string[]): Promise<{ infos: Map<string, RegistryInfo | null>; timedOut: boolean }> {
  const infos = new Map<string, RegistryInfo | null>();
  if (!names.length) return { infos, timedOut: false };
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve(TIMEOUT);
    }, LOOKUP_DEADLINE_MS);
  });
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= names.length) return;
      const result = await Promise.race([lookup(names[index]!, controller.signal), deadline]);
      if (result === TIMEOUT || timedOut) return;
      infos.set(names[index]!, result);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, names.length) }, () => worker()));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
  return { infos, timedOut };
}

export const depRules: RuleGroup = {
  name: 'dependency',
  rules: [{ id: 'deps/new-dependency', title: 'New dependency', severity: 'info', description: 'A package was added, or now installs from somewhere else. With --online, packages missing from npm (hallucinated names) are errors, and very new ones and ones installed from outside the registry are warnings.' }],
  async run(ctx: RuleContext) {
    const out: Draft[] = [];
    const changes: PackageChange[] = [];
    for (const f of ctx.files) {
      if (!/(^|\/)package\.json$/.test(f.path) || f.after === null) continue;
      const before = f.before ? shapeFromJson(f.before) : null;
      const after = shapeFromJson(f.after);
      if (!after.ok) continue;
      const entries: DependencyEntry[] = [];
      let tooMany = false;
      let changed = 0;
      for (const [k, v] of after.values) {
        const [section, encodedName, nested] = k.split('.');
        if (!section || !SECTIONS.includes(section) || !encodedName || nested !== undefined) continue;
        const name = decodeShapePath(encodedName);
        const spec = String(v);
        const source = specSource(name, spec);
        // A dependency that was already there counts again when it now installs something else,
        // such as `"left-pad": "npm:other-package@1"` or a git URL in place of a version.
        const prevKey = [k, ...SECTIONS.map((s) => `${s}.${encodedName}`)].find((x) => before?.values.has(x));
        const prevSpec = prevKey === undefined ? undefined : String(before!.values.get(prevKey));
        if (prevSpec !== undefined && sameSource(specSource(name, prevSpec), source, prevSpec, spec)) continue;
        changed++;
        if (changed > MAX_DEPENDENCIES_PER_FILE) tooMany = true;
        entries.push({ section, name, spec, source, prevSpec });
      }
      changes.push({ file: f, entries, tooMany, lines: dependencyLines(f.after) });
    }

    const names = ctx.online
      ? [...new Set(changes.flatMap((change) => change.entries.flatMap((entry) => entry.source.kind === 'registry' ? [entry.source.name] : [])))]
      : [];
    const lookupNames = names.slice(0, MAX_REGISTRY_LOOKUPS);
    const lookupResult = ctx.online ? await lookupAll(lookupNames) : { infos: new Map<string, RegistryInfo | null>(), timedOut: false };

    for (const change of changes) {
      const f = change.file;
      if (change.tooMany) {
        out.push({
          rule: 'deps/new-dependency',
          severity: 'error',
          file: f.path,
          line: 1,
          message: `${f.path} changes more than ${MAX_DEPENDENCIES_PER_FILE} dependency entries, so goalposts could not check all of them.`,
          hint: 'Split the dependency changes into smaller batches so every new package can be reviewed.',
          key: 'dependency-limit',
        });
      }
      for (const { section, name, spec, source, prevSpec } of change.entries) {
        const alias = source.kind === 'registry' && source.name !== name ? ` (which installs ${source.name})` : '';
        const what = prevSpec === undefined ? `Added ${name}@${spec}${alias}` : `Changed ${name} from ${prevSpec} to ${spec}${alias}`;
        const line = change.lines.get(name) ?? 1;
        const kind = section === 'dependencies' ? 'dependency' : section.replace(/Dependencies$/, ' dependency');
        // The key says what is installed, so accepting one package or source under a name doesn't
        // accept a different one added under that name later. A plain registry dependency keeps
        // the key it had, so a version bump stays accepted.
        const installs = source.kind === 'registry' ? (source.name === name ? '' : `:npm:${source.name}`) : `:${spec}`;
        const draft: Draft = {
          rule: 'deps/new-dependency',
          file: f.path,
          line,
          message: prevSpec === undefined ? `Added ${kind} ${name}@${spec}${alias}.` : `Changed ${kind} ${name} from ${prevSpec} to ${spec}${alias}.`,
          key: prevSpec === undefined ? `${section}:${name}${installs}` : `${section}:${name}:${spec}`,
        };
        if (ctx.online && source.kind === 'outside') {
          // Nothing to look up: git, URLs and local paths aren't in the registry at all.
          draft.severity = 'warning';
          draft.message = `${what}, which installs from outside the npm registry, so it can't be checked there.`;
          draft.hint = 'Check that this source is one you trust, or depend on a published package instead.';
        } else if (ctx.online && source.kind === 'registry') {
          const info = lookupResult.infos.get(source.name);
          if (info && !info.exists) {
            draft.severity = 'error';
            draft.message = `${what}, but no package ${alias ? `named ${source.name}` : 'with that name'} exists on npm. It may be a hallucinated name, and anyone could register it.`;
            draft.hint = 'Remove the dependency and use a real package, or write the code yourself.';
          } else if (info?.createdDaysAgo !== undefined && info.createdDaysAgo < 30) {
            draft.severity = 'warning';
            draft.message = `${what}, a package first published ${info.createdDaysAgo} day${info.createdDaysAgo === 1 ? '' : 's'} ago.`;
            draft.hint = 'Check that this is the package you meant before keeping it.';
          } else if (info?.unknownAge) {
            draft.severity = 'warning';
            draft.message = `${what}, a little-used package whose age could not be checked.`;
            draft.hint = 'Check that this is the package you meant before keeping it.';
          }
        }
        out.push(draft);
      }
      const changeNames = new Set(change.entries.flatMap((entry) => entry.source.kind === 'registry' ? [entry.source.name] : []));
      const omittedByLimit = [...changeNames].some((name) => !lookupNames.includes(name));
      const omittedByDeadline = lookupResult.timedOut && [...changeNames].some((name) => lookupNames.includes(name) && !lookupResult.infos.has(name));
      if (ctx.online && omittedByLimit) {
        out.push({
          rule: 'deps/new-dependency',
          severity: 'error',
          file: f.path,
          line: 1,
          message: `Online dependency checks were limited to ${MAX_REGISTRY_LOOKUPS} distinct packages in this run; the rest were not checked.`,
          hint: 'Review the remaining package names before allowing the change.',
          key: 'lookup-limit',
        });
      }
      if (ctx.online && omittedByDeadline) {
        out.push({
          rule: 'deps/new-dependency',
          severity: 'error',
          file: f.path,
          line: 1,
          message: `Online dependency checks exceeded their ${LOOKUP_DEADLINE_MS}ms deadline, so some package names were not checked.`,
          hint: 'Retry the check or review every new package name before allowing the change.',
          key: 'lookup-deadline',
        });
      }
    }
    return out;
  },
};
