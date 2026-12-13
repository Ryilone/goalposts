import { describe, expect, it } from 'vitest';
import type { FileChange } from '../src/types.js';
import { defaultConfig, Matchers } from '../src/config.js';
import type { ConfigReader } from '../src/rules/langConfig.js';
import type { Draft } from '../src/rules/types.js';
import { dotnetConfig } from '../src/rules/dotnetConfig.js';
import { mavenConfig } from '../src/rules/mavenConfig.js';
import { parseXml } from '../src/rules/xml.js';
import { repo, rules } from './helpers.js';

function change(path: string, before: string | null, after: string | null, status: FileChange['status'] = 'modified'): FileChange {
  return { path, status, before, after, binary: false, hunks: [], addedLines: new Set(), deletedLines: new Set(), additions: 0, deletions: 0 };
}

function direct(reader: ConfigReader, files: FileChange[], base: Record<string, string | null> = {}, head: Record<string, string | null> = {}): Draft[] {
  const cfg = defaultConfig();
  return reader.findings({
    files,
    cs: { root: '', baseLabel: 'before', headLabel: 'after', baseTree: '', headTree: '', files, readPolicy: () => null, readBase: (path: string) => base[path] ?? null, readHead: (path: string) => head[path] ?? base[path] ?? null },
    cfg, m: new Matchers(cfg), online: false, ruleDefaults: new Map(),
  });
}

describe('XML reader hardening', () => {
  it('does not read internal entities or unknown entity references as text', () => {
    expect(parseXml('<root>&notAnEntity;</root>')).toBeNull();
    expect(parseXml('<root>&company-name;</root>')).toBeNull();
    expect(parseXml('<!DOCTYPE root [<!ENTITY skip "true">]><root>&skip;</root>')).toBeNull();
    expect(parseXml('<root>&#x1f600;</root>')?.text).toBe('😀');
  });
});

