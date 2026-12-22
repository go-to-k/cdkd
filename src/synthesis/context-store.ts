import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { getLogger } from '../utils/logger.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';
import { safeMsg } from '../utils/display-safe.js';
import { defineOwnKey } from '../utils/own-keys.js';

const CDK_CONTEXT_FILE = 'cdk.context.json';

export class ContextStore {
  private logger = getLogger().child('ContextStore');

  load(cwd?: string): Record<string, unknown> {
    const filePath = resolve(cwd || process.cwd(), CDK_CONTEXT_FILE);

    if (!existsSync(filePath)) {
      this.logger.debug('No cdk.context.json found');
      return {};
    }

    let content: string | undefined;
    try {
      content = readFileSync(filePath, 'utf-8');
      const context = JSON.parse(content) as Record<string, unknown>;
      this.logger.debug(
        `Loaded ${Object.keys(context).length} context value(s) from cdk.context.json`
      );
      return context;
    } catch (error) {
      // V8's SyntaxError quotes the file, so its text goes to debug only.
      if (error instanceof SyntaxError && content !== undefined) {
        this.logger.debug(
          safeMsg`cdk.context.json failed to parse: ${parseFailureDebugDetail(error)}`
        );
        this.logger.warn(
          safeMsg`Failed to parse cdk.context.json: ${describeJsonParseFailure(error, utf8ByteLength(content))}`
        );
        return {};
      }
      this.logger.warn(`Failed to parse cdk.context.json: ${describeAwsFailure(error).detail}`);
      return {};
    }
  }

  save(updates: Record<string, unknown>, cwd?: string): void {
    const filePath = resolve(cwd || process.cwd(), CDK_CONTEXT_FILE);

    const existing = this.load(cwd);

    for (const [key, value] of Object.entries(updates)) {
      if (this.isTransient(value)) {
        this.logger.debug(`Skipping transient context value for key: ${key}`);
        continue;
      }
      // `defineOwnKey`: plain assignment of a `__proto__` key would drop it from the write.
      defineOwnKey(existing, key, value);
    }

    writeFileSync(filePath, JSON.stringify(existing, null, 2) + '\n', 'utf-8');
    this.logger.debug(`Saved ${Object.keys(updates).length} context value(s) to cdk.context.json`);
  }

  private isTransient(value: unknown): boolean {
    return isTransientContextValue(value);
  }
}

export function isTransientContextValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return (value as Record<string, unknown>)['$dontSaveContext'] === true;
}
