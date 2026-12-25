/**
 * go-to-k/cdkd#9335: an update of these lists writes only the difference between the previous and
 * the new template, so an entry in neither (added outside cdkd, or kept with `drift --accept`)
 * stays in AWS. The capture right after the update must not read it as the sent value unshown,
 * and `drift --revert` must not refuse a key whose baseline already holds the template's entries.
 */
import { describe, it, expect } from 'vite-plus/test';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import {
  baselineIsTemplateList,
  diffAppliedListKeys,
  withoutUntouchedListEntries,
} from '../../../src/deployment/deploy-engine/untouched-list-entries.js';
import { sentUnshownDriftKeys } from '../../../src/cli/commands/drift/revert-deploy-sent.js';
import type { DriftedOutcome } from '../../../src/cli/commands/drift/outcome.js';
import { unappliedMarkKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { withUnsettledRecordChanges } from '../../../src/cli/commands/drift/unsettled-changes.js';
import type { ResourceState } from '../../../src/types/state.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const { realAws } = loadProviderRegistries();

const TYPES = [
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::IAM::Group',
  'AWS::IAM::ManagedPolicy',
  'AWS::IAM::InstanceProfile',
  'AWS::EC2::SecurityGroup',
] as const;

const rule = (port: number, cidr = '10.0.0.0/16'): Record<string, unknown> => ({
  IpProtocol: 'tcp',
  FromPort: port,
  ToPort: port,
  CidrIp: cidr,
});
const doc = (action: string): Record<string, unknown> => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }],
});

/** Entry `n` of a list under `key`, in the shape both the template and the read spell. */
function entry(key: string, n: number): unknown {
  if (key === 'ManagedPolicyArns') return `arn:aws:iam::aws:policy/Policy${n}`;
  if (key === 'Policies') return { PolicyName: `p${n}`, PolicyDocument: doc(`s3:Get${n}`) };
  if (key === 'SecurityGroupIngress') return rule(1000 + n);
  if (key === 'SecurityGroupEgress') return rule(2000 + n);
  return `name${n}`;
}

const CASES = TYPES.flatMap((type) => diffAppliedListKeys(type).map((key) => ({ type, key })));

async function capture(
  type: string,
  key: string,
  before: unknown[],
  after: unknown[],
  read: unknown[],
  priorExtra: Partial<ResourceState> = {}
): Promise<ResourceState> {
  const cap = new ObservedCapture({
    logger: { debug: () => {}, warn: () => {} },
    options: { captureObservedState: true, dryRun: false },
    resolver: {} as never,
    providerRegistry: realAws,
    printingSecretsFor: () => undefined,
    fingerprintNoEchoValues: () => undefined,
    provenanceCapture: () => ({ drainProvenanceCaptures: async () => 0 }) as never,
  });
  const base = { physicalId: 'p-1', resourceType: type, provisionedBy: 'sdk' as const };
  const previous: Record<string, ResourceState> = {
    R: {
      ...base,
      properties: { [key]: before },
      observedProperties: { [key]: before },
      attributes: {},
      dependencies: [],
      ...priorExtra,
    },
  };
  const next: Record<string, ResourceState> = {
    R: { ...base, properties: { [key]: after }, attributes: {}, dependencies: [] },
  };
  const reader = { readCurrentState: async () => structuredClone({ [key]: read }) } as never;
  cap.kickOffObservedCapture(
    reader,
    'R',
    'p-1',
    type,
    { [key]: after },
    { afterOwnWrite: true },
    undefined,
    undefined,
    { sent: [], inPlace: true }
  );
  await cap.drainObservedCaptures(next, previous);
  return next['R']!;
}

describe('the capture after a list update (#9335)', () => {
  it('covers every IAM principal list and security group rule list', () => {
    expect(CASES.length).toBe(13);
  });

  it.each(CASES)('$type $key: an entry neither template names leaves the key shown', async ({ type, key }) => {
    const [a, b, c, extra] = [1, 2, 3, 9].map((n) => entry(key, n));
    const record = await capture(type, key, [a, b], [a, c], [extra, a, c]);
    expect(record.sentUnshownKeys ?? []).not.toContain(key);
  });

  it.each(CASES)('$type $key: a removed entry the read still shows is unshown', async ({ type, key }) => {
    const [a, b, c, extra] = [1, 2, 3, 9].map((n) => entry(key, n));
    const record = await capture(type, key, [a, b], [a, c], [extra, a, b, c]);
    expect(record.sentUnshownKeys).toContain(key);
  });

  it.each(CASES)('$type $key: an added entry the read lacks is unshown', async ({ type, key }) => {
    const [a, b, c, extra] = [1, 2, 3, 9].map((n) => entry(key, n));
    const record = await capture(type, key, [a, b], [a, c], [extra, a]);
    expect(record.sentUnshownKeys).toContain(key);
  });
});