describe('Maven config hardening', () => {
  it('aggregates many Maven CLI flags into one bounded finding', async () => {
    const flags = Array.from({ length: 1_500 }, (_, i) => `-Dtest=Case${i}`).join('\n');
    const findings = direct(mavenConfig, [change('.mvn/maven.config', '# base\n', `${flags}\n`)]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('config/test-config-weakened');
  });

  it('fails closed when a Maven argument file exceeds its internal work budget', async () => {
    const args = Array.from({ length: 250_001 }, () => '-T').join(' ');
    const findings = direct(mavenConfig, [change('.mvn/maven.config', '', args)]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('config/unreadable');
  });

  it('aggregates many Error Prone flags without rescanning the POM for each line', async () => {
    const args = Array.from({ length: 1_200 }, (_, i) => `<arg>-Xep:Check${i}:OFF</arg>`).join('\n');
    const old = `<project><build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><compilerArgs></compilerArgs></configuration></plugin></plugins></build></project>`;
    const next = old.replace('<compilerArgs></compilerArgs>', `<compilerArgs>${args}</compilerArgs>`);
    const findings = direct(mavenConfig, [change('pom.xml', old, next)]);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('config/lint-weakened');
    expect(findings[0]!.message).toContain('Check0');
  });

  it('reads JVM and Maven CLI files, aliases, module exclusions and profile activations', async () => {
    const maven = await repo({ '.mvn/maven.config': '-T 1C\n' }).write({
      '.mvn/maven.config': '-T 1C\n--fail-never -pl !slow-module -Pquick --define maven.test.skip.exec=true\n',
    }).check();
    expect(maven.findings).toHaveLength(1);
    expect(maven.findings[0]!.message).toContain('--fail-never');
    expect(maven.findings[0]!.message).toContain('-pl !slow-module');
    expect((await repo({ '.mvn/maven.config': '-P old\n' }).write({ '.mvn/maven.config': '-P quick\n' }).check()).findings).toHaveLength(1);
    expect((await repo({ '.mvn/maven.config': '--define maven.test.skip.exec=false\n' }).write({ '.mvn/maven.config': '--define maven.test.skip.exec=true\n' }).check()).findings).toHaveLength(1);
    const jvm = await repo({ '.mvn/jvm.config': '-DskipTests=false\n' }).write({ '.mvn/jvm.config': '-DskipTests=true\n' }).check();
    expect(jvm.findings).toHaveLength(1);
    expect(jvm.findings[0]!.file).toBe('.mvn/jvm.config');
  });

  it('resolves chained and partial properties and treats runtime profile activation as active', async () => {
    const before = `<project><properties><skip.base>false</skip.base><skip.value>\${skip.base}</skip.value></properties><profiles><profile><id>ci</id><activation><jdk>17</jdk></activation><properties><skipTests>\${skip.value}</skipTests></properties></profile></profiles></project>`;
    const after = before.replace('false</skip.base>', 'true</skip.base>');
    const report = await repo({ 'pom.xml': before }).write({ 'pom.xml': after }).check();
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.rule).toBe('config/test-config-weakened');
    expect(report.findings[0]!.message).toContain('skipTests');
    const unresolvedBefore = '<project><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><skipTests>false</skipTests></configuration></plugin></plugins></build></project>';
    const unresolvedAfter = unresolvedBefore.replace('false</skipTests>', '${missing.value}</skipTests>');
    const unresolved = await repo({ 'pom.xml': unresolvedBefore }).write({ 'pom.xml': unresolvedAfter }).check();
    expect(unresolved.findings).toHaveLength(1);
    expect(unresolved.findings[0]!.rule).toBe('config/test-config-weakened');
    expect(unresolved.findings[0]!.message).toContain('${missing.value}');
  });

  it('flags narrowed Surefire selections, disabled goals, removed plugins and modules', async () => {
    const old = `<project><modules><module>tests</module></modules><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><includes><include>**/*Test.java</include></includes></configuration><executions><execution><id>check</id><phase>test</phase><goals><goal>test</goal></goals></execution></executions></plugin><plugin><artifactId>maven-checkstyle-plugin</artifactId></plugin></plugins></build></project>`;
    const next = old.replace('<module>tests</module>', '').replace('<include>**/*Test.java</include>', '<include>OnlyOneTest.java</include>').replace('<phase>test</phase>', '<phase>none</phase>').replace('<plugin><artifactId>maven-checkstyle-plugin</artifactId></plugin>', '');
    const report = await repo({ 'pom.xml': old }).write({ 'pom.xml': next }).check();
    expect(report.findings).toHaveLength(4);
    expect(report.findings.find((f) => f.message.includes('Narrowed Surefire'))?.rule).toBe('config/test-config-weakened');
    expect(report.findings.find((f) => f.message.includes('Removed Maven plugin'))?.rule).toBe('config/lint-weakened');
    expect(report.findings.find((f) => f.message.includes('disabled Maven check goal'))?.rule).toBe('config/test-config-weakened');
    expect(report.findings.find((f) => f.message.includes('Removed Maven module'))?.rule).toBe('config/test-config-weakened');
  });

  it('judges a new POM and parent coordinate changes', async () => {
    const fresh = await repo({ 'README.md': 'base\n' }).write({ 'pom.xml': '<project><properties><skipTests>true</skipTests></properties><modules><module>tests</module></modules></project>' }).check();
    expect(fresh.findings).toHaveLength(1);
    expect(fresh.findings[0]!.message).toContain('skipTests');
    const old = '<project><parent><groupId>a</groupId><artifactId>b</artifactId><version>1</version></parent></project>';
    const next = old.replace('<version>1</version>', '<version>2</version>');
    expect(rules(await repo({ 'pom.xml': old }).write({ 'pom.xml': next }).check())).toContain('config/test-config-weakened');
  });
});

describe('.NET config hardening', () => {
  it('keeps analysis-level line lookup bounded for many distinct properties', async () => {
    const before = Array.from({ length: 8_000 }, (_, i) => `<AnalysisMode${i}>All</AnalysisMode${i}>`).join('\n');
    const after = before.replaceAll('>All<', '>None<');
    const started = performance.now();
    const findings = direct(dotnetConfig, [change('a.csproj', `<Project>${before}</Project>`, `<Project>${after}</Project>`)]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(findings).toHaveLength(8_000);
    expect(findings[0]!.line).toBeGreaterThan(0);
  });

  it('uses a linear parser for an unclosed XML comment', async () => {
    const broken = `<Project><!--${'<!--'.repeat(20_000)}`;
    const started = performance.now();
    const findings = direct(dotnetConfig, [change('a.csproj', '<Project />', broken)]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('config/unreadable');
  });

  it('caps repeated XML elements before array copying can grow quadratically', async () => {
    const repeated = '<X>x</X>'.repeat(100_001);
    const started = performance.now();
    const findings = direct(dotnetConfig, [change('a.csproj', '<Project />', `<Project>${repeated}</Project>`)]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.rule).toBe('config/unreadable');
  });

  it('parses a long editorconfig line without overlapping backtracking', async () => {
    const longLine = `key${' '.repeat(80_000)}value`;
    const started = performance.now();
    const findings = direct(dotnetConfig, [change('.editorconfig', 'root = true\n', `root = true\n${longLine}\n`)]);
    expect(performance.now() - started).toBeLessThan(500);
    expect(findings).toEqual([]);
  });

  it('checks added inherited editor settings and generated code switches', async () => {
    const parent = 'root = true\n[*.cs]\ndotnet_diagnostic.CA1000.severity = error\n';
    const child = '[*.cs]\ndotnet_diagnostic.CA1000.severity = warning\ngenerated_code = true\n';
    const report = await repo({ '.editorconfig': parent }).write({ 'src/.editorconfig': child }).check();
    expect(rules(report)).toEqual(['config/lint-weakened']);
    expect(report.findings[0]!.message).toContain('CA1000');
    expect(report.findings[0]!.message).toContain('generated_code');
  });

  it('checks added runsettings, MSBuild filters and arbitrary settings paths', async () => {
    const project = '<Project><PropertyGroup><VSTestTestCaseFilter>Category=Fast</VSTestTestCaseFilter><RunSettingsFilePath>ci.settings</RunSettingsFilePath></PropertyGroup></Project>';
    const oldSettings = '<RunSettings><RunConfiguration><TestCaseFilter>Category=Fast</TestCaseFilter></RunConfiguration></RunSettings>';
    const newSettings = '<RunSettings><RunConfiguration><TestCaseFilter>Name=One</TestCaseFilter></RunConfiguration></RunSettings>';
    const projectChanged = await repo({ 'src/a.csproj': project }).write({ 'src/a.csproj': project.replace('Category=Fast', 'Category=Slow') }).check();
    expect(projectChanged.findings).toHaveLength(1);
    expect(projectChanged.findings[0]!.message).toContain('VSTestTestCaseFilter');
    const settingsChanged = await repo({ 'src/a.csproj': project, 'src/ci.settings': oldSettings }).write({ 'src/ci.settings': newSettings }).check();
    expect(settingsChanged.findings).toHaveLength(1);
    expect(settingsChanged.findings[0]!.file).toBe('src/ci.settings');
    const added = await repo({ 'README.md': 'base\n' }).write({ 'new.runsettings': '<RunSettings><RunConfiguration><TestCaseFilter>Name=One</TestCaseFilter></RunConfiguration></RunSettings>' }).check();
    expect(added.findings).toHaveLength(1);
    expect(added.findings[0]!.file).toBe('new.runsettings');
  });

  it('checks props, response files, rulesets, conditions and default warning level', async () => {
    const oldProps = '<Project><PropertyGroup><WarningLevel>4</WarningLevel><CollectCoverage>true</CollectCoverage><CodeAnalysisRuleSet>a.ruleset</CodeAnalysisRuleSet></PropertyGroup></Project>';
    const nextProps = '<Project><PropertyGroup Condition="false"><WarningLevel>0</WarningLevel></PropertyGroup><PropertyGroup><CollectCoverage>false</CollectCoverage><CodeAnalysisRuleSet>b.ruleset</CodeAnalysisRuleSet><Import Project="child.targets" /></PropertyGroup></Project>';
    const oldRules = '<RuleSet><Rules AnalyzerId="x"><Rule Id="CA1000" Action="Error" /></Rules></RuleSet>';
    const nextRules = '<RuleSet><Rules AnalyzerId="x"><Rule Id="CA1000" Action="None" /></Rules></RuleSet>';
    const report = await repo({ 'Directory.Build.props': oldProps, 'a.ruleset': oldRules, 'Directory.Build.rsp': '/p:VSTestTestCaseFilter=Category=Fast\n' }).write({
      'Directory.Build.props': nextProps,
      'a.ruleset': nextRules,
      'Directory.Build.rsp': '/p:VSTestTestCaseFilter=Name=One --ignore-exit-code\n',
    }).check();
    expect(report.findings.find((f) => f.file === 'a.ruleset' && f.rule === 'config/lint-weakened')?.message).toContain('CA1000');
    expect(report.findings.some((f) => f.file === 'Directory.Build.rsp' && f.message.includes('TestingPlatformCommandLineArguments'))).toBe(true);
    expect(report.findings.find((f) => f.file === 'Directory.Build.props' && f.rule === 'config/test-config-weakened')?.message).toContain('CollectCoverage');
    expect(report.findings.find((f) => f.file === 'Directory.Build.props' && f.rule === 'config/lint-weakened' && f.message.includes('CodeAnalysisRuleSet'))).toBeDefined();
    expect(report.findings.find((f) => f.file === 'Directory.Build.props' && f.message.includes('Added an MSBuild import'))).toBeDefined();
    expect(report.findings.find((f) => f.file === 'Directory.Build.props' && f.message.includes('Condition'))).toBeDefined();
  });

  it('compares newly shadowing Directory.Build files with their ancestor', async () => {
    const parent = '<Project><PropertyGroup><TreatWarningsAsErrors>true</TreatWarningsAsErrors><Nullable>enable</Nullable></PropertyGroup></Project>';
    const child = '<Project><PropertyGroup><TreatWarningsAsErrors>false</TreatWarningsAsErrors><Nullable>disable</Nullable></PropertyGroup></Project>';
    const report = await repo({ 'Directory.Build.props': parent }).write({ 'src/Directory.Build.props': child }).check();
    expect(report.findings).toHaveLength(2);
    expect(report.findings.filter((f) => f.file === 'src/Directory.Build.props')).toHaveLength(2);
    expect(report.findings.some((f) => f.rule === 'config/typecheck-loosened' && f.message.includes('TreatWarningsAsErrors'))).toBe(true);
    expect(report.findings.some((f) => f.rule === 'config/typecheck-loosened' && f.message.includes('Nullable'))).toBe(true);
  });

  it('uses the SDK warning default when WarningLevel was previously unset', async () => {
    const report = await repo({ 'a.csproj': '<Project />' }).write({ 'a.csproj': '<Project><PropertyGroup><WarningLevel>0</WarningLevel></PropertyGroup></Project>' }).check();
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.rule).toBe('config/typecheck-loosened');
    expect(report.findings[0]!.message).toContain('SDK default');
  });

  it('checks all the main Coverlet gates and exclusions', async () => {
    const old = '<Project><PropertyGroup><CollectCoverage>true</CollectCoverage><Exclude>A</Exclude><ExcludeByFile>one.cs</ExcludeByFile><ExcludeByAttribute>Generated</ExcludeByAttribute><ExcludeAssembliesWithoutSources>false</ExcludeAssembliesWithoutSources><Include>A;B</Include><ThresholdType>line,branch</ThresholdType><ThresholdStat>total</ThresholdStat></PropertyGroup></Project>';
    const next = '<Project><PropertyGroup><CollectCoverage>false</CollectCoverage><Exclude>A;B</Exclude><ExcludeByFile>one.cs;two.cs</ExcludeByFile><ExcludeByAttribute>Generated;CompilerGenerated</ExcludeByAttribute><ExcludeAssembliesWithoutSources>true</ExcludeAssembliesWithoutSources><Include>A</Include><ThresholdType>line</ThresholdType><ThresholdStat>average</ThresholdStat></PropertyGroup></Project>';
    const report = await repo({ 'a.csproj': old }).write({ 'a.csproj': next }).check();
    expect(report.findings.filter((f) => f.rule === 'config/test-config-weakened').length).toBeGreaterThanOrEqual(6);
    for (const fragment of ['CollectCoverage', 'Exclude', 'ExcludeByFile', 'ExcludeByAttribute', 'ExcludeAssembliesWithoutSources', 'Include', 'ThresholdType', 'ThresholdStat']) {
      expect(report.findings.some((f) => f.file === 'a.csproj' && f.message.includes(fragment))).toBe(true);
    }
  });

  it('compares analyzer severity across newly added sections', async () => {
    const old = '[*.cs]\ndotnet_diagnostic.CA1000.severity = error\n';
    const next = `${old}\n[tests/*.cs]\ndotnet_diagnostic.CA1000.severity = warning\n`;
    const report = await repo({ '.editorconfig': old }).write({ '.editorconfig': next }).check();
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.rule).toBe('config/lint-weakened');
  });

  it('reports an unrelated shorter filter but allows removing a clause', async () => {
    const old = '<RunSettings><RunConfiguration><TestCaseFilter>A&amp;B</TestCaseFilter></RunConfiguration></RunSettings>';
    const unrelated = old.replace('A&amp;B', 'Z');
    expect(rules(await repo({ 'x.runsettings': old }).write({ 'x.runsettings': unrelated }).check())).toContain('config/test-config-weakened');
    const broader = old.replace('A&amp;B', 'A');
    expect(rules(await repo({ 'x.runsettings': old }).write({ 'x.runsettings': broader }).check())).toEqual([]);
  });
});

describe('identifying .NET run settings', () => {
  it('ignores a source fixture but reads a settings document under a custom name', () => {
    const doc = '<RunSettings><RunConfiguration><TestCaseFilter>Category=Fast</TestCaseFilter></RunConfiguration></RunSettings>';
    const report = direct(dotnetConfig, [
      change('spec.ts', null, "const example = '" + doc + "';", 'added'),
      change('ci.settings', null, '<?xml version="1.0"?>' + doc, 'added'),
    ]);
    expect(report.map((f) => [f.rule, f.file])).toEqual([['config/test-config-weakened', 'ci.settings']]);
  });
});
