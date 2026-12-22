/**
 * CloudFormation rejects an Output Value that evaluates to AWS::NoValue. Judge only certain
 * conditions, never ones assumed false.
 */

import type { TemplateOutput } from '../types/resource.js';
import { displayIdent } from '../utils/display-safe.js';
import { conditionsAssumedFalse } from './assumed-conditions.js';
import { isOutputSuppressedByCondition } from './outputs-export-alias.js';
import { markNonRetryable } from './retryable-errors.js';

function selectsNoValue(
  value: unknown,
  conditions: Record<string, boolean>,
  assumed: ReadonlySet<string>,
  depth = 0
): boolean {
  if (depth > 64 || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const record = value as Record<string, unknown>;
  if (keys[0] === 'Ref') return record['Ref'] === 'AWS::NoValue';
  if (keys[0] !== 'Fn::If') return false;
  const args = record['Fn::If'];
  if (!Array.isArray(args) || args.length !== 3 || typeof args[0] !== 'string') return false;
  if (!Object.hasOwn(conditions, args[0]) || assumed.has(args[0])) return false;
  return selectsNoValue(conditions[args[0]] ? args[1] : args[2], conditions, assumed, depth + 1);
}

export function refuseNoValueOutputs(
  outputs: Record<string, TemplateOutput> | undefined,
  conditions: Record<string, boolean>
): void {
  if (!outputs || typeof outputs !== 'object') return;
  const assumed = conditionsAssumedFalse(conditions);
  const offending = Object.entries(outputs)
    .filter(([, output]) => output !== null && typeof output === 'object')
    .filter(([, output]) => !isOutputSuppressedByCondition(output, conditions))
    .filter(([, output]) => selectsNoValue(output.Value, conditions, assumed))
    .map(([name]) => displayIdent(name));
  if (offending.length === 0) return;
  // Non-retryable: the message carries template-controlled names a substring classifier could read
  // as transient.
  throw markNonRetryable(
    new Error(
      `Output ${offending.join(', ')} evaluates to AWS::NoValue, and CloudFormation rejects ` +
        `the template for it ("The Value field of every Outputs member must evaluate to a ` +
        `String") before creating anything. To publish an Output only sometimes, give it a ` +
        `Condition instead of selecting AWS::NoValue in its Value.`
    )
  );
}
