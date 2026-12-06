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

export const depRules: RuleGroup = {
  rules: [{ id: 'deps/new-dependency', title: 'New dependency', severity: 'info', description: 'A package was added. With --online, packages missing from npm (hallucinated names) are errors and very new ones are warnings.' }],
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
        if (before?.values.has(k) || SECTIONS.some((s) => before?.values.has(`${s}.${name}`))) continue;
        const spec = String(v);
        const line = f.after.split('\n').findIndex((l) => l.includes(`"${name}"`)) + 1 || 1;
        const draft: Draft = { rule: 'deps/new-dependency', file: f.path, line, message: `Added ${section === 'dependencies' ? 'dependency' : section.replace(/Dependencies$/, ' dependency')} ${name}@${spec}.`, key: `${section}:${name}` };
        if (ctx.online && !/^(file|link|workspace|git|github|https?):/.test(spec)) {
          const info = await lookup(name);
          if (info && !info.exists) {
            draft.severity = 'error';
            draft.message = `Added ${name}@${spec}, but no package with that name exists on npm. It may be a hallucinated name, and anyone could register it.`;
            draft.hint = 'Remove the dependency and use a real package, or write the code yourself.';
          } else if (info?.createdDaysAgo !== undefined && info.createdDaysAgo < 30) {
            draft.severity = 'warning';
            draft.message = `Added ${name}@${spec}, a package first published ${info.createdDaysAgo} day${info.createdDaysAgo === 1 ? '' : 's'} ago.`;
            draft.hint = 'Check that this is the package you meant before keeping it.';
          } else if (info?.unknownAge) {
            draft.severity = 'warning';
            draft.message = `Added ${name}@${spec}, a little-used package whose age could not be checked.`;
            draft.hint = 'Check that this is the package you meant before keeping it.';
          }
        }
        out.push(draft);
      }
    }
    return out;
  },
};
