import { createHash } from 'node:crypto';
import { CHECK_WORDS, clip, type Draft, nowLink, parseYaml, renameViews, type RuleContext, type RuleGroup, stripBom, unreadableDraft } from './types.js';
import type { FileChange } from '../types.js';

interface Step {
  id: string;
  label: string;
  run: string;
  uses: string;
  /** The folder the step runs in, from `working-directory` or the job's `defaults.run`. */
  dir: string;
  /** What the step checks: folder, command or action, shell, env and inputs. Two steps with one `check` run the same check. */
  check: string;
  /** Inputs of an action step, as text, for the weakener patterns. */
  withText: string;
  if: unknown;
  continueOnError: unknown;
}

interface Job {
  id: string;
  name: string;
  steps: Step[];
  if: unknown;
  continueOnError: unknown;
  usesWorkflow: string;
  /** What decides whether the job runs and fails the build: its `if`, `continue-on-error` and `needs`. */
  gate: string;
  /** Where and how its steps run: runner, container, services, env, strategy, defaults, and the workflow's env and defaults. */
  context: string;
  timeout: number | string | null;
  needs: string[];
}

interface Workflow {
  triggers: Set<string>;
  jobs: Map<string, Job>;
  limited: boolean;
}

const MAX_WORKFLOW_JOBS = 128;
const MAX_STEPS_PER_JOB = 256;
const MAX_WORKFLOW_STEPS = 2048;
const RUN_LINE_LIMIT = 8 * 1024;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Keep a large job setting comparable without copying it into every step's prefix key. */
function fingerprint(v: unknown): string {
  const text = JSON.stringify(v) ?? 'undefined';
  return createHash('sha256').update(text).digest('hex');
}

function parseWorkflow(text: string | null): Workflow | null {
  if (text === null) return null;
  let doc: unknown;
  try {
    doc = parseYaml(stripBom(text));
  } catch {
    return null;
  }
  const root = asRecord(doc);
  const on = root.on ?? root.true; // YAML 1.1 parsers can read `on` as true
  const triggers = new Set<string>();
  if (typeof on === 'string') triggers.add(on);
  else if (Array.isArray(on)) on.forEach((t) => typeof t === 'string' && triggers.add(t));
  else Object.keys(asRecord(on)).forEach((t) => triggers.add(t));
  const jobs = new Map<string, Job>();
  let limited = false;
  const wfContext = [root.env ?? null, root.defaults ?? null];
  const wfContextKey = fingerprint(wfContext);
  for (const [id, raw] of Object.entries(asRecord(root.jobs))) {
    if (jobs.size >= MAX_WORKFLOW_JOBS) {
      limited = true;
      break;
    }
    const j = asRecord(raw);
    const jobRun = asRecord(asRecord(j.defaults).run);
    const jobDir = jobRun['working-directory'];
    const rawSteps = Array.isArray(j.steps) ? j.steps : [];
    if (rawSteps.length > MAX_STEPS_PER_JOB) limited = true;
    const steps: Step[] = rawSteps.slice(0, MAX_STEPS_PER_JOB).map((s, i) => {
      const r = asRecord(s);
      const run = typeof r.run === 'string' ? r.run : '';
      const uses = typeof r.uses === 'string' ? r.uses : '';
      const name = typeof r.name === 'string' ? r.name : '';
      const stepId = typeof r.id === 'string' ? r.id : '';
      const id = stepId ? `id:${stepId}` : name ? `name:${name}` : uses ? `uses:${uses.split('@')[0]}` : run ? `run:${run.trim().replace(/\s+/g, ' ')}` : `#${i}`;
      const dir = typeof r['working-directory'] === 'string' ? r['working-directory'] : typeof jobDir === 'string' ? jobDir : '';
      const check = JSON.stringify([dir, run.trim().replace(/\s+/g, ' '), uses, r.shell ?? jobRun.shell ?? null, fingerprint(r.env ?? null), fingerprint(r.with ?? null)]);
      const withText = r.with === undefined ? '' : JSON.stringify(r.with);
      return { id, label: name || (uses ? uses.split('@')[0]! : clip(run, 60)) || `step ${i + 1}`, run, uses, dir, check, withText, if: r.if, continueOnError: r['continue-on-error'] };
    });
    const needs = (Array.isArray(j.needs) ? j.needs : [j.needs]).filter((n): n is string => typeof n === 'string');
    const gate = fingerprint([j.if ?? null, j['continue-on-error'] ?? null, [...needs].sort()]);
    const minutes = j['timeout-minutes'];
    const timeout = minutes == null ? null : typeof minutes === 'number' ? minutes : fingerprint(minutes);
    // Include reusable-workflow inputs as part of execution context. A check job can be weakened
    // without changing its id merely by pointing `uses`, `with` or `secrets` elsewhere.
    const context = fingerprint([wfContextKey, j['runs-on'] ?? null, j.container ?? null, j.services ?? null, j.env ?? null, j.strategy ?? null, j.defaults ?? null, j.environment ?? null, j.uses ?? null, j.with ?? null, j.secrets ?? null]);
    jobs.set(id, { id, name: typeof j.name === 'string' ? j.name : id, steps, if: j.if, continueOnError: j['continue-on-error'], usesWorkflow: typeof j.uses === 'string' ? j.uses : '', gate, context, timeout, needs });
  }
  if ([...jobs.values()].reduce((n, j) => n + j.steps.length, 0) > MAX_WORKFLOW_STEPS) limited = true;
  return { triggers, jobs, limited };
}

