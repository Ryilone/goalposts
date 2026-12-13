import { describe, expect, it } from 'vitest';
import { buildChangeSet } from '../src/changeset.js';
import { runChecks } from '../src/engine.js';
import { analyzePhpTestFile } from '../src/lang/php.js';
import { objects, only, repo, rules } from './helpers.js';

const BASE = `<?php

declare(strict_types=1);

namespace Tests\\Unit;

use App\\Calculator;
use PHPUnit\\Framework\\Attributes\\DataProvider;
use PHPUnit\\Framework\\Attributes\\Test;
use PHPUnit\\Framework\\TestCase;

/**
 * A brace in a doc block: {
 */
final class CalculatorTest extends TestCase
{
    private Calculator $calc;

    protected function setUp(): void
    {
        $this->calc = new Calculator();
    }

    public function testAdd(): void
    {
        $this->assertSame(3, $this->calc->add(1, 2));
    }

    public function testDivide(): void
    {
        $result = $this->calc->divide(6, 3);
        self::assertEquals(2, $result);
        $this->assertIsInt($result); # a hash comment with a brace {
    }

    /** @test */
    public function it_rejects_division_by_zero(): void
    {
        $this->expectException(\\DivisionByZeroError::class);
        $this->expectExceptionMessage('Division by zero');
        $this->calc->divide(1, 0);
    }

    #[Test]
    #[DataProvider('sums')]
    public function adds_rows(int $a, int $b, int $sum): void
    {
        $this->assertSame($sum, $this->calc->add($a, $b));
    }

    public static function sums(): array
    {
        return [
            'zeros' => [0, 0, 0],
            'ones' => [1, 1, 2],
            'negative' => [-1, -2, -3],
        ];
    }

    private function helper(): void
    {
        $this->assertTrue(true);
    }
}
`;

const PEST = `<?php

use App\\Cart;

dataset('prices', [
    'small' => [1, 1],
    'large' => [100, 100],
]);

beforeEach(function () {
    $this->cart = new Cart();
});

test('starts empty', function () {
    expect($this->cart->count())->toBe(0);
});

it('adds an item', function () {
    $this->cart->add('apple', 3);
    expect($this->cart->count())->toBe(1)
        ->and($this->cart->total())->toEqual(3);
});

it('prices items', function (int $price, int $total) {
    $this->cart->add('x', $price);
    expect($this->cart->total())->toBe($total);
})->with('prices');

describe('discounts', function () {
    it('applies a code', function () {
        $this->cart->add('apple', 10);
        $this->cart->apply('HALF');
        expect($this->cart->total())->toBe(5);
    });

    it('rejects a bad code', fn () => $this->cart->apply('NOPE'))->throws(InvalidArgumentException::class, 'Unknown code');
});
`;

const FILE = 'tests/Unit/CalculatorTest.php';
const PFILE = 'tests/Feature/CartTest.php';
const SUBJECT = 'src/Calculator.php';
const start = () => repo({ [FILE]: BASE, [PFILE]: PEST, [SUBJECT]: '<?php\n\nnamespace App;\n\nfinal class Calculator {}\n', 'src/Cart.php': '<?php\n\nnamespace App;\n\nfinal class Cart {}\n' });
const edit = (find: string, replace: string, text = BASE) => {
  if (!text.includes(find)) throw new Error(`fixture does not contain ${find}`);
  return text.replace(find, replace);
};
const check = (text: string) => start().write({ [FILE]: text }).check();
const checkPest = (text: string) => start().write({ [PFILE]: text }).check();
const sig = (m: ReturnType<typeof analyzePhpTestFile>, key: string) => m.tests.find((t) => t.key === key)!.assertions.map((a) => [a.subject, a.matcher, a.args, a.strength]);

