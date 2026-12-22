/** Write only the redacted DeployResult values, so the file never shows more than the console. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Option } from 'commander';
import { displayIdent, displaySafe } from '../../utils/display-safe.js';
import { CdkdError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { loadCdkJson } from '../config-loader.js';

export const outputsFileOption = new Option(
  '-O, --outputs-file <path>',
  'Path to a file where stack outputs will be written as JSON, keyed by stack name. Also read from "outputsFile" in cdk.json.'
);

export type StackOutputsByStack = Record<string, Record<string, string>>;

export function resolveOutputsFile(
  cliValue: string | undefined,
  cdkJson: { outputsFile?: unknown } | null = loadCdkJson()
): string | undefined {
  if (cliValue !== undefined) return cliValue;
  const configured = cdkJson?.outputsFile;
  if (configured === undefined) return undefined;
  if (typeof configured === 'string' && configured !== '') return configured;
  throw new CdkdError(
    `cdk.json "outputsFile" must be a non-empty string, got: ${displayIdent(JSON.stringify(configured))}`,
    'INVALID_OUTPUTS_FILE'
  );
}

export function toOutputValueString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((v) => toOutputValueString(v)).join(',');
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

export function writeStackOutputsFile(
  path: string,
  outputs: StackOutputsByStack,
  options: { deployFailed: boolean }
): void {
  const target = resolve(path);
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(outputs, null, 2)}\n`);
  } catch (error) {
    const detail = displaySafe(error instanceof Error ? error.message : String(error));
    const message = `Failed to write stack outputs to ${displayIdent(target)}: ${detail}`;
    if (options.deployFailed) {
      getLogger().warn(message);
      return;
    }
    throw new CdkdError(message, 'OUTPUTS_FILE_WRITE_FAILED');
  }
}
