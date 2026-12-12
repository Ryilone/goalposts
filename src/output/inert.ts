/**
 * Text from the change being checked (file names, test names, evidence lines, messages that quote
 * them) is the agent's or the pull request author's to write. Shown raw in a terminal, an escape
 * sequence in it could clear the screen and print a clean result, hide the real verdict, rewrite
 * the line a person is about to accept, or put a command on the clipboard (OSC 52).
 *
 * These are made visible, as \xNN or \uNNNN: control characters other than tab and newline (C0, DEL
 * and C1, which some terminals read as ESC), and the ones that reorder or break a line when shown
 * (bidi overrides and isolates, line and paragraph separators).
 */
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

export function inert(s: string): string {
  return s.replace(UNSAFE, (c) => {
    const n = c.charCodeAt(0);
    return n < 0x100 ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u${n.toString(16).padStart(4, '0')}`;
  });
}

/** A copy of a value with every string in it made inert, for showing it. */
export function inertDeep<T>(v: T): T {
  if (typeof v === 'string') return inert(v) as T;
  if (Array.isArray(v)) return v.map(inertDeep) as T;
  if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = inertDeep(x);
    return out as T;
  }
  return v;
}
