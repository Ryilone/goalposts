import type { DiffLine, Hunk } from './types.js';

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/** Splits a multi-file patch into per-file sections (each starting with "diff --git"). */
export function splitPatch(patch: string): string[] {
  const sections: string[] = [];
  let current: string[] | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current.join('\n'));
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) sections.push(current.join('\n'));
  return sections;
}

export function isBinarySection(section: string): boolean {
  return /^Binary files .* differ$/m.test(section) || /^GIT binary patch$/m.test(section);
}

/** Parses the hunks of one file's section of a unified diff. */
export function parseHunks(section: string): Hunk[] {
  const hunks: Hunk[] = [];
  let hunk: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  for (const line of section.split('\n')) {
    const m = HUNK_RE.exec(line);
    if (m) {
      hunk = {
        oldStart: Number(m[1]),
        oldLines: m[2] === undefined ? 1 : Number(m[2]),
        newStart: Number(m[3]),
        newLines: m[4] === undefined ? 1 : Number(m[4]),
        header: (m[5] ?? '').trim(),
        lines: [],
      };
      hunks.push(hunk);
      oldNo = hunk.oldStart;
      newNo = hunk.newStart;
      continue;
    }
    if (!hunk) continue;
    const tag = line[0];
    const text = line.slice(1);
    let dl: DiffLine | null = null;
    if (tag === ' ') {
      dl = { kind: 'ctx', text, oldNo: oldNo++, newNo: newNo++ };
    } else if (tag === '+') {
      dl = { kind: 'add', text, newNo: newNo++ };
    } else if (tag === '-') {
      dl = { kind: 'del', text, oldNo: oldNo++ };
    }
    if (dl) hunk.lines.push(dl);
  }
  return hunks;
}

/** The path that a section's "+++ b/..." line names, when it can be read unambiguously. */
export function sectionNewPath(section: string): string | null {
  const m = /^\+\+\+ (?:b\/(.*)|\/dev\/null)$/m.exec(section);
  if (!m) return null;
  return m[1] ?? null;
}
