// Programmatic API. The CLI (goalposts check, report, init, hook …) is the main way in.
export { runChecks, blocking, ALL_RULES, RULE_GROUPS, type CheckOptions, type CheckResult } from './engine.js';
export { resolveSelection, SelectionError, type Selection, type Resolved } from './selection.js';
export { buildChangeSet } from './changeset.js';
export { loadConfig, defaultConfig, CONFIG_FILE, type Config } from './config.js';
export { analyzeTestFile } from './testModel.js';
export { formatPretty, formatForAgent, summaryLine } from './output/text.js';
export { formatSarif } from './output/sarif.js';
export { formatMarkdown } from './output/markdown.js';
export { formatHtml } from './output/html.js';
export { runInit, type InitOptions } from './init.js';
export type { Finding, Report, Severity, RuleMeta, FileChange, ChangeSet } from './types.js';
export { VERSION } from './version.js';
