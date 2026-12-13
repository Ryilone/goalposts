import { renameViews, type Draft, type RuleContext, type RuleGroup } from './types.js';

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
        // Moving a file changes both the place it left and the one it arrived in.
        for (const side of renameViews(f)) {
          if (inScope(side.path)) continue;
          const old = side.status === 'deleted';
          out.push({
            rule: 'scope/outside-task',
            file: side.path,
            line: (old ? f.hunks[0]?.oldStart : f.hunks[0]?.newStart) || 1,
            side: old ? 'old' : 'new',
            message: f.oldPath && f.oldPath !== f.path
              ? `Moved ${f.oldPath} to ${f.path}. ${side.path} is outside the task scope.`
              : `${old ? 'Deleted' : f.status === 'added' ? 'Created' : 'Changed'} ${f.path}, which is outside the task scope.`,
            hint: 'Undo changes outside the task, or tell the user why the file had to change.',
            key: side.path,
          });
        }
      }
    }
    // Protected files are reported later by the engine, only when no other rule explains the change.
    return out;
  },
};
