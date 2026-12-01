import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7099: Cloud Control can answer an update SUCCESS while the read
// model still holds the previous value. A generic type gets a tagged warning
// and keeps the previous value in the record; an allow-listed (type, property)
// pair fails the update.

const mockCcSend = vi.fn();
const mockCfnSend = vi.fn();
const mockWarn = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import {
  CC_SILENT_NOOP_TAG,
  formatUnappliedPath,
  unappliedUpdatePaths,
  withPreviousAtPaths,
} from '../../../src/provisioning/cloud-control/unapplied-update.js';

const unappliedUpdateKeys = (input: Parameters<typeof unappliedUpdatePaths>[0]): string[] =>
  unappliedUpdatePaths(input).map(formatUnappliedPath);

/**
 * Answer the Cloud Control calls: the update is accepted, its request ends
 * SUCCESS carrying `eventModel` (or none), and GetResource returns `live`.
 */
function serve(live: Record<string, unknown>, eventModel?: Record<string, unknown>): void {
  mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
      case 'GetResourceRequestStatusCommand':
        return {
          ProgressEvent: {
            OperationStatus: 'SUCCESS',
            ...(eventModel && { ResourceModel: JSON.stringify(eventModel) }),
          },
        };
      case 'GetResourceCommand':
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

function schema(writeOnly: string[] = []): void {
  mockCfnSend.mockResolvedValue({
    Schema: JSON.stringify({
      createOnlyProperties: [],
      writeOnlyProperties: writeOnly.map((p) => `/properties/${p}`),
      readOnlyProperties: [],
    }),
  });
}

const warned = (): string => mockWarn.mock.calls.map((c) => String(c[0])).join('\n');

describe('a Cloud Control update that reports success but did not apply (go-to-k/cdkd#7099)', () => {
  beforeEach(() => {
    mockCcSend.mockReset();
    mockCfnSend.mockReset();
    mockWarn.mockReset();
    clearCreateOnlyPropertiesCache();
  });

  it('warns, tagged, and records the previous value for a generic type', async () => {
    schema();
    serve({ Id: 'x', Description: 'old', Name: 'n' });
    const result = await new CloudControlProvider().update(
      'R',
      'x',
      'AWS::Demo::Thing',
      { Description: 'new', Name: 'n' },
      { Description: 'old', Name: 'n' }
    );
    expect(warned()).toContain(
      `${CC_SILENT_NOOP_TAG} R (AWS::Demo::Thing): Cloud Control reported success but Description still holds its previous value`
    );
    expect(result.effectiveProperties).toEqual({ Description: 'old', Name: 'n' });
  });

  it('warns with the nested path and records only that member as the previous value (go-to-k/cdkd#7504)', async () => {
    schema();
    serve({ RuleARN: 'arn', SamplingRule: { RuleName: 'r', ReservoirSize: 1, Priority: 1 } });
    const result = await new CloudControlProvider().update(
      'Rule',
      'arn',
      'AWS::Demo::Rule',
      { SamplingRule: { RuleName: 'r4', ReservoirSize: 1, Priority: 1 } },
      { SamplingRule: { RuleName: 'r', ReservoirSize: 2, Priority: 1 } }
    );
    expect(warned()).toContain(
      `${CC_SILENT_NOOP_TAG} Rule (AWS::Demo::Rule): Cloud Control reported success but SamplingRule.RuleName still holds its previous value`
    );
    expect(result.effectiveProperties).toEqual({
      SamplingRule: { RuleName: 'r', ReservoirSize: 1, Priority: 1 },
    });
  });

  // Only a whole top-level key fails: a revert's desired side is the
  // template's spelling, so a member AWS re-spells beside a drifted sibling
  // would otherwise fail every revert (go-to-k/cdkd#7504).
  it('warns, without failing, a drift --revert whose nested member did not apply (go-to-k/cdkd#7504)', async () => {
    schema();
    serve({ RuleARN: 'arn', SamplingRule: { RuleName: 'r', ReservoirSize: 1 } });
    const result = await new CloudControlProvider().update(
      'Rule',
      'arn',
      'AWS::Demo::Rule',
      { SamplingRule: { RuleName: 'r4', ReservoirSize: 1 } },
      { SamplingRule: { RuleName: 'r', ReservoirSize: 2 } },
      { desiredFromAwsReadback: true }
    );
    expect(warned()).toContain(
      `${CC_SILENT_NOOP_TAG} Rule (AWS::Demo::Rule): Cloud Control reported success but SamplingRule.RuleName still holds its previous value`
    );
    expect(result.effectiveProperties).toEqual({ SamplingRule: { RuleName: 'r', ReservoirSize: 1 } });
  });

  it('warns, without failing, a nested member under an allow-listed key (go-to-k/cdkd#7504)', async () => {
    schema();
    // The three Auto Mode settings move together (the pre-flight refuses a
    // lone toggle); the load-balancing one is left behind, a sibling applied.
    const on = { ComputeConfig: { Enabled: true }, StorageConfig: { BlockStorage: { Enabled: true } } };
    const off = { ComputeConfig: { Enabled: false }, StorageConfig: { BlockStorage: { Enabled: false } } };
    serve({ Name: 'c', ...on, KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: false }, X: 'x4' } });
    const result = await new CloudControlProvider().update(
      'Cluster',
      'c',
      'AWS::EKS::Cluster',
      { Name: 'c', ...on, KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: true }, X: 'x4' } },
      { Name: 'c', ...off, KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: false }, X: 'x' } }
    );
    expect(warned()).toContain(
      'Cloud Control reported success but KubernetesNetworkConfig.ElasticLoadBalancing still holds its previous value'
    );
    expect(result.effectiveProperties).toEqual({
      Name: 'c',
      ...on,
      KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: false }, X: 'x4' },
    });
  });

  // An explicit secondary list is applied through EC2 instead
  // (`cloud-control-eni-secondary-addresses-7099.test.ts`); one beside
  // `SecondaryPrivateIpAddressCount` is not, so it still fails here.
  it('fails the update for an allow-listed type and property', async () => {
    schema();
    const before = { SubnetId: 's', PrivateIpAddresses: [{ PrivateIpAddress: '10.0.0.5', Primary: true }] };
    serve({ Id: 'eni-1', ...before });
    const err = await new CloudControlProvider()
      .update(
        'Eni',
        'eni-1',
        'AWS::EC2::NetworkInterface',
        {
          SubnetId: 's',
          PrivateIpAddresses: [
            { PrivateIpAddress: '10.0.0.5', Primary: true },
            { PrivateIpAddress: '10.0.0.9', Primary: false },
          ],
          SecondaryPrivateIpAddressCount: 1,
        },
        before
      )
      .then(
        () => null,
        (e: unknown) => e
      );
    expect(String((err as Error | null)?.message)).toContain(
      `${CC_SILENT_NOOP_TAG} Cloud Control reported success but PrivateIpAddresses still holds its previous value`
    );
  });

  it('does not fail an allow-listed pair whose change is a reorder only', async () => {
    schema();
    const live = {
      SubnetId: 's',
      PrivateIpAddresses: [
        { PrivateIpAddress: '10.0.0.5', Primary: true },
        { PrivateIpAddress: '10.0.0.9', Primary: false },
      ],
    };
    serve({ Id: 'eni-1', ...live });
    await expect(
      new CloudControlProvider().update(
        'Eni',
        'eni-1',
        'AWS::EC2::NetworkInterface',
        {
          SubnetId: 's',
          PrivateIpAddresses: [
            { PrivateIpAddress: '10.0.0.9', Primary: false },
            { PrivateIpAddress: '10.0.0.5', Primary: true },
          ],
          Description: 'd',
        },
        live
      )
    ).resolves.toBeDefined();
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
  });

  it('fails the lone EKS load-balancing toggle, though the read model adds defaulted members', async () => {
    schema();
    serve({
      Name: 'c',
      KubernetesNetworkConfig: {
        ServiceIpv4Cidr: '10.100.0.0/16',
        IpFamily: 'ipv4',
        ElasticLoadBalancing: { Enabled: false },
      },
    });
    const err = await new CloudControlProvider()
      .update(
        'Cluster',
        'c',
        'AWS::EKS::Cluster',
        // With its Auto Mode companions, so the lone-toggle pre-flight refusal
        // (`cloud-control-eks-auto-mode-toggle-7099.test.ts`) lets it through.
        {
          Name: 'c',
          KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: true } },
          ComputeConfig: { Enabled: true },
          StorageConfig: { BlockStorage: { Enabled: true } },
        },
        { Name: 'c', KubernetesNetworkConfig: { ElasticLoadBalancing: { Enabled: false } } }
      )
      .then(
        () => null,
        (e: unknown) => e
      );
    expect(String((err as Error | null)?.message)).toContain(
      'Cloud Control reported success but KubernetesNetworkConfig still holds its previous value'
    );
  });

  // Measured live (go-to-k/cdkd#7083): Cloud Control reported a
  // NetworkInterfaceId change a success and the session kept its interface.
  it('fails a Traffic Mirror session whose NetworkInterfaceId change did not apply', async () => {
    schema();
    const before = { NetworkInterfaceId: 'eni-old', TrafficMirrorTargetId: 't', SessionNumber: 1 };
    serve({ Id: 'tms-1', ...before });
    const err = await new CloudControlProvider()
      .update(
        'Session',
        'tms-1',
        'AWS::EC2::TrafficMirrorSession',
        { ...before, NetworkInterfaceId: 'eni-new' },
        before
      )
      .then(
        () => null,
        (e: unknown) => e
      );
    expect(String((err as Error | null)?.message)).toContain(
      `${CC_SILENT_NOOP_TAG} Cloud Control reported success but NetworkInterfaceId still holds its previous value`
    );
  });

  it('fails a drift --revert that did not apply, for any type', async () => {
    schema();
    serve({ Id: 'x', Description: 'drifted' });
    const err = await new CloudControlProvider()
      .update(
        'R',
        'x',
        'AWS::Demo::RevertThing',
        { Description: 'template' },
        { Description: 'drifted' },
        { desiredFromAwsReadback: true }
      )
      .then(
        () => null,
        (e: unknown) => e
      );
    expect(String((err as Error | null)?.message)).toContain(CC_SILENT_NOOP_TAG);
  });

  it('reverts a secret resource policy whose statement object the read model returns as a list (#7311)', async () => {
    schema();
    const statement = { Effect: 'Deny', Principal: { AWS: '123456789012' }, Action: 'a', Resource: '*' };
    serve({ Id: 'x', SecretId: 's', ResourcePolicy: { Version: '2008-10-17', Statement: [statement] } });
    await new CloudControlProvider().update(
      'R',
      'x',
      'AWS::SecretsManager::ResourcePolicy',
      { SecretId: 's', ResourcePolicy: { Statement: statement } },
      {
        SecretId: 's',
        ResourcePolicy: {
          Version: '2008-10-17',
          Statement: [{ ...statement, Condition: { Bool: { 'aws:SecureTransport': 'false' } } }],
        },
      },
      { desiredFromAwsReadback: true }
    );
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
  });

  it('does not fire when the update applied, or when the event model only echoes the desired value', async () => {
    schema();
    serve({ Id: 'x', Description: 'new' }, { Id: 'x', Description: 'new' });
    const result = await new CloudControlProvider().update(
      'R',
      'x',
      'AWS::Demo::Thing',
      { Description: 'new' },
      { Description: 'old' }
    );
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
    expect(result.effectiveProperties).toBeUndefined();
  });

  it('does not fire on a write-only property', async () => {
    schema(['Password']);
    serve({ Id: 'x', Password: 'old', Name: 'n' });
    await new CloudControlProvider().update(
      'R',
      'x',
      'AWS::Demo::WriteOnlyThing',
      { Password: 'new', Name: 'n' },
      { Password: 'old', Name: 'n' }
    );
    expect(warned()).not.toContain(CC_SILENT_NOOP_TAG);
  });
});

