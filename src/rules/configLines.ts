/** Offsets of the first character of each line. A rule reuses them for every finding in a file. */
export function lineStarts(text: string | null): number[] {
  const out = [0];
  if (text === null) return out;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i + 1);
  return out;
}

/** The first line containing the named setting, or the first line when it has no literal spelling. */
export function lineOf(text: string | null, needle: string, starts = lineStarts(text)): number {
  if (!text || !needle) return 1;
  const i = text.indexOf(needle);
  if (i < 0) return 1;
  let lo = 0;
  let hi = starts.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! <= i) lo = mid;
    else hi = mid;
  }
  return lo + 1;
}
