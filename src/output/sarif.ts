import { ALL_RULES } from '../engine.js';
import type { Report } from '../types.js';

const LEVEL = { error: 'error', warning: 'warning', info: 'note' } as const;

export function formatSarif(r: Report): string {
  const used = new Set(r.findings.map((f) => f.rule));
  const rules = ALL_RULES.filter((x) => used.has(x.id));
  const index = new Map(rules.map((x, i) => [x.id, i]));
  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'goalposts',
            version: r.tool.version,
            informationUri: 'https://www.npmjs.com/package/goalposts',
            rules: rules.map((x) => ({
              id: x.id,
              name: x.title,
              shortDescription: { text: x.title },
              fullDescription: { text: x.description },
              defaultConfiguration: { level: LEVEL[x.severity] },
            })),
          },
        },
        results: r.findings
          .filter((f) => !f.accepted)
          .map((f) => ({
            ruleId: f.rule,
            ruleIndex: index.get(f.rule),
            level: LEVEL[f.severity],
            message: { text: f.hint ? `${f.message} ${f.hint}` : f.message },
            locations: [
              {
                physicalLocation: {
                  // Valid Unicode for the upload: a byte of a name that isn't UTF-8 (a lone surrogate, see decodeLossless) as U+FFFD.
                  artifactLocation: { uri: f.file.replace(/[\udc80-\udcff]/g, '\ufffd') },
                  // Deleted lines have no place in the new file; point at its first line.
                  region: { startLine: f.side === 'old' ? 1 : Math.max(1, f.line ?? 1) },
                },
              },
            ],
            partialFingerprints: { goalpostsId: f.id },
          })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}
