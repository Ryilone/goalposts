/**
 * A small XML reader for build files (pom.xml, Checkstyle suppressions, SpotBugs filters): elements,
 * attributes, text and line numbers. It skips comments, processing instructions, the DOCTYPE and
 * CDATA markers, and returns null for text that isn't well formed, so a broken file is reported
 * as unreadable rather than read wrong.
 */

export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  /** The element's own text, entities decoded, not trimmed. */
  text: string;
  line: number;
}

const ENTITY: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(ENTITY, null);

function decode(s: string): string | null {
  if (!s.includes('&')) return s;
  let bad = false;
  // Only the five predefined entities and XML character references can be resolved locally.
  // Match a bare ampersand too, so a malformed or unknown reference makes the file unreadable.
  const decoded = s.replace(/&(?:(#x[\da-fA-F]+|#\d+|lt|gt|amp|quot|apos);)?/g, (_, name?: string) => {
    if (name && !name.startsWith('#')) return ENTITY[name]!;
    if (name) {
      const n = name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      if (n === 9 || n === 10 || n === 13 || (n >= 32 && n <= 0xd7ff) || (n >= 0xe000 && n <= 0xfffd) || (n >= 0x10000 && n <= 0x10ffff)) return String.fromCodePoint(n);
    }
    bad = true;
    return '';
  });
  return bad ? null : decoded;
}

const NAME = /^[\p{L}_:][\p{L}\p{N}_:.-]*/u;

export function parseXml(input: string, maxAttribute = input.length): XmlNode | null {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '', line: 1 };
  const stack: XmlNode[] = [root];
  let declared = false;
  let line = 1;
  let i = 0;
  const advance = (to: number) => {
    for (let k = i; k < to; k++) if (text.charCodeAt(k) === 10) line++;
    i = to;
  };
  try {
    while (i < text.length) {
      const lt = text.indexOf('<', i);
      const top = stack.at(-1)!;
      if (lt < 0) {
        if (text.slice(i).trim()) return null;
        break;
      }
      if (lt > i) {
        if (stack.length === 1 && text.slice(i, lt).trim()) return null;
        const decoded = decode(text.slice(i, lt));
        if (decoded === null) return null;
        top.text += decoded;
        advance(lt);
      }
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4);
        if (end < 0) return null;
        advance(end + 3);
      } else if (text.startsWith('<![CDATA[', i)) {
        if (stack.length === 1) return null;
        const end = text.indexOf(']]>', i + 9);
        if (end < 0) return null;
        top.text += text.slice(i + 9, end);
        advance(end + 3);
      } else if (text.startsWith('<?', i)) {
        const end = text.indexOf('?>', i + 2);
        if (end < 0) return null;
        advance(end + 2);
      } else if (text.startsWith('<!', i)) {
        // Allow a single external doctype before the root, without loading its target.
        // An internal subset can change the meaning of attributes and must not be ignored.
        if (declared || root.children.length || !/^<!DOCTYPE\s/.test(text.slice(i, i + 10))) return null;
        declared = true;
        let k = i + 9;
        for (; k < text.length; k++) {
          const c = text[k]!;
          if (c === '[' || c === '<') return null;
          if (c === '>') break;
          if (c === '"' || c === "'") {
            k = text.indexOf(c, k + 1);
            if (k < 0) return null;
          }
        }
        if (k >= text.length) return null;
        advance(k + 1);
      } else if (text[i + 1] === '/') {
        const m = NAME.exec(text.slice(i + 2));
        if (!m) return null;
        const end = text.indexOf('>', i + 2 + m[0].length);
        if (end < 0 || text.slice(i + 2 + m[0].length, end).trim()) return null;
        if (stack.length < 2 || top.name !== m[0]) return null;
        stack.pop();
        advance(end + 1);
      } else {
        const m = NAME.exec(text.slice(i + 1));
        if (!m) return null;
        // Tree visitors also need room for their own call frames.
        if (stack.length > 256) return null;
        const node: XmlNode = { name: m[0], attrs: Object.create(null) as Record<string, string>, children: [], text: '', line };
        let k = i + 1 + m[0].length;
        let selfClosing = false;
        for (;;) {
          const start = k;
          while (k < text.length && /\s/.test(text[k]!)) k++;
          if (k >= text.length) return null;
          if (text[k] === '>') {
            k++;
            break;
          }
          if (text.startsWith('/>', k)) {
            selfClosing = true;
            k += 2;
            break;
          }
          const a = NAME.exec(text.slice(k));
          if (start === k || !a || Object.hasOwn(node.attrs, a[0])) return null;
          k += a[0].length;
          while (/\s/.test(text[k] ?? '')) k++;
          if (text[k] !== '=') return null;
          k++;
          while (/\s/.test(text[k] ?? '')) k++;
          const q = text[k];
          if (q !== '"' && q !== "'") return null;
          const close = text.indexOf(q, k + 1);
          if (close < 0 || close - k - 1 > maxAttribute) return null;
          const raw = text.slice(k + 1, close);
          if (raw.includes('<')) return null;
          const decoded = decode(raw);
          if (decoded === null) return null;
          node.attrs[a[0]] = decoded;
          k = close + 1;
        }
        top.children.push(node);
        if (stack.length === 1 && top.children.length > 1) return null;
        if (!selfClosing) stack.push(node);
        advance(k);
      }
    }
  } catch {
    return null;
  }
  if (stack.length !== 1 || root.children.length !== 1) return null;
  return root.children[0]!;
}

export const child = (n: XmlNode | undefined, name: string): XmlNode | undefined => n?.children.find((c) => c.name === name);
export const childText = (n: XmlNode | undefined, name: string): string | undefined => child(n, name)?.text.trim();

/** Every element under `n`, with the elements around it (outermost first). */
export function* walkXml(n: XmlNode, ancestors: XmlNode[] = []): Generator<{ node: XmlNode; ancestors: XmlNode[] }> {
  for (const c of n.children) {
    yield { node: c, ancestors };
    yield* walkXml(c, [...ancestors, c]);
  }
}

/** An element written out with sorted attributes and its children, for comparing entries by content. */
export function canonical(n: XmlNode): string {
  const attrs = Object.keys(n.attrs).sort().map((k) => `${k}=${JSON.stringify(n.attrs[k])}`).join(' ');
  const inner = n.children.map(canonical).join('');
  const t = n.text.replace(/\s+/g, ' ').trim();
  return `<${n.name}${attrs ? ` ${attrs}` : ''}>${t}${inner}</${n.name}>`;
}
