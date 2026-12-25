/**
 * Each `-t` takes ONE value, as in the CDK CLI, so `-t A=1 MyStack` still selects `MyStack`.
 * cfn-verdict: cli-stack-tags-empty (dated in scripts/cfn-verdicts.ts, #8006)
 */
import { Option } from 'commander';
import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { displayIdent, displayStackName } from '../../utils/display-safe.js';
import { defineOwnKey, nullPrototypeRecord } from '../../utils/own-keys.js';
import { loadCdkJson } from '../config-loader.js';
import { collectRepeated } from '../options.js';

export const stackTagsOption = new Option(
  '-t, --tags <key=value>',
  'Tags to add to the stack (KEY=VALUE, can be specified multiple times), overriding the ' +
    'stack tags from the cloud assembly (StackProps.tags) for every selected stack. ' +
    'Deprecated in the AWS CDK CLI: set StackProps.tags instead. Also read from "tags" in cdk.json.'
).argParser(collectRepeated);

function invalid(message: string): CdkdError {
  return new CdkdError(message, 'INVALID_TAGS');
}

function checkPair(key: string, value: string, source: string): void {
  // cfn-verdict: cli-stack-tags-empty (dated in scripts/cfn-verdicts.ts, #8006)
  if (key === '' || value === '') {
    throw invalid(
      `${source}: a tag needs a non-empty key and value (CloudFormation refuses an empty one), got ${displayIdent(`${key}=${value}`)}`
    );
  }
}

/**
 * CDK CLI parity: `undefined` falls back to cdk.json tags; an empty map (only empty strings given)
 * keeps each stack's own tags.
 */
export function parseTagsArgs(
  args: readonly string[] | undefined,
  warn: (line: string) => void
): Record<string, string> | undefined {
  if (args === undefined || args.length === 0) return undefined;
  const tags = nullPrototypeRecord<string>();
  if (args.every((arg) => arg === '')) return tags;
  let count = 0;
  for (const arg of args) {
    if (arg === '') continue;
    const eq = arg.indexOf('=');
    if (eq < 0) {
      warn(`Tags argument is not an assignment (key=value): ${displayIdent(arg)}`);
      continue;
    }
    const key = arg.slice(0, eq);
    const value = arg.slice(eq + 1);
    checkPair(key, value, '--tags');
    defineOwnKey(tags, key, value);
    count++;
  }
  return count > 0 ? tags : undefined;
}

function cdkJsonTags(configured: unknown): Record<string, string> | undefined {
  if (configured === undefined) return undefined;
  if (!Array.isArray(configured)) {
    throw invalid(
      `cdk.json "tags" must be a list of {"Key": ..., "Value": ...}, got: ${displayIdent(JSON.stringify(configured))}`
    );
  }
  const tags = nullPrototypeRecord<string>();
  for (const entry of configured as unknown[]) {
    const key = (entry as { Key?: unknown } | null)?.Key;
    const value = (entry as { Value?: unknown } | null)?.Value;
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw invalid(
        `cdk.json "tags" entries must be {"Key": string, "Value": string}, got: ${displayIdent(JSON.stringify(entry))}`
      );
    }
    checkPair(key, value, 'cdk.json "tags"');
    defineOwnKey(tags, key, value);
  }
  return configured.length > 0 ? tags : undefined;
}

export const CFN_STACK_TAG_LIMITS = {
  maxTags: 50,
  maxKeyLength: 128,
  maxValueLength: 256,
} as const;

/** Counted in code points; a value is never printed. */
export function stackTagsProblem(tags: Readonly<Record<string, string>>): string | undefined {
  // cfn-verdict: stack-tags-cfn-limits (dated in scripts/cfn-verdicts.ts, #9296)
  const entries = Object.entries(tags);
  if (entries.length > CFN_STACK_TAG_LIMITS.maxTags) {
    return `${entries.length} stack tags, over CloudFormation's limit of ${CFN_STACK_TAG_LIMITS.maxTags}`;
  }
  for (const [key, value] of entries) {
    const keyLength = [...key].length;
    const valueLength = [...value].length;
    if (/^aws:/i.test(key)) {
      return `the stack tag key ${displayIdent(key)} starts with "aws:", which AWS reserves`;
    }
    if (keyLength === 0 || keyLength > CFN_STACK_TAG_LIMITS.maxKeyLength) {
      return `a stack tag key is ${keyLength} characters long (CloudFormation takes 1 to ${CFN_STACK_TAG_LIMITS.maxKeyLength}): ${displayIdent([...key].slice(0, 40).join(''))}`;
    }
    if (valueLength === 0 || valueLength > CFN_STACK_TAG_LIMITS.maxValueLength) {
      return `the value of stack tag ${displayIdent(key)} is ${valueLength} characters long (CloudFormation takes 1 to ${CFN_STACK_TAG_LIMITS.maxValueLength})`;
    }
  }
  return undefined;
}

/**
 * Runs before any AWS write: CloudFormation refuses these tags before it changes a resource.
 * cfn-verdict: stack-tags-cfn-limits (dated in scripts/cfn-verdicts.ts, #9296)
 */
export function refuseInvalidStackTags(
  stacks: readonly { stackName: string; tags?: Readonly<Record<string, string>> | undefined }[],
  override: Readonly<Record<string, string>> | undefined
): void {
  for (const stack of stacks) {
    const tags = override ?? stack.tags;
    if (tags === undefined) continue;
    const problem = stackTagsProblem(tags);
    if (problem === undefined) continue;
    const source =
      override !== undefined ? '--tags / cdk.json "tags"' : "the stack's tags (StackProps.tags)";
    throw markNonRetryable(
      invalid(
        `Stack ${displayStackName(stack.stackName)}: ${problem}, in ${source}. CloudFormation refuses such a stack; ` +
          'fix the tags and run the command again. Nothing has been published or provisioned.'
      )
    );
  }
}

export function resolveStackTagsOverride(
  cliArgs: readonly string[] | undefined,
  warn: (line: string) => void,
  cdkJson: { tags?: unknown } | null = loadCdkJson()
): Record<string, string> | undefined {
  const tags = parseTagsArgs(cliArgs, warn) ?? cdkJsonTags(cdkJson?.tags);
  return tags !== undefined && Object.keys(tags).length > 0 ? tags : undefined;
}
