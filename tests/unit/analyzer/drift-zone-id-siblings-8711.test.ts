/**
 * go-to-k/cdkd#8711: an `AWS::EC2::Volume` declaring its multi-AZ standby by
 * `AvailabilityZone` is read back with the zone's `AvailabilityZoneId` beside
 * it. That second spelling of the same zone is not drift, and a deploy's
 * settle proof does not keep the property unsettled over it, while a standby
 * moved to another zone still is drift.
 *
 * Driven through each entry point that compares the list: the drift
 * comparison (`compareDriftReadback`), the `--revert` verification
 * (`sentDiffPaths`) and a deploy's settle proof after an update
 * (`unsettledAfterUpdate`). The class over every registry position is
 * `drift-zone-id-siblings-population-8711.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { stripZoneIdSiblings } from '../../../src/analyzer/drift-zone-id-siblings.js';
import { compareDriftReadback } from '../../../src/cli/commands/drift/compare.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const TYPE = 'AWS::EC2::Volume';
/** Where the comparator reports a standby difference. */
const LIST = 'MultiAvailabilityZoneConfiguration.StandbyAvailabilityZones';

/** The fixture's StandbyOmit volume once its standby declaration is restored. */
const template = (standby: Record<string, unknown> = { AvailabilityZone: 'us-east-1b' }) => ({
  AvailabilityZone: 'us-east-1a',
  VolumeType: 'gp3',
  Size: 2,
  Encrypted: true,
  MultiAvailabilityZoneConfiguration: {
    ConfigurationType: 'multi-az-1',
    StandbyAvailabilityZones: [standby],
  },
});

/** The Cloud Control read the integ logged. */
const liveRead = (
  standby: Record<string, unknown> = { AvailabilityZoneId: 'use1-az2', AvailabilityZone: 'us-east-1b' }
) => ({
  ...template(),
  AvailabilityZoneId: 'use1-az1',
  VolumeId: 'vol-0123',
  MultiAvailabilityZoneConfiguration: {
    ConfigurationType: 'multi-az-1',
    StandbyAvailabilityZones: [standby],
  },
});

async function driftPaths(
  properties: Record<string, unknown>,
  aws: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): Promise<string[]> {
  const outcomes: Array<{ kind: string; changes?: Array<{ path: string }> }> = [];
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  await compareDriftReadback({
    region: 'us-east-1',
    resolvePrincipalUniqueId: () => Promise.resolve(undefined),
    outcomes: outcomes as never,
    logger: logger as never,
    secretResolvers: {} as never,
    producerRegions: { regions: [], complete: true },
    stackSecretNames: new Map(),
    resource: {
      resourceType: TYPE,
      physicalId: 'vol-0123',
      properties,
      ...(observedProperties && { observedProperties }),
      attributes: {},
    } as never,
    logicalId: 'StandbyOmit',
    provider: {} as never,
    secrets: new Map(),
    printing: new Map(),
    aws,
    readOnlyPathsLookup: Promise.resolve(['VolumeId']),
  });
  expect(outcomes).toHaveLength(1);
  return (outcomes[0]!.changes ?? []).map((c) => c.path);
}

const MOVED = { AvailabilityZoneId: 'use1-az4', AvailabilityZone: 'us-east-1c' };

describe('cdkd drift on a multi-AZ volume (#8711)', () => {
  it('is clean when AWS reads the declared standby zone back with its zone id', async () => {
    expect(await driftPaths(template(), liveRead())).toEqual([]);
  });

  it('reports a standby moved to another zone', async () => {
    expect(await driftPaths(template(), liveRead(MOVED))).toEqual([LIST]);
  });

  it('on an observed baseline captured without the zone id, stays clean', async () => {
    const observed = liveRead({ AvailabilityZone: 'us-east-1b' });
    expect(await driftPaths(template(), liveRead(), observed)).toEqual([]);
    expect(await driftPaths(template(), liveRead(MOVED), observed)).toEqual([LIST]);
  });

  it('compares the zone id alone when the template declares the standby by id', async () => {
    const byId = template({ AvailabilityZoneId: 'use1-az2' });
    expect(await driftPaths(byId, liveRead())).toEqual([]);
    expect(await driftPaths(byId, liveRead(MOVED))).toEqual([LIST]);
  });

  it('compares both spellings when the template declares both', async () => {
    const both = template({ AvailabilityZone: 'us-east-1b', AvailabilityZoneId: 'use1-az2' });
    expect(await driftPaths(both, liveRead())).toEqual([]);
    const idOnlyMoved = liveRead({ AvailabilityZone: 'us-east-1b', AvailabilityZoneId: 'use1-az9' });
    expect(await driftPaths(both, idOnlyMoved)).toEqual([LIST]);
  });
});

