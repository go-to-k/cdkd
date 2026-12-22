import { describe, expect, it } from 'vite-plus/test';
import {
  LocalInvokeResolutionError,
  resolveLambdaLayers,
} from '../../../src/local/lambda-resolver.js';
import {
  PARTITION_TABLE,
  derivePartitionAndUrlSuffix,
} from '../../../src/utils/aws-partition.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

const ACCOUNT = '111122223333';

const STACK: StackInfo = {
  stackName: 'ArnLayerStack',
  displayName: 'ArnLayerStack',
  artifactId: 'ArnLayerStack',
  template: { Resources: {} },
  dependencyNames: [],
};

type Verdict =
  | { accepted: true; region: string; accountId: string; name: string; version: string }
  | { accepted: false; message: string };

function callerVerdict(arn: string): Verdict {
  try {
    const layers = resolveLambdaLayers(STACK, 'Fn', { Layers: [arn] });
    const layer = layers[0]!;
    if (layer.kind !== 'arn') return { accepted: false, message: `resolved as ${layer.kind}` };
    return {
      accepted: true,
      region: layer.region,
      accountId: layer.accountId,
      name: layer.name,
      version: layer.version,
    };
  } catch (e) {
    if (e instanceof LocalInvokeResolutionError) return { accepted: false, message: e.message };
    throw e;
  }
}

/** The superseded pattern, verbatim, as the differential baseline; do not fix its defects. */
const OLD_PATTERN =
  /^arn:(aws|aws-cn|aws-us-gov):lambda:([a-z]{2}-(?:[a-z]+-){1,2}\d+):(\d{12}):layer:([A-Za-z0-9_-]+):(\d+)$/;

function oldVerdict(arn: string): Verdict {
  const m = OLD_PATTERN.exec(arn);
  if (!m) return { accepted: false, message: 'old: no match' };
  return { accepted: true, region: m[2]!, accountId: m[3]!, name: m[4]!, version: m[5]! };
}

/**
 * Hand-written on purpose: the oracle must not take these from `derivePartitionAndUrlSuffix`, or
 * it would agree with the implementation by construction.
 */
const EXPECTED_PARTITION_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['cn-', 'aws-cn'],
  ['us-gov-', 'aws-us-gov'],
  ['us-iso-', 'aws-iso'],
  ['us-isob-', 'aws-iso-b'],
  ['us-isof-', 'aws-iso-f'],
  ['eu-isoe-', 'aws-iso-e'],
  ['eusc-', 'aws-eusc'],
];

function expectedPartition(region: string): string {
  for (const [prefix, partition] of EXPECTED_PARTITION_PREFIXES) {
    if (region.startsWith(prefix)) return partition;
  }
  return 'aws';
}

function isRegionShaped(region: string): boolean {
  const tokens = region.split('-');
  if (tokens.length < 3) return false;
  const first = tokens[0]!;
  const last = tokens[tokens.length - 1]!;
  if (!/^[a-z]{2,}$/.test(first)) return false;
  if (!/^[0-9]+$/.test(last)) return false;
  return tokens.slice(1, -1).every((t) => /^[a-z]+$/.test(t));
}

function intendedAccept(arn: string): boolean {
  const parts = arn.split(':');
  if (parts.length !== 8) return false;
  const [literal, partition, service, region, account, keyword, name, version] = parts as string[];
  if (literal !== 'arn' || service !== 'lambda' || keyword !== 'layer') return false;
  if (!/^[a-z][a-z0-9-]*$/.test(partition!)) return false;
  if (!isRegionShaped(region!)) return false;
  if (expectedPartition(region!) !== partition) return false;
  if (!/^\d{12}$/.test(account!)) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(name!)) return false;
  if (!/^\d+$/.test(version!)) return false;
  return true;
}

const PARTITIONS = [
  'aws',
  'aws-cn',
  'aws-us-gov',
  'aws-iso',
  'aws-iso-b',
  'aws-iso-e',
  'aws-iso-f',
  'aws-eusc',
  'aws-bogus',
  'notaws',
];

