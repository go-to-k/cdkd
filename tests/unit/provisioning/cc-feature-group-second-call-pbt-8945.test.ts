/**
 * Property twin of `AppliedIsNotFailed` (`specs/tla/failed-update-revert/CdkdFailedUpdateRevert.tla`,
 * go-to-k/cdkd#8945): an update SageMaker made succeeds once the group shows it, and one it did not
 * make keeps its failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import {
  FEATURE_GROUP_TYPE,
  settleSecondCallRefusal,
} from '../../../src/provisioning/cloud-control/feature-group-second-call.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8945);
const REFUSED = 'You can’t specify more than one action when you update a FeatureGroup.';
const throughput = (units: number) =>
  units === 0
    ? { ThroughputMode: 'OnDemand' }
    : { ThroughputMode: 'Provisioned', ProvisionedReadCapacityUnits: units };
const group = (features: readonly string[], ttl: number, units: number) => ({
  FeatureDefinitions: features.map((FeatureName) => ({ FeatureName, FeatureType: 'String' })),
  OnlineStoreConfig: {
    EnableOnlineStore: true,
    ...(ttl > 0 && { TtlDuration: { Unit: 'Days', Value: ttl } }),
  },
  ThroughputConfig: throughput(units),
});

describe('settleSecondCallRefusal (property twin of AppliedIsNotFailed, #8945)', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());

  it('holds over random updates', async () => {
    const side = fc.record({
      added: fc.subarray(['a', 'b', 'C', 'c']),
      ttl: fc.integer({ min: 0, max: 2 }),
      units: fc.integer({ min: 0, max: 2 }),
    });
    let made = 0;
    let kept = 0;
    await fc.assert(
      fc.asyncProperty(
        side,
        side,
        fc.integer({ min: 0, max: 24 }),
        fc.constantFrom(REFUSED, 'Access denied'),
        async (before, after, lag, message) => {
          const live = group(['id', ...before.added], before.ttl, before.units);
          const desired = group(['id', ...after.added], after.ttl, after.units);
          const added = after.added.filter((name) => !before.added.includes(name));
          const actions = [added.length > 0, before.ttl !== after.ttl, before.units !== after.units];
          const single = actions.filter(Boolean).length <= 1;
          // SageMaker keeps every feature, and makes one action or none.
          const next = single
            ? group(['id', ...before.added, ...added], after.ttl, after.units)
            : live;
          const failure = new CloudControlOperationFailedError(
            message,
            FEATURE_GROUP_TYPE,
            'G',
            'g',
            'InvalidRequest',
            'UPDATE'
          );
          let reads = 0;
          let shown: unknown;
          const outcome = await settleSecondCallRefusal(Promise.reject(failure), {
            logicalId: 'G',
            resourceType: FEATURE_GROUP_TYPE,
            patch: Object.keys(desired).map((name) => ({ op: 'replace', path: `/${name}`, value: 0 })),
            desired,
            read: () => Promise.resolve((shown = reads++ < lag ? live : next) as Record<string, unknown>),
            sleep: (ms) => {
              vi.setSystemTime(Date.now() + ms);
              return Promise.resolve();
            },
            debug: () => undefined,
          }).then(
            (event) => ({ event }),
            (error: unknown) => ({ error })
          );
          // 12 waits of 5 s are 13 reads; an unchanged group already shows everything.
          const inTime = lag <= 12 || !actions.some(Boolean);
          if (message === REFUSED && single && inTime) {
            made += 1;
            expect(outcome).toEqual({
              event: { OperationStatus: 'SUCCESS', ResourceModel: JSON.stringify(next) },
            });
            expect(shown).toEqual(next);
          } else {
            kept += 1;
            expect(outcome).toEqual({ error: failure });
            if (message !== REFUSED) expect(reads).toBe(0);
            else if (!single) expect(reads).toBe(1);
          }
        }
      ),
      { seed: SEED, numRuns: 500 }
    );
    expect(Math.min(made, kept)).toBeGreaterThan(20);
  });
});