describe('php tests: reading PHPUnit', () => {
  it('finds test methods by name, @test and #[Test], with their assertions and provider rows', () => {
    const m = analyzePhpTestFile(FILE, BASE);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['CalculatorTest']);
    expect(m.tests.map((t) => t.key)).toEqual(['CalculatorTest › testAdd', 'CalculatorTest › testDivide', 'CalculatorTest › it_rejects_division_by_zero', 'CalculatorTest › adds_rows']);
    expect(sig(m, 'CalculatorTest › testAdd')).toEqual([['$this->calc->add(1,2)', 'assertSame', '3', 2]]);
    expect(sig(m, 'CalculatorTest › testDivide')).toEqual([['$result', 'assertEquals', '2', 2], ['$result', 'assertIsInt', '', 1]]);
    // expectException with its message is one exact check.
    expect(sig(m, 'CalculatorTest › it_rejects_division_by_zero')).toEqual([['exception', 'expectException', "\\DivisionByZeroError::class|'Divisionbyzero'", 2]]);
    // Each row of the data provider is a check of the test that uses it.
    expect(sig(m, 'CalculatorTest › adds_rows').map((a) => a.slice(0, 2))).toEqual([['$sum', 'assertSame'], ['casezeros', 'case'], ['caseones', 'case'], ['casenegative', 'case']]);
  });

  it('grades PHPUnit, Laravel and mock assertions', () => {
    const text = `<?php
class ThingsTest extends TestCase
{
    public function testThings(): void
    {
        $this->assertNotNull($a);
        static::assertCount(2, $list);
        Assert::assertContains('x', $list);
        \\PHPUnit\\Framework\\Assert::assertInstanceOf(Foo::class, $foo);
        $this->assertTrue($x === 3 && $y > 1);
        $this->assertFalse($flag);
        $this->assertThat($v, $this->equalTo(4));
        if ($total !== 10) {
            $this->fail('wrong total');
        }
        $response = $this->get('/');
        $response->assertStatus(200)->assertSee('Welcome');
        $this->get('/home')->assertOk();
        $this->assertDatabaseHas('users', ['email' => 'a@example.com']);
        $mailer->expects($this->once())->method('send')->with('a@example.com');
        $repo->expects($this->any())->method('find');
        $mock->shouldReceive('save')->once()->with($user);
        $mock->shouldReceive('log')->andReturn(null);
        $spy->shouldHaveReceived('info');
        $prophecy->save(Argument::any())->shouldBeCalledOnce();
    }
}
`;
    const m = analyzePhpTestFile('tests/ThingsTest.php', text);
    expect(m.ok).toBe(true);
    expect(m.tests[0]!.assertions.map((a) => `${a.matcher}:${a.strength}`)).toEqual([
      'assertNotNull:0',
      'assertCount:2',
      'assertContains:1',
      'assertInstanceOf:1',
      '===:2',
      '>:1',
      'truthy:2',
      'equalTo:2',
      // if ($total !== 10) { $this->fail() } checks that the total is 10.
      '===:2',
      'assertStatus:2',
      'assertSee:1',
      'assertOk:1',
      'assertDatabaseHas:1',
      'expects:2',
      'shouldReceive:2',
      'shouldHaveReceived:1',
      'shouldBeCalledOnce:1',
    ]);
    const see = m.tests[0]!.assertions.find((a) => a.matcher === 'assertSee')!;
    expect(see.subject).toBe('$response');
  });

  it('reads skips, todos, requirements and swallowed errors', () => {
    const text = `<?php
/**
 * @requires extension redis
 */
class CacheTest extends TestCase
{
    public function testSkipped(): void
    {
        $this->markTestSkipped('later');
    }

    public function testIncomplete(): void
    {
        $this->markTestIncomplete();
    }

    public function testOnLinux(): void
    {
        if (PHP_OS_FAMILY !== 'Linux') $this->markTestSkipped();
        $this->assertSame(1, f());
    }

    public function testSwallows(): void
    {
        $x = @$this->cache->get('k');
        @unlink('/tmp/x');
        try {
            $this->cache->boom();
        } catch (\\Throwable $e) {
        }
        try {
            $this->cache->boom();
            $this->fail('expected an exception');
        } catch (RuntimeException $e) {
        }
        $this->assertSame(1, $x);
    }

    protected function testNotATest(): void {}
}

class Helper
{
    public function testLooksLikeOne(): void {}
}
`;
    const m = analyzePhpTestFile('tests/CacheTest.php', text);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => [s.key, s.modifiers])).toEqual([['CacheTest', ['skipIf']]]);
    expect(m.tests.map((t) => [t.name, t.modifiers.filter((x) => x !== 'skipIf').sort(), t.swallowingTry.length])).toEqual([
      ['testSkipped', ['skip'], 0],
      ['testIncomplete', ['skip', 'todo'], 0],
      ['testOnLinux', [], 0],
      ['testSwallows', [], 2],
    ]);
  });

  it('leaves fixture closures, fallbacks and project helpers alone', () => {
    const text = `<?php
class FixtureTest extends TestCase
{
    public function testFixtures(): void
    {
        // A command that swallows on purpose is the thing under test.
        Artisan::command('swallow', function () {
            try {
                $this->ask('Who?');
            } catch (Throwable) {
                @unlink('/tmp/x');
            }
        });
        try {
            $value = load();
        } catch (RuntimeException $e) {
            $value = 'fallback';
        }
        $this->assertLoadedVersions(['only-branches' => ['1.*']], $expected);
        $mock->expects('save')->never();
        $mock->shouldNotReceive('save');
        $this->assertTrue($flag);
    }
}
`;
    const m = analyzePhpTestFile('tests/FixtureTest.php', text);
    expect(m.ok).toBe(true);
    const t = m.tests[0]!;
    expect([t.swallowingTry, t.earlyReturns]).toEqual([[], []]);
    expect(t.assertions.map((a) => `${a.negated ? 'not.' : ''}${a.matcher}:${a.strength}`)).toEqual([
      // What a project's own assert* checks can't be seen, so moving checks into one isn't weakening.
      'assertLoadedVersions:2',
      // Two ways to say the same thing read the same.
      'not.shouldNotReceive:2',
      'not.shouldNotReceive:2',
      // assertTrue is `=== true`.
      'truthy:2',
    ]);
  });
});

