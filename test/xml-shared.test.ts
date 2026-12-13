import { describe, expect, it } from 'vitest';
import { parseXml } from '../src/rules/xml.js';
import { parseXml as parsePhpXml } from '../src/rules/phpConfig.js';

describe('XML shared by build and PHP settings', () => {
  it('checks full names before dropping PHP element prefixes and preserves attribute prefixes', () => {
    const xml = '<a:root><a:rule value="&#x31;" x:value="2" /></a:root>';
    expect(parsePhpXml(xml)?.name).toBe('root');
    expect(parsePhpXml(xml)?.children[0]).toMatchObject({ name: 'rule', attrs: { value: '1', 'x:value': '2' } });
    expect(parseXml(xml)?.children[0]?.name).toBe('a:rule');
    expect(parsePhpXml('<a:root></b:root>')).toBeNull();
    expect(parsePhpXml('<root>&missing-name;</root>')).toBeNull();
  });

  it.each([['build', parseXml], ['PHP', parsePhpXml]] as const)('rejects conflicting attributes and malformed declarations in %s settings', (_name, parse) => {
    expect(parse('<root enabled="true" enabled="false" />')).toBeNull();
    expect(parse('<root x="1"y="2" />')).toBeNull();
    expect(parse('<root>&#0;</root>')).toBeNull();
    expect(parse('<root a="a<b" />')).toBeNull();
    expect(parse('<root bad="A&B" />')).toBeNull();
    expect(parse('<!DOCTYPE root [<!ENTITY yes "1">]><root value="&yes;"/>')).toBeNull();
    expect(parse('<!DOCTYPE root><!DOCTYPE root><root/>')).toBeNull();
    const node = parse('<!DOCTYPE root SYSTEM "rules.dtd"><root __proto__="0" name="A &amp; B"><![CDATA[<test>]]></root>');
    expect(node?.attrs.name).toBe('A & B');
    expect(Object.hasOwn(node!.attrs, '__proto__')).toBe(true);
    expect(node?.text).toBe('<test>');
  });

  it('keeps recursive comparisons within the reader depth limit', () => {
    const nested = '<rule>'.repeat(300) + '</rule>'.repeat(300);
    expect(parseXml(nested)).toBeNull();
    expect(parsePhpXml(nested)).toBeNull();
    expect(parseXml('<root><a><b/></a></root>')?.children[0]?.children[0]?.name).toBe('b');
  });
});