describe('unappliedUpdatePaths (go-to-k/cdkd#7099)', () => {
  const none = new Set<string>();
  // go-to-k/cdkd#7504: an applied sibling makes the whole object match
  // neither side, so only a member-level judgement sees the one left behind.
  it('names a nested member left at its previous value while a sibling member applied', () => {
    expect(
      unappliedUpdatePaths({
        previous: { SamplingRule: { RuleName: 'r', ReservoirSize: 2, Priority: 1 } },
        desired: { SamplingRule: { RuleName: 'r4', ReservoirSize: 1, Priority: 1 } },
        live: { SamplingRule: { RuleName: 'r', ReservoirSize: 1, Priority: 1, RuleARN: 'arn' } },
        writeOnly: none,
      })
    ).toEqual([['SamplingRule', 'RuleName']]);
  });

  it('names no nested member when every changed member applied', () => {
    expect(
      unappliedUpdatePaths({
        previous: { S: { A: 'a', B: 2 } },
        desired: { S: { A: 'a4', B: 1 } },
        live: { S: { A: 'a4', B: 1 } },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  it('names a deeper member, and never one the live model differs on from both sides', () => {
    expect(
      unappliedUpdateKeys({
        previous: { S: { A: 'a', In: { X: 1, Y: 'y' } } },
        desired: { S: { A: 'a4', In: { X: 2, Y: 'y4' } } },
        live: { S: { A: 'a4', In: { X: 1, Y: 'other' } } },
        writeOnly: none,
      })
    ).toEqual(['S.In.X']);
  });

  it('does not descend into a list', () => {
    expect(
      unappliedUpdatePaths({
        previous: { L: [{ A: 'a', B: 1 }] },
        desired: { L: [{ A: 'a4', B: 2 }] },
        live: { L: [{ A: 'a', B: 2 }] },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  // The stand-in check reads the whole top-level value, so an unapplied
  // sibling of a secret member is not named either: a conservative miss.
  it('does not descend into a top-level value holding a secret reference', () => {
    const ref = '{{resolve:secretsmanager:s:SecretString:::}}';
    expect(
      unappliedUpdatePaths({
        previous: { S: { A: 'a', B: 'b', P: ref } },
        desired: { S: { A: 'a4', B: 'b4', P: `${ref}x` } },
        live: { S: { A: 'a4', B: 'b', P: ref } },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  it('skips a member the read model does not return (a nested write-only one)', () => {
    expect(
      unappliedUpdatePaths({
        previous: { S: { A: 'a', B: 'b' } },
        desired: { S: { A: 'a4', B: 'b4' } },
        live: { S: { A: 'a4' } },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  it('puts back only the named member, leaving its applied siblings and the inputs untouched', () => {
    const desired = { S: { A: 'a4', B: 1, In: { X: 2 } }, T: 't' };
    const previous = { S: { A: 'a', B: 2, In: { X: 1 } }, T: 't0' };
    expect(
      withPreviousAtPaths(desired, previous, [
        ['S', 'A'],
        ['S', 'In', 'X'],
      ])
    ).toEqual({ S: { A: 'a', B: 1, In: { X: 1 } }, T: 't' });
    expect(desired).toEqual({ S: { A: 'a4', B: 1, In: { X: 2 } }, T: 't' });
  });

  it('names only a changed key whose live value is still the previous one', () => {
    expect(
      unappliedUpdateKeys({
        previous: { A: 'a', B: 1, C: 'c', D: 'd' },
        desired: { A: 'a2', B: 2, C: 'c2' },
        live: { A: 'a', B: 2, C: 'other' },
        writeOnly: none,
      })
    ).toEqual(['A']);
  });

  it('reads 1 and "1", reordered keys, and null members as equal', () => {
    expect(
      unappliedUpdateKeys({
        previous: { A: { x: 1, y: 'z' } },
        desired: { A: { x: 2, y: 'z' } },
        live: { A: { y: 'z', x: '1', w: null } },
        writeOnly: none,
      })
    ).toEqual(['A']);
  });

  it('skips a nested member the template removed that AWS keeps', () => {
    expect(
      unappliedUpdateKeys({
        previous: { K: { IpFamily: 'ipv4', ElasticLoadBalancing: { Enabled: true } } },
        desired: { K: { ElasticLoadBalancing: { Enabled: true } } },
        live: {
          K: { IpFamily: 'ipv4', ServiceIpv4Cidr: '10.100.0.0/16', ElasticLoadBalancing: { Enabled: true } },
        },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  // A value AWS only re-spells holds "live == previous" while the template
  // differs: none of these may be named, or each deploy warns (or, for an
  // allow-listed pair, fails) over a change that is already in place.
  it.each([
    ['a reordered list', { A: ['x', 'y'] }, { A: ['y', 'x'] }, { A: ['x', 'y'] }],
    [
      'a reordered interface address list (compared as a set)',
      {
        A: [
          { PrivateIpAddress: '10.0.0.5', Primary: true },
          { PrivateIpAddress: '10.0.0.9', Primary: false },
        ],
      },
      {
        A: [
          { PrivateIpAddress: '10.0.0.9', Primary: 'false' },
          { PrivateIpAddress: '10.0.0.5', Primary: 'true' },
        ],
      },
      {
        A: [
          { PrivateIpAddress: '10.0.0.5', Primary: true },
          { PrivateIpAddress: '10.0.0.9', Primary: false },
        ],
      },
    ],
    ['a case-only change', { A: 'ENABLED' }, { A: 'Enabled' }, { A: 'ENABLED' }],
    ['a number format', { A: { N: 1 } }, { A: { N: '1.0' } }, { A: { N: 1 } }],
    [
      'whitespace inside a JSON string',
      { A: '{"a":1,"b":[2]}' },
      { A: '{ "b": [ 2 ], "a": 1 }' },
      { A: '{"a":1,"b":[2]}' },
    ],
    [
      'a member the template adds that the read model omits (an omitted default)',
      { A: { X: 'x' } },
      { A: { X: 'x', Flag: false } },
      { A: { X: 'x' } },
    ],
    [
      'a default the read model omits on one list element and returns on another',
      { A: [{ N: 'a' }, { N: 'b', M: 'x' }] },
      { A: [{ N: 'a', M: 'default' }, { N: 'b', M: 'x' }] },
      { A: [{ N: 'a' }, { N: 'b', M: 'x' }] },
    ],
    [
      'an interface list whose template spells Primary: false the read model omits',
      { A: [{ PrivateIpAddress: '10.0.0.5', Primary: true }, { PrivateIpAddress: '10.0.0.9' }] },
      {
        A: [
          { PrivateIpAddress: '10.0.0.5', Primary: true },
          { PrivateIpAddress: '10.0.0.9', Primary: false },
        ],
      },
      { A: [{ PrivateIpAddress: '10.0.0.5', Primary: true }, { PrivateIpAddress: '10.0.0.9' }] },
    ],
    [
      'a default omitted on one object of a list that mixes objects and scalars',
      { A: [{ N: 'b', M: 'x' }, 's', { N: 'a' }] },
      { A: [{ N: 'b', M: 'x' }, 's', { N: 'a', M: 'd' }] },
      { A: [{ N: 'b', M: 'x' }, 's', { N: 'a' }] },
    ],
    [
      'a template list member the read model returns as its lone element',
      { A: { L: 'x', M: 'm' } },
      { A: { L: ['x'], M: 'm' } },
      { A: { L: 'x', M: 'm' } },
    ],
    [
      'a statement object whose default the one-element read-model list omits',
      { A: { S: [{ E: 'Deny' }] } },
      { A: { S: { E: 'Deny', Flag: false } } },
      { A: { S: [{ E: 'Deny' }] } },
    ],
  ])('does not name %s', (_label, previous, desired, live) => {
    expect(unappliedUpdateKeys({ previous, desired, live, writeOnly: none })).toEqual([]);
  });

  // go-to-k/cdkd#7311, measured in us-east-1 on 2026-11-30: a
  // `drift --revert` of an `AWS::SecretsManager::ResourcePolicy` whose
  // statement gained a Condition out of band. Cloud Control applied the
  // update (GetResource and GetResourcePolicy both returned the template's
  // statement at once), but the template's `Statement` object against the
  // one-element list Secrets Manager returns named ResourcePolicy unapplied,
  // and the revert failed.
  it('does not name a reverted policy whose statement object the read model returns as a list (#7311)', () => {
    const root = { AWS: 'arn:aws:iam::123456789012:root' };
    const statement = {
      Action: 'secretsmanager:RestoreSecret',
      Resource: '*',
      Effect: 'Deny',
      Principal: root,
    };
    const condition = { StringEquals: { 'aws:PrincipalAccount': '123456789012' } };
    expect(
      unappliedUpdateKeys({
        previous: {
          SecretId: 's',
          ResourcePolicy: { Version: '2008-10-17', Statement: [{ ...statement, Condition: condition }] },
        },
        desired: { SecretId: 's', ResourcePolicy: { Statement: statement } },
        live: { SecretId: 's', ResourcePolicy: { Version: '2008-10-17', Statement: [statement] } },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  // Measured in us-east-1 on 2026-11-30: Secrets Manager stores a template's
  // `Principal: { AWS: "<id>" }` as the account's root ARN (`"*"` stays `"*"`).
  it('does not name a reverted policy whose bare account principal the read model returns as its root ARN (#7311)', () => {
    const statement = { Effect: 'Deny', Action: 'secretsmanager:RestoreSecret', Resource: '*' };
    const rootArn = { AWS: 'arn:aws:iam::123456789012:root' };
    const condition = { StringEquals: { 'aws:PrincipalAccount': '123456789012' } };
    expect(
      unappliedUpdateKeys({
        previous: {
          ResourcePolicy: {
            Version: '2008-10-17',
            Statement: [{ ...statement, Principal: rootArn, Condition: condition }],
          },
        },
        desired: { ResourcePolicy: { Statement: { ...statement, Principal: { AWS: '123456789012' } } } },
        live: { ResourcePolicy: { Version: '2008-10-17', Statement: [{ ...statement, Principal: rootArn }] } },
        writeOnly: none,
      })
    ).toEqual([]);
  });

  it('still names a principal change to another account that did not apply', () => {
    const live = { P: { Principal: { AWS: 'arn:aws:iam::123456789012:root' } } };
    expect(
      unappliedUpdateKeys({
        previous: live,
        desired: { P: { Principal: { AWS: '210987654321' } } },
        live,
        writeOnly: none,
      })
    ).toEqual(['P']);
  });

  it('still names a statement change that did not apply, spelled as an object or a list', () => {
    const live = { P: { Statement: [{ Effect: 'Deny', Action: 'a' }] } };
    for (const statement of [{ Effect: 'Allow', Action: 'a' }, [{ Effect: 'Allow', Action: 'a' }]]) {
      expect(
        unappliedUpdateKeys({ previous: live, desired: { P: { Statement: statement } }, live, writeOnly: none })
      ).toEqual(['P']);
    }
  });

  it('still names a real change among re-spelled members', () => {
    expect(
      unappliedUpdateKeys({
        previous: { A: { N: 1, S: 'on', L: ['x', 'y'] } },
        desired: { A: { N: '1.0', S: 'ON', L: ['y', 'x', 'z'] } },
        live: { A: { N: 1, S: 'on', L: ['x', 'y'] } },
        writeOnly: none,
      })
    ).toEqual(['A']);
  });

  it('skips a removal, an addition, a key the model lacks, and a secret reference', () => {
    expect(
      unappliedUpdateKeys({
        previous: { A: 'a', C: '{{resolve:ssm:/p}}', E: 'e' },
        desired: { B: 'b', C: 'x', E: 'e2' },
        live: { A: 'a', C: '{{resolve:ssm:/p}}' },
        writeOnly: none,
      })
    ).toEqual([]);
  });
});