describe('cdkd drift --revert verification (#8711)', () => {
  it('passes a standby AWS echoes with its zone id', () => {
    expect(
      sentDiffPaths(template(), liveRead(), ['MultiAvailabilityZoneConfiguration'], {}, TYPE, template())
    ).toEqual([]);
  });

  it('fails a standby AWS did not move', () => {
    expect(
      sentDiffPaths(
        template(),
        liveRead(MOVED),
        ['MultiAvailabilityZoneConfiguration'],
        {},
        TYPE,
        template()
      )
    ).toEqual([LIST]);
  });
});

describe("a deploy's settle proof after an update (#8711)", () => {
  const settle = (live: Record<string, unknown>): Promise<string[]> =>
    unsettledAfterUpdate({
      provider: { readCurrentState: () => Promise.resolve(live) } as never,
      logicalId: 'StandbyOmit',
      physicalId: 'vol-0123',
      resourceType: TYPE,
      recordedProperties: template(),
      names: new Set(['MultiAvailabilityZoneConfiguration']),
      desired: template(),
    });

  it('proves the restored standby settled when AWS holds it with its zone id', async () => {
    expect(await settle(liveRead())).toEqual([]);
  });

  it('keeps it unsettled while AWS holds another zone', async () => {
    expect(await settle(liveRead(MOVED))).toEqual(['MultiAvailabilityZoneConfiguration']);
  });
});

describe('stripZoneIdSiblings', () => {
  it('returns its input by identity when nothing applies', () => {
    const declared = template();
    expect(stripZoneIdSiblings(declared, TYPE, declared)).toBe(declared);
    const other = liveRead();
    expect(stripZoneIdSiblings(other, 'AWS::S3::Bucket', {})).toBe(other);
  });

  it('leaves top-level members and a shape the path does not describe alone', () => {
    const read = liveRead();
    expect(stripZoneIdSiblings(read, TYPE, template())).toMatchObject({
      AvailabilityZone: 'us-east-1a',
      AvailabilityZoneId: 'use1-az1',
    });
    const notAList = { MultiAvailabilityZoneConfiguration: { StandbyAvailabilityZones: {} } };
    expect(stripZoneIdSiblings(notAList, TYPE, {})).toBe(notAList);
  });

  it('drops the zone id from two reads when nothing is declared', () => {
    expect(stripZoneIdSiblings(liveRead(), TYPE, undefined)).toEqual(
      liveRead({ AvailabilityZone: 'us-east-1b' })
    );
  });

  it('keeps a spelling one element of the list declares in every element', () => {
    const declared = {
      MultiAvailabilityZoneConfiguration: {
        StandbyAvailabilityZones: [
          { AvailabilityZone: 'us-east-1b' },
          { AvailabilityZone: 'us-east-1c', AvailabilityZoneId: 'use1-az4' },
        ],
      },
    };
    const read = liveRead();
    expect(stripZoneIdSiblings(read, TYPE, declared)).toBe(read);
  });

  it('does not mutate the bag it strips', () => {
    const read = liveRead();
    const before = JSON.stringify(read);
    stripZoneIdSiblings(read, TYPE, template());
    expect(JSON.stringify(read)).toBe(before);
  });

  it('the comparator core strips only with a resource type', () => {
    expect(
      calculateResourceDrift(template(), liveRead(), {
        resourceType: TYPE,
        declaredProperties: template(),
      })
    ).toEqual([]);
    expect(calculateResourceDrift(template(), liveRead()).map((c) => c.path)).toEqual([LIST]);
  });
});
