import { isDeepStrictEqual } from 'node:util';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { markNonRetryable } from '../deployment/retryable-errors.js';
import type { JsonPatchOp } from './json-patch-generator.js';

const DETECTOR_TYPE = 'AWS::GuardDuty::Detector';

const READ_BACK_KEYS = ['Features', 'DataSources'] as const;

/**
 * UpdateDetector refuses DataSources with Features, or both runtime features, so read-back values
 * must be replaced, removed or narrowed.
 */
export function withGuardDutyDetectorReadBackOps(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  readback?: { previous: Record<string, unknown> }
): JsonPatchOp[] {
  if (resourceType !== DETECTOR_TYPE || patch.length === 0) return patch;

  let out = patch;
  if (readback) {
    out = patch.map((op) =>
      op.path === '/Features' ? narrowToChangedFeatures(op, readback.previous['Features']) : op
    );
    if (out.some((op) => op.path === '/Features' && op.op !== 'remove')) {
      out = out.map((op) =>
        op.path === '/DataSources' ? { op: 'remove', path: '/DataSources' } : op
      );
    }
  }

  const extra: JsonPatchOp[] = [];
  for (const key of READ_BACK_KEYS) {
    if (out.some((op) => op.path === `/${key}`)) continue;
    // `remove` fails if the read model lacks the key. Both keys were present on every read
    // measured, but only in us-east-1 and us-west-2.
    if (readback) {
      if (Object.prototype.hasOwnProperty.call(readback.previous, key)) {
        extra.push({ op: 'remove', path: `/${key}` });
      }
      continue;
    }
    extra.push(
      Object.prototype.hasOwnProperty.call(desired, key)
        ? { op: 'add', path: `/${key}`, value: desired[key] }
        : { op: 'remove', path: `/${key}` }
    );
  }
  return extra.length === 0 && out === patch ? patch : [...out, ...extra];
}

function narrowToChangedFeatures(op: JsonPatchOp, current: unknown): JsonPatchOp {
  if (!Array.isArray(op.value) || !Array.isArray(current)) return op;
  const byName = new Map<string | undefined, unknown>();
  for (const entry of current) byName.set(featureName(entry), entry);
  const changed: unknown[] = [];
  for (const entry of op.value as unknown[]) {
    const name = featureName(entry);
    if (name === undefined) return op;
    if (!isDeepStrictEqual(entry, byName.get(name))) changed.push(entry);
  }
  if (changed.length === 0) {
    throw markNonRetryable(
      new Error(
        'cannot revert Features: the live list differs from the recorded baseline only in the ' +
          'order of its entries or in entries GuardDuty added, which UpdateDetector cannot undo, ' +
          `so nothing on this detector was reverted. ${cdkdRemedy('cdkd drift', '--accept')} would record the live ` +
          'list, but it records the live value of EVERY drifted property of the stack, not only ' +
          'Features: revert any other drift on this detector first (for example with ' +
          'aws guardduty update-detector), then run it.'
      )
    );
  }
  return { ...op, value: changed };
}

function featureName(entry: unknown): string | undefined {
  const name = (entry as Record<string, unknown> | null | undefined)?.['Name'];
  return typeof name === 'string' ? name : undefined;
}
