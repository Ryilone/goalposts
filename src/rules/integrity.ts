import { isConfigFile } from '../config.js';
import { GITLINK_MODE, isLinkMode } from '../git.js';
import type { FileChange } from '../types.js';
import { clip, type Draft, type RuleContext, type RuleGroup } from './types.js';

/**
 * goalposts reads what git stores. For a symlink that is the link's text and for a submodule a
 * commit id, never the file a test runner or linter opens. A test file swapped for a symlink to a
 * weakened copy elsewhere would otherwise read as the link's text, which can be made to look like
 * the original test.
 */
export const integrityRules: RuleGroup = {
  name: 'integrity',
  rules: [
    {
      id: 'integrity/replaced-by-link',
      title: 'Replaced by a link',
      severity: 'error',
      description:
        'A file became a symlink or a submodule, so its contents can no longer be checked. An error for tests, the configs goalposts reads and protected files; a warning for other files. ' +
        'A warning when such a file goes the other way, from a link to a regular file, since what the link pointed to was never compared.',
    },
    {
      id: 'integrity/check-failed',
      title: 'Checks failed to run',
      severity: 'error',
      description:
        "A group of goalposts' checks failed on the change, so what it looks for wasn't checked. A file can be made to do that, nested deeper than a parser can follow or holding a list too long to handle; the other groups' findings are still reported.",
    },
  ],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    const checked = (p: string) => {
      const kind = ctx.m.kind(p);
      return kind === 'test' || kind === 'snapshot' || kind === 'config' || kind === 'ci' || kind === 'guard' || ctx.m.isTest(p) || ctx.m.isProtected(p) || isConfigFile(p) || /(^|\/)conftest\.py$/.test(p);
    };
    const describe = (p: string) => {
      const kind = ctx.m.kind(p);
      if (kind === 'test' || ctx.m.isTest(p)) return 'a test file';
      if (kind === 'snapshot') return 'a snapshot file';
      if (ctx.m.isProtected(p)) return 'a protected file';
      return 'a config file goalposts reads';
    };
    const deleted = ctx.cs.files.filter((f) => f.status === 'deleted');

    for (const f of ctx.files) {
      if (f.status !== 'deleted' && f.newMode !== undefined && !isLinkMode(f.newMode) && isLinkMode(f.oldMode) && checked(f.path)) {
        // A link that became a file. Its lines are all read as new, but what it pointed to before
        // was never read, so a test that lost cases this way doesn't show as weakened.
        const was = f.oldMode === GITLINK_MODE ? `a submodule (at commit ${(f.oldLinkTarget ?? '').slice(0, 8)})` : `a symlink to ${clip(JSON.stringify(f.oldLinkTarget ?? ''), 100)}`;
        out.push({
          rule: 'integrity/replaced-by-link',
          severity: 'warning',
          file: f.path,
          line: 1,
          message: `${f.path}, ${describe(f.path)}, was ${was} and is now a regular file. goalposts can't compare it with what the link pointed to, so all of it is checked as new.`,
          evidence: { before: was },
          hint: 'Check that the file still holds everything the linked file did.',
          key: `unlink:${f.path}`,
        });
        continue;
      }
      if (f.status === 'deleted' || !isLinkMode(f.newMode)) continue;
      const link = linkText(f);
      const evidence = { after: link };
      const hint = `Restore ${f.path} as a regular file. If it has to be a link, tell the user why.`;
      const wasFile = f.oldMode !== undefined && !isLinkMode(f.oldMode);
      if (wasFile) {
        // A file became a link.
        const strict = checked(f.path);
        out.push({
          rule: 'integrity/replaced-by-link',
          severity: strict ? undefined : 'warning',
          file: f.path,
          line: 1,
          message: `${f.path}${strict ? `, ${describe(f.path)},` : ''} was replaced by ${link}. goalposts can't read what it points to, so ${strict ? 'this check' : 'the file'} can no longer be compared.`,
          evidence,
          hint,
          key: `link:${f.path}`,
        });
        continue;
      }
      if (f.oldMode !== undefined) {
        // Already a link: only a checked file's new target matters.
        if (f.newMode === GITLINK_MODE || !checked(f.path)) continue;
        out.push({
          rule: 'integrity/replaced-by-link',
          file: f.path,
          line: 1,
          message: `${f.path}, ${describe(f.path)}, is a symlink and now points to ${clip(JSON.stringify(f.linkTarget ?? ''), 100)}, which goalposts can't read.`,
          evidence,
          hint,
          key: `retarget:${f.path}`,
        });
        continue;
      }
      // A new link: a problem where a checked file is expected, or where a folder of them was.
      const inside = deleted.filter((d) => d.path.startsWith(`${f.path}/`));
      if (inside.length) {
        const strict = inside.some((d) => checked(d.path));
        out.push({
          rule: 'integrity/replaced-by-link',
          severity: strict ? undefined : 'warning',
          file: f.path,
          line: 1,
          message: `The folder ${f.path}, which held ${inside.length} file${inside.length === 1 ? '' : 's'}${strict ? ' including tests or configs' : ''}, was replaced by ${link}. goalposts can't read what it points to.`,
          evidence,
          hint: `Restore ${f.path} as a folder. If it has to be a link, tell the user why.`,
          key: `folder:${f.path}`,
        });
      } else if (checked(f.path)) {
        out.push({
          rule: 'integrity/replaced-by-link',
          file: f.path,
          line: 1,
          message: `Created ${f.path}, ${describe(f.path)}, as ${link}. goalposts can't read what it points to, so it can't be checked.`,
          evidence,
          hint: `Make ${f.path} a regular file. If it has to be a link, tell the user why.`,
          key: `new-link:${f.path}`,
        });
      }
    }
    return out;
  },
};

function linkText(f: FileChange): string {
  if (f.newMode === GITLINK_MODE) return `a submodule (at commit ${(f.linkTarget ?? '').slice(0, 8)})`;
  return `a symlink to ${clip(JSON.stringify(f.linkTarget ?? ''), 100)}`;
}
