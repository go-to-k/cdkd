/** Changes the service has no API for, which Cloud Control still reports as applied. */
import { isDeepStrictEqual } from 'node:util';
import type { ResourceUpdateResult, UpdateContext } from '../../types/resource.js';
import type { UnappliedPath } from './unapplied-update.js';

/**
 * Add a pair only when the service's update API has no such parameter and CloudFormation was
 * measured to complete with the old value kept: a pair here is never sent again.
 */
const NEVER_APPLIED: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::KinesisAnalyticsV2::Application', new Set(['ApplicationDescription'])],
]);

export function neverAppliesUpdate(resourceType: string, key: string): boolean {
  return NEVER_APPLIED.get(resourceType)?.has(key) ?? false;
}

type Bag = Readonly<Record<string, unknown>>;

/** `unapplied` less what AWS cannot change. A revert keeps it: it must not report success. */
export function withoutNeverApplied(
  resourceType: string,
  unapplied: UnappliedPath[],
  sides: { previous: Bag; desired: Bag; live: Bag | undefined },
  update: {
    logicalId: string;
    context: Pick<UpdateContext, 'desiredFromAwsReadback'> | undefined;
    warn: (message: string) => void;
  }
): UnappliedPath[] {
  const keys = NEVER_APPLIED.get(resourceType);
  if (keys === undefined || update.context?.desiredFromAwsReadback === true) return unapplied;
  // The record can hold an earlier value AWS did not take, so `previous` need not be the live one.
  const kept = [...keys].filter((key) => {
    const { previous, desired, live } = sides;
    return (
      !isDeepStrictEqual(desired[key], previous[key]) &&
      live !== undefined &&
      !isDeepStrictEqual(desired[key], live[key])
    );
  });
  if (kept.length > 0) {
    update.warn(
      `${update.logicalId} (${resourceType}): AWS cannot change ${kept.join(', ')} of an existing resource, so it keeps the value it has, as with CloudFormation. cdkd does not send it again. To apply the new value, replace the resource (for example by changing its logical id).`
    );
  }
  return unapplied.filter((path) => !keys.has(path[0]!));
}

/** Vouches for an unsettled name AWS cannot change, which no read could ever confirm. */
export function withNeverAppliedSettled<R extends ResourceUpdateResult>(
  resourceType: string,
  result: R,
  context: UpdateContext | undefined
): R {
  const names = [...(context?.unsettledProperties ?? [])].filter((name) =>
    neverAppliesUpdate(resourceType, name)
  );
  if (names.length === 0 || context?.desiredFromAwsReadback === true) return result;
  return { ...result, confirmedLists: [...(result.confirmedLists ?? []), ...names] };
}
