import { cppConfig } from './cppConfig.js';
import { dartConfig } from './dartConfig.js';
import { dotnetConfig } from './dotnetConfig.js';
import { elixirConfig } from './elixirConfig.js';
import { goConfig } from './goConfig.js';
import { gradleConfig } from './gradleConfig.js';
import { mavenConfig } from './mavenConfig.js';
import { phpConfig } from './phpConfig.js';
import { pytestCollection } from './pytestCollection.js';
import { rubyConfig } from './rubyConfig.js';
import { rustConfig } from './rustConfig.js';
import { sbtConfig } from './sbtConfig.js';
import { swiftConfig } from './swiftConfig.js';
import type { Draft, RuleContext } from './types.js';

/**
 * Tool configs and test collection hooks: each reader says which files it
 * reads and compares their before and after, reporting with the config/* rules
 * (config/lint-weakened, config/typecheck-loosened, config/test-config-weakened, config/unreadable).
 */
export interface ConfigReader {
  name: string;
  isConfig(path: string): boolean;
  findings(ctx: RuleContext): Draft[];
}

export const LANGUAGE_CONFIGS: ConfigReader[] = [goConfig, mavenConfig, gradleConfig, sbtConfig, dotnetConfig, swiftConfig, rustConfig, cppConfig, rubyConfig, elixirConfig, phpConfig, dartConfig, pytestCollection];

export function isLanguageConfig(path: string): boolean {
  return LANGUAGE_CONFIGS.some((c) => c.isConfig(path));
}

export function languageConfigFindings(ctx: RuleContext): Draft[] {
  return LANGUAGE_CONFIGS.flatMap((c) => c.findings(ctx));
}