const REGIONS = [
  'us-east-1',
  'eu-west-1',
  'ap-southeast-7',
  'mx-central-1',
  'il-central-1',
  'ca-west-1',
  'cn-north-1',
  'cn-northwest-1',
  'us-gov-west-1',
  'us-gov-east-1',
  'us-iso-east-1',
  'us-iso-west-1',
  'us-isob-east-1',
  'eu-isoe-west-1',
  'us-isof-south-1',
  'us-isof-east-1',
  'eusc-de-east-1',
  'zz-nowhere-9',
  'abcd-ef-gh-1',
  'us-central-north-east-1',
  'us-east',
  'useast1',
  'u-east-1',
  'US-EAST-1',
  'us-east-1-1',
  'us--east-1',
  '',
  'evil.example.com#',
];

function malformedVariants(): string[] {
  const bases = [
    ['aws', 'us-east-1'],
    ['aws-cn', 'cn-north-1'],
    ['aws-eusc', 'eusc-de-east-1'],
    ['aws-iso-b', 'us-isob-east-1'],
  ] as const;
  const out: string[] = [];
  for (const [p, r] of bases) {
    out.push(
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:function:MyLayer:1`,
      `arn:${p}:s3:${r}:${ACCOUNT}:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:latest`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1:2`,
      `arn:${p}:lambda:${r}:11112222333:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:1111222233334:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:not-an-account:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer::1`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:My.Layer:1`,
      `ARN:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1`,
      `${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1`,
      ` arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1`,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1 `,
      `arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1\n`,
      `arn::lambda:${r}:${ACCOUNT}:layer:MyLayer:1`
    );
  }
  return out;
}

function inputSpace(): string[] {
  const out: string[] = [];
  for (const p of PARTITIONS) {
    for (const r of REGIONS) {
      out.push(`arn:${p}:lambda:${r}:${ACCOUNT}:layer:MyLayer:1`);
    }
  }
  out.push(...malformedVariants());
  return out;
}

describe('layer-ARN classifier: differential fence vs the pre-#2143 pattern', () => {
  it('no PARTITION_TABLE row carries the commercial partition', () => {
    expect(PARTITION_TABLE.filter((row) => row.partition === 'aws')).toEqual([]);
    expect(PARTITION_TABLE.length).toBeGreaterThanOrEqual(7);
  });

  it("`derived !== 'aws'` equals a PARTITION_TABLE walk, for every region in the pool", () => {
    const disagreements: string[] = [];
    for (const region of REGIONS) {
      const walk = PARTITION_TABLE.some((row) => region.startsWith(row.prefix));
      const viaDerived = derivePartitionAndUrlSuffix(region).partition !== 'aws';
      if (walk !== viaDerived) disagreements.push(`${region}: walk=${walk} derived=${viaDerived}`);
    }
    expect(disagreements).toEqual([]);
    const hits = REGIONS.filter((r) => derivePartitionAndUrlSuffix(r).partition !== 'aws');
    expect(hits.length).toBeGreaterThanOrEqual(8);
    expect(REGIONS.length - hits.length).toBeGreaterThanOrEqual(8);
  });

  it('the oracle prefix table still matches PARTITION_TABLE', () => {
    expect([...EXPECTED_PARTITION_PREFIXES].sort()).toEqual(
      PARTITION_TABLE.map((r) => [r.prefix, r.partition] as const)
        .map((r) => [...r])
        .sort()
    );
  });

  it('every difference falls in an enumerated intended class, and each class has coverage', () => {
    const inputs = inputSpace();
    expect(inputs.length).toBeGreaterThanOrEqual(150);

    const newlyAccepted: string[] = [];
    const newlyRejected: string[] = [];
    const fieldDrift: string[] = [];
    const bothAccepted: string[] = [];
    const bothRejected: string[] = [];

    for (const arn of inputs) {
      const oldV = oldVerdict(arn);
      const newV = callerVerdict(arn);

      if (oldV.accepted && newV.accepted) {
        bothAccepted.push(arn);
        if (
          oldV.region !== newV.region ||
          oldV.accountId !== newV.accountId ||
          oldV.name !== newV.name ||
          oldV.version !== newV.version
        ) {
          fieldDrift.push(arn);
        }
        continue;
      }
      if (!oldV.accepted && !newV.accepted) {
        bothRejected.push(arn);
        continue;
      }
      // Bucket by the new code's verdict, not input shape, so rejecting everything cannot pass.
      if (newV.accepted) newlyAccepted.push(arn);
      else newlyRejected.push(arn);
    }

    expect(fieldDrift).toEqual([]);

    expect(newlyAccepted.filter((a) => !intendedAccept(a))).toEqual([]);

    expect(newlyRejected.filter((a) => intendedAccept(a))).toEqual([]);

    // Assert the source pools too, since control bases duplicate some cells; containment, not
    // exact lists, on purpose.
    expect(REGIONS.filter((r) => r.startsWith('eusc-')).length).toBeGreaterThanOrEqual(1);
    expect(REGIONS.filter((r) => r.split('-').length > 4).length).toBeGreaterThanOrEqual(1);
    for (const p of ['aws-iso', 'aws-iso-b', 'aws-iso-e', 'aws-iso-f', 'aws-eusc']) {
      expect(PARTITIONS).toContain(p);
    }

    const a1 = new Set(
      newlyAccepted.map((a) => a.split(':')[1]!).filter((p) => p !== 'aws' && p !== 'aws-cn' && p !== 'aws-us-gov')
    );
    expect([...a1].sort()).toEqual(['aws-eusc', 'aws-iso', 'aws-iso-b', 'aws-iso-e', 'aws-iso-f']);

    expect(newlyAccepted.filter((a) => a.split(':')[3]!.startsWith('eusc-')).length).toBeGreaterThanOrEqual(1);

    expect(
      newlyAccepted.filter((a) => a.split(':')[3]!.split('-').length > 4).length
    ).toBeGreaterThanOrEqual(1);

    expect(newlyRejected.length).toBeGreaterThanOrEqual(10);
    expect(
      newlyRejected.filter((a) => {
        const parts = a.split(':');
        return expectedPartition(parts[3]!) !== parts[1]!;
      }).length
    ).toBe(newlyRejected.length);

    expect(bothAccepted.length).toBeGreaterThanOrEqual(10);
    expect(bothRejected.length).toBeGreaterThanOrEqual(60);
  });
});

describe('layer-ARN parse through the real caller (issue #2143)', () => {
  const CASES: ReadonlyArray<readonly [string, string]> = [
    ['aws', 'us-east-1'],
    ['aws-cn', 'cn-north-1'],
    ['aws-us-gov', 'us-gov-west-1'],
    ['aws-iso', 'us-iso-east-1'],
    ['aws-iso-b', 'us-isob-east-1'],
    ['aws-iso-e', 'eu-isoe-west-1'],
    ['aws-iso-f', 'us-isof-south-1'],
    ['aws-eusc', 'eusc-de-east-1'],
  ];

  it('covers all eight partitions', () => {
    expect(CASES.length).toBe(PARTITION_TABLE.length + 1);
  });

  for (const [partition, region] of CASES) {
    it(`resolves a layer ARN in ${partition} (${region})`, () => {
      const arn = `arn:${partition}:lambda:${region}:${ACCOUNT}:layer:MyLayer:7`;
      expect(callerVerdict(arn)).toEqual({
        accepted: true,
        region,
        accountId: ACCOUNT,
        name: 'MyLayer',
        version: '7',
      });
    });
  }

  it('resolves the European Sovereign Cloud region (four-letter first token)', () => {
    const arn = `arn:aws-eusc:lambda:eusc-de-east-1:${ACCOUNT}:layer:Sovereign:1`;
    const v = callerVerdict(arn);
    expect(v.accepted).toBe(true);
    expect(v.accepted && v.region).toBe('eusc-de-east-1');
  });

  it('resolves a region with three interior hyphen groups (past the old {1,2} cap)', () => {
    const arn = `arn:aws:lambda:us-central-north-east-1:${ACCOUNT}:layer:MyLayer:1`;
    const v = callerVerdict(arn);
    expect(v.accepted).toBe(true);
    expect(v.accepted && v.region).toBe('us-central-north-east-1');
  });

  it('resolves an unknown-prefix region to the commercial partition', () => {
    const v = callerVerdict(`arn:aws:lambda:zz-nowhere-9:${ACCOUNT}:layer:MyLayer:1`);
    expect(v.accepted).toBe(true);
  });
});

describe('layer-ARN negative controls (must still be REJECTED)', () => {
  const REJECTED: ReadonlyArray<readonly [string, string]> = [
    ['partition/region mismatch (China partition, commercial region)', `arn:aws-cn:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['partition/region mismatch (commercial partition, China region)', `arn:aws:lambda:cn-north-1:${ACCOUNT}:layer:MyLayer:1`],
    ['partition/region mismatch (GovCloud partition, commercial region)', `arn:aws-us-gov:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['unknown-prefix region claiming a non-commercial partition', `arn:aws-eusc:lambda:zz-nowhere-9:${ACCOUNT}:layer:MyLayer:1`],
    ['a partition string that is not a partition', `arn:aws-bogus:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['wrong service', `arn:aws:s3:us-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['wrong keyword (function, not layer)', `arn:aws:lambda:us-east-1:${ACCOUNT}:function:MyFn:1`],
    ['unversioned', `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:MyLayer`],
    ['non-numeric version', `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:latest`],
    ['13-digit account id', `arn:aws:lambda:us-east-1:1111222233334:layer:MyLayer:1`],
    ['upper-case region', `arn:aws:lambda:US-EAST-1:${ACCOUNT}:layer:MyLayer:1`],
    ['region carrying a host delimiter', `arn:aws:lambda:evil.example.com#:${ACCOUNT}:layer:MyLayer:1`],
    ['region with no numeric suffix', `arn:aws:lambda:us-east:${ACCOUNT}:layer:MyLayer:1`],
    ['one-letter region first token', `arn:aws:lambda:u-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['empty partition', `arn::lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1`],
    ['trailing newline', `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1\n`],
  ];

  for (const [label, arn] of REJECTED) {
    it(`rejects ${label}`, () => {
      const v = callerVerdict(arn);
      expect(v.accepted).toBe(false);
      expect(v.accepted === false && v.message).toContain('cdkd cannot resolve locally');
    });
  }

  it('states membership as fact when PARTITION_TABLE matches the region', () => {
    const v = callerVerdict(`arn:aws:lambda:eusc-de-east-1:${ACCOUNT}:layer:MyLayer:1`);
    expect(v.accepted).toBe(false);
    expect(v.accepted === false && v.message).toContain(
      "The partition 'aws' does not match region 'eusc-de-east-1', which is in partition 'aws-eusc'."
    );
  });

  it('names the FALLBACK, not a membership claim, when no table prefix matches', () => {
    const v = callerVerdict(`arn:aws-cn:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:1`);
    expect(v.accepted).toBe(false);
    const message = v.accepted === false ? v.message : '';
    expect(message).toContain(
      "The partition 'aws-cn' does not match region 'us-east-1': no partition prefix matches " +
        "that region, so cdkd resolves it to the commercial partition 'aws'."
    );
    expect(message).not.toContain('cdkd knows');
  });

  it('does not claim a hypothetical future partition region is commercial', () => {
    const v = callerVerdict(`arn:aws-iso-g:lambda:us-isog-east-1:${ACCOUNT}:layer:MyLayer:1`);
    expect(v.accepted).toBe(false);
    const message = v.accepted === false ? v.message : '';
    expect(message).toContain(
      "The partition 'aws-iso-g' does not match region 'us-isog-east-1': no partition prefix " +
        "matches that region, so cdkd resolves it to the commercial partition 'aws'."
    );
    expect(message).not.toContain("which is in partition 'aws'");
  });

  it('adds NO hint to a rejection whose reason is visible in the ARN itself', () => {
    for (const arn of [
      `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:MyLayer`,
      `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:MyLayer:latest`,
      `arn:aws:lambda:US-EAST-1:${ACCOUNT}:layer:MyLayer:1`,
      `arn:aws:s3:us-east-1:${ACCOUNT}:layer:MyLayer:1`,
    ]) {
      const v = callerVerdict(arn);
      expect(v.accepted).toBe(false);
      expect(v.accepted === false && v.message).not.toContain('does not match region');
    }
  });
});
