import { shapeFromJson } from './configShape.js';
import type { Draft, RuleContext, RuleGroup } from './types.js';

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

interface RegistryInfo {
  exists: boolean;
  createdDaysAgo?: number;
}

async function getJson(url: string, accept: string): Promise<{ status: number; body?: unknown } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept } });
    if (res.status === 404) return { status: 404 };
    if (!res.ok) return null;
    return { status: res.status, body: await res.json() };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Packages with more versions than this have been around too long to be new; their full record can be megabytes. */
const FEW_VERSIONS = 10;

async function lookup(name: string): Promise<RegistryInfo | null> {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}`;
  // The short form says whether the package exists, but it has no dates.
  const short = await getJson(url, 'application/vnd.npm.install-v1+json');
  if (!short) return null;
  if (short.status === 404) return { exists: false };
  const versions = Object.keys((short.body as { versions?: object })?.versions ?? {}).length;
  if (versions > FEW_VERSIONS) return { exists: true };
  const full = await getJson(url, 'application/json');
  const created = (full?.body as { time?: { created?: string } } | undefined)?.time?.created;
  if (!created || Number.isNaN(Date.parse(created))) return { exists: true };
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
          }
        }
        out.push(draft);
      }
    }
    return out;
  },
};