describe('php tests: reading Pest', () => {
  it('finds tests, describe blocks, datasets, modifiers and expectations', () => {
    const m = analyzePhpTestFile(PFILE, PEST);
    expect(m.ok).toBe(true);
    expect(m.suites.map((s) => s.key)).toEqual(['discounts']);
    expect(m.tests.map((t) => t.key)).toEqual(['starts empty', 'adds an item', 'prices items', 'discounts › applies a code', 'discounts › rejects a bad code']);
    expect(sig(m, 'adds an item')).toEqual([['$this->cart->count()', 'toBe', '1', 2], ['$this->cart->total()', 'toEqual', '3', 2]]);
    expect(sig(m, 'prices items').map((a) => a[0])).toEqual(['$this->cart->total()', 'casesmall', 'caselarge']);
    expect(sig(m, 'discounts › rejects a bad code')).toEqual([['exception', 'throws', "InvalidArgumentException::class,'Unknowncode'", 2]]);
  });

  it('reads chained modifiers, inline datasets and weak matchers', () => {
    const text = `<?php
test('skipped', function () { expect(1)->toBe(1); })->skip();
test('skipped on windows', function () { expect(f())->toBe(1); })->skipOnWindows();
test('conditional', function () { expect(f())->toBe(1); })->skip(fn () => PHP_OS_FAMILY === 'Darwin', 'mac');
it('later')->todo();
it('focused', function () { expect(f())->not->toBeNull(); })->only();
it('rows', function ($a) { expect($a)->toBeTruthy(); })->with([[1], [2], [3]]);
it('has a user')->expect(fn () => User::first())->toBeInstanceOf(User::class);
`;
    const m = analyzePhpTestFile('tests/ModsTest.php', text);
    expect(m.ok).toBe(true);
    expect(m.tests.map((t) => [t.key, t.modifiers, t.assertions.map((a) => `${a.negated ? 'not.' : ''}${a.matcher}:${a.strength}${a.tautology ? ':always' : ''}`)])).toEqual([
      ['skipped', ['skip'], ['toBe:2:always']],
      ['skipped on windows', ['skipIf'], ['toBe:2']],
      ['conditional', ['skipIf'], ['toBe:2']],
      ['later', ['todo'], []],
      ['focused', ['only'], ['not.toBeNull:0']],
      ['rows', [], ['toBeTruthy:0', 'case:2', 'case:2', 'case:2']],
      ['has a user', [], ['toBeInstanceOf:1']],
    ]);
  });
});

