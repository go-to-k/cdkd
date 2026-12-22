import { performance } from 'node:perf_hooks';
import { abortableSleep, deferReadiness } from './deferred-readiness.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

/**
 * IAM propagates late, and a CDK Provider invoke that outruns it can stall for 300s; 10s is
 * measured, not documented.
 */
export const IAM_PROPAGATION_SETTLE_MS = 10_000;

export const iamPropagationSettleClock = { now: (): number => performance.now() };

/** Call only after the IAM write succeeds; only downstream custom resources wait. */
export function deferIamPropagationSettle(
  logicalId: string,
  resourceType: string,
  physicalId: string
): void {
  const settledAt = iamPropagationSettleClock.now() + IAM_PROPAGATION_SETTLE_MS;
  const remainingMs = (): number => Math.max(0, settledAt - iamPropagationSettleClock.now());
  deferReadiness(
    logicalId,
    resourceType,
    physicalId,
    (signal) => abortableSleep((ms) => deadlineSleep(ms), remainingMs(), signal),
    { kind: 'iam-propagation', remainingMs }
  );
}
