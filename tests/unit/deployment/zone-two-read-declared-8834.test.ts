/**
 * go-to-k/cdkd#8834: the deploy's checks that compare two READS pass the
 * template's properties to the comparator, so #8711's zone fold keeps the
 * declared spelling on both sides. An `AWS::EC2::Volume` declaring its standby
 * by `AvailabilityZoneId` has an `--accept`ed baseline holding the id alone,
 * while a fresh read holds both spellings.
 *
 * Each side folds under the template its value was written under. Driven
 * through both entry points: the unapplied-key check after an in-place update
 * (`unappliedSentKeys`, the baseline's = previous template) and a rollback
 * revert's settle check over a restored snapshot (`unsettledAfterUpdate` with
 * `restoredObserved`; an SDK-route branch, pinned here at the function since
 * the Volume itself routes through Cloud Control). The
 * fence over every typed comparator caller is
 * `drift-declared-properties-callers-8834.test.ts`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { unappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::EC2::Volume';
const KEY = 'MultiAvailabilityZoneConfiguration';
type Bag = Record<string, unknown>;

const volume = (standby: Bag): Bag => ({
  AvailabilityZone: 'us-east-1a',
  VolumeType: 'gp3',
  Size: 2,
  [KEY]: { ConfigurationType: 'multi-az-1', StandbyAvailabilityZones: [standby] },
});
const byId = (id: string) => volume({ AvailabilityZoneId: id });
const byName = (name: string) => volume({ AvailabilityZone: name });
const read = (id: string, name: string) => volume({ AvailabilityZoneId: id, AvailabilityZone: name });

describe("the deploy's unapplied-key check (#8834)", () => {
  const record = (properties: Bag) =>
    ({
      resourceType: TYPE,
      physicalId: 'vol-0123',
      provisionedBy: 'cc-api',
      properties,
      // What `cdkd drift --accept` persisted for an id-declared standby.
      observedProperties: byId('use1-az2'),
    }) as never;
  const provider = { readCurrentState: () => Promise.resolve({}) } as never;
  const check = (readback: Bag) =>
    unappliedSentKeys({
      provider,
      prior: record(byId('use1-az2')),
      record: record(byId('use1-az4')),
      readback,
    });

  it('names the standby unapplied while AWS still holds the old zone in both spellings', async () => {
    await expect(check(read('use1-az2', 'us-east-1b'))).resolves.toEqual([KEY]);
  });

  it('names nothing once AWS holds the new zone', async () => {
    await expect(check(read('use1-az4', 'us-east-1c'))).resolves.toEqual([]);
  });

  it("folds under the baseline's template across a name-to-id switch", async () => {
    // The baseline was accepted under a template naming the zone; this update
    // declares it by id. Folding the read under the NEW template would drop
    // the name and read the unchanged zone as moved.
    const switched = (readback: Bag) =>
      unappliedSentKeys({
        provider,
        prior: { ...(record(byName("us-east-1b")) as Bag), observedProperties: byName("us-east-1b") } as never,
        record: record(byId('use1-az4')),
        readback,
      });
    await expect(switched(read('use1-az2', 'us-east-1b'))).resolves.toEqual([KEY]);
    await expect(switched(read('use1-az4', 'us-east-1c'))).resolves.toEqual([]);
  });
});

describe("a rollback revert's settle check over a restored snapshot (#8834)", () => {
  const settle = (live: Bag, restoredObserved: Bag = byName('us-east-1a'), forwardProperties: Bag = byId('use1-az2')) =>
    unsettledAfterUpdate({
      provider: { readCurrentState: async () => live } as never,
      logicalId: 'Vol',
      physicalId: 'vol-0123',
      resourceType: TYPE,
      recordedProperties: {},
      names: new Set([KEY]),
      // The restored record omits the standby; the forward template declared it by id.
      desired: { AvailabilityZone: 'us-east-1a', VolumeType: 'gp3', Size: 2 },
      restoredObserved,
      forwardProperties,
    });

  it('keeps the name unsettled while AWS still holds the forward zone', async () => {
    await expect(settle(read('use1-az2', 'us-east-1b'))).resolves.toEqual([KEY]);
  });

  it('settles it once AWS holds the restored zone', async () => {
    await expect(settle(read('use1-az1', 'us-east-1a'))).resolves.toEqual([]);
  });

  it('folds the restored snapshot under the restored template, not the forward one', async () => {
    // The restored record omits the standby, so an `--accept` under it kept
    // the zone NAME; the forward template spelled the same zone by id.
    const restoredName = byName('us-east-1a');
    const forwardSameZone = byId('use1-az1');
    await expect(settle(read('use1-az1', 'us-east-1a'), restoredName, forwardSameZone)).resolves.toEqual([]);
  });
});
