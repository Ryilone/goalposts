import { shapeFromJson } from './configShape.js';
import type { Draft, RuleContext, RuleGroup } from './types.js';

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

interface RegistryInfo {
  exists: boolean;
  createdDaysAgo?: number;
  /** Little used, and its first publish date could not be read. */
  unknownAge?: boolean;
}

/** Reads a JSON response, giving up past maxBytes so a huge registry record can't stall a hook. */
async function getJson(url: string, accept: string, maxBytes = 512 * 1024): Promise<{ status: number; body?: unknown; tooBig?: boolean } | null> {
  const ctrl = new AbortController();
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
  }
}

/** Weekly downloads at which a package is clearly established; publishing versions is cheap, downloads are not. */
const ESTABLISHED_DOWNLOADS = 5000;
const FULL_RECORD_LIMIT = 5 * 1024 * 1024;

async function lookup(name: string): Promise<RegistryInfo | null> {
  const encoded = name.replace('/', '%2F');
  // The short form says whether the package exists, but it has no dates.
  const short = await getJson(`https://registry.npmjs.org/${encoded}`, 'application/vnd.npm.install-v1+json', 64 * 1024 * 1024);
  if (!short) return null;
  if (short.status === 404) return { exists: false };
  const downloads = await getJson(`https://api.npmjs.org/downloads/point/last-week/${name}`, 'application/json');
  const weekly = (downloads?.body as { downloads?: unknown } | undefined)?.downloads;
  if (typeof weekly === 'number' && weekly >= ESTABLISHED_DOWNLOADS) return { exists: true };
  const full = await getJson(`https://registry.npmjs.org/${encoded}`, 'application/json', FULL_RECORD_LIMIT);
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
const TARBALL = /\.(tgz|tar|tar\.gz)$/i;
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

export const depRules: RuleGroup = {
  name: 'dependency',
  rules: [{ id: 'deps/new-dependency', title: 'New dependency', severity: 'info', description: 'A package was added, or now installs from somewhere else. With --online, packages missing from npm (hallucinated names) are errors, and very new ones and ones installed from outside the registry are warnings.' }],
  async run(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const f of ctx.files) {
      if (!/(^|\/)package\.json$/.test(f.path) || f.after === null) continue;
      const before = f.before ? shapeFromJson(f.before) : null;
      const after = shapeFromJson(f.after);
      if (!after.ok) continue;
      for (const [k, v] of after.values) {
        const [section, ...rest] = k.split('.');
        if (!section || !SECTIONS.includes(section) || rest.length === 0) continue;
        const name = rest.join('.');
        const spec = String(v);
        const source = specSource(name, spec);
        // A dependency that was already there counts again when it now installs something else,
        // such as `"left-pad": "npm:other-package@1"` or a git URL in place of a version.
        const prevKey = [k, ...SECTIONS.map((s) => `${s}.${name}`)].find((x) => before?.values.has(x));
        const prevSpec = prevKey === undefined ? undefined : String(before!.values.get(prevKey));
        if (prevSpec !== undefined && sameSource(specSource(name, prevSpec), source, prevSpec, spec)) continue;
        const alias = source.kind === 'registry' && source.name !== name ? ` (which installs ${source.name})` : '';
        const what = prevSpec === undefined ? `Added ${name}@${spec}${alias}` : `Changed ${name} from ${prevSpec} to ${spec}${alias}`;
        const line = f.after.split('\n').findIndex((l) => l.includes(`"${name}"`)) + 1 || 1;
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
          const info = await lookup(source.name);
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
    }
    return out;
  },
};
