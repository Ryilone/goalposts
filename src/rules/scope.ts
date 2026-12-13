import type { Draft, RuleContext, RuleGroup } from './types.js';

export const scopeRules: RuleGroup = {
  name: 'scope',
  rules: [
    { id: 'scope/outside-task', title: 'Outside the task', severity: 'warning', description: 'A file outside the declared task scope changed.' },
    { id: 'scope/protected-file', title: 'Protected file', severity: 'warning', description: 'A file on the protected list changed (CI, hooks, agent settings, env files).' },
  ],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    const inScope = ctx.m.inScope;
    if (inScope) {
      for (const f of ctx.files) {
        if (inScope(f.path) || (f.oldPath && inScope(f.oldPath))) continue;
        out.push({
          rule: 'scope/outside-task',
          file: f.path,
          line: f.hunks[0]?.newStart || 1,
          side: f.status === 'deleted' ? 'old' : 'new',
          message: `${f.status === 'deleted' ? 'Deleted' : f.status === 'added' ? 'Created' : 'Changed'} ${f.path}, which is outside the task scope.`,
          hint: 'Undo changes outside the task, or tell the user why the file had to change.',
          key: f.path,
        });
      }
    }
    // Protected files are reported later by the engine, only when no other rule explains the change.
    return out;
  },
};
