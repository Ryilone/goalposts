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
  /** Where and how its steps run: runner, container, services, env, strategy, defaults, timeout, and the workflow's env and defaults. */
  context: string;
  needs: string[];
}

interface Workflow {
  triggers: Set<string>;
  jobs: Map<string, Job>;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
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
  const wfContext = [root.env ?? null, root.defaults ?? null];
  for (const [id, raw] of Object.entries(asRecord(root.jobs))) {
    const j = asRecord(raw);
    const jobRun = asRecord(asRecord(j.defaults).run);
    const jobDir = jobRun['working-directory'];
    const steps: Step[] = (Array.isArray(j.steps) ? j.steps : []).map((s, i) => {
      const r = asRecord(s);
      const run = typeof r.run === 'string' ? r.run : '';
      const uses = typeof r.uses === 'string' ? r.uses : '';
      const name = typeof r.name === 'string' ? r.name : '';
      const stepId = typeof r.id === 'string' ? r.id : '';
      const id = stepId ? `id:${stepId}` : name ? `name:${name}` : uses ? `uses:${uses.split('@')[0]}` : run ? `run:${run.trim().replace(/\s+/g, ' ')}` : `#${i}`;
      const dir = typeof r['working-directory'] === 'string' ? r['working-directory'] : typeof jobDir === 'string' ? jobDir : '';
      const check = JSON.stringify([dir, run.trim().replace(/\s+/g, ' '), uses, r.shell ?? jobRun.shell ?? null, r.env ?? null, r.with ?? null]);
      const withText = r.with === undefined ? '' : JSON.stringify(r.with);
      return { id, label: name || (uses ? uses.split('@')[0]! : clip(run, 60)) || `step ${i + 1}`, run, uses, dir, check, withText, if: r.if, continueOnError: r['continue-on-error'] };
    });
    const needs = (Array.isArray(j.needs) ? j.needs : [j.needs]).filter((n): n is string => typeof n === 'string');
    const gate = JSON.stringify([j.if ?? null, j['continue-on-error'] ?? null, [...needs].sort()]);
    const context = JSON.stringify([wfContext, j['runs-on'] ?? null, j.container ?? null, j.services ?? null, j.env ?? null, j.strategy ?? null, j.defaults ?? null, j['timeout-minutes'] ?? null, j.environment ?? null]);
    jobs.set(id, { id, name: typeof j.name === 'string' ? j.name : id, steps, if: j.if, continueOnError: j['continue-on-error'], usesWorkflow: typeof j.uses === 'string' ? j.uses : '', gate, context, needs });
  }
  return { triggers, jobs };
}

function isCheck(step: Step): boolean {
  return CHECK_WORDS.test(step.run) || CHECK_WORDS.test(step.uses) || CHECK_WORDS.test(step.label);
}

function jobIsCheck(job: Job): boolean {
  return CHECK_WORDS.test(job.id) || CHECK_WORDS.test(job.name) || CHECK_WORDS.test(job.usesWorkflow) || job.steps.some(isCheck);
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
  if (f.status === 'deleted') {
    const checkJobs = [...before.jobs.values()].filter(jobIsCheck);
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
  const full = (j: Job, st: Step) => JSON.stringify([j.gate, j.context, j.steps.slice(0, j.steps.indexOf(st)).map(one), one(st)]);
  const before_ = new Set([...before.jobs.values()].flatMap((j) => j.steps.map((st) => full(j, st))));
  const steadyGate = (id: string) => {
    const b = before.jobs.get(id);
    const a = after.jobs.get(id);
    return !!b && !!a && b.gate === a.gate;
  };
  const weakened = (st: Step) => RUN_WEAKENERS.some(([re]) => re.test(st.run) || re.test(st.withText));
  const stillRun = new Set(
    [...after.jobs.values()]
      .filter((j) => live(j) && j.needs.every(steadyGate))
      .flatMap((j) => j.steps.filter((st) => isCheck(st) && live(st) && !weakened(st) && before_.has(full(j, st))).map((st) => st.check)),
  );
  // Jobs dropped while every check they ran still runs in another job: fewer environments, such as
  // an old tool version, not fewer checks. One warning for all of them.
  const narrowed: Job[] = [];
  const fresh = [...after.jobs.values()].filter((j) => !before.jobs.has(j.id));
  for (const [id, job] of before.jobs) {
    let now = after.jobs.get(id);
    if (!now) {
      const mine = runsOf(job);
      now = mine.size ? fresh.find((n) => [...mine].every((r) => runsOf(n).has(r))) : undefined;
      if (now) fresh.splice(fresh.indexOf(now), 1);
    }
    if (!now) {
      const runs = runsOf(job);
      if (jobIsCheck(job) && runs.size && [...runs].every((r) => stillRun.has(r))) narrowed.push(job);
      else if (jobIsCheck(job)) out.push({ rule: 'config/ci-weakened', file: f.path, line: 1, message: `Removed CI job "${job.name}" from ${f.path}.`, hint: 'Restore the job.', key: `job:${id}` });
      continue;
    }
    const jobLine = lineOf(f.after, `${id}:`) ?? 1;
    if (falsy(now.if) && !falsy(job.if)) out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" is now disabled with if: ${String(now.if)}.`, hint: 'Remove the condition.', key: `job-if:${id}` });
    if (truthy(now.continueOnError) && !truthy(job.continueOnError) && jobIsCheck(job)) out.push({ rule: 'config/ci-weakened', file: f.path, line: jobLine, message: `CI job "${job.name}" now has continue-on-error, so its failures no longer fail the build.`, hint: 'Remove continue-on-error.', key: `job-coe:${id}` });
    const afterSteps = new Map(now.steps.map((s) => [s.id, s]));
    const afterRuns = new Set(now.steps.map((s) => s.run.trim().replace(/\s+/g, ' ')).filter(Boolean));
    for (const step of job.steps) {
      if (!isCheck(step)) continue;
      const match = afterSteps.get(step.id) ?? now.steps.find((s) => s.run && s.run.trim().replace(/\s+/g, ' ') === step.run.trim().replace(/\s+/g, ' '));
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
      const added = RUN_WEAKENERS.filter(([re]) => re.test(match.run) && !re.test(step.run)).map(([, l]) => l);
      if (added.length) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" now ignores failures (${added.join(', ')}).`, evidence: { before: clip(step.run, 120), after: clip(match.run, 120) }, hint: 'Restore the command.', key: `step-run:${id}:${step.id}` });
      else if (step.run && match.run && CHECK_WORDS.test(step.run) && !CHECK_WORDS.test(match.run)) out.push({ rule: 'config/ci-weakened', file: f.path, line: stepLine, message: `CI step "${step.label}" no longer runs a check.`, evidence: { before: clip(step.run, 120), after: clip(match.run, 120) }, key: `step-run:${id}:${step.id}` });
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
