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

function decode(s: string): string {
  return s.replace(/&(#x[\da-fA-F]+|#\d+|\w+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITY[e] ?? m;
  });
}

const NAME = /^[\p{L}_:][\p{L}\p{N}_:.-]*/u;

export function parseXml(input: string): XmlNode | null {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '', line: 1 };
  const stack: XmlNode[] = [root];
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
        if (text.slice(i).trim() && stack.length > 1) return null;
        break;
      }
      if (lt > i) {
        top.text += decode(text.slice(i, lt));
        advance(lt);
      }
      if (text.startsWith('<!--', i)) {
        const end = text.indexOf('-->', i + 4);
        if (end < 0) return null;
        advance(end + 3);
      } else if (text.startsWith('<![CDATA[', i)) {
        const end = text.indexOf(']]>', i + 9);
        if (end < 0) return null;
        top.text += text.slice(i + 9, end);
        advance(end + 3);
      } else if (text.startsWith('<?', i)) {
        const end = text.indexOf('?>', i + 2);
        if (end < 0) return null;
        advance(end + 2);
      } else if (text.startsWith('<!', i)) {
        // DOCTYPE, with an internal subset in brackets
        let depth = 0;
        let k = i + 2;
        for (; k < text.length; k++) {
          const c = text[k];
          if (c === '[') depth++;
          else if (c === ']') depth--;
          else if (c === '>' && depth <= 0) break;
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
        const node: XmlNode = { name: m[0], attrs: {}, children: [], text: '', line };
        let k = i + 1 + m[0].length;
        let selfClosing = false;
        for (;;) {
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
          if (!a) return null;
          k += a[0].length;
          while (/\s/.test(text[k] ?? '')) k++;
          if (text[k] !== '=') return null;
          k++;
          while (/\s/.test(text[k] ?? '')) k++;
          const q = text[k];
          if (q !== '"' && q !== "'") return null;
          const close = text.indexOf(q, k + 1);
          if (close < 0) return null;
          node.attrs[a[0]] = decode(text.slice(k + 1, close));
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
