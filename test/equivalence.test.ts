import { describe, expect, it } from 'vitest';
import { canon, pairAssertions } from '../src/rules/tests.js';
import type { Assertion, Strength } from '../src/testModel.js';

const a = (subject: string, matcher: string, args: string, strength: Strength, negated = false): Assertion =>
  ({ subject, matcher, args, strength, negated, line: 1, text: `${matcher}(${subject}, ${args})` }) as Assertion;

describe('equivalent checks across frameworks', () => {
  it('folds the same check written in another framework', () => {
    expect(canon(a('x', 'XCTAssertEqual', '1', 2), 'swift')).toBe(canon(a('x', '==', '1', 2), 'swift'));
    expect(canon(a('x', 'assertEquals', '1', 2), 'java')).toBe(canon(a('x', 'isEqualTo', '1', 2), 'java'));
    expect(canon(a('x', 'XCTAssertNotNil', '', 0, true), 'swift')).toBe(canon(a('x', '!=', 'nil', 0, true), 'swift'));
    expect(canon(a('x', 'assert_eq!', '1', 2), 'rust')).toBe(canon(a('x', '==', '1', 2), 'rust'));
  });

  it('keeps apart words that mean different checks', () => {
    // Identity is not equality.
    expect(canon(a('x', '===', 'y', 2), 'swift')).not.toBe(canon(a('x', '==', 'y', 2), 'swift'));
    // In Java, == compares references.
    expect(canon(a('x', '==', 'y', 2), 'java')).not.toBe(canon(a('x', 'assertEquals', 'y', 2), 'java'));
    // RSpec's equal is the same object; eq is ==.
    expect(canon(a('x', 'equal', 'y', 2), 'ruby')).not.toBe(canon(a('x', 'eq', 'y', 2), 'ruby'));
    // Truthiness is weaker than == True where conditions needn't be booleans.
    expect(canon(a('x', 'truthy', '', 0), 'python')).not.toBe(canon(a('x', '==', 'True', 1), 'python'));
    // JavaScript's matchers are never folded.
    expect(canon(a('x', 'equal', '1', 2), 'js')).not.toBe(canon(a('x', '==', '1', 2), 'js'));
  });

  it('still reports a weaker check, a different subject or a different value', () => {
    // assert x == True → assert x: loosened in Python.
    expect(pairAssertions([a('x', '==', 'True', 1)], [a('x', 'truthy', '', 0)], 'python').loosened).toHaveLength(1);
    // XCTAssertNil(x) → #expect(x != nil): a changed check, and a weaker one.
    expect(pairAssertions([a('x', 'XCTAssertNil', '', 2)], [a('x', '!=', 'nil', 0, true)], 'swift').loosened).toHaveLength(1);
    // Same words, other value.
    const p = pairAssertions([a('x', 'XCTAssertEqual', '1', 2)], [a('x', '==', '2', 2)], 'swift');
    expect(p.changed).toHaveLength(1);
    // Another subject is never the same check, so a weaker one there still counts.
    expect(pairAssertions([a('x', 'XCTAssertEqual', 'true', 2)], [a('y', '==', 'true', 1)], 'swift').loosened).toHaveLength(1);
  });

  it('allows only the boolean-literal grading gap in strict-boolean languages', () => {
    // XCTAssertEqual(x, true) is exact; x == true is graded loose. Same check in Swift.
    const swift = pairAssertions([a('x', 'XCTAssertEqual', 'true', 2)], [a('x', '==', 'true', 1)], 'swift');
    expect([swift.loosened.length, swift.changed.length]).toEqual([0, 0]);
    // Optional chaining moved: the same subject.
    const moved = pairAssertions([a('response?.result.isSuccess', 'XCTAssertEqual', 'true', 2)], [a('response.result?.isSuccess', '==', 'true', 1)], 'swift');
    expect([moved.loosened.length, moved.changed.length]).toEqual([0, 0]);
  });
});
