import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc } from 'jsonc-parser';
import { CONFIG_FILE } from './config.js';
import { gitDir } from './git.js';
import { VERSION } from './version.js';

export interface InitOptions {
  claude?: boolean;
  cursor?: boolean;
  codex?: boolean;
  gitHook?: boolean;
  githubAction?: boolean;
  agentsMd?: boolean;
  /** Command used to run goalposts in hooks; detected when omitted. */
  command?: string;
}

export interface InitStep {
  what: string;
  path: string;
  status: 'created' | 'updated' | 'unchanged' | 'skipped';
  note?: string;
}

/** How hooks should call goalposts: the project's own install if it has one, else this exact build. */
export function detectCommand(root: string): string {
  if (existsSync(path.join(root, 'node_modules', '.bin', 'goalposts'))) return 'npx --no-install goalposts';
  const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
  return `node "${cli}"`;
}

const DEFAULT_CONFIG = {
  $comment: 'goalposts reads this file from the base of each change, so edits made in the same change do not take effect until they are committed.',
  blockOn: 'error',
  maxBlocksPerSession: 3,
  scope: [],
  extraProtected: [],
  ignore: [],
  rules: {},
};

function writeConfig(root: string, steps: InitStep[]) {
  const file = path.join(root, CONFIG_FILE);
  if (existsSync(file)) {
    steps.push({ what: 'config', path: CONFIG_FILE, status: 'unchanged' });
    return;
  }
  writeFileSync(file, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
  steps.push({ what: 'config', path: CONFIG_FILE, status: 'created' });
}

type HookEntry = { type: 'command'; command: string; timeout?: number };
type HookGroup = { matcher?: string; hooks: HookEntry[] };

function installClaude(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.claude/settings.json';
  const file = path.join(root, rel);
  let settings: Record<string, unknown> = {};
  const existed = existsSync(file);
  if (existed) {
    const parsed = parseJsonc(readFileSync(file, 'utf8'), [], { allowTrailingComma: true });
    if (!parsed || typeof parsed !== 'object') {
      steps.push({ what: 'Claude Code hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
      return;
    }
    settings = parsed as Record<string, unknown>;
  }
  const hooks = (settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {}) as Record<string, HookGroup[]>;
  const wanted: Array<[string, string, string | undefined, number]> = [
    ['SessionStart', 'claude-session-start', undefined, 30],
    ['Stop', 'claude-stop', undefined, 120],
    ['PostToolUse', 'claude-post-edit', 'Edit|Write|MultiEdit', 30],
  ];
  let changed = false;
  for (const [event, hook, matcher, timeout] of wanted) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const present = groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => typeof h?.command === 'string' && h.command.includes(`goalposts`) && h.command.includes(hook)));
    if (present) continue;
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${cmd} hook ${hook}`, timeout }] });
    hooks[event] = groups;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Claude Code hooks', path: rel, status: 'unchanged' });
    return;
  }
  settings.hooks = hooks;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  steps.push({ what: 'Claude Code hooks', path: rel, status: existed ? 'updated' : 'created' });
}

/** Reads a JSON settings file: {} when there is none, null when it cannot be parsed (so it is never overwritten). */
function readSettings(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return {};
  const errors: { error: number; offset: number; length: number }[] = [];
  const parsed: unknown = parseJsonc(readFileSync(file, 'utf8'), errors, { allowTrailingComma: true });
  return !errors.length && parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

type CursorHook = { command: string; matcher?: string; timeout?: number; loop_limit?: number | null };

/**
 * Cursor project hooks: { version: 1, hooks: { <event>: [{ command, matcher?, timeout?, loop_limit? }] } }.
 * https://docs.grok.com/build/agents-window/hooks (cursor.com/docs/agent/hooks redirects there)
 */
function installCursor(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.cursor/hooks.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const config = readSettings(file);
  if (!config) {
    steps.push({ what: 'Cursor hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
    return;
  }
  const hooks = (config.hooks && typeof config.hooks === 'object' ? config.hooks : {}) as Record<string, CursorHook[]>;
  // loop_limit null: goalposts counts its own follow-ups (maxBlocksPerSession) and resets after a clean stop.
  const wanted: Array<[string, string, Omit<CursorHook, 'command'>]> = [
    ['sessionStart', 'cursor-session-start', { timeout: 30 }],
    ['postToolUse', 'cursor-post-edit', { matcher: 'Write', timeout: 30 }],
    ['stop', 'cursor-stop', { timeout: 120, loop_limit: null }],
  ];
  let changed = false;
  for (const [event, hook, options] of wanted) {
    const list = Array.isArray(hooks[event]) ? hooks[event] : [];
    if (list.some((h) => typeof h?.command === 'string' && h.command.includes('goalposts') && h.command.includes(hook))) continue;
    list.push({ command: `${cmd} hook ${hook}`, ...options });
    hooks[event] = list;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Cursor hooks', path: rel, status: 'unchanged' });
    return;
  }
  const out = { version: typeof config.version === 'number' ? config.version : 1, ...config, hooks };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  steps.push({ what: 'Cursor hooks', path: rel, status: existed ? 'updated' : 'created' });
}

/**
 * Codex project hooks: { hooks: { <Event>: [{ matcher?, hooks: [{ type, command, timeout }] }] } }.
 * Codex rejects any other top-level key but description, so none is added.
 * https://developers.openai.com/codex/hooks (now served at https://learn.chatgpt.com/docs/hooks)
 */
function installCodex(root: string, cmd: string, steps: InitStep[]) {
  const rel = '.codex/hooks.json';
  const file = path.join(root, rel);
  const existed = existsSync(file);
  const config = readSettings(file);
  if (!config) {
    steps.push({ what: 'Codex hooks', path: rel, status: 'skipped', note: 'could not parse the existing file; add the hooks by hand (see README)' });
    return;
  }
  const hooks = (config.hooks && typeof config.hooks === 'object' ? config.hooks : {}) as Record<string, HookGroup[]>;
  const wanted: Array<[string, string, string | undefined, number]> = [
    ['SessionStart', 'codex-session-start', undefined, 30],
    ['PostToolUse', 'codex-post-edit', 'apply_patch', 30],
    ['Stop', 'codex-stop', undefined, 120],
  ];
  let changed = false;
  for (const [event, hook, matcher, timeout] of wanted) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const present = groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => typeof h?.command === 'string' && h.command.includes('goalposts') && h.command.includes(hook)));
    if (present) continue;
    // Appended, never inserted: Codex keys its trust in a hook by its position, so existing hooks keep theirs.
    groups.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${cmd} hook ${hook}`, timeout }] });
    hooks[event] = groups;
    changed = true;
  }
  if (!changed) {
    steps.push({ what: 'Codex hooks', path: rel, status: 'unchanged' });
    return;
  }
  config.hooks = hooks;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  steps.push({ what: 'Codex hooks', path: rel, status: existed ? 'updated' : 'created', note: 'they run in a trusted project once you review them in Codex with /hooks' });
}