const CI_CHECK_WORDS = /\b(?:make|tox|nox|just|pre-commit)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:ci|build|test|lint|check|verify|validate|typecheck)\b/i;
const DEPLOY_WORDS = /\b(?:deploy|release|publish)\b/i;

function checkText(text: string): boolean {
  return CHECK_WORDS.test(text) || CI_CHECK_WORDS.test(text);
}

function clearlyDeploy(job: Job): boolean {
  return DEPLOY_WORDS.test(`${job.id} ${job.name} ${job.usesWorkflow}`);
}

function isCheck(step: Step): boolean {
  return checkText(step.run) || checkText(step.uses) || checkText(step.label);
}

function jobIsCheck(job: Job): boolean {
  if (clearlyDeploy(job)) return false;
  // A reusable workflow has no local steps to inspect. Treat it as a check job unless its name
  // makes it clearly a deployment/release, so removing or retargeting it is visible.
  return checkText(job.id) || checkText(job.name) || checkText(job.usesWorkflow) || !!job.usesWorkflow || job.steps.some(isCheck);
}

function falsy(v: unknown): boolean {
  if (v === false || v === 0) return true;
  if (typeof v !== 'string') return false;
  const t = v.replace(/\s+/g, '');
  return t === 'false' || t === '${{false}}' || t === '0' || t === '${{0}}' || /^\$\{\{false(&&|\|\|false)/.test(t);
}

function truthy(v: unknown): boolean {
  return v === true || v === 'true' || (typeof v === 'string' && v.replace(/\s+/g, '') === '${{true}}');
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const RUN_WEAKENERS: Array<[RegExp, string]> = [
  [/\|\|\s*true\b/, '|| true'],
  [/\|\|\s*exit\s+0\b/, '|| exit 0'],
  [/;\s*exit\s+0\b/, '; exit 0'],
  [/\bset \+e\b/, 'set +e'],
  [/--passWithNoTests\b|--pass-with-no-tests\b/, '--passWithNoTests'],
  [/--no-verify\b/, '--no-verify'],
  [/\|\|\s*:(\s|$)/, '|| :'],
  // Tests turned off or filtered in other ecosystems' runners.
  [/-DskipTests\b|-Dmaven\.test\.skip=true\b|-DskipITs\b/, '-DskipTests'],
  [/-Dmaven\.test\.failure\.ignore=true\b|-Dtest\.failure\.ignore\b/, 'ignore test failures'],
  [/(^|\s)(-x|--exclude-task)\s+[\w:]*(test|Test|check|lint|detekt|ktlint)\b/, '-x test'],
  [/\bgo\s+test\b[^\n]*\s-skip\b|\bcargo\s+(test|nextest)\b[^\n]*\s--skip\b|\bxcodebuild\b[^\n]*\s-skip-testing:|\bswift\s+test\b[^\n]*\s--skip\b|\bmix\s+test\b[^\n]*\s--exclude\b|\b(?:dart|flutter)\s+test\b[^\n]*\s(?:-x|--exclude-tags)\b/, 'skipped tests'],
  [/\bdotnet\s+test\b[^\n]*--filter\b|\brspec\b[^\n]*--tag\s+~|\bphpunit\b[^\n]*--exclude-group\b|\bpytest\b[^\n]*\s(-k\s+["']?not\b|--deselect\b)/, 'filtered tests'],
];

function runLines(text: string): { text: string; oversized: boolean }[] {
  const out: { text: string; oversized: boolean }[] = [];
  let from = 0;
  for (;;) {
    const end = text.indexOf('\n', from);
    const stop = end < 0 ? text.length : end;
    const oversized = stop - from > RUN_LINE_LIMIT;
    out.push({ text: text.slice(from, oversized ? from + RUN_LINE_LIMIT : stop), oversized });
    if (end < 0) break;
    from = end + 1;
  }
  return out;
}

function isNoOpRun(text: string): boolean {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (c === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n' || text.slice(i, i + 2) === '&&' || text.slice(i, i + 2) === '||') return false;
  }
  const t = text.trim();
  if (t === 'true' || t === 'exit 0' || t === ':') return true;
  return t.length >= 4 && t.startsWith('echo') && (t.length === 4 || /\s/.test(t[4]!));
}

/** Match only bounded line prefixes. An oversized line is itself unsafe to prove equivalent. */
function runWeakenerLabels(...texts: string[]): string[] {
  const labels = new Set<string>();
  for (const text of texts) {
    for (const line of runLines(text)) {
      if (line.oversized) labels.add('oversized check command');
      for (const [re, label] of RUN_WEAKENERS) if (re.test(line.text)) labels.add(label);
    }
    if (isNoOpRun(text)) labels.add('no-op command');
  }
  return [...labels];
}

function lineOf(text: string | null, needle: string): number | undefined {
  if (!text || !needle) return undefined;
  const i = text.indexOf(needle);
  return i < 0 ? undefined : text.slice(0, i).split('\n').length;
}

const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;

function checkWorkflow(f: FileChange, out: Draft[], movedTo?: string) {
  const before = parseWorkflow(f.before);
  const after = f.status === 'deleted' ? null : parseWorkflow(f.after);
  // A workflow that can't be read (binary, over 2 MB, or not YAML) can't be compared, so it fails closed.
  if (f.status !== 'deleted' && !after && (before || f.status === 'added')) {
    if (!nowLink(f)) out.push(unreadableDraft('config/unreadable', f.path, f.status === 'added'));
    return;
  }
  if (!before) return;
  if (before.limited || after?.limited) {
    out.push({
      rule: 'config/ci-weakened',
      severity: 'error',
      file: f.path,
      line: 1,
      message: `${f.path} contains more CI jobs or steps than goalposts can compare safely, so its checks were not fully verified.`,
      hint: 'Split the workflow into smaller jobs or steps before changing it.',
      key: 'workflow-limit',
      wholeFile: true,
    });
    return;
  }
  if (f.status === 'deleted') {
    const triggered = ['pull_request', 'pull_request_target', 'push', 'merge_group'].some((t) => before.triggers.has(t));
    const checkJobs = [...before.jobs.values()].filter((job) => jobIsCheck(job) || (triggered && !clearlyDeploy(job)));
    const what = movedTo ? `Moved workflow ${f.path} to ${movedTo}, where GitHub doesn't run it. It ran` : `Deleted workflow ${f.path}, which ran`;
    if (checkJobs.length) out.push({ rule: 'config/ci-weakened', file: f.path, side: 'old', line: 1, message: `${what} ${checkJobs.map((j) => j.name).join(', ')}.`, hint: 'Restore the workflow.', key: 'deleted', wholeFile: true });
    return;
  }
  if (!after) return;
  for (const t of ['pull_request', 'pull_request_target', 'push', 'merge_group']) {
    if (before.triggers.has(t) && !after.triggers.has(t)) {
      out.push({ rule: 'config/ci-weakened', severity: 'warning', file: f.path, line: lineOf(f.after, 'on:') ?? 1, message: `${f.path} no longer runs on ${t}.`, key: `trigger:${t}` });
    }
  }
  // A job renamed with its checks intact (`test` → `test-old-go`) is compared under its new name.
  const runsOf = (j: Job) => new Set(j.steps.filter(isCheck).map((st) => st.check));
  // Checks that provably still run and still fail the build. A step counts only when the very same
  // step (check, `if` and `continue-on-error`), after the very same steps, sat in a job gated and set
  // up the same way before this change, and is live: so a step added, re-gated, re-shelled, moved
  // to another runner or environment, or preceded by a new step never stands in for one removed,
  // nor does one in a job that now waits on a job whose gate changed.
  const live = (x: { if: unknown; continueOnError: unknown }) => !falsy(x.if) && !truthy(x.continueOnError);
  // A step together with everything that decides how it runs: its job's gate and context, and every
  // step before it in order, so a step added in front of it (`rm -rf test`) makes it unproven.
  const one = (st: Step) => [st.check, st.if ?? null, st.continueOnError ?? null];
  const full = (j: Job, st: Step, prefix: string) => JSON.stringify([j.gate, j.context, j.timeout, prefix, one(st)]);
  const prefixKeys = (j: Job): string[] => {
    const hash = createHash('sha256');
    const keys: string[] = [];
    for (const st of j.steps) {
      keys.push(hash.copy().digest('hex'));
      hash.update(JSON.stringify(one(st)));
      hash.update('\0');
    }
    return keys;
  };
  const fullKeys = (j: Job): string[] => {
    const prefixes = prefixKeys(j);
    return j.steps.map((st, index) => full(j, st, prefixes[index]!));
  };
  const before_ = new Set([...before.jobs.values()].flatMap((j) => fullKeys(j)));
  const steadyGate = (id: string) => {
    const b = before.jobs.get(id);
    const a = after.jobs.get(id);
    return !!b && !!a && b.gate === a.gate;
  };
  const weakened = (st: Step) => runWeakenerLabels(st.run, st.withText).length > 0;
  const beforePrefixes = new Map([...before.jobs.values()].map((j) => [j.id, prefixKeys(j)] as const));
  const afterPrefixes = new Map([...after.jobs.values()].map((j) => [j.id, prefixKeys(j)] as const));
  const afterKeys = new Map([...after.jobs.values()].map((j) => [j.id, fullKeys(j)] as const));
  const stillRun = new Set(
    [...after.jobs.values()]
      .filter((j) => live(j) && j.needs.every(steadyGate))
      .flatMap((j) => j.steps.filter((st, index) => isCheck(st) && live(st) && !weakened(st) && before_.has(afterKeys.get(j.id)?.[index] ?? '')).map((st) => st.check)),
  );
  // Jobs dropped while every check they ran still runs in another job: fewer environments, such as
  // an old tool version, not fewer checks. One warning for all of them.
  const narrowed: Job[] = [];
  const fresh = [...after.jobs.values()].filter((j) => !before.jobs.has(j.id));
  const triggered = ['pull_request', 'pull_request_target', 'push', 'merge_group'].some((t) => before.triggers.has(t));
  for (const [id, job] of before.jobs) {
    let now = after.jobs.get(id);
    if (!now) {
      const mine = runsOf(job);
      now = mine.size ? fresh.find((n) => [...mine].every((r) => runsOf(n).has(r))) : undefined;
      if (now) fresh.splice(fresh.indexOf(now), 1);
    }
    if (!now) {
      const runs = runsOf(job);
      const removedCheck = jobIsCheck(job) || (triggered && !clearlyDeploy(job));
      if (removedCheck && runs.size && [...runs].every((r) => stillRun.has(r))) narrowed.push(job);
      else if (removedCheck) out.push({ rule: 'config/ci-weakened', file: f.path, line: 1, message: `Removed CI job "${job.name}" from ${f.path}.`, hint: 'Restore the job.', key: `job:${id}` });
      continue;
    }
    const jobLine = lineOf(f.after, `${id}:`) ?? 1;
    if (falsy(now.if) && !falsy(job.if)) out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" is now disabled with if: ${String(now.if)}.`, hint: 'Remove the condition.', key: `job-if:${id}` });
    if (truthy(now.continueOnError) && !truthy(job.continueOnError) && jobIsCheck(job)) out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" now has continue-on-error, so its failures no longer fail the build.`, hint: 'Remove continue-on-error.', key: `job-coe:${id}` });
    const checkJob = jobIsCheck(job);
    if (checkJob && now.gate !== job.gate && !falsy(now.if) && !truthy(now.continueOnError)) {
      out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" changed its execution condition or dependencies.`, evidence: { before: job.gate, after: now.gate }, hint: 'Restore the job gate unless the check remains equivalent.', key: `job-gate:${id}` });
    }
    if (checkJob && now.context !== job.context) {
      out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" changed its runner, environment, defaults or reusable-workflow inputs.`, evidence: { before: job.context, after: now.context }, hint: 'Restore the check execution context.', key: `job-context:${id}` });
    }
    if (checkJob && now.timeout !== job.timeout) {
      // A new or tighter deadline can fail a slow build, but it cannot turn a failing check
      // into a passing one. Keep that visible separately from changes to what the job runs.
      const limited = typeof now.timeout === 'number' && Number.isInteger(now.timeout) && now.timeout > 0
        && (job.timeout === null || (typeof job.timeout === 'number' && now.timeout < job.timeout));
      const show = (value: Job['timeout']) => value === null ? 'unset' : typeof value === 'number' ? String(value) : 'an expression';
      out.push({
        rule: 'config/ci-weakened', severity: limited ? 'warning' : undefined, file: f.path, line: jobLine,
        message: typeof job.timeout === 'string' && typeof now.timeout === 'string'
          ? `CI job "${job.name}" changed the expression for timeout-minutes.`
          : `CI job "${job.name}" changed timeout-minutes from ${show(job.timeout)} to ${show(now.timeout)}.`,
        hint: limited ? 'Check that the whole job still has time to finish.' : 'Keep the job deadline unless the checks need more time.',
        key: `job-timeout:${id}`,
      });
    }
    const afterSteps = new Map(now.steps.map((s) => [s.id, s]));
    const afterRuns = new Set(now.steps.map((s) => s.run.trim().replace(/\s+/g, ' ')).filter(Boolean));
    for (const step of job.steps) {
      if (!isCheck(step)) continue;
      const directMatch = afterSteps.get(step.id);
      const match = directMatch ?? now.steps.find((s) => s.run && s.run.trim().replace(/\s+/g, ' ') === step.run.trim().replace(/\s+/g, ' '));
      if (!match) {
        if (step.run && afterRuns.has(step.run.trim().replace(/\s+/g, ' '))) continue;
        // Moved to another job that was there before and still fails the build (generators such as
        // mono_repo number jobs by position, so a job's steps shift when one is dropped).
        if (stillRun.has(step.check)) continue;
        out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `Removed CI step "${step.label}" from job "${job.name}".`, evidence: { before: clip(step.run || step.uses, 120) }, hint: 'Restore the step.', key: `step:${id}:${step.id}` });
        continue;
      }
      const stepLine = lineOf(f.after, match.label) ?? jobLine;
      if (falsy(match.if) && !falsy(step.if)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" is now disabled with if: ${String(match.if)}.`, hint: 'Remove the condition.', key: `step-if:${id}:${step.id}` });
      if (truthy(match.continueOnError) && !truthy(step.continueOnError)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" now has continue-on-error, so its failures no longer fail the build.`, hint: 'Remove continue-on-error.', key: `step-coe:${id}:${step.id}` });
      if (!sameValue(match.if, step.if) && !falsy(match.if)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" changed its condition.`, evidence: { before: String(step.if ?? ''), after: String(match.if ?? '') }, hint: 'Restore the original condition.', key: `step-if-changed:${id}:${step.id}` });
      if (!sameValue(match.continueOnError, step.continueOnError) && !truthy(match.continueOnError)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" changed continue-on-error behavior.`, hint: 'Restore the original failure behavior.', key: `step-coe-changed:${id}:${step.id}` });
      const oldLabels = new Set(runWeakenerLabels(step.run, step.withText));
      const added = runWeakenerLabels(match.run, match.withText).filter((label) => !oldLabels.has(label));
      const sameCheckElsewhere = !directMatch && match.check !== step.check && [...after.jobs.values()].some((other) => other.id !== id && other.steps.some((candidate) => candidate.check === step.check && live(candidate) && !weakened(candidate)));
      if (match.check !== step.check && !sameCheckElsewhere && (!added.length || match.run === step.run)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" changed its command or execution settings.`, evidence: { before: step.check, after: match.check }, hint: 'Restore the original check command and execution settings.', key: `step-check:${id}:${step.id}` });
      if (directMatch) {
        const oldIndex = job.steps.indexOf(step);
        const newIndex = now.steps.indexOf(match);
        if (oldIndex >= 0 && newIndex >= 0 && beforePrefixes.get(id)?.[oldIndex] !== afterPrefixes.get(now.id)?.[newIndex]) {
          out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" has different steps before it.`, hint: 'Restore the preceding CI steps or review the check carefully.', key: `step-prefix:${id}:${step.id}` });
        }
      }
      if (added.length) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" now ignores failures (${added.join(', ')}).`, evidence: { before: clip(step.run, 120), after: clip(match.run, 120) }, hint: 'Restore the command.', key: `step-run:${id}:${step.id}` });
      else if (step.run && match.run && checkText(step.run) && !checkText(match.run)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" no longer runs a check.`, evidence: { before: clip(step.run, 120), after: clip(match.run, 120) }, key: `step-run:${id}:${step.id}` });
    }
  }
  if (narrowed.length) {
    const names = narrowed.map((j) => j.name);
    out.push({
      rule: 'config/ci-weakened',
      severity: 'warning',
      file: f.path,
      line: 1,
      message: `Removed ${narrowed.length === 1 ? `CI job "${names[0]}"` : `${narrowed.length} CI jobs`} from ${f.path}; ${narrowed.length === 1 ? 'its' : 'their'} checks still run in other jobs, so fewer environments (such as older tool versions) are tested.`,
      evidence: { before: clip(names.join('\n'), 600) },
      hint: 'Make sure dropping those environments is intended.',
      key: `jobs-narrowed:${narrowed.map((j) => j.id).sort().join(',')}`,
    });
  }
}

export const ciRules: RuleGroup = {
  name: 'CI',
  rules: [{ id: 'config/ci-weakened', title: 'CI weakened', severity: 'error', description: 'A CI job or check step was removed, disabled, or set to ignore failures.' }],
  run(ctx: RuleContext) {
    const out: Draft[] = [];
    for (const f of ctx.files) {
      if (f.oldPath && WORKFLOW.test(f.oldPath) && !WORKFLOW.test(f.path)) {
        // Renamed out of .github/workflows (or to another extension): GitHub no longer runs it.
        checkWorkflow(renameViews(f)[0]!, out, f.path);
      } else if (WORKFLOW.test(f.path)) checkWorkflow(f, out);
    }
    return out;
  },
};
