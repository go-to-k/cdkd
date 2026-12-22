const CHILD_ARN =
  /^(arn:[^:]+:lambda:[^:]+:\d{12}:web-function\/[^/]+)\/(revision|endpoint)\/([^/]+)$/;
import { deadlineSleep } from '../../deployment/resource-deadline.js';

export interface WebFunctionChildArn {
  functionArn: string;
  childId: string;
}

export function parseWebFunctionChildArn(
  arn: string,
  kind: 'revision' | 'endpoint'
): WebFunctionChildArn | undefined {
  const match = CHILD_ARN.exec(arn);
  if (!match || match[2] !== kind) return undefined;
  return { functionArn: match[1]!, childId: match[3]! };
}

export function webFunctionNameOfArn(functionArn: string): string {
  return functionArn.slice(functionArn.lastIndexOf('/') + 1);
}

export function recordedFunctionNameSpelling(recorded: unknown, liveFunctionArn: string): string {
  if (
    typeof recorded === 'string' &&
    (recorded === liveFunctionArn || recorded === webFunctionNameOfArn(liveFunctionArn))
  ) {
    return recorded;
  }
  return liveFunctionArn;
}

/**
 * AWS fills undeclared defaults and drift compares nested objects whole, so project the live value
 * onto the recorded shape.
 */
export function projectOntoRecorded(recorded: unknown, live: unknown): unknown {
  if (!isPlainRecord(recorded) || !isPlainRecord(live)) return live;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(recorded)) {
    if (!Object.prototype.hasOwnProperty.call(live, key)) continue;
    out[key] = projectOntoRecorded(recorded[key], live[key]);
  }
  return out;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const LAMBDA_WEB_POLL_INTERVAL_MS = 500;
export const LAMBDA_WEB_MAX_POLL_ATTEMPTS = 1200;
export const READ_AFTER_CREATE_GRACE_POLLS = 10;

export function sleep(ms: number): Promise<void> {
  return deadlineSleep(ms);
}