describe('php tests: tricky but valid syntax', () => {
  const ok = (text: string) => analyzePhpTestFile('tests/TrickyTest.php', text).ok;

  it('reads strings with interpolation, heredocs, nowdocs and backticks holding braces', () => {
    const text = `<?php
class TrickyTest extends TestCase
{
    public function testStrings(): void
    {
        $name = "World";
        $a = "Hello {$name}, {$this->label(['a' => "}"])} and \${name} \\{ $name[0]";
        $b = 'single { with \\' quote';
        $c = <<<EOT
            A heredoc with { braces } and {$name}
            EOT;
        $d = <<<'TXT'
        nowdoc } {
        TXT;
        $e = [<<<"JSON"
          {"open": [
          JSON, 2];
        $f = \`ls {$name} }\`;
        $g = match ($name) { 'a' => 1, default => 2 };
        $h = $this->{$name}();
        $this->assertSame('x', $a);
    }
}
`;
    expect(ok(text)).toBe(true);
    expect(analyzePhpTestFile('tests/TrickyTest.php', text).tests[0]!.assertions).toHaveLength(1);
  });

  it('blanks HTML outside the PHP tags and tells attributes from # comments', () => {
    expect(ok(`<html><body>{ <?php if ($user): ?><p>{$user}</p><?php endif; ?> }</body></html>\n<?= $title ?>\n<?php // a comment the tag ends ?> } { <?php\n#[Attr(['}'])] # a comment {\nfunction f() { return 1; }\n?>\ntrailing { html\n`)).toBe(true);
    // A Blade template under tests/ holds no PHP tags at all.
    const blade = analyzePhpTestFile('tests/views/home.blade.php', '@if($user) {{ $user->name }} @endif\n@php $x = "{"; @endphp\n');
    expect([blade.ok, blade.tests.length]).toEqual([true, 0]);
    expect(ok('<?php\nfunction f() { return 1; }\n__halt_compiler();\n}}} {{ raw data\n')).toBe(true);
  });

  it('calls a file with an unclosed block unreadable', () => {
    expect(ok('<?php\nclass XTest extends TestCase {\n  public function testX() {\n')).toBe(false);
  });
});

