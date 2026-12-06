import { shapeFromJson } from './configShape.js';
import type { Draft, RuleContext, RuleGroup } from './types.js';

const SECTIONS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

interface RegistryInfo {
  exists: boolean;
  createdDaysAgo?: number;
}

async function lookup(name: string): Promise<RegistryInfo | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2F')}`, { signal: ctrl.signal, headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' } });
    if (res.status === 404) return { exists: false };
    if (!res.ok) return null;
    const body = (await res.json()) as { time?: { created?: string }; modified?: string };
    const created = body.time?.created;
    if (!created) return { exists: true };
    return { exists: true, createdDaysAgo: Math.floor((Date.now() - Date.parse(created)) / 86_400_000) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