describe('the capture: spellings and starting points (#9335)', () => {
  const role = 'AWS::IAM::Role';
  const sg = 'AWS::EC2::SecurityGroup';

  it('matches an IAM name whatever its case, as the update does', async () => {
    const arn = 'arn:aws:iam::aws:policy/ReadOnlyAccess';
    const record = await capture(role, 'ManagedPolicyArns', [], [arn], [arn, 'arn:aws:iam::aws:policy/Extra']);
    expect(record.sentUnshownKeys ?? []).not.toContain('ManagedPolicyArns');
    const read = { ManagedPolicyArns: [arn.toLowerCase()] };
    expect(withoutUntouchedListEntries(role, 'ManagedPolicyArns', read, {}, { ManagedPolicyArns: [arn] })).toBe(
      read
    );
  });

  it('keeps a rule whose description the read still shows the old way unshown', async () => {
    const old = { ...rule(443), Description: 'old' };
    const record = await capture(sg, 'SecurityGroupIngress', [old], [{ ...rule(443), Description: 'new' }], [
      old,
      rule(22, '10.1.0.0/16'),
    ]);
    expect(record.sentUnshownKeys).toContain('SecurityGroupIngress');
  });

  it('compares the whole read when the update started from the live list', async () => {
    const [a, b, extra] = [1, 2, 9].map((n) => entry('ManagedPolicyArns', n));
    const record = await capture(role, 'ManagedPolicyArns', [a], [a, b], [extra, a, b], {
      unsettledProperties: ['ManagedPolicyArns'],
    });
    expect(record.sentUnshownKeys).toContain('ManagedPolicyArns');
  });
});

describe('an unsettled list read against the template (#9335)', () => {
  it.each(CASES)('$type $key: only a missing template entry counts', async ({ type, key }) => {
    const [a, c, extra] = [1, 3, 9].map((n) => entry(key, n));
    const { provider } = realAws.getProviderFor({ resourceType: type, provisionedBy: 'sdk' });
    const record = (live: unknown[]): ResourceState => ({
      physicalId: 'p-1',
      resourceType: type,
      provisionedBy: 'sdk',
      properties: { [key]: [a, c] },
      observedProperties: { [key]: live },
      unsettledProperties: [key],
    });
    expect(await unappliedMarkKeys(record([extra, a, c]), provider)).toEqual([]);
    expect(await unappliedMarkKeys(record([extra, a]), provider)).toEqual([key]);
    const drift = (live: unknown[], baseline: unknown[] = [a, c]): Promise<unknown[]> =>
      withUnsettledRecordChanges({
        resource: record(baseline),
        provider,
        aws: { [key]: live },
        changes: [],
      });
    expect(await drift([extra, a, c])).toEqual([]);
    expect((await drift([extra, a])).map((change) => (change as { path: string }).path)).toEqual([key]);
    // An entry the attempted update meant to remove, still in the baseline and in AWS.
    const b = entry(key, 2);
    expect((await drift([a, b, c], [a, b, c])).map((change) => (change as { path: string }).path)).toEqual([
      key,
    ]);
  });
});

describe('withoutUntouchedListEntries', () => {
  it('keeps the default egress rules a first egress declaration revokes', () => {
    const read = { SecurityGroupEgress: [{ IpProtocol: '-1', CidrIp: '0.0.0.0/0' }, rule(443)] };
    expect(
      withoutUntouchedListEntries('AWS::EC2::SecurityGroup', 'SecurityGroupEgress', read, {}, {
        SecurityGroupEgress: [rule(443)],
      })
    ).toBe(read);
  });

  it('leaves the read alone when a template rule has no identity', () => {
    const named = { IpProtocol: 'tcp', FromPort: 5, ToPort: 5, SourceSecurityGroupName: 'web' };
    const read = { SecurityGroupIngress: [rule(443), rule(22, '10.1.0.0/16')] };
    expect(
      withoutUntouchedListEntries(
        'AWS::EC2::SecurityGroup',
        'SecurityGroupIngress',
        read,
        { SecurityGroupIngress: [rule(443)] },
        { SecurityGroupIngress: [rule(443), named] }
      )
    ).toBe(read);
  });

  it('leaves other types and keys alone', () => {
    const read = { Layers: ['a', 'b'] };
    expect(
      withoutUntouchedListEntries('AWS::Lambda::Function', 'Layers', read, { Layers: ['a'] }, {
        Layers: ['a'],
      })
    ).toBe(read);
  });
});

describe('drift --revert over a record an earlier capture marked (#9335)', () => {
  const outcomeFor = (key: string): DriftedOutcome =>
    ({
      logicalId: 'R',
      changes: [{ path: key, stateValue: [], awsValue: [] }],
      awsProperties: {},
    }) as unknown as DriftedOutcome;

  it.each(CASES)('$type $key: refused only while the baseline differs from the template', ({ type, key }) => {
    const [a, c, extra] = [1, 3, 9].map((n) => entry(key, n));
    const record = (baseline: unknown[]): ResourceState => ({
      physicalId: 'p-1',
      resourceType: type,
      properties: { [key]: [a, c] },
      observedProperties: { [key]: baseline },
      sentUnshownKeys: [key],
    });
    expect(baselineIsTemplateList(type, key, { [key]: [c, a] }, { [key]: [a, c] })).toBe(true);
    expect(sentUnshownDriftKeys(record([c, a]), outcomeFor(key))).toEqual([]);
    expect(sentUnshownDriftKeys(record([a]), outcomeFor(key))).toEqual([key]);
    expect(sentUnshownDriftKeys(record([a, c, extra]), outcomeFor(key))).toEqual([key]);
  });

  it('refuses a security group rule whose description the baseline does not hold', () => {
    const sent = { ...rule(443), Description: 'new' };
    const record: ResourceState = {
      physicalId: 'sg-1',
      resourceType: 'AWS::EC2::SecurityGroup',
      properties: { SecurityGroupIngress: [sent] },
      observedProperties: { SecurityGroupIngress: [{ ...rule(443), Description: 'old' }] },
      sentUnshownKeys: ['SecurityGroupIngress'],
    };
    expect(sentUnshownDriftKeys(record, outcomeFor('SecurityGroupIngress'))).toEqual([
      'SecurityGroupIngress',
    ]);
  });
});
