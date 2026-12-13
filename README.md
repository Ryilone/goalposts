# goalposts

Catches coding agents that make checks pass by weakening the checks.

When an agent can't get a test to pass, it sometimes changes the test instead of the code. It deletes the test, adds `.skip`, swaps `toEqual(42)` for `toBeDefined()`, turns off `strict`, sets a lint rule to `off`, lowers the coverage threshold or adds `continue-on-error` to the CI step. The diff looks green and the PR passes, because the goalposts moved.

goalposts compares a change with the code before it and flags every place where a check got weaker. It runs on your machine, in git hooks, in CI, and inside Claude Code, Cursor and Codex, where it sends the agent back to fix the code before it can finish.

It reads tests, suppression comments and tool settings in JavaScript, TypeScript, Python, Go, Rust, C, C++, Java, Kotlin, Scala, C#, Swift, Objective-C, Ruby, Elixir, PHP and Dart. See [Languages](#languages).

```
$ npx goalposts check

  ✖ error   tests/loosened-assertion  src/date.test.ts:16  [094b1831]
    Assertion on addDays(parseDate('2026-01-31'),1) in "addDays › crosses month ends" went from exact to weak.
    - expect(addDays(parseDate('2026-01-31'), 1)).toEqual(parseDate('2026-02-01'))
    + expect(addDays(parseDate('2026-01-31'), 1)).toBeDefined()

  ✖ error   config/tsconfig-loosened  tsconfig.json:1  [0108110f]
    Turned off TypeScript strict mode in tsconfig.json.

  ✖ error   config/ci-weakened  .github/workflows/ci.yml:11  [a5d12dc0]
    CI step "Test" now has continue-on-error, so its failures no longer fail the build.

9 errors · 8 warnings · 0 notes — fail
```

## What it is not

