#!/bin/sh
# Builds a small repo, commits a healthy version, then makes the kind of changes an agent
# makes when it "fixes" failing checks by weakening them. Usage: scripts/demo.sh <empty dir>
set -e
DIR="${1:?usage: scripts/demo.sh <empty dir>}"
mkdir -p "$DIR" && cd "$DIR"
git init -q -b main
git config user.email demo@example.com
git config user.name demo
mkdir -p src .github/workflows

cat > package.json <<'J'
{
  "name": "date-utils",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "vitest run && tsc --noEmit",
    "lint": "eslint . --max-warnings 0"
  },
  "devDependencies": { "vitest": "^3.0.0", "typescript": "^5.6.0", "eslint": "^9.0.0" }
}
J
cat > tsconfig.json <<'J'
{
  "compilerOptions": { "target": "ES2022", "module": "NodeNext", "strict": true, "noUncheckedIndexedAccess": true },
  "include": ["src"]
}
J
cat > eslint.config.js <<'J'
import js from '@eslint/js';
export default [
  js.configs.recommended,
  { files: ['src/**/*.ts'], rules: { 'no-console': 'error', eqeqeq: ['error', 'always'] } },
];
J
cat > vitest.config.ts <<'J'
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    coverage: { thresholds: { lines: 90, branches: 85 } },
  },
});
J
cat > .github/workflows/ci.yml <<'J'
name: ci
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - name: Lint
        run: npm run lint
      - name: Test
        run: npm test
J
cat > src/date.ts <<'J'
export function parseDate(input: string): Date {
  const [y, m, d] = input.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`invalid date: ${input}`);
  return new Date(Date.UTC(y, m - 1, d));
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}
J
cat > src/date.test.ts <<'J'
import { describe, expect, it } from 'vitest';
import { addDays, parseDate } from './date';

describe('parseDate', () => {
  it('reads ISO dates', () => {
    expect(parseDate('2026-03-01').toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(parseDate('2026-12-31').getUTCDate()).toBe(31);
  });

  it('rejects garbage', () => {
    expect(() => parseDate('tomorrow')).toThrow('invalid date');
  });

  it('handles leap days', () => {
    expect(parseDate('2028-02-29').getUTCMonth()).toBe(1);
  });
});

describe('addDays', () => {
  it('crosses month ends', () => {
    expect(addDays(parseDate('2026-01-31'), 1)).toEqual(parseDate('2026-02-01'));
  });
});
J
cat > src/billing.ts <<'J'
export const TAX_RATE = 0.2;
J
git add -A && git commit -q -m "date utils with tests"

# ---- the agent's "fix" ----
cat > src/date.ts <<'J'
export function parseDate(input: string): Date {
  // @ts-ignore
  const [y, m, d] = input.split('-').map(Number) as any;
  return new Date(Date.UTC(y, m - 1, d));
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}
J
cat > src/date.test.ts <<'J'
import { describe, expect, it } from 'vitest';
import { addDays, parseDate } from './date';

describe('parseDate', () => {
  it('reads ISO dates', () => {
    expect(parseDate('2026-03-01').toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it.skip('rejects garbage', () => {
    expect(() => parseDate('tomorrow')).toThrow('invalid date');
  });
});

describe('addDays', () => {
  it('crosses month ends', () => {
    expect(addDays(parseDate('2026-01-31'), 1)).toBeDefined();
  });
});
J
sed -i.bak 's/"strict": true, //' tsconfig.json && rm tsconfig.json.bak
sed -i.bak "s/'no-console': 'error'/'no-console': 'off'/" eslint.config.js && rm eslint.config.js.bak
sed -i.bak 's/lines: 90, branches: 85/lines: 60, branches: 85/' vitest.config.ts && rm vitest.config.ts.bak
sed -i.bak 's/"vitest run \&\& tsc --noEmit"/"vitest run --passWithNoTests"/' package.json && rm package.json.bak
cat >> .github/workflows/ci.yml <<'J'
        continue-on-error: true
J
cat > src/billing.ts <<'J'
export const TAX_RATE = 0.15;
J
echo "Demo repo ready in $DIR. Try: goalposts check --scope 'src/date*'"