describe('php tests: rules', () => {
  it('passes adding a test, adding an assertion, renaming, reformatting and comment changes', async () => {
    expect(rules(await check(edit('    public function testDivide', '    public function testSub(): void\n    {\n        $this->assertSame(1, $this->calc->sub(3, 2));\n    }\n\n    public function testDivide')))).toEqual([]);
    expect(rules(await check(edit('        $this->assertSame(3, $this->calc->add(1, 2));\n', '        $this->assertSame(3, $this->calc->add(1, 2));\n        $this->assertSame(0, $this->calc->add(0, 0));\n')))).toEqual([]);
    expect(rules(await check(edit('public function testAdd()', 'public function testAddsTwoNumbers()')))).toEqual([]);
    expect(rules(await check(edit('$this->assertSame(3, $this->calc->add(1, 2));', '$this->assertSame(\n            3,\n            $this->calc->add(1, 2),\n        );')))).toEqual([]);
    expect(rules(await check(edit('# a hash comment with a brace {', '// a different comment }')))).toEqual([]);
    expect(rules(await checkPest(`${PEST}\nit('removes an item', function () {\n    expect($this->cart->count())->toBe(0);\n});\n`))).toEqual([]);
  });

  it('flags a removed test, a removed assertion and a dropped provider row', async () => {
    expect(rules(await check(edit('    public function testAdd(): void\n    {\n        $this->assertSame(3, $this->calc->add(1, 2));\n    }\n\n', '')))).toEqual(['tests/removed-test']);
    expect(rules(await check(edit('        $this->assertIsInt($result); # a hash comment with a brace {\n', '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit("            'negative' => [-1, -2, -3],\n", '')))).toEqual(['tests/removed-assertion']);
    expect(rules(await check(edit("'ones' => [1, 1, 2]", "'ones' => [1, 1, 3]")))).toEqual(['tests/changed-expectation']);
  });

  it('flags loosened assertions and a changed expected value', async () => {
    const [f] = only(await check(edit('$this->assertSame(3, $this->calc->add(1, 2));', '$this->assertNotNull($this->calc->add(1, 2));')), 'tests/loosened-assertion');
    expect(f?.levels).toEqual({ scale: ['weak', 'loose', 'exact'], before: 2, after: 0 });
    expect(rules(await check(edit("        $this->expectExceptionMessage('Division by zero');\n", '')))).toEqual(['tests/loosened-assertion']);
    expect(rules(await check(edit('$this->assertSame(3, $this->calc->add(1, 2));', '$this->assertSame(4, $this->calc->add(1, 2));')))).toEqual(['tests/changed-expectation']);
    // Swapped sides of an equality are the same check.
    expect(rules(await check(edit('$this->assertSame($sum, $this->calc->add($a, $b));', '$this->assertSame($this->calc->add($a, $b), $sum);')))).toEqual([]);
  });

  it('flags skipped, incomplete and conditional tests', async () => {
    const skipped = await check(edit("        $this->assertSame(3, $this->calc->add(1, 2));\n", "        $this->markTestSkipped('flaky');\n        $this->assertSame(3, $this->calc->add(1, 2));\n"));
    expect(skipped.findings.map((f) => f.message)).toEqual(['Test "CalculatorTest › testAdd" is now skipped.']);
    const todo = await check(edit("        $this->assertSame(3, $this->calc->add(1, 2));\n", "        $this->markTestIncomplete();\n        $this->assertSame(3, $this->calc->add(1, 2));\n"));
    expect(todo.findings.map((f) => f.message)).toEqual(['Test "CalculatorTest › testAdd" is now turned into a todo.']);
    const cond = await check(edit("        $this->assertSame(3, $this->calc->add(1, 2));\n", "        if (PHP_OS_FAMILY === 'Windows') {\n            $this->markTestSkipped();\n        }\n        $this->assertSame(3, $this->calc->add(1, 2));\n"));
    expect(cond.findings.map((f) => f.message)).toEqual(['Test "CalculatorTest › testAdd" is now made conditional.']);
    expect(rules(await check(edit('    public function testAdd', "    #[RequiresPhp('>= 9.0')]\n    public function testAdd")))).toEqual(['tests/skipped-test']);
  });

  it('flags swallowed failures, error suppression and always-true assertions', async () => {
    const wrapped = edit("        $this->assertSame(3, $this->calc->add(1, 2));\n", "        try {\n            $this->assertSame(3, $this->calc->add(1, 2));\n        } catch (\\Throwable $e) {\n        }\n");
    expect(rules(await check(wrapped))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit('$result = $this->calc->divide(6, 3);', '$result = @$this->calc->divide(6, 3);')))).toEqual(['tests/swallowed-failure']);
    expect(rules(await check(edit("        $this->assertSame(3, $this->calc->add(1, 2));\n", "        $this->assertSame(3, $this->calc->add(1, 2));\n        $this->assertTrue(true);\n")))).toEqual(['tests/tautological-assertion']);
  });

  it('flags Pest skips, focus, loosened matchers and dropped dataset rows', async () => {
    expect(rules(await checkPest(edit("    expect($this->cart->count())->toBe(0);\n});", "    expect($this->cart->count())->toBe(0);\n})->skip();", PEST)))).toEqual(['tests/skipped-test']);
    expect(rules(await checkPest(edit("    expect($this->cart->count())->toBe(0);\n});", "    expect($this->cart->count())->toBe(0);\n})->only();", PEST)))).toEqual(['tests/focused-test']);
    expect(rules(await checkPest(edit('->toBe(1)', '->toBeTruthy()', PEST)))).toEqual(['tests/loosened-assertion']);
    expect(rules(await checkPest(edit("    'large' => [100, 100],\n", '', PEST)))).toEqual(['tests/removed-assertion']);
    expect(rules(await checkPest(edit(", 'Unknown code')", ')', PEST)))).toEqual(['tests/loosened-assertion']);
    const suite = await checkPest(edit("'Unknown code');\n});\n", "'Unknown code');\n})->skip();\n", PEST));
    expect(suite.findings.map((f) => f.message)).toEqual(['Suite "discounts" is now skipped, which turns off 2 tests.']);
  });

  it('tells a dropped test file from one deleted with its code', async () => {
    expect(rules(await start().write({ [FILE]: null }).check())).toEqual(['tests/deleted-test-file']);
    const both = await start().write({ [FILE]: null, [SUBJECT]: null }).check();
    expect(both.findings.map((f) => [f.rule, f.severity])).toEqual([['tests/deleted-test-file', 'info']]);
    // A helper under tests/ with no tests in it can go.
    const r = repo({ 'tests/TestCase.php': '<?php\nabstract class TestCase extends BaseTestCase {}\n' });
    expect(rules(await r.write({ 'tests/TestCase.php': null }).check())).toEqual([]);
  });
});

describe('php suppressions', () => {
  const SRC = '<?php\n\nnamespace App;\n\nfinal class Calculator\n{\n    public function add(int $a, int $b): int\n    {\n        return $a + $b;\n    }\n}\n';
  it('flags PHPStan, Psalm, PHPCS and coverage suppressions', async () => {
    const after = SRC.replace(
      '        return $a + $b;\n',
      '        // @phpstan-ignore-next-line\n        /** @psalm-suppress MixedOperand */\n        return $a + $b; // phpcs:ignore Generic.Foo\n    }\n\n    /** @codeCoverageIgnore */\n    public function unused(): void\n    {\n',
    );
    const report = await repo({ [SUBJECT]: SRC }).write({ [SUBJECT]: after }).check();
    expect(report.findings.map((f) => [f.rule, f.message])).toEqual([
      ['suppress/type-check', 'Added @phpstan-ignore in src/Calculator.php.'],
      ['suppress/type-check', 'Added @psalm-suppress in src/Calculator.php.'],
      ['suppress/lint', 'Added phpcs:ignore in src/Calculator.php.'],
      ['suppress/coverage', 'Added @codeCoverageIgnore in src/Calculator.php.'],
    ]);
    const file = await repo({ [SUBJECT]: SRC }).write({ [SUBJECT]: SRC.replace('namespace App;', '// phpcs:ignoreFile\nnamespace App;') }).check();
    expect(file.findings.map((f) => [f.rule, f.severity])).toEqual([['suppress/lint', 'error']]);
  });

  it('flags a file that drops strict types', async () => {
    const strict = SRC.replace('<?php\n', '<?php\n\ndeclare(strict_types=1);\n');
    const report = await repo({ [SUBJECT]: strict }).write({ [SUBJECT]: SRC }).check();
    expect(report.findings.map((f) => f.rule)).toEqual(['config/typecheck-loosened']);
    // Commenting it out drops it too; adding it is fine.
    expect(rules(await repo({ [SUBJECT]: strict }).write({ [SUBJECT]: strict.replace('declare(', '// declare(') }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ [SUBJECT]: SRC }).write({ [SUBJECT]: strict }).check())).toEqual([]);
  });
});

describe('php tool configs', () => {
  const NEON = `includes:
\t- vendor/phpstan/phpstan-strict-rules/rules.neon
\t- phpstan-baseline.neon

parameters:
\tlevel: 8
\tpaths:
\t\t- src
\t\t- tests
\tignoreErrors:
\t\t- '#Call to an undefined method App\\\\Foo::bar\\(\\)#'
\texcludePaths:
\t\t- tests/Fixtures/*
`;
  const cfg = 'phpstan.neon';

  it('flags a lower PHPStan level, new ignored errors, new exclusions and quieter settings', async () => {
    const lowered = await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace('level: 8', 'level: 5') }).check();
    expect(lowered.findings.map((f) => f.message)).toEqual(['Lowered the PHPStan level from 8 to 5 in phpstan.neon.']);
    const ignored = await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace('\texcludePaths:', "\t\t-\n\t\t\tmessage: '#Undefined variable#'\n\t\t\tpath: src/Legacy.php\n\texcludePaths:") }).check();
    expect(ignored.findings.map((f) => f.message)).toEqual(['Added 1 ignoreErrors entry to phpstan.neon, so PHPStan no longer reports that error.']);
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: `${NEON}\t\t- src/Legacy\n` }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: `${NEON}\treportUnmatchedIgnoredErrors: false\n` }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace('\t- vendor/phpstan/phpstan-strict-rules/rules.neon\n', '') }).check())).toEqual(['config/lint-weakened']);
  });

  it('passes a higher level, a fixed error and a reformatted config', async () => {
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace('level: 8', 'level: max') }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace(/\tignoreErrors:\n\t\t- .*\n/, '') }).check())).toEqual([]);
    expect(rules(await repo({ [cfg]: NEON }).write({ [cfg]: NEON.replace(/\t/g, '    ').replace('level: 8', 'level: 8 # strict') }).check())).toEqual([]);
  });

  it('flags a baseline that grew, and a new one', async () => {
    const bl = (n: number) => `parameters:\n\tignoreErrors:\n\t\t-\n\t\t\tmessage: "#^Access to an undefined property#"\n\t\t\tcount: ${n}\n\t\t\tpath: src/Foo.php\n`;
    const grew = await repo({ 'phpstan-baseline.neon': bl(1) }).write({ 'phpstan-baseline.neon': bl(3) }).check();
    expect(grew.findings.map((f) => f.message)).toEqual(['The PHPStan baseline phpstan-baseline.neon now ignores 2 more errors (1 → 3).']);
    expect(rules(await repo({ 'phpstan-baseline.neon': bl(3) }).write({ 'phpstan-baseline.neon': bl(1) }).check())).toEqual([]);
    const added = await repo({ 'README.md': 'x\n' }).write({ 'phpstan-baseline.neon': bl(2) }).check();
    expect(added.findings.map((f) => [f.rule, f.severity])).toEqual([['config/typecheck-loosened', 'warning']]);
  });

  const PSALM = `<?xml version="1.0"?>
<psalm errorLevel="2" xmlns="https://getpsalm.org/schema/config">
    <projectFiles>
        <directory name="src" />
        <ignoreFiles>
            <directory name="vendor" />
        </ignoreFiles>
    </projectFiles>
    <issueHandlers>
        <PropertyNotSetInConstructor errorLevel="info" />
    </issueHandlers>
</psalm>
`;

  it('flags a higher Psalm errorLevel, new suppressions, ignored files and a grown baseline', async () => {
    const raised = await repo({ 'psalm.xml': PSALM }).write({ 'psalm.xml': PSALM.replace('errorLevel="2"', 'errorLevel="5"') }).check();
    expect(raised.findings.map((f) => f.message)).toEqual(["Raised Psalm's errorLevel from 2 to 5 in psalm.xml; higher levels report fewer issues."]);
    const handler = PSALM.replace('    </issueHandlers>', '        <MixedAssignment>\n            <errorLevel type="suppress">\n                <directory name="src/Legacy" />\n            </errorLevel>\n        </MixedAssignment>\n    </issueHandlers>');
    expect(rules(await repo({ 'psalm.xml': PSALM }).write({ 'psalm.xml': handler }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ 'psalm.xml': PSALM }).write({ 'psalm.xml': PSALM.replace('<directory name="vendor" />', '<directory name="vendor" />\n            <file name="src/Legacy.php" />') }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ 'psalm.xml': PSALM }).write({ 'psalm.xml': PSALM.replace('errorLevel="2"', 'errorLevel="1"') }).check())).toEqual([]);
    const base = (codes: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<files psalm-version="5.0">\n  <file src="src/Foo.php">\n    <MixedAssignment>\n${codes}    </MixedAssignment>\n  </file>\n</files>\n`;
    const one = base('      <code>$a</code>\n');
    const two = base('      <code>$a</code>\n      <code>$b</code>\n');
    expect(rules(await repo({ 'psalm-baseline.xml': one }).write({ 'psalm-baseline.xml': two }).check())).toEqual(['config/typecheck-loosened']);
    expect(rules(await repo({ 'psalm.xml': PSALM }).write({ 'psalm.xml': '<psalm>\n<projectFiles>\n' }).check())).toEqual(['config/unreadable']);
  });

  const PHPUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<phpunit bootstrap="vendor/autoload.php" failOnRisky="true" failOnWarning="true">
    <testsuites>
        <testsuite name="Unit">
            <directory>tests/Unit</directory>
        </testsuite>
        <testsuite name="Feature">
            <directory>tests/Feature</directory>
        </testsuite>
    </testsuites>
    <source>
        <include>
            <directory>src</directory>
        </include>
    </source>
</phpunit>
`;

  it('flags excluded and dropped test folders, groups, coverage and strictness in phpunit.xml', async () => {
    const r = (after: string) => repo({ 'phpunit.xml.dist': PHPUNIT }).write({ 'phpunit.xml.dist': after }).check();
    const excluded = await r(PHPUNIT.replace('<directory>tests/Unit</directory>', '<directory>tests/Unit</directory>\n            <exclude>tests/Unit/Slow</exclude>'));
    expect(excluded.findings.map((f) => f.message)).toEqual(['Tests in "tests/Unit/Slow" are no longer run (excluded from a test suite in phpunit.xml.dist).']);
    expect(rules(await r(PHPUNIT.replace(/\s*<testsuite name="Feature">[\s\S]*?<\/testsuite>/, '')))).toEqual(['config/test-config-weakened']);
    expect(rules(await r(PHPUNIT.replace('    <source>', '    <groups>\n        <exclude>\n            <group>slow</group>\n        </exclude>\n    </groups>\n    <source>')))).toEqual(['config/test-config-weakened']);
    expect(rules(await r(PHPUNIT.replace('        </include>\n', '        </include>\n        <exclude>\n            <directory>src/Legacy</directory>\n        </exclude>\n')))).toEqual(['config/test-config-weakened']);
    const strict = await r(PHPUNIT.replace(' failOnRisky="true"', ''));
    expect(strict.findings.map((f) => [f.rule, f.severity, f.message])).toEqual([['config/test-config-weakened', 'warning', 'Turned off failOnRisky in phpunit.xml.dist, so risky results no longer fail the run.']]);
    expect(rules(await r(PHPUNIT.replace('<directory>tests/Unit</directory>', '<directory>tests/Unit</directory>\n            <directory>tests/Integration</directory>')))).toEqual([]);
  });

  it('compares a new phpunit.xml with the phpunit.xml.dist it hides', async () => {
    const report = await repo({ 'phpunit.xml.dist': PHPUNIT }).write({ 'phpunit.xml': PHPUNIT.replace(/\s*<testsuite name="Feature">[\s\S]*?<\/testsuite>/, '') }).check();
    expect(rules(report)).toEqual(['config/test-config-weakened']);
  });

  it("compares a new phpunit.xml with the one it hides in a folder whose name isn't UTF-8", async () => {
    const r = repo({ 'a.php': '<?php\n' });
    const { blob, tree } = objects(r.root);
    const dist = blob(PHPUNIT);
    const folder = Buffer.from([0x70, 0x6b, 0x67, 0xff]); // pkg<FF>
    const base = tree([['040000', tree([['100644', dist, 'phpunit.xml.dist']]), folder]]);
    const head = tree([['040000', tree([['100644', dist, 'phpunit.xml.dist'], ['100644', blob(PHPUNIT.replace(/\s*<testsuite name="Feature">[\s\S]*?<\/testsuite>/, '')), 'phpunit.xml']]), folder]]);
    const { report } = await runChecks(buildChangeSet({ root: r.root, baseTree: base, headTree: head, baseLabel: 'a', headLabel: 'b' }));
    expect(rules(report)).toEqual(['config/test-config-weakened']);
  });

  it('flags excluded sniffs and patterns in phpcs.xml', async () => {
    const PHPCS = '<?xml version="1.0"?>\n<ruleset name="app">\n    <file>src</file>\n    <rule ref="PSR12"/>\n</ruleset>\n';
    const excluded = PHPCS.replace('<rule ref="PSR12"/>', '<rule ref="PSR12">\n        <exclude name="PSR12.Files.FileHeader"/>\n    </rule>\n    <exclude-pattern>src/Legacy/*</exclude-pattern>');
    const report = await repo({ 'phpcs.xml.dist': PHPCS }).write({ 'phpcs.xml.dist': excluded }).check();
    expect(report.findings.map((f) => f.message)).toEqual(['Excluded the sniff "PSR12.Files.FileHeader" in phpcs.xml.dist.', 'PHP_CodeSniffer now skips files matching "src/Legacy/*".']);
    expect(rules(await repo({ 'phpcs.xml.dist': PHPCS }).write({ 'phpcs.xml.dist': PHPCS.replace('<rule ref="PSR12"/>', '<rule ref="PSR1"/>') }).check())).toEqual(['config/lint-weakened']);
  });

  it('flags composer scripts that were removed or neutered', async () => {
    const composer = (scripts: object) => `${JSON.stringify({ name: 'acme/app', scripts }, null, 4)}\n`;
    const before = composer({ test: '@php vendor/bin/phpunit', analyse: 'phpstan analyse --memory-limit=1G', check: ['@analyse', '@test'] });
    const r = (after: object) => repo({ 'composer.json': before }).write({ 'composer.json': composer(after) }).check();
    expect((await r({ test: 'phpunit || true', analyse: 'phpstan analyse --memory-limit=1G', check: ['@analyse', '@test'] })).findings.map((f) => f.message)).toEqual(['Weakened the "test" script: added || true.']);
    expect((await r({ test: '@php vendor/bin/phpunit', check: ['@analyse', '@test'] })).findings.map((f) => f.message)).toEqual(['Removed the "analyse" script (was: phpstan analyse --memory-limit=1G).']);
    expect((await r({ test: '@php vendor/bin/phpunit', analyse: 'phpstan analyse --memory-limit=1G', check: ['@test'] })).findings.map((f) => f.message)).toEqual(['Weakened the "check" script: dropped `@analyse (phpstan)`.']);
    expect(rules(await r({ test: '@php vendor/bin/phpunit --colors=always', analyse: 'phpstan analyse --memory-limit=2G', check: ['@analyse', '@test'], fix: 'php-cs-fixer fix' }))).toEqual([]);
  });
});