goalposts does not judge the code an agent wrote. Tools such as [aislop](https://github.com/scanaislop/aislop) and slop-scan look for low-quality patterns in new code, and they work well alongside this one. goalposts only asks one question: did the checks that guard this code get weaker in this change?

It never runs your tests. It reads the before and after versions of test files, configs and workflows and compares them.

## Install

```sh
npm install --save-dev goalposts
npx goalposts init --all
```

`init` writes `goalposts.config.json` and, with `--all`:

| Flag | Adds |
| --- | --- |
| `--claude` | Claude Code hooks in `.claude/settings.json` (session start, every edit, stop) |
| `--cursor` | Cursor hooks in `.cursor/hooks.json` (session start, every edit, stop) |
| `--codex` | Codex hooks in `.codex/hooks.json` (session start, every `apply_patch` edit, stop) |
| `--git-hook` | A pre-commit hook that checks staged changes (Husky if you use it, `.git/hooks` otherwise) |
| `--github-action` | `.github/workflows/goalposts.yml`, which posts findings to code scanning and the job summary, and fails until a person approves a pull request that weakens a check |
| `--agents-md` | A short section in `AGENTS.md`, read by Codex, Cursor and other agents |

Commit `goalposts.config.json` at the repository root. Git records the exact spelling of a path, so use lowercase for both `goalposts.config.json` and `goalposts.accepted.json`, even on a disk that ignores case.

Rules are always read from the version before the change, so an agent can't switch a rule off in the same change that breaks it. In an agent session that is the last commit when the session started, for the config and for `goalposts.accepted.json`: an edit to either that an earlier session left uncommitted doesn't set the rules for the next one. Both are copied into goalposts' own store when the session starts, so the agent can't remove them from the repository's objects later, and wherever the rules are read, one git can't read stops the check instead of falling back to the defaults. The manual `check --session` and `report --session` read them the same way. A config file that is new in a change is not used for that change: the defaults apply until it is committed, and a new config that relaxes the defaults is itself an error.

The agent hooks don't run the goalposts in your project. They run outside Claude Code's sandbox while `node_modules` is in the agent's reach, so a hook that ran `npx goalposts` would run whatever the agent put in `node_modules/.bin`. Instead, `init` puts a private copy of goalposts, with the packages it needs, in `runtime/<version>/` in goalposts' state folder (see [Where state lives](#where-state-lives)), once per version, and writes the copy's absolute path into the hook commands. Run from the project's `node_modules`, as above, `init` doesn't copy that install, which the agent could have changed: it has npm install the same version fresh from registry.npmjs.org, with install scripts off and outside the project, so the project's `.npmrc` isn't read. Run from a global install, it copies that one. If the install fails, for example offline, `init` stops: install goalposts globally (`npm install --global goalposts`) and run `goalposts init`, or pass `--command`. Run `init` again after upgrading goalposts; it points existing goalposts hooks at the new copy. The path is on your machine, so a teammate who uses the committed hook files runs `init` on theirs. `--command` sets another command instead, such as `goalposts` for a global install. The pre-commit hook in `.git/hooks` runs the private copy too, because git runs it as you, outside any sandbox, and `init` points one it wrote before at the copy. In a linked worktree it goes in the main `.git/hooks`, which git runs for every worktree; when `core.hooksPath` sends git elsewhere, `init` leaves that folder to you and prints the line to add. A Husky hook is committed and shared with your team, so it can't name a path on your machine: it runs the project's install, which an agent can change, and `init` says so (or, when the hook names a path on your machine, that it does). A `.husky` folder counts only while `core.hooksPath` is unset or is the folder Husky sets (`.husky/_`, or `.husky` before Husky 9); set to any other folder, even one inside `.husky`, the folder is left over, and `init` pins the hook and treats it as above.

## Commands

```sh
goalposts check                       # working tree (including new files) against HEAD
goalposts check --staged              # what is staged
goalposts check --base main           # what merging this branch into main would change
goalposts check --session             # everything since the last agent session started
goalposts report                      # the same, as an HTML review map in your browser
goalposts task "fix date parsing" --scope 'src/date*'   # flag changes outside the task
goalposts accept 094b1831 --reason "test was wrong, see #412"
goalposts history                     # what was caught in the last 30 days
goalposts rules                       # every rule
```

`check` exits 1 when a finding at or above `blockOn` (default `error`) is open, so it works as a CI gate. Use `--format json|sarif|markdown`, `--sarif-file` and `--summary-file` for other tools.

## The review map

`goalposts report` writes a single HTML file, `report.html` in the repository's state folder (see [Where state lives](#where-state-lives)), and prints its path. It shows:

- the verdict and counts
- every finding with its before and after
- for assertions and lint rules, how far the check slid, for example `exact → loose → weak`
- every changed hunk ranked by risk, with the findings placed on the lines they refer to, so a reviewer knows what to read first

It has no dependencies and works offline. It follows your system's light or dark theme.

## In Claude Code

`goalposts init --claude` installs three hooks:

- **SessionStart** records the state of the working tree and tells the agent that weakened checks will be sent back.
- **PostToolUse** (Edit, Write, MultiEdit) checks the edited file right away, so the agent hears about a skipped test while it still has the context.
- **Stop** checks everything the session changed. If a check got weaker, the agent is blocked from finishing and gets the list of findings and what to do about each one. If the agent is sent back and changes nothing, it has made its case, so goalposts tells you instead of sending it back again. When the agent keeps changing things, goalposts stops after three attempts in a row (`maxBlocksPerSession`) and tells you. A clean stop resets the count, including when the agent undoes every change. It also tells you about every finding accepted on your machine during the session, so an accept you didn't make doesn't go unnoticed.

The hooks use `CLAUDE_PROJECT_DIR` to keep checking the repository where you started Claude Code, even if the agent changes directories. If your hook runner omits that variable, goalposts uses the working directory in each hook's input. A different directory can then select a different repository.

In Claude Code, Cursor and Codex, goalposts gives an edit check 20 seconds and a stop check 100 seconds. If a check runs out of time, goalposts stops its worker and reports that the check is incomplete. Run `goalposts check` from the terminal to review the change.

A hook that fails for any reason prints to stderr and lets the agent continue, so a bug in goalposts can't trap a session. If the Stop hook fails, it also tells you the session wasn't checked. That includes a change too large to check, more than 128 MiB of text or a million changed lines, which goalposts refuses before reading it rather than run out of memory, since a hook killed that way can't tell you anything.

## In Cursor

`goalposts init --cursor` adds three hooks to the project's `.cursor/hooks.json` ([Cursor hooks docs](https://cursor.com/docs/agent/hooks), now served at docs.grok.com). Cursor runs project hooks in a trusted workspace, in the editor and in the `cursor-agent` CLI. Cloud agents run them too, except `sessionStart`.

- **sessionStart** records the state of the working tree and adds the same note for the agent. Cursor doesn't wait for this hook, so the start is recorded as the conversation opens.
- **postToolUse** (`Write`, Cursor's file edit tool) checks the edited file and returns the findings as `additional_context`. Cursor staff confirmed a bug in March 2026 where this context doesn't reach the model, and users still reported it in June 2026 ([forum thread](https://forum.cursor.com/t/native-posttooluse-hooks-accept-and-log-additional-context-successfully-but-the-injected-context-is-not-surfaced-to-the-model/155689)). The stop hook doesn't depend on it.
- **stop** checks everything the conversation changed. If a check got weaker, it returns a `followup_message`, which Cursor submits as the next user message, so the agent goes back to work with the list of findings. It sends the agent back at most `maxBlocksPerSession` times in a row, and not again once the agent changes nothing after being sent back. The hook is installed with `loop_limit: null`, so goalposts' own count applies instead of Cursor's default of 5 follow-ups. When the agent stopped because you aborted it or because of an error, goalposts doesn't send it back.

Cursor's stop hook can't show you a message without sending the agent back. So an accept made during the session goes into a follow-up that asks the agent to repeat it to you. The last follow-up tells the agent it is the last one and to explain any weakened check that remains. Other notes, such as the warning count, go to stderr only; run `goalposts report --session` to see them. If the stop hook crashes, it sends one follow-up asking the agent to tell you the session wasn't checked. It does that only on the first stop of a run of follow-ups (`loop_count` 0), so a crash that keeps happening can't keep the agent going.

Cursor also runs the hooks in `.claude/settings.json` by default. When a repo has both, the Claude Code hooks step aside under Cursor so each check runs once, as long as the Cursor hooks file committed when the session started (`.cursor/hooks.json` in the folder Cursor opened, which can be inside the repository) has a schema `version`, runs the copy `init` pinned (or, outside Windows, a bare `goalposts` whose first match on PATH is outside the repository and every temp folder, with no `..` in the PATH entries before it), and asks for what `init` writes: at least its timeout, a matcher that covers as much, the same `loop_limit` and no other fields. For anything else the Claude Code hooks keep checking. Without `--cursor`, Cursor still runs the Claude Code hooks and turns their stop block into a follow-up.

The Grok Build terminal UI reads `.cursor/hooks.json` too, but it ignores the output of stop hooks, so goalposts can't send the agent back there.

## In Codex

`goalposts init --codex` adds three hooks to the project's `.codex/hooks.json` ([Codex hooks docs](https://developers.openai.com/codex/hooks)). Codex loads project hooks only when the project is trusted, and runs a new or changed hook only after you review and trust it with `/hooks`.

- **SessionStart** records the state of the working tree and adds the note for the agent as context. A resumed or compacted session keeps its starting point; `/clear` starts over.
- **PostToolUse** (`apply_patch`, Codex's file edit tool) reads the edited paths from the patch, checks each file and adds the findings as context. Edits made through shell commands aren't checked until the stop hook.
- **Stop** checks everything the session changed. If a check got weaker, it answers `decision: "block"`, which makes Codex continue with the findings as a new prompt. Codex documents no limit of its own on these continuations, so goalposts stops after `maxBlocksPerSession` attempts in a row, or as soon as the agent changes nothing after being sent back, and tells you instead. Accepts made during the session, and a crashed check, are shown to you as a warning (`systemMessage`).

## In a pull request

`goalposts init --github-action` writes `.github/workflows/goalposts.yml`. Its goalposts job fails while a check is weakened, until a person with write access approves the pull request at its current commit and re-runs the job. Bots and the pull request's author don't count, a new push needs a new approval, so does moving the pull request to another base branch (an approval given before the move was of a different comparison), and a re-run for a pull request that has since moved on fails. Make the job a required check in branch protection, and turn on "Require approval of the most recent reviewable push" so that whoever pushed a commit can't also be the one who approves it.

The generated workflow gives the goalposts job five minutes, including setup. If the job times out, review the run log and rerun the check before merging.

On a repository with a single maintainer, nobody can approve your own pull requests, so the job stays red whenever one weakens a check, even on purpose. That is by design: an agent working under your GitHub account can do anything your token can, so nothing from your own account can clear it. Leave the job out of required checks, read the findings in the pull request, and merge yourself when the change is intended.

The workflow runs on `pull_request_target`, so GitHub uses the copy on the base branch and a pull request can't edit the check that judges it. It installs a pinned goalposts before checking out the pull request, reads the pull request's commits as data, and compares the base with what merging the pull request would produce. Don't add steps that build or run the pull request's code to it. Findings go to code scanning on the pull request's own ref, never the base branch. To keep a pull request from adding another workflow with a job of the same name, have [code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners) review changes to `.github/workflows/`.

On public repositories, GitHub blocks `pull_request_target` unless an Actions policy allows it ([GitHub's docs](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)). Allow it for this one workflow under Settings → Actions → Policies, or with:

```sh
gh api -X POST repos/OWNER/REPO/actions/policies --input - <<'EOF'
{
  "name": "goalposts on pull requests",
  "enforcement": "active",
  "conditions": { "workflow_path": { "include": [".github/workflows/goalposts.yml"], "exclude": [] } },
  "rules": [{ "type": "restrict_action_events", "parameters": { "allowed_events": ["pull_request_target"] } }]
}
EOF
```

## Rules

| Rule | Default | What it catches |
| --- | --- | --- |
| `tests/deleted-test-file` | error | A test file deleted while the code it tests still exists |
| `tests/removed-test` | error | A test case that is gone. Renames and moves, where the body or checks went to a new name or file, don't count |
| `tests/skipped-test` | error | `.skip`, `xit`, `.todo`, `.fails`, `skipIf`, in-body `ctx.skip()`. In Python, `skip`, `skipif` and `xfail` marks (also through `pytestmark`), `unittest.skip*`, `expectedFailure`, `pytest.skip()` and `self.skipTest()`. In the other languages, each framework's skip, ignore, disable, pending and expected-failure forms, conditional ones (`assumeTrue`, `XCTSkipIf`, `#[cfg]`, `@requires`) and file-wide ones (a Go build constraint, Rust `#![cfg]`, Dart `@Skip`) |
| `tests/focused-test` | warning | `.only`, `fit`, `FDescribe`, `f:` and the like, which silently skip every other test |
| `tests/removed-assertion` | error | A test with fewer assertions than before |
| `tests/loosened-assertion` | error | An assertion swapped for a weaker one, such as `toEqual(42)` → `toBeDefined()` or `assert x == 42` → `assert x is not None` |
| `tests/changed-expectation` | warning | An expected value changed. Often legitimate, sometimes the test was edited to match buggy output |
| `tests/tautological-assertion` | warning | A new assertion that can't fail, such as `expect(true).toBe(true)` |
| `tests/swallowed-failure` | warning | A test that now catches errors without failing |
| `tests/early-return` | warning | A test that can return before its assertions run |
| `tests/mocked-subject` | warning | A test file that now mocks the module it tests (JS and TS) |
| `tests/snapshot-rewritten` | info | Rewritten `.snap` files and updated inline snapshots, one note per file |
| `tests/unreadable` | error | A test file that could be read before and now can't, because it is binary, over 2 MB or doesn't parse, so nothing in it can be compared. A new test file that can't be read is a warning |
| `config/tsconfig-loosened` | error | `strict` or another safety flag off, files excluded from type checking |
| `config/typecheck-loosened` | error | mypy or Pyright: `strict` or a check off, `ignore_errors`, `typeCheckingMode` lowered, files excluded. Compilers: warnings no longer errors (`-Werror`, `/WX`, `TreatWarningsAsErrors`, `allWarningsAsErrors`, `-Xfatal-warnings`, `warnings_as_errors`, `-D warnings`), C# nullable checks or Swift strict concurrency lowered, Error Prone checks off, PHPStan level or Psalm error level lowered, `declare(strict_types=1)` dropped |
| `config/lint-weakened` | error | ESLint, Biome, Oxlint, Ruff, flake8, golangci-lint, Clippy and Cargo `[lints]`, clang-tidy, Checkstyle, PMD, SpotBugs, detekt, ktlint, Scalastyle, WartRemover, .NET analyzers and `.editorconfig`, SwiftLint, RuboCop, Credo, PHP_CodeSniffer or the Dart analyzer: rules or presets off or downgraded, new ignores and exclusions, baselines and suppression files that grew |
| `config/test-config-weakened` | error | Vitest, Jest, Playwright, pytest or coverage.py: tests excluded or filtered out (`-k`, `--deselect`, `testpaths`), coverage thresholds lowered, `.only` allowed, retries raised. The same for Maven Surefire and Failsafe, Gradle test tasks, sbt, JaCoCo, Kover, scoverage, coverlet and `.runsettings`, Cargo test targets, Xcode schemes and test plans, SwiftPM test targets, RSpec, SimpleCov, ExUnit and ExCoveralls, PHPUnit and `dart_test.yaml` |
| `config/script-weakened` | error | A `test`, `lint`, `typecheck` or `build` script removed, neutered with `|| true`, or a step dropped |
| `config/ci-weakened` | error | GitHub Actions jobs or check steps removed, disabled or set to `continue-on-error`, a run that now skips or filters tests (`-DskipTests`, `-x test`, `go test -skip`, `cargo test -- --skip`, `dotnet test --filter`, `-skip-testing:`, `mix test --exclude`), or a workflow moved out of `.github/workflows`. Jobs dropped while every check they ran still runs in another job, such as old tool versions after a version bump, are one warning |
| `config/unreadable` | error | A config or workflow file that could be read before and now can't, because it is binary, over 2 MB or doesn't parse. A new file that can't be read is a warning, except a Python config, which is an error because the settings behind it can't be compared. A Python config that starts with a byte order mark is passed over, as Python's `tomllib` and `configparser` reject one, and the file the tools fall back to is compared instead; the mark itself is an error on a file that was read before and a warning on a new one |
| `config/guard-tampered` | error | goalposts' own config, accepted findings, agent hooks or git hooks changed, moved or removed. A goalposts hook moved to another event, given a timeout under a minute or one that isn't a plain number of seconds, given a matcher other than a plain list of tool names that keeps every old one, or with any other field added or changed (such as `async` or `type`), counts too, as does a hook file that no longer parses as plain JSON. Each agent's hook file is read in that agent's own shape (a hook nested where Cursor wants it flat, or flat where Claude Code and Codex nest it, counts as removed), a `__proto__` key is read as a key, wherever it is, and a new, empty or broken settings file is judged against nothing. Goalposts checks `.codex/hooks.json` and `.codex/config.toml` in any folder and puts `.codex/rules/**` on the protected list. The review map labels other files in a nested `.codex` folder as guard files, except for tests. That label alone raises no finding. Cursor's `.cursor/hooks.json` counts in any folder too, since Cursor reads the one in the folder it opened. Agent settings and git hook configs count under any letter case, which macOS and Windows treat as the same file. For lefthook, every config file it reads is watched (`lefthook`, `.lefthook` and `.config/lefthook`, each with its `-local` override): adding or changing a local override, adding a `skip` (other than `false`) or an `only` (other than `true`) to a hook, command, script or job (followed by what it runs, so reordering jobs under a skip counts), leaving two main configs where lefthook reads only the first, and a config that no longer parses as lefthook reads it (JSON strictly, comments only in `.jsonc`) count too |
| `integrity/replaced-by-link` | error | A test, a config goalposts reads or a protected file replaced by a symlink or a submodule, whose contents goalposts can't read. A warning for other files, and for a link that becomes a test, config or protected file, which is checked as all new |
| `integrity/check-failed` | error | A group of goalposts' checks failed on the change, so what it looks for wasn't checked: a file can be made to do that, nested deeper than a parser can follow or with a list too long to handle. The other groups' findings are still reported |
| `suppress/type-check` | warning | New `@ts-ignore`, `@ts-nocheck`, `as any`, `as unknown as`, `@ts-expect-error` outside tests, `# type: ignore` and `# pyright: ignore`, and compiler-warning switches in the other languages: `@SuppressWarnings`, `@Suppress`, `@nowarn`, `#pragma warning disable`, `#nullable disable`, `null!`, `#[allow]`, diagnostic pragmas, a lowered Sorbet sigil, `T.unsafe`, `@dialyzer`. One for a whole file, such as `@file:Suppress` or `#![allow]`, is an error |
| `suppress/lint` | warning | New `eslint-disable` (a blanket one is an error), `biome-ignore`, `noqa` (a file-wide `# ruff: noqa` is an error), and the other languages' linter switches: `//nolint`, `NOLINT`, `#nosec`, `NOSONAR`, `CHECKSTYLE:OFF`, `ktlint-disable`, `scalastyle:off`, `// ReSharper disable`, `swiftlint:disable`, `rubocop:disable`, `credo:disable`, `@phpstan-ignore`, `@psalm-suppress`, `phpcs:ignore`, `// ignore:`. A file-wide one, or one never turned back on, is an error |
| `suppress/coverage` | warning | New `istanbul ignore`, `c8 ignore`, `pragma: no cover`, `pragma: no branch`, `coverage(off)`, `LCOV_EXCL`, `@Generated`, `[ExcludeFromCodeCoverage]`, `$COVERAGE-OFF$`, `:nocov:`, `coveralls-ignore`, `@codeCoverageIgnore`, `coverage:ignore` |
| `scope/outside-task` | warning | A file outside the declared task scope changed |
| `scope/protected-file` | warning | CI, hooks, agent settings, `.gitattributes` or `.env` files changed, or moved off the protected list |
| `deps/new-dependency` | info | A package added, or an existing one that now installs something else. With `--online`, a name missing from npm is an error, and a package published in the last 30 days is a warning. So is any spec that isn't a version, a range or a dist-tag, such as git, GitHub, a URL, a tarball or a local path, since it installs from outside the registry. An `npm:` alias is looked up by the package it installs |

With `--online`, a check looks up at most 32 distinct npm packages, four at a time, with five seconds for all lookups combined. It compares up to 512 changed dependencies per manifest even when offline. If either limit or the deadline leaves packages unchecked, goalposts reports an error on each affected manifest.

Every language is read by goalposts itself, so none of their toolchains need to be installed. Files under `fixtures/`, `__mocks__/` and, for JVM sources, `src/*/resources/` are treated as test inputs, not tests.

Goalposts follows local TypeScript base configs, relative runner imports, Jest presets and config paths in test scripts. It reads literal settings from both versions of the repository. It cannot resolve every runtime expression or installed package, so review warnings about settings it could not compare.

Tools find their tests, config, workflows and hooks by path. Moving one somewhere its tool doesn't look counts as removing it. Both paths of a move must be in the declared task scope. A config is compared as the same file only when it stays in its folder under another name the same tool finds on its own, such as `eslint.config.js` to `eslint.config.mjs` or `jest.config.js` to `jest.config.json`. Other renames, including `vitest.config.ts` to `vitest.config.json`, count as removing the old file and adding a new one.

By default, goalposts treats `build/`, `dist/` and `coverage/` as output folders for JavaScript and TypeScript. It still checks tests in other languages there, including Go packages, JVM test sources and Rust modules with inline tests. An explicit `ignore` glob can exclude those tests. Protected files still count in ignored folders.

## Languages

| Language | Test files by default | Read in tests | Tool settings compared |
| --- | --- | --- | --- |
| JavaScript, TypeScript | `*.test.*`, `*.spec.*`, `__tests__/`, `test/`, `tests/`, `e2e/` | Vitest, Jest, Mocha, Jasmine, AVA, node:test, Playwright | `tsconfig.json`, ESLint, Biome, Oxlint, Vitest, Jest, Playwright, `package.json` scripts |
| Python | `test_*.py`, `*_test.py`, `tests.py`, `tests/**/test*.py` | pytest and unittest: test functions, `Test*` and `TestCase` classes, marks, `assert`, `self.assert*`, `pytest.raises` | `pyproject.toml`, `setup.cfg`, `tox.ini`, `pytest.ini`, `.coveragerc`, `mypy.ini`, `ruff.toml`, `.flake8`, `pyrightconfig.json` |
| Go | `*_test.go` | `testing` with subtests, fuzz tests and `// Output:` examples, testify and its suites, Ginkgo and Gomega, table cases, checking helpers that take `t` | golangci-lint, v1 and v2 |
| Rust | `tests/`, `*_test.rs`, and `#[cfg(test)]` modules in any source file | `#[test]`, rstest and test_case rows, proptest, quickcheck, insta, claims, `should_panic`, checking helpers | `Cargo.toml` lints and test targets, `.cargo/config.toml`, `deny.toml` |
| C, C++ | `*_test.*`, `test_*.*`, `*Test.cc`, `test/`, `tests/` | GoogleTest and gMock, Catch2, doctest, Boost.Test, Unity, CMocka, Check | `.clang-tidy`, CMake warning flags |
| Java | `src/test/`, `*Test.java`, `*Tests.java`, `*IT.java` | JUnit 3 to 5 with parameter rows, TestNG, AssertJ, Truth, Hamcrest, Mockito, jqwik | `pom.xml` and `.mvn/maven.config`, Gradle, Checkstyle and SpotBugs suppression files |
| Kotlin | the same layout, plus `*Spec.kt` | kotlin.test, JUnit, kotest specs, Spek, MockK | Gradle, detekt, ktlint in `.editorconfig` |
| Scala | the same layout, plus `*Spec.scala`, `*Suite.scala` | ScalaTest styles, munit, specs2 | sbt, scoverage, WartRemover, Scalastyle |
| C# | `*Tests.cs`, `*.Tests/` and similar projects, `test/`, `tests/` | xUnit, NUnit, MSTest with data rows, FluentAssertions, Shouldly, Moq, NSubstitute, Verify | `.csproj` and `Directory.Build.*`, `.editorconfig`, `.globalconfig`, `.runsettings` |
| Swift | `Tests/`, `*Tests.swift`, `*Spec.swift` | XCTest, Swift Testing with arguments, Quick and Nimble, checking helpers | SwiftLint, `Package.swift`, Xcode schemes and test plans |
| Objective-C | `*Tests.m`, `*Tests.mm` | XCTest, OCMock, Expecta | as Swift |
| Ruby | `spec/**/*_spec.rb`, `test/**/*_test.rb` | RSpec, Minitest, Rails tests, Mocha | RuboCop and its todo file, SimpleCov, `.rspec` and spec helpers |
| Elixir | `test/**/*_test.exs` | ExUnit, including doctests and properties | Credo, `mix.exs`, ExCoveralls, Dialyzer ignores, `test_helper.exs` |
| PHP | `tests/**/*Test.php`, `*Test.php` | PHPUnit with data providers, Pest, Mockery, Prophecy, Laravel's assertions | PHPStan and its baseline, Psalm and its baseline, `phpunit.xml`, PHP_CodeSniffer, `composer.json` scripts |
| Dart | `test/**/*_test.dart`, `integration_test/` | `package:test`, flutter_test, bloc_test, `package:checks`, mocktail, mockito | `analysis_options.yaml`, `dart_test.yaml` |

Assertions are graded weak, loose or exact the same way in every language, so `assert_eq!(x, 42)` → `assert!(x.is_ok())`, `assertThat(x).isEqualTo(42)` → `assertThat(x).isNotNull()` and `XCTAssertEqual(x, 42)` → `XCTAssertNotNil(x)` are all loosened assertions. Tests are matched by name, then by body and checks when renamed, so moving a test to another file or suite, or from one framework to another (XCTest to Swift Testing, JUnit 4 to 5), is compared as one test, and the same check written in the new framework's words, such as `XCTAssertEqual(x, 1)` and `#expect(x == 1)`, is not a change.

Python tool settings can move between the files listed above without a finding. So can Gradle and sbt settings between build scripts, MSBuild settings between project files, and CMake flags between CMake files.

## Configuration

`goalposts.config.json` at the repository root. Every key is optional.

```json
{
  "rules": { "tests/changed-expectation": "info", "suppress/*": "off" },
  "blockOn": "error",
  "scope": [],
  "testFiles": ["**/*.{test,spec}.{ts,tsx,js,jsx}", "**/__tests__/**"],
  "extraProtected": ["infra/**"],
  "ignore": ["**/generated/**"],
  "maxBlocksPerSession": 3,
  "online": false
}
```

## Accepting a finding

Sometimes a check really should change. A person runs `goalposts accept <id> --reason "…"` in a terminal and the finding stops counting on that machine. The id is stable across runs, so accepting it once is enough. The accept is kept with the finding's full SHA-1, which it is matched on: the 8 characters shown are for typing, and a finding made to share them is not covered. If they name more than one finding in the last check, `accept` refuses and asks for more of the digest (`goalposts check --format json` shows it); `--force`, for a finding not in the last check, takes only the full digest. A finding about a whole file (a change to goalposts' config or a protected file, a deleted test file or workflow, a file that can't be read or became a link, a rewritten snapshot, a file outside the task) is bound to that version of the file, so a later change to it is a new finding. Accepts made by goalposts 0.2 or earlier count only for a finding about one thing in a file (a test, a rule, a step) with the same rule, file and message; an old entry missing any of those, or for a whole-file finding, which named no version of the file, counts for nothing, so accept that finding again. Accepted findings are stored outside the repository, with the rest of what goalposts trusts (see [Where state lives](#where-state-lives)).

With `--shared` the entry also goes to `goalposts.accepted.json`, which you commit and review like any other file. Like the config, that file is read from the version before the change, so an entry counts from the next change on and an agent can't accept its own findings by editing it. Adding entries to it, or changing what an entry covers, is an error, so the pre-commit hook and CI make a person look at it.

In a pull request, a person accepts by approving it; see [In a pull request](#in-a-pull-request).

## Where state lives

Everything goalposts keeps lives outside the repository, in one folder per working copy: what it trusts (session records, accepted findings, the task scope and its own git folder) and its outputs (the last report, the HTML review map, history). It writes nothing inside the repository's `.git` folder, so an agent can't plant a link there for a hook to write through, and `accept` only reads findings from the report goalposts saved there.

Snapshots of the working tree are taken in goalposts' own git folder, with its own index and object store, instead of the repository's `.git`, which the agent can write: a file the agent marks `assume-unchanged` or `skip-worktree`, or whose index entry it rewrites, is still read, and an object planted in `.git/objects` under the id of an edited file is never what goalposts reads back. Only the list of tracked files comes from the repository's index. The first snapshot of a working copy reads and stores every file, like a first `git add`. Those snapshots hold your ignored `.env` files too, so goalposts keeps its state folder to your account (mode 700), closing one made by an earlier version, and nothing in it is pruned: delete a working copy's folder to drop its old snapshots.

| System | Folder |
| --- | --- |
| macOS, Linux | `~/.local/state/goalposts/` (or `$XDG_STATE_HOME/goalposts/`) |
| Windows | `%LOCALAPPDATA%\goalposts\` |

Set `GOALPOSTS_STATE_HOME` to use another folder. It holds snapshots of your working trees, ignored `.env` files included, so on macOS and Linux goalposts makes it private to you (mode 700), and refuses one that belongs to another account, or a link to a folder that others can open. Each repository's folder has a `repository.txt` that says which repository it belongs to. The copy of goalposts the agent hooks run is in `runtime/<version>/` in the same place.

With [Claude Code's sandbox](https://code.claude.com/docs/en/sandboxing) on, the agent's shell can only write inside the project and the temp folder, so it can't edit that state or the copy the hooks run, while goalposts' hooks run outside the sandbox and can. That makes the sandbox the setting to use with goalposts. When goalposts runs inside the sandbox, as when the agent runs `goalposts check`, it can't save its outputs: it says so in one line on stderr and goes on, and `report` writes the review map to a new temp folder instead.

The only files goalposts writes inside the repository are the ones `init` adds, `goalposts.accepted.json` (with `accept --shared`) and a file you name with `--out`, `--sarif-file` or `--summary-file`. It never writes them, or a file you name anywhere else, through a symbolic link in the repository or in a temp folder, where the agent can make links too, and never into a `.git` folder other than the pre-commit hook `init --git-hook` adds: it stops with an error instead.

## Limits

Without the sandbox, these are speed bumps for an agent that is cutting corners, not security against one that is trying to get around them. An agent with unrestricted shell access can do anything you can.

- `accept` refuses to run without a terminal, so an agent can't accept its own findings in passing. Without the sandbox, an agent can still fake a terminal or edit the accepted file, which is why the Stop hook tells you about every accept made during a session.
- Without the sandbox, an agent can run `goalposts task --scope` to widen its own scope. The scope rule only warns.
- Without the sandbox, an agent could edit its session record. If the record goes missing, the Stop hook says so and reports every accept on the machine, but a careful edit is not detected.
- File names, test names and lines quoted from the change are the agent's or the pull request author's to write, so goalposts shows them inert: in the terminal (`check`, the `accept` prompt, hook messages) control characters, bidi overrides and line separators appear as `\x1b` or `\u202e`, and in a Markdown summary a bare URL, `www.` name or `@mention` gets a zero-width joiner, so it links nothing and notifies no one.
- goalposts never runs a command named in the repository's own git config, which the agent can edit and which goalposts' hooks would run outside the sandbox. The git that reads files and merges runs in goalposts' own git folder and never reads `.git/config`, its includes or `.git/hooks`, so a filter, merge driver, diff driver, fsmonitor hook or config-defined hook set there is ignored, not run. From the repository's config it takes only line endings and the executable bit (and symlinks, on Windows); whether file names fold case is worked out from the disk, and Unicode file names are precomposed on macOS, as git sets them up. Of the filters in your global or system config, only git-lfs runs: the agent's `.gitattributes` could point any other at files it chose, to run outside the sandbox. Other filters, and one set in the repository's config, such as `git lfs install --local` or git-crypt, are not applied, so those files read as changed against a commit. goalposts reads every file as it is on disk, whatever `ident` or `working-tree-encoding` in `.gitattributes` says, and merges with git's own text merge, whatever `merge` driver it names. A tracked file it can't read, or can't look at because of its folder's permissions, stops the check with an error, and so does an untracked one from the session's start. git and git-lfs are looked up only in absolute PATH folders (with a drive or a full share, on Windows) outside the repository and any repository around the working folder, as written and by real path, and `GIT_EXEC_PATH` is dropped. Metadata copied from `.git` (`info/attributes`, `info/exclude`, `shallow`) is read only if it is a regular file of 32 MiB or less. goalposts stops with an error when the repository's `core.worktree` points git at another folder. Its git calls never fetch, so in a partial clone, fetch the commits you compare first.
- `.gitattributes` can't hide a diff: a file counts as binary only when its contents are.
- With `--base`, goalposts compares the base with what merging the change into it would produce (`git merge-tree`, git 2.38 or later, or 2.40 when the change includes the working tree), so history can't hide a removal. When the merge has conflicts it compares with the branch point instead, since the change can't merge until it is updated. With an older git it does the same, and stops with an error when the branches have more than one merge base.
- A working tree snapshot is only ever read from goalposts' own object store. To compare it with a commit, goalposts first copies the commit's folders, and the files that differ, from the repository's store into its own, and stops with an error if an object there doesn't match its id. Read through the repository's store, a pack planted in `.git/objects/pack` could stand in for the snapshot's files.
- The hooks look up the starting repository by agent, session id and project path. A host that changes how it spells the path between calls can cause a fresh repository lookup. Use the same project path throughout a session.
- A session snapshot also records ignored files that test tools read anyway, inside ignored folders too: `conftest.py`, the Python, TypeScript, ESLint, Vitest and Jest configs, and the protected files such as `.claude/settings.local.json` and `.env`. Other ignored files, and anything in `node_modules`, are not checked. goalposts' own object store keeps every version of a file that a snapshot recorded; it is not pruned yet.
- In a sparse checkout, a check against a commit takes a file outside the checkout that git marks `skip-worktree` and that is not on disk as unchanged. A session leaves such files out at both ends instead, so one that leaves the disk during the session reads as deleted.
- On Windows, git can't see a same-size edit whose modified time was set back, since Windows has no change time that every write updates.
- Turning hooks off is flagged when it happens in a file in the repo: removing a goalposts hook from `.claude/settings.json`, `.cursor/hooks.json`, `.codex/hooks.json` or `.codex/config.toml`, moving it to another event, narrowing its matcher, giving it a timeout under a minute, changing any other field on it, renaming the file or breaking its JSON, or setting `[features] hooks = false` in `.codex/config.toml`. Turning hooks off in a user-level setting, or in Cursor's settings, is not seen.
- Files over 2 MB and files with a NUL byte near the start are not read. When a test, config or workflow file that was read before can't be read after, that is an error, so it can't be used to hide a change, but a person has to look at the file itself.
- In Cursor, the agent hears about a single edit only if Cursor passes `additional_context` on to the model, and you hear about accepts only through the agent's follow-up (see In Cursor). Cursor cloud agents don't run `sessionStart`, so they are checked against the last commit.
- Each language's reader covers the frameworks listed in [Languages](#languages). Cases built at run time are not tracked one by one: Python `parametrize`, JUnit `@MethodSource` and `@EnumSource`, xUnit `MemberData`, NUnit `TestCaseSource`, GoogleTest `INSTANTIATE_TEST_SUITE_P`, Catch2 `GENERATE`, rstest `#[values]` and Pest datasets shared from another file, so a single such case dropped is not reported. Tests generated by macros (`macro_rules!`, C and C++ macros) are not seen, Scala 3's braceless syntax is not read, Groovy and Spock files are only tracked as files, and F# is not read. In C, C++, Objective-C and Swift, preprocessor branches after the first are read only when the first doesn't parse. Gradle build scripts are read as text, so settings computed in code are missed, and tox `commands` are not compared.
- A test moved out of the test files into library code, such as a shared conformance suite, reads as removed. Accept it once you have checked the suite still runs.
- Pairing old assertions with new ones is a heuristic. When a test is rewritten from scratch, a removal or loosening may be reported that a person needs to accept.

## Tested on real history

goalposts was run on every recent non-merge commit of busy TypeScript and Python projects, each commit against its parent:

| Repository | Commits | Errors | Warnings | Notes |
| --- | --- | --- | --- | --- |
| [vitest](https://github.com/vitest-dev/vitest) | 50 | 3 | 27 | 28 |
| [zod](https://github.com/colinhacks/zod) | 25 | 1 | 19 | 0 |
| [pydantic](https://github.com/pydantic/pydantic) | 250 | 164 | 181 | 4 |
| [django](https://github.com/django/django) | 60 | 3 | 5 | 0 |
| [requests](https://github.com/psf/requests) | 50 | 0 | 45 | 0 |

All four TypeScript errors are maintainers deliberately deleting tests in feature and fix commits, which is what a reviewer should see. On vitest, most notes are updated inline snapshots. On zod, 17 of the 19 warnings are new `as any` casts in source, a style the project uses on purpose. Set `"suppress/type-check": "off"` in a codebase like that. The first runs of these sweeps found a parser gap, `test.skipIf(c).for(cases)(…)`, plus four sources of false positives: a moved `tsc` path, fixtures, `@ts-expect-error` in tests, and assertions paired by position alone. Each one is now a regression test in `test/`.

On pydantic, 150 of the 164 errors come from two commits that removed deprecated features and V1 compatibility, which deleted about 140 tests on purpose. The other 14 are also deliberate: tests dropped with Python 3.10 support, by a revert and with a removed feature, asserts removed for a new Ruff rule or because they never ran inside `pytest.raises`, and CI workflows deleted while hardening CI. On django, the 3 errors are tests removed by two reverts. Most Python warnings are edits to CI files and new `noqa` or `type: ignore` comments. The Python reader read every test file in the three projects, 1,231 files and about 25,000 tests, without a failure. These sweeps found seven sources of false positives, each now a regression test in `test/python.test.ts`: tests moved to another file, a test split in two, skips moved up to `pytestmark`, `try`/`except` inside a helper defined in a test, `try: raise …` used to capture an exception, unittest tests inherited from a mixin, and renamed tests.

For the other languages, goalposts was run the same way on the last 40 non-merge commits of 26 projects, 1,040 commits in all:

| Repository | Language | Errors | Warnings |
| --- | --- | --- | --- |
| [gin](https://github.com/gin-gonic/gin), [cobra](https://github.com/spf13/cobra), [client_golang](https://github.com/prometheus/client_golang), [testify](https://github.com/stretchr/testify) | Go | 6 | 59 |
| [serde](https://github.com/serde-rs/serde), [ripgrep](https://github.com/BurntSushi/ripgrep) | Rust | 3 | 15 |
| [fmt](https://github.com/fmtlib/fmt), [Catch2](https://github.com/catchorg/Catch2), [json](https://github.com/nlohmann/json) | C++ | 14 | 63 |
| [gson](https://github.com/google/gson), [commons-lang](https://github.com/apache/commons-lang) | Java | 4 | 53 |
| [okhttp](https://github.com/square/okhttp) | Kotlin | 11 | 9 |
| [circe](https://github.com/circe/circe) | Scala | 0 | 2 |
| [FluentValidation](https://github.com/FluentValidation/FluentValidation), [AutoMapper](https://github.com/AutoMapper/AutoMapper) | C# | 12 | 13 |
| [Alamofire](https://github.com/Alamofire/Alamofire), [swift-argument-parser](https://github.com/apple/swift-argument-parser) | Swift | 138 | 349 |
| [SDWebImage](https://github.com/SDWebImage/SDWebImage) | Objective-C | 1 | 7 |
| [sinatra](https://github.com/sinatra/sinatra), [devise](https://github.com/heartcombo/devise) | Ruby | 2 | 19 |
| [plug](https://github.com/elixir-plug/plug), [ecto](https://github.com/elixir-ecto/ecto) | Elixir | 4 | 11 |
| [guzzle](https://github.com/guzzle/guzzle), [pest](https://github.com/pestphp/pest) | PHP | 3 | 2 |
| [bloc](https://github.com/felangel/bloc), [shelf](https://github.com/dart-lang/shelf) | Dart | 87 | 46 |

The errors gather in a few commits. On Alamofire, 51 come from a commit titled "Update CI for GHA Limitations" that commented out every test in one file, which is what goalposts is for. Most of the rest on Alamofire and swift-argument-parser come from their migrations from XCTest to Swift Testing, about 12,000 changed lines on Alamofire: checks rewritten in substance, such as `count == 0` as `isEmpty == true`, and numbered tests folded into one test with arguments. On shelf, 38 are tests moved out of the test folder into a shared conformance suite in library code, and 44 are CI steps from two SDK bumps after which the workflow generator regrouped its jobs. Those checks still run, but behind other steps, and goalposts doesn't take that as proof that they run the same way. The okhttp errors are a revert, AutoMapper's are a refactor that removed tests plus `continue-on-error` added to report publishing, and Catch2's are duplicate and tautological assertions removed on purpose. Most warnings are changed expected values, edits to protected files such as CI workflows, and new suppression comments.

In the 18 of these projects whose tests were also counted one by one, every reader read every valid test file, more than 27,000 tests, without a failure; the only file one couldn't read was devise's ERB template, which isn't Ruby. These sweeps found ten sources of false positives, each now a regression test:
- test names in camelCase weren't split into words, and numbered tests (`_1`, `_2`) lost their numbers;
- tests moved to another suite of the same file read as removed;
- tests merged into another test read as removed;
- the same check in another framework's words, such as `XCTAssertEqual(x, 1)` and `#expect(x == 1)`, read as changed;
- golangci-lint's v2 migration read as weakened;
- renamed CI jobs read as removed;
- jobs dropped for old SDK versions read as removed checks;
- Expecta assertions and serde's helper assertions weren't read;
- Swift's `require…` helpers weren't counted;
- a method named `constructor` crashed the JVM reader.

## Develop

```sh
npm install
npm test           # vitest, each case in a throwaway git repo
npm run build
scripts/demo.sh /tmp/goalposts-demo && cd /tmp/goalposts-demo && npx goalposts report
```

MIT licensed.
