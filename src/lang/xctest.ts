import type { Strength } from '../testModel.js';
import { alwaysEqual, check, conditionChecks, symmetric, type Check, type Predicate } from './build.js';
import { norm, type Ex } from './source.js';

/**
 * XCTest's assertion macros and functions, shared by the Swift and Objective-C readers:
 * `XCTAssertEqual(a, b)` pins a value, `XCTAssertNotNil(x)` barely checks anything.
 */

/** Strength, then whether the two values are compared either way round (subject first otherwise). */
const XCT: Record<string, [Strength, 'pair' | 'one' | 'ordered', boolean?]> = {
  XCTAssertEqual: [2, 'pair'], XCTAssertEqualObjects: [2, 'pair'], XCTAssertIdentical: [2, 'pair'],
  XCTAssertEqualWithAccuracy: [1, 'pair'], XCTAssertNotEqualWithAccuracy: [1, 'pair', true],
  XCTAssertNotEqual: [1, 'pair', true], XCTAssertNotEqualObjects: [1, 'pair', true], XCTAssertNotIdentical: [1, 'pair', true],
  XCTAssertNil: [2, 'one'], XCTAssertNotNil: [0, 'one', true], XCTUnwrap: [0, 'one'],
  XCTAssertGreaterThan: [1, 'ordered'], XCTAssertGreaterThanOrEqual: [1, 'ordered'], XCTAssertLessThan: [1, 'ordered'], XCTAssertLessThanOrEqual: [1, 'ordered'],
  XCTAssertThrowsError: [1, 'one'], XCTAssertThrows: [1, 'one'], XCTAssertThrowsSpecific: [1, 'ordered'], XCTAssertThrowsSpecificNamed: [1, 'ordered'],
  XCTAssertNoThrow: [0, 'one', true], XCTAssertNoThrowSpecific: [0, 'ordered', true], XCTAssertNoThrowSpecificNamed: [0, 'ordered', true],
};
// Looked up by names read from the code or config, so `constructor` or `__proto__` must not match.
Object.setPrototypeOf(XCT, null);

/** Swift's `.empty` or `.failed(reason)` names a value, so it is the expected side, like a literal. */
const MEMBER = /^\.[\p{L}_][\p{L}\p{N}_]*(?:\(.*\))?$/su;

/** The two sides of an equality in a fixed order: a literal or an enum case is the expected value. */
export function pairSides(a: string, b: string): [subject: string, expected: string] {
  const ma = MEMBER.test(a.trim());
  const mb = MEMBER.test(b.trim());
  if (ma && !mb) return [b, a];
  if (mb && !ma) return [a, b];
  return symmetric(a, b);
}

/** Labeled arguments (`accuracy:`, `file:`) are options, not values. */
const label = (e: Ex) => /^([A-Za-z_]\w*)\s*:(?!:)/.exec(e.mask)?.[1] ?? null;

const TRUE_WORDS = /^(true|YES|@YES|1|@1|!false|!NO)$/;
const FALSE_WORDS = /^(false|NO|@NO|0|@0)$/;

/** A condition that must hold (or must not, with `negated`), with Objective-C's YES and NO read as literals. */
export function truth(e: Ex, negated: boolean, predicate?: Predicate): Check[] {
  const n = norm(e.code);
  if ((!negated && TRUE_WORDS.test(n)) || (negated && FALSE_WORDS.test(n))) return [{ subject: n, matcher: 'truthy', negated, args: '', strength: 0, tautology: true }];
  return conditionChecks(e.code, e.mask, negated, predicate);
}

/** The checks one XCTest call makes, or null when `name` isn't an XCTest assertion. */
export function xctestCheck(name: string, args: Ex[], predicate?: Predicate): Check[] | null {
  if (!/^XCT/.test(name)) return null;
  if (/^(XCTFail|XCTSkip|XCTSkipIf|XCTSkipUnless|XCTExpectFailure|XCTContext|XCTAttachment|XCTWaiter|XCTestExpectation)/.test(name)) return [];
  const values = args.filter((a) => label(a) === null || /^(expression|actual|expected)$/.test(label(a)!));
  const accuracy = args.some((a) => label(a) === 'accuracy');
  if (name === 'XCTAssertTrue' || name === 'XCTAssert') return values[0] ? truth(values[0], false, predicate) : [];
  if (name === 'XCTAssertFalse') return values[0] ? truth(values[0], true, predicate) : [];
  const spec = XCT[name];
  if (!spec) {
    // An XCTAssert this table doesn't know: keep it, as a loose check on its first argument.
    return /^XCTAssert/.test(name) ? [check(values[0]?.code ?? '', name, values.slice(1, 2).map((a) => a.code).join(','), 1)] : [];
  }
  let [strength, shape, negated] = spec;
  if (accuracy && strength === 2) strength = 1;
  const a = values[0]?.code ?? '';
  const b = shape === 'one' ? '' : (values[1]?.code ?? '');
  if (shape === 'pair' && b) {
    const [subject, expected] = pairSides(a, b);
    return [check(subject, name, expected, strength, { negated: !!negated, tautology: !negated && alwaysEqual(a, b) })];
  }
  return [check(a, name, b, strength, { negated: !!negated })];
}