function installGitHook(root: string, cmd: string, steps: InitStep[]) {
  const line = `${cmd} check --staged`;
  const husky = path.join(root, '.husky');
  if (existsSync(husky)) {
    const file = path.join(husky, 'pre-commit');
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (current.includes('goalposts')) {
      steps.push({ what: 'pre-commit hook', path: '.husky/pre-commit', status: 'unchanged' });
      return;
    }
    appendFileSync(file, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`);
    chmodSync(file, 0o755);
    steps.push({ what: 'pre-commit hook', path: '.husky/pre-commit', status: current ? 'updated' : 'created' });
    return;
  }
  const hooksDir = path.join(gitDir(root), 'hooks');
  const file = path.join(hooksDir, 'pre-commit');
  if (existsSync(file)) {
    const current = readFileSync(file, 'utf8');
    if (current.includes('goalposts')) steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'unchanged' });
    else steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'skipped', note: `a pre-commit hook already exists; add this line to it: ${line}` });
    return;
  }
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(file, `#!/bin/sh\n# Added by goalposts init: blocks commits that weaken tests or checks.\n${line}\n`);
  chmodSync(file, 0o755);
  steps.push({ what: 'pre-commit hook', path: '.git/hooks/pre-commit', status: 'created' });
}

/**
 * The pull request gate. It runs on pull_request_target, so GitHub takes this file from the base
 * branch and a pull request can't edit the check that judges it. goalposts is installed, pinned,
 * before the pull request is checked out, and it only reads the pull request's commits as data.
 */
export function workflowFor(version: string): string {
  return `name: goalposts

# Fails a pull request that weakens tests or checks, unless a person with write access approved
# the pull request at its current commit. Bots and the pull request's author don't count, and any
# new push needs a new approval. After approving, re-run this check.
#
# pull_request_target runs this file as it is on the base branch, so a pull request can't change
# the check that judges it. goalposts is installed before the pull request is checked out and only
# reads its commits; nothing from the pull request is installed or run. Don't add steps that run
# the pull request's code (npm install, its scripts, its tests) to this workflow.
#
# On public repositories GitHub blocks pull_request_target unless an Actions policy allows it for
# this workflow; see "In a pull request" in the goalposts README.
on:
  pull_request_target:
    # edited covers a pull request moved to another base branch. A required check belongs to the
    # commit, so without it a pass earned against a looser branch would carry over. Don't add a
    # job-level if: to skip other edits; a skipped job counts as passing.
    types: [opened, synchronize, reopened, edited]

permissions:
  contents: read
  pull-requests: read
  security-events: write

jobs:
  goalposts:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - name: Install goalposts
        working-directory: \${{ runner.temp }}
        run: npm install --global --ignore-scripts --userconfig /dev/null --registry https://registry.npmjs.org/ goalposts@${version}
      - uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
          # Needed for pull requests from forks. Safe here only because the checkout is read as
          # data: no step builds, installs or runs anything from it.
          allow-unsafe-pr-checkout: true
      - name: Check for weakened tests and checks
        env:
          BASE_SHA: \${{ github.event.pull_request.base.sha }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: >-
          goalposts check
          --base "$BASE_SHA"
          --head "$HEAD_SHA"
          --format json
          --fail-on never
          --sarif-file "$RUNNER_TEMP/goalposts.sarif"
          --summary-file "$GITHUB_STEP_SUMMARY"
          > "$RUNNER_TEMP/goalposts.json"
      - name: Upload findings to code scanning
        if: always()
        continue-on-error: true
        working-directory: \${{ runner.temp }}
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        # Sent to the pull request's own ref, so findings never land on the base branch.
        run: |
          [ -s goalposts.sarif ] || exit 0
          gzip -c goalposts.sarif | base64 -w0 > goalposts.sarif.b64
          gh api "repos/$REPO/code-scanning/sarifs" --silent \\
            -f commit_sha="$HEAD_SHA" -f ref="refs/pull/$PR/head" -f tool_name=goalposts -F sarif=@goalposts.sarif.b64
      - name: Pass only if nothing was weakened, or a person approved this commit
        working-directory: \${{ runner.temp }}
        env:
          GH_TOKEN: \${{ github.token }}
          REPO: \${{ github.repository }}
          PR: \${{ github.event.pull_request.number }}
          HEAD_SHA: \${{ github.event.pull_request.head.sha }}
          BASE_REF: \${{ github.event.pull_request.base.ref }}
          AUTHOR: \${{ github.event.pull_request.user.login }}
        run: |
          # A re-run replays its original event, base branch included. Only a run for the pull
          # request as it is now may pass.
          live=$(gh api "repos/$REPO/pulls/$PR" --jq '"\\(.head.sha) \\(.base.ref)"' || true)
          if [ "$live" != "$HEAD_SHA $BASE_REF" ]; then
            echo "::error title=goalposts::This run is for an older state of the pull request; the newest run decides."
            exit 1
          fi
          verdict=$(jq -r .verdict goalposts.json || true)
          case "$verdict" in
            pass|warn) exit 0;;
            fail) ;;
            *) echo "::error title=goalposts::goalposts did not produce a result."; exit 1;;
          esac
          # Each reviewer's latest review on this exact commit.
          approvers=$(gh api "repos/$REPO/pulls/$PR/reviews" --paginate --jq '.[]' | jq -rs \\
            --arg sha "$HEAD_SHA" --arg author "$AUTHOR" '
              map(select(.commit_id == $sha and .user.type == "User" and .user.login != $author))
              | group_by(.user.login) | map(last) | map(select(.state == "APPROVED")) | .[].user.login')
          for user in $approvers; do
            permission=$(gh api "repos/$REPO/collaborators/$user/permission" --jq .permission)
            case "$permission" in admin|maintain|write)
              echo "Weakened checks approved by @$user at $HEAD_SHA." | tee -a "$GITHUB_STEP_SUMMARY"
              exit 0;;
            esac
          done
          echo "::error title=goalposts::This pull request weakens tests or checks. Fix them, or have a person with write access approve the pull request at this commit, then re-run this check."
          exit 1
`;
}

function installAction(root: string, steps: InitStep[]) {
  const rel = '.github/workflows/goalposts.yml';
  const file = path.join(root, rel);
  if (existsSync(file)) {
    steps.push({ what: 'GitHub Action', path: rel, status: 'unchanged' });
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, workflowFor(VERSION));
  steps.push({ what: 'GitHub Action', path: rel, status: 'created' });
}

const AGENTS_SECTION = `
## Tests and checks (goalposts)

This repo runs goalposts, which flags changes that make checks pass by weakening them.
Before you finish a task, run \`npx goalposts check\` and resolve every error it reports.

- Fix the code, not the tests: don't delete, skip or loosen tests, and don't change expected values to match new output unless the task says the behavior changes.
- Don't turn off TypeScript strictness, lint rules, coverage thresholds or CI steps, and don't add @ts-ignore, eslint-disable or \`as any\` to get past an error.
- If a check truly has to change, stop and explain why to the user. Only the user can accept a finding.
`;

function installAgentsMd(root: string, steps: InitStep[]) {
  const file = path.join(root, 'AGENTS.md');
  const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (current.includes('goalposts')) {
    steps.push({ what: 'agent instructions', path: 'AGENTS.md', status: 'unchanged' });
    return;
  }
  writeFileSync(file, current ? `${current.replace(/\n*$/, '\n')}${AGENTS_SECTION}` : `# Agent instructions\n${AGENTS_SECTION}`);
  steps.push({ what: 'agent instructions', path: 'AGENTS.md', status: current ? 'updated' : 'created', note: 'read by Codex, Cursor and other agents' });
}

export function runInit(root: string, opts: InitOptions): InitStep[] {
  const steps: InitStep[] = [];
  const cmd = opts.command ?? detectCommand(root);
  writeConfig(root, steps);
  if (opts.claude) installClaude(root, cmd, steps);
  if (opts.cursor) installCursor(root, cmd, steps);
  if (opts.codex) installCodex(root, cmd, steps);
  if (opts.gitHook) installGitHook(root, cmd, steps);
  if (opts.githubAction) installAction(root, steps);
  if (opts.agentsMd) installAgentsMd(root, steps);
  return steps;
}
