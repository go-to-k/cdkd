/**
 * go-to-k/cdkd#8907: a DataSync location moves between a secret DataSync manages and a
 * customer-managed one, as CloudFormation lets it. DataSync refuses both kinds together, and Cloud
 * Control refuses to remove the CmkSecretConfig block, so the patch removes its writable member.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.fn();
const logged = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: vi.fn(async () => 'us-east-1') } },
    // DescribeType unavailable: the bundled schema snapshot answers.
    cloudFormation: {
      send: vi.fn(async () => {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }),
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: (...args: unknown[]) => logged(...args),
    info: (...args: unknown[]) => logged(...args),
    warn: (...args: unknown[]) => logged(...args),
    error: (...args: unknown[]) => logged(...args),
    child: () => child,
  };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  CC_WRITE_ONLY_REMOVALS,
  ccWriteOnlyRemovalText,
  findCcWriteOnlyRemovalRefusals,
} from '../../../src/provisioning/cc-write-only-removals.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import { classifyCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import type { UpdateContext } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const SECRET = 'cdkd-test-placeholder';
const ID = 'arn:aws:datasync:us-east-1:123456789012:location/loc-0123456789abcdef0';
const KEY = { KmsKeyArn: 'arn:aws:kms:us-east-1:123456789012:key/k' };
const LIVE_CMK = { ...KEY, SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:m' };
const CUSTOM = {
  SecretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:c',
  SecretAccessRoleArn: 'arn:aws:iam::123456789012:role/r',
};

const LOCATIONS = [
  [
    'AWS::DataSync::LocationObjectStorage',
    'SecretKey',
    SECRET,
    { ServerHostname: 'example.com', BucketName: 'b', AccessKey: 'a' },
  ],
  [
    'AWS::DataSync::LocationAzureBlob',
    'AzureBlobSasConfiguration',
    { AzureBlobSasToken: SECRET },
    { AzureBlobAuthenticationType: 'SAS', AzureBlobContainerUrl: 'https://e.example.com/c' },
  ],
  [
    'AWS::DataSync::LocationFSxWindows',
    'Password',
    SECRET,
    { FsxFilesystemArn: 'arn:f', SecurityGroupArns: ['arn:g'], User: 'Admin' },
  ],
] as const;

type Bag = Record<string, unknown>;
type PatchOp = { op: string; path: string; value?: unknown };

function wire(live: Bag): void {
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    switch (cmd.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: ID } };
      case 'GetResourceCommand':
        return { ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

function patchSent(): PatchOp[] {
  const updates = send.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: Record<string, string> })
    .filter((cmd) => cmd.constructor.name === 'UpdateResourceCommand');
  expect(updates).toHaveLength(1);
  return JSON.parse(updates[0]!.input['PatchDocument']!) as PatchOp[];
}

const at = (patch: PatchOp[], key: string): PatchOp[] =>
  patch.filter((op) => op.path === `/${key}` || op.path.startsWith(`/${key}/`));

function planRefusals(type: string, recorded: Bag, desired: Bag): string[] {
  const keys = new Set([...Object.keys(recorded), ...Object.keys(desired)]);
  const change = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    desiredProperties: desired,
    propertyChanges: [...keys]
      .filter((path) => recorded[path] !== desired[path])
      .map((path) => ({
        path,
        oldValue: recorded[path],
        newValue: desired[path],
        requiresReplacement: false,
      })),
  } as ResourceChange;
  const record = {
    physicalId: ID,
    resourceType: type,
    attributes: {},
    dependencies: [],
    provisionedBy: 'cc-api',
    properties: recorded,
  } as ResourceState;
  const input = {
    changes: new Map([['R', change]]),
    stateResources: { R: record },
    routesToCloudControl: () => true,
  };
  return [...findCcWriteOnlyRemovalRefusals(input), ...findCcTopLevelRemovalRefusals(input)].map(
    (r) => r.property
  );
}

beforeEach(() => {
  send.mockReset();
  logged.mockReset();
});

describe.each(LOCATIONS)('%s', (type, secretKey, secret, base) => {
  const cmk: Bag = { ...base, [secretKey]: secret, CmkSecretConfig: KEY };
  const managed: Bag = { ...base, [secretKey]: secret };
  const custom: Bag = { ...base, CustomSecretConfig: CUSTOM };
  const update = (desired: Bag, previous: Bag, context?: UpdateContext) =>
    new CloudControlProvider().update('R', ID, type, desired, previous, context);

  it('plans every move between the three kinds of secret, both ways', () => {
    for (const from of [cmk, managed, custom]) {
      for (const to of [cmk, managed, custom]) expect(planRefusals(type, from, to)).toEqual([]);
    }
  });

  it('still refuses dropping the secret with no customer-managed one declared', () => {
    expect(planRefusals(type, cmk, base)).toEqual([secretKey]);
    expect(planRefusals(type, managed, base)).toEqual([secretKey]);
  });

  it('a revert to the customer-managed secret keeps no forward secret back', () => {
    const sorted = classifyCcRemovals(type, custom, cmk, undefined, [], true);
    expect([...sorted.keep, ...sorted.secret]).toEqual([]);
  });

  it('removes only the writable member when it moves to a customer-managed secret', async () => {
    wire({ ...base, CmkSecretConfig: LIVE_CMK });
    await update(custom, cmk);
    const patch = patchSent();
    expect(at(patch, 'CmkSecretConfig')).toEqual([
      { op: 'remove', path: '/CmkSecretConfig/KmsKeyArn' },
    ]);
    expect(at(patch, 'CustomSecretConfig')).toEqual([
      { op: 'add', path: '/CustomSecretConfig', value: CUSTOM },
    ]);
    expect(at(patch, secretKey)).toEqual([]);
  });

  it('sends no remove Cloud Control would refuse when AWS already dropped the block', async () => {
    wire({ ...base });
    await update(custom, cmk);
    expect(at(patchSent(), 'CmkSecretConfig')).toEqual([]);
  });

  it.each([
    ['a deploy', undefined],
    // The revert of a failed deploy: leaving the KMS key out would store the secret without it.
    ['a rollback', { replayingState: true }],
  ])('drops the customer-managed secret and re-sends the declared one: %s', async (_by, context) => {
    wire({ ...base, CustomSecretConfig: CUSTOM });
    await update(cmk, custom, context);
    const patch = patchSent();
    expect(at(patch, 'CustomSecretConfig')).toEqual([{ op: 'remove', path: '/CustomSecretConfig' }]);
    expect(at(patch, 'CmkSecretConfig')).toEqual([
      { op: 'add', path: '/CmkSecretConfig', value: KEY },
    ]);
    expect(at(patch, secretKey)).toEqual([{ op: 'add', path: `/${secretKey}`, value: secret }]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(SECRET);
  });
});

describe('the locations that need a DataSync agent to measure', () => {
  it('stay refused, with a message that says the change is unmeasured', () => {
    const secrets = [
      ['AWS::DataSync::LocationHDFS', 'KerberosKeytab'],
      ['AWS::DataSync::LocationSMB', 'Password'],
      ['AWS::DataSync::LocationSMB', 'KerberosKeytab'],
    ] as const;
    for (const [type, secretKey] of secrets) {
      const cmk = { [secretKey]: SECRET, CmkSecretConfig: KEY };
      expect(planRefusals(type, cmk, { CustomSecretConfig: CUSTOM })).toEqual([secretKey]);
      expect(ccWriteOnlyRemovalText('R', type, secretKey).cause).toContain(
        'cdkd has not measured what CloudFormation does with this removal'
      );
    }
  });

  it('are every location holding both kinds of secret that has no measured row', () => {
    const both = [...WRITE_ONLY_PATHS_SNAPSHOT.keys()].filter((type) =>
      /^AWS::DataSync::Location(AzureBlob|FSxWindows|HDFS|ObjectStorage|SMB)$/.test(type)
    );
    expect(both.filter((type) => !CC_WRITE_ONLY_REMOVALS.has(type)).sort()).toEqual([
      'AWS::DataSync::LocationHDFS',
      'AWS::DataSync::LocationSMB',
    ]);
  });
});
