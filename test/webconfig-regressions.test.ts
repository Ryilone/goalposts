import { describe, expect, it } from 'vitest';
import { runChecks } from '../src/engine.js';
import { resolveSelection } from '../src/selection.js';
import { repo, rules } from './helpers.js';

describe('PHP and Ruby configuration readers', () => {
  it('keeps XML attribute namespaces distinct and bounds attribute values', async () => {
    const { parseXml } = await import('../src/rules/phpConfig.js');
    const parsed = parseXml('<ruleset x:name="other" name="real" />');
    expect(parsed?.attrs.name).toBe('real');
    expect(parsed?.attrs['x:name']).toBe('other');
    expect(parseXml(`<ruleset value="${'x'.repeat(64 * 1024 + 1)}" />`)).toBeNull();
  });

  it('reports an incomplete helper comparison and still checks the RuboCop settings', async () => {
    const r = repo({ '.rubocop.yml': 'Style/Foo: { Enabled: true }\n' }).write({
      '.rubocop.yml': 'Style/Foo: { Enabled: false }\n',
      'spec/spec_helper.rb': 'require "simplecov"\n',
    });
    const { cs } = resolveSelection(r.root, {});
    const helper = cs.files.find((f) => f.path === 'spec/spec_helper.rb')!;
    for (let i = 0; i < 256; i++) cs.files.push({ ...helper, path: `app${i}/spec/spec_helper.rb` });
    const { report } = await runChecks(cs);
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([
      ['config/lint-weakened', 'error'],
      ['config/unreadable', 'error'],
    ]);
  });

  it('compares a new PHPStan config with its dist baseline and reads added includes', async () => {
    const base = 'includes:\n  - vendor/phpstan/phpstan-strict-rules/rules.neon\nparameters:\n  level: 8\n';
    const shadow = await repo({ 'phpstan.neon.dist': base }).write({ 'phpstan.neon': base.replace('level: 8', 'level: 5') }).check();
    expect(rules(shadow)).toContain('config/typecheck-loosened');
    const included = await repo({ 'phpstan.neon': base }).write({ 'phpstan.neon': base.replace('  - vendor/phpstan/phpstan-strict-rules/rules.neon', '  - vendor/phpstan/phpstan-strict-rules/rules.neon\n  - extra.neon'), 'extra.neon': 'parameters:\n  ignoreErrors:\n    - "#anything#"\n' }).check();
    expect(rules(included)).toContain('config/typecheck-loosened');
  });

  it('compares the message and path of each baseline entry', async () => {
    const before = 'parameters:\n  ignoreErrors:\n    -\n      message: "#Foo#"\n      path: src/Foo.php\n      count: 1\n';
    const after = before.replace('Foo.php', 'Bar.php');
    const report = await repo({ 'phpstan-baseline.neon': before }).write({ 'phpstan-baseline.neon': after }).check();
    expect(rules(report)).toContain('config/typecheck-loosened');
    const phpBefore = '<?php return ["ignoreErrors" => [["message" => "Foo", "count" => 1]]];\n';
    const phpAfter = phpBefore.replace('Foo', 'Bar');
    const opaque = await repo({ 'phpstan-baseline.php': phpBefore }).write({ 'phpstan-baseline.php': phpAfter }).check();
    expect(rules(opaque)).toContain('config/typecheck-loosened');
  });

  it('checks PHPCS exit settings, severity thresholds and extension narrowing', async () => {
    const before = '<ruleset><file>src</file><rule ref="PSR12" /></ruleset>\n';
    const after = '<ruleset><file>src</file><rule ref="PSR12" /><config name="ignore_errors_on_exit" value="1" /><arg name="error-severity" value="0" /><arg name="extensions" value="php" /><exclude-pattern>src/vendor/*|src/app/*</exclude-pattern></ruleset>\n';
    const report = await repo({ 'phpcs.xml.dist': before }).write({ 'phpcs.xml.dist': after }).check();
    expect(rules(report)).toContain('config/lint-weakened');
    expect(report.findings.some((f) => f.message.includes('src/vendor'))).toBe(true);
  });

  it('checks PHPUnit directory suffixes and default test suite changes', async () => {
    const before = '<phpunit><testsuites><testsuite name="Unit"><directory suffix=".php">tests</directory></testsuite></testsuites></phpunit>\n';
    const after = '<phpunit defaultTestSuite="Unit"><testsuites><testsuite name="Unit"><directory suffix=".phpt">tests</directory></testsuite></testsuites></phpunit>\n';
    const report = await repo({ 'phpunit.xml.dist': before }).write({ 'phpunit.xml.dist': after }).check();
    expect(report.findings.filter((f) => f.rule === 'config/test-config-weakened').length).toBe(2);
  });

  it('uses YAML 1.1 booleans and resolves RuboCop merge keys', async () => {
    const before = 'AllCops: &defaults\n  Enabled: true\nStyle/Foo:\n  <<: *defaults\n  Max: 10\n';
    const after = before.replace('Enabled: true', 'Enabled: off');
    const report = await repo({ '.rubocop.yml': before }).write({ '.rubocop.yml': after }).check();
    expect(rules(report)).toContain('config/lint-weakened');
  });

  it('checks added RuboCop configs, inherited configs, includes and severity', async () => {
    const added = await repo({ 'README.md': 'x\n' }).write({ '.rubocop.yml': 'Style/Foo:\n  Enabled: false\n' }).check();
    expect(rules(added)).toContain('config/lint-weakened');
    const before = 'Style/Foo:\n  Max: 10\n  Include: ["**/*.rb"]\n';
    const after = 'inherit_from: extra.yml\nStyle/Foo:\n  Max: 20\n  Severity: info\n  Include: ["app/**/*.rb"]\n  Exclude: ["app/generated/**/*"]\n';
    const changed = await repo({ '.rubocop.yml': before }).write({ '.rubocop.yml': after }).check();
    expect(changed.findings.filter((f) => f.rule === 'config/lint-weakened').length).toBeGreaterThanOrEqual(3);
    const traversalBefore = 'AllCops:\n  Exclude: ["db/schema.rb"]\n';
    const traversal = await repo({ '.rubocop.yml': traversalBefore }).write({ '.rubocop.yml': 'AllCops:\n  Exclude: ["db/schema.rb", "vendor/../app/**/*"]\n' }).check();
    expect(rules(traversal)).toContain('config/lint-weakened');
    const erb = await repo({ '.rubocop.yml': 'Style/Foo:\n  Max: 10\n' }).write({ '.rubocop.yml': '<% dynamic_setting %>\nStyle/Foo:\n  Max: 100\n' }).check();
    expect(rules(erb)).toContain('config/unreadable');
  });

  it('reports deleted coverage helpers and does not trust an unrelated helper move', async () => {
    const threshold = 'require "simplecov"\nSimpleCov.start do\n  minimum_coverage line: 95\nend\n';
    const moved = await repo({ 'spec/spec_helper.rb': threshold }).write({ 'spec/spec_helper.rb': threshold.replace('  minimum_coverage line: 95\n', ''), 'test/test_helper.rb': threshold }).check();
    expect(rules(moved)).toContain('config/test-config-weakened');
    const deleted = await repo({ '.simplecov': 'SimpleCov.minimum_coverage 95\n' }).write({ '.simplecov': null }).check();
    expect(rules(deleted)).toContain('config/test-config-weakened');
  });

  it('shell-splits .rspec-local, accepts option abbreviations and keeps inline hashes', async () => {
    const report = await repo({ '.rspec-local': '--format progress\n' }).write({ '.rspec-local': '--ta ~slow#keep\n--pat "spec/foo*_spec.rb"\n--def test\n' }).check();
    expect(report.findings.filter((f) => f.rule === 'config/test-config-weakened').length).toBe(3);
    const erb = await repo({ '.rspec': '--format progress\n' }).write({ '.rspec': '<% dynamic_setting %>\n--tag ~slow\n' }).check();
    expect(rules(erb)).toContain('config/unreadable');
  });
});
