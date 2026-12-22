import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readEnvVarsFileText } from 'cdk-local/internal';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../../utils/json-parse-failure.js';
import { canonicalizeRegion } from '../../../utils/aws-partition.js';
import type { EnvOverrideFile } from '../../../local/env-resolver.js';
import { resolveInlineCodeFilePath } from '../local-invoke.js';
import { safeMsg } from '../../../utils/display-safe.js';
import {
  applyCallerIdentityCredentials,
  AWS_CREDENTIAL_ENV_KEYS,
} from '../../../utils/caller-credentials.js';

export function materializeInlineCode(
  handler: string,
  source: string,
  fileExtension: string,
  tmpDirsOut: Set<string>
): string {
  const lastDot = handler.lastIndexOf('.');
  if (lastDot <= 0) {
    throw new Error(`Handler '${handler}' is malformed: expected '<modulePath>.<exportName>'.`);
  }
  const modulePath = handler.substring(0, lastDot);
  const dir = mkdtempSync(path.join(tmpdir(), 'cdkd-local-start-api-'));
  tmpDirsOut.add(dir);
  const filePath = resolveInlineCodeFilePath(dir, modulePath, fileExtension, handler);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, source, 'utf-8');
  return dir;
}

export function getTemplateEnv(resource: {
  Properties?: Record<string, unknown>;
}): Record<string, unknown> | undefined {
  const props = resource.Properties ?? {};
  const env = props['Environment'];
  if (!env || typeof env !== 'object') return undefined;
  const vars = (env as Record<string, unknown>)['Variables'];
  if (!vars || typeof vars !== 'object') return undefined;
  return vars as Record<string, unknown>;
}

export function readEnvOverridesFile(filePath: string | undefined): EnvOverrideFile | undefined {
  if (!filePath) return undefined;
  let raw: string;
  try {
    // cdk-local's reader reads a pipe-backed path once, so this and the mixed-mode scan see the
    // same text.
    raw = readEnvVarsFileText(filePath);
  } catch (err) {
    throw new Error(
      `Failed to read --env-vars file '${filePath}': ${describeAwsFailure(err).detail}`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // V8's `SyntaxError` quotes the file, which may hold secrets: its text goes to `debug` only.
    getLogger().debug(safeMsg`--env-vars file failed to parse: ${parseFailureDebugDetail(err)}`);
    throw new Error(
      `Failed to parse --env-vars file '${filePath}' as JSON: ${describeJsonParseFailure(err, utf8ByteLength(raw))}`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`--env-vars file '${filePath}' must contain a JSON object at the top level.`);
  }
  return parsed as EnvOverrideFile;
}

export function forwardAwsEnv(env: Record<string, string>): void {
  const passThrough = [...AWS_CREDENTIAL_ENV_KEYS, 'AWS_REGION', 'AWS_DEFAULT_REGION'] as const;
  const regionKeys = new Set<string>(['AWS_REGION', 'AWS_DEFAULT_REGION']);
  for (const key of passThrough) {
    const value = process.env[key];
    if (value === undefined) continue;
    env[key] = regionKeys.has(key) ? canonicalizeRegion(value) : value;
  }
  // Must follow the copy above: `--role-arn` overwrites the `process.env` credentials with the
  // deploy role's.
  applyCallerIdentityCredentials(env);
}
