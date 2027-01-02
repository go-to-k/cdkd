/**
 * go-to-k/cdkd#7411: a custom resource adopted by `cdkd import
 * --migrate-from-cloudformation` records `customResourceStackId` (#7400) as the
 * `StackId` of the CloudFormation stack that OWNS it — the value its handler
 * saw at `Create` — so a later `Update` / `Delete` sends that back instead of
 * cdkd's legacy per-logical-id value. CDK's `Custom::S3BucketNotifications`
 * on an imported bucket deletes only the configurations under its
 * `<StackId>-` prefix, so the legacy value left the CloudFormation-era
 * configuration on the bucket after `cdkd destroy`.
 *
 * Driven through `cdkd import` itself (the walk's answer reaching the saved
 * records, root and nested child), plus the tree walk that reads each stack's
 * own `StackId`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { CfnStackResourceTree } from '../../../src/cli/commands/retire-cfn-stack.js';

const errorSpy = vi.hoisted(() => vi.fn());
let beforeFirstWrite = (): void => undefined;
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: errorSpy,
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  loadCdkJson: vi.fn(() => null),
  resolveStateBucketWithDefault: vi.fn(async () => 'test-bucket'),
  resolveApp: vi.fn(() => 'cdk-out'),
  resolveUseCdkBootstrapAssets: vi.fn(() => false),
}));

vi.mock('../../../src/assets/asset-redirect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/asset-redirect.js')>()),
  createAssetRedirectResolver: vi.fn(() => async (): Promise<unknown> => undefined),
  createLazyAssetModeContext: () => ({
    accountId: async () => '111111111111',
    resolveMode: async () => ({
      mode: 'cdkd-assets',
      marker: { assetBucket: 'cdkd-assets-111111111111-us-east-1' },
    }),
  }),
}));
vi.mock('../../../src/assets/cdk-toolkit-bucket.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/assets/cdk-toolkit-bucket.js')>()),
  lookupCdkToolkitBucket: vi.fn(async () => 'cdk-hnb659fds-assets-111111111111-us-east-1'),
}));

const stsSend = vi.hoisted(() => vi.fn(async () => ({ Account: '123456789012' })));
// DescribeStacks (deployed parameters): no stack, so no parameter arm runs.
const cfnSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.ts', () => ({
  AwsClients: vi.fn(() => ({
    get s3() {
      return {};
    },
    get cloudFormation() {
      return { send: cfnSend };
    },
    get sts() {
      return { send: stsSend };
    },
    destroy: vi.fn(),
  })),
  setAwsClients: vi.fn(),
  getAwsClients: vi.fn(() => ({
    sts: { send: stsSend },
    secretsManager: { send: vi.fn() },
    ssm: { send: vi.fn() },
  })),
}));

const mockReadDeployedTemplate = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<unknown>>()
);
vi.mock('../../../src/cli/commands/import/deployed-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/cli/commands/import/deployed-properties.js')>()),
  readDeployedTemplate: mockReadDeployedTemplate,
  readDeployedStackTags: vi.fn(async () => ({})),
}));
vi.mock('../../../src/provisioning/stack-tag-targets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/stack-tag-targets.js')>()),
  applyStackTagsToTemplate: vi.fn(async (t: CloudFormationTemplate) => t),
}));

const mockGetCfnResourceTree = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<CfnStackResourceTree>>()
);
// The Retain update; `templateUpdated: true` makes the import re-read the tree.
const mockPrepareRetirement = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ outcome: string; templateUpdated: boolean }>>()
);
// go-to-k/cdkd#7478: the auto-mode lookup of a same-named LIVE stack.
const mockTryGetCfnResourceMap = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ resources: Map<string, string>; stackId?: string } | null>>()
);
vi.mock('../../../src/cli/commands/retire-cfn-stack.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/retire-cfn-stack.js')>(
    '../../../src/cli/commands/retire-cfn-stack.js'
  );
  return {
    prepareCloudFormationStackRetirement: mockPrepareRetirement,
    deleteRetiredCloudFormationStack: vi.fn(async () => undefined),
    findReplacedCfnResources: actual.findReplacedCfnResources,
    SUPERSEDED_COPY_HINT: actual.SUPERSEDED_COPY_HINT,
    cfnFailureText: actual.cfnFailureText,
    getCloudFormationResourceTree: mockGetCfnResourceTree,
    tryGetCloudFormationResourceMap: mockTryGetCfnResourceMap,
    NESTED_STACK_RESOURCE_TYPE: actual.NESTED_STACK_RESOURCE_TYPE,
  };
});

const mockGetState = vi.hoisted(() =>
  vi.fn<(s: string, r: string) => Promise<{ state: unknown; etag: string } | null>>()
);
const mockSaveState = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<string>>());
vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn(() => ({
    prefix: 'cdkd',
    destroyClient: vi.fn(),
    verifyBucketExists: vi.fn(async () => undefined),
    getState: mockGetState,
    saveState: mockSaveState,
    stackInstanceIdForFirstWrite: vi.fn(async () => {
      beforeFirstWrite();
      return '00000000-0000-4000-8000-000000000000';
    }),
    peekStackInstanceSibling: vi.fn(async () => null),
    markRollbackJournalImported: vi.fn(async () => []),
    getRegistryMarker: vi.fn(async () => null),
    claimRegistryMarker: vi.fn(async () => 'claimed' as const),
    listTopLevelPrefixes: vi.fn(async () => [] as string[]),
  })),
}));
vi.mock('../../../src/state/lock-manager.js', () => ({
  LockManager: vi.fn(() => ({
    acquireLock: vi.fn(async () => true),
    getLockInfo: vi.fn(async () => null),
    releaseLock: vi.fn(async () => undefined),
  })),
}));

const mockSynthesize = vi.hoisted(() => vi.fn<() => Promise<unknown>>());
vi.mock('../../../src/synthesis/synthesizer.js', () => ({
  Synthesizer: vi.fn(() => ({ synthesize: mockSynthesize })),
  synthesisStatusMessage: (_app: unknown, msg: string) => msg,
}));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

// Every type but a nested stack has a provider whose import answers the id
// it was handed (the CloudFormation-derived one under a migration).
const providerImport = vi.hoisted(() =>
  vi.fn(async (input: { logicalId: string; knownPhysicalId?: string }) => ({
    physicalId: input.knownPhysicalId ?? `id-${input.logicalId}`,
    attributes: {},
  }))
);
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    hasProvider: (t: string) => t !== 'AWS::CloudFormation::Stack',
    getProvider: () => ({ import: providerImport }),
    getProviderFor: () => ({ provider: { import: providerImport }, provisionedBy: 'sdk' }),
  })),
}));

import { createImportCommand } from '../../../src/cli/commands/import.js';
import { getCloudFormationResourceTree } from '../../../src/cli/commands/retire-cfn-stack/resource-tree.js';
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { deleteRetiredCloudFormationStack } from '../../../src/cli/commands/retire-cfn-stack.js';
import {
  holdInterrupts,
  lockInterruptGuardTestSeam,
  type InterruptHold,
} from '../../../src/state/lock-interrupt-guard.js';

const ROOT_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Src/11111111-aaaa';
const CHILD_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Src-Child-X/22222222-bbbb';

async function runImport(args: string[]): Promise<void> {
  const cmd = createImportCommand();
  cmd.exitOverride();
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    await cmd.parseAsync(args, { from: 'user' });
  } finally {
    process.stdout.write = original;
  }
}

function template(resources: CloudFormationTemplate['Resources']): CloudFormationTemplate {
  return { AWSTemplateFormatVersion: '2010-09-09', Resources: resources };
}

function stackInfo(name: string, tmpl: CloudFormationTemplate) {
  return {
    stackName: name,
    displayName: name,
    artifactId: name,
    template: tmpl,
    dependencyNames: [], dependencyIds: [],
    region: 'us-east-1',
  };
}

const rootResources = (): CloudFormationTemplate['Resources'] => ({
  Notifications: {
    Type: 'Custom::S3BucketNotifications',
    Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h', BucketName: 'b' },
  },
  Generic: {
    Type: 'AWS::CloudFormation::CustomResource',
    Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' },
  },
  Queue: { Type: 'AWS::SQS::Queue', Properties: {} },
});

type Saved = Record<string, { physicalId: string; customResourceStackId?: string }>;
function savedResources(stackName: string): Saved {
  const call = mockSaveState.mock.calls.find((c) => c[0] === stackName);
  expect(call, `no state saved for ${stackName}`).toBeDefined();
  return (call![2] as { resources: Saved }).resources;
}

describe('cdkd import records customResourceStackId (go-to-k/cdkd#7411)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockResolvedValue(null);
    mockSaveState.mockResolvedValue('"etag"');
    mockReadDeployedTemplate.mockResolvedValue({ Resources: {} });
    mockTryGetCfnResourceMap.mockResolvedValue(null);
    mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });
    cfnSend.mockImplementation(async () => {
      const err = new Error('Stack with id Src does not exist');
      err.name = 'ValidationError';
      throw err;
    });
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('a migrated root records the CloudFormation StackId on every custom-resource row, and on no other', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockGetCfnResourceTree.mockResolvedValue({
      stackName: 'Src',
      physicalId: 'Src',
      stackId: ROOT_ARN,
      resources: new Map([
        ['Notifications', 'cfn-notifications'],
        ['Generic', 'cfn-generic'],
        ['Queue', 'https://sqs/q'],
      ]),
      nested: new Map(),
    });

    await runImport(['S', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    const saved = savedResources('S');
    expect(saved['Notifications']!.physicalId).toBe('cfn-notifications');
    expect(saved['Notifications']!.customResourceStackId).toBe(ROOT_ARN);
    expect(saved['Generic']!.customResourceStackId).toBe(ROOT_ARN);
    expect(saved['Queue']!.physicalId).toBe('https://sqs/q');
    expect('customResourceStackId' in saved['Queue']!).toBe(false);
  });

  it("a nested child's custom resource records the CHILD stack's ARN, not the root's", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7411-'));
    try {
      const childPath = join(dir, 'Child.nested.template.json');
      writeFileSync(
        childPath,
        JSON.stringify({
          Resources: {
            ChildNotifications: {
              Type: 'Custom::S3BucketNotifications',
              Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' },
            },
          },
        })
      );
      const tmpl = template({
        ...rootResources(),
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [{ ...stackInfo('P', tmpl), nestedTemplates: { Child: childPath } }],
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'Src',
        physicalId: 'Src',
        stackId: ROOT_ARN,
        resources: new Map([
          ['Notifications', 'cfn-notifications'],
          ['Generic', 'cfn-generic'],
          ['Queue', 'https://sqs/q'],
          ['Child', CHILD_ARN],
        ]),
        nested: new Map([
          [
            'Child',
            {
              stackName: CHILD_ARN,
              physicalId: CHILD_ARN,
              stackId: CHILD_ARN,
              resources: new Map([['ChildNotifications', 'cfn-child-notifications']]),
              nested: new Map(),
            },
          ],
        ]),
      });

      await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

      expect(savedResources('P')['Notifications']!.customResourceStackId).toBe(ROOT_ARN);
      const child = savedResources('P~Child');
      expect(child['ChildNotifications']!.physicalId).toBe('cfn-child-notifications');
      expect(child['ChildNotifications']!.customResourceStackId).toBe(CHILD_ARN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a grandchild's custom resource records the GRANDCHILD stack's ARN, under P~Child~Grand", async () => {
    const GRAND_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Src-Child-Grand-Y/33333333-cccc';
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-import-7411-grand-'));
    try {
      const childPath = join(dir, 'Child.nested.template.json');
      const grandPath = join(dir, 'Grand.nested.template.json');
      writeFileSync(
        childPath,
        JSON.stringify({
          Resources: {
            Grand: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'g' },
              // How a grandchild's template is found: relative to the child's.
              Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
            },
          },
        })
      );
      writeFileSync(
        grandPath,
        JSON.stringify({
          Resources: {
            GrandNotifications: {
              Type: 'Custom::S3BucketNotifications',
              Properties: { ServiceToken: 'arn:aws:lambda:us-east-1:123456789012:function:h' },
            },
          },
        })
      );
      const tmpl = template({
        Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
      });
      mockSynthesize.mockResolvedValue({
        stacks: [
          {
            ...stackInfo('P', tmpl),
            nestedTemplates: { Child: childPath },
          },
        ],
      });
      mockGetCfnResourceTree.mockResolvedValue({
        stackName: 'Src',
        physicalId: 'Src',
        stackId: ROOT_ARN,
        resources: new Map([['Child', CHILD_ARN]]),
        nested: new Map([
          [
            'Child',
            {
              stackName: CHILD_ARN,
              physicalId: CHILD_ARN,
              stackId: CHILD_ARN,
              resources: new Map([['Grand', GRAND_ARN]]),
              nested: new Map([
                [
                  'Grand',
                  {
                    stackName: GRAND_ARN,
                    physicalId: GRAND_ARN,
                    stackId: GRAND_ARN,
                    resources: new Map([['GrandNotifications', 'cfn-grand-notifications']]),
                    nested: new Map(),
                  },
                ],
              ]),
            },
          ],
        ]),
      });

      await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

      const grand = savedResources('P~Child~Grand');
      expect(grand['GrandNotifications']!.physicalId).toBe('cfn-grand-notifications');
      expect(grand['GrandNotifications']!.customResourceStackId).toBe(GRAND_ARN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a migrated row the user pointed at ANOTHER physical id records none (go-to-k/cdkd#7478)', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockGetCfnResourceTree.mockResolvedValue({
      stackName: 'Src',
      physicalId: 'Src',
      stackId: ROOT_ARN,
      resources: new Map([
        ['Notifications', 'cfn-notifications'],
        ['Generic', 'cfn-generic'],
      ]),
      nested: new Map(),
    });

    await runImport([
      'S',
      '--app',
      'x',
      '--yes',
      '--migrate-from-cloudformation',
      'Src',
      '--resource',
      'Notifications=user-picked',
    ]);

    const saved = savedResources('S');
    expect(saved['Notifications']!.physicalId).toBe('user-picked');
    expect('customResourceStackId' in saved['Notifications']!).toBe(false);
    expect(saved['Generic']!.customResourceStackId).toBe(ROOT_ARN);
  });

  it('a custom resource the Retain update REPLACED records the StackId under its new id (#4873, go-to-k/cdkd#7478)', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: true });
    const tree = (notificationsId: string): CfnStackResourceTree => ({
      stackName: 'Src',
      physicalId: 'Src',
      stackId: ROOT_ARN,
      resources: new Map([
        ['Notifications', notificationsId],
        ['Generic', 'cfn-generic'],
      ]),
      nested: new Map(),
    });
    mockGetCfnResourceTree
      .mockResolvedValueOnce(tree('cfn-notifications-before'))
      .mockResolvedValueOnce(tree('cfn-notifications-after'));

    await runImport(['S', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    const saved = savedResources('S');
    expect(saved['Notifications']!.physicalId).toBe('cfn-notifications-after');
    expect(saved['Notifications']!.customResourceStackId).toBe(ROOT_ARN);
  });

  it('a plain import records none, even right after a migration in the same process', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockGetCfnResourceTree.mockResolvedValue({
      stackName: 'Src',
      physicalId: 'Src',
      stackId: ROOT_ARN,
      resources: new Map([['Notifications', 'cfn-notifications']]),
      nested: new Map(),
    });
    await runImport(['S', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);
    expect(savedResources('S')['Notifications']!.customResourceStackId).toBe(ROOT_ARN);

    mockSaveState.mockClear();
    await runImport([
      'S',
      '--app',
      'x',
      '--yes',
      '--resource',
      'Notifications=cfn-notifications',
    ]);
    expect('customResourceStackId' in savedResources('S')['Notifications']!).toBe(false);
  });

  it.each([
    ['carries a prior record of the SAME physical id', 'cfn-notifications', 'arn:recorded'],
    ['drops it for a DIFFERENT physical id', 'other-id', undefined],
  ])('a plain re-import %s', async (_label, physicalId, expected) => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockGetState.mockResolvedValue({
      etag: '"e"',
      state: {
        version: 18,
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          Notifications: {
            physicalId: 'cfn-notifications',
            resourceType: 'Custom::S3BucketNotifications',
            properties: {},
            attributes: {},
            dependencies: [],
            customResourceStackId: 'arn:recorded',
          },
        },
        outputs: {},
        lastModified: 0,
      },
    });
    await runImport([
      'S',
      '--app',
      'x',
      '--yes',
      '--force',
      '--resource',
      `Notifications=${physicalId}`,
    ]);
    const row = savedResources('S')['Notifications']!;
    expect(row.physicalId).toBe(physicalId);
    expect(row.customResourceStackId).toBe(expected);
  });
});

describe('a plain auto-mode import from a LIVE same-named stack records its StackId (go-to-k/cdkd#7478)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockGetState.mockResolvedValue(null);
    mockSaveState.mockResolvedValue('"etag"');
    mockReadDeployedTemplate.mockResolvedValue({ Resources: {} });
    cfnSend.mockImplementation(async () => {
      const err = new Error('Stack with id S does not exist');
      err.name = 'ValidationError';
      throw err;
    });
    resetAccountInfoCache();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
  });
  afterEach(() => {
    exitSpy.mockRestore();
  });

  const LIVE_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:stack/S/44444444-dddd';

  it('every custom-resource row adopted by its CloudFormation id records the live stack ARN, and no other row', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockTryGetCfnResourceMap.mockResolvedValue({
      stackId: LIVE_ARN,
      resources: new Map([
        ['Notifications', 'cfn-notifications'],
        ['Generic', 'cfn-generic'],
        ['Queue', 'https://sqs/q'],
      ]),
    });

    await runImport(['S', '--app', 'x', '--yes']);

    const saved = savedResources('S');
    expect(saved['Notifications']!.physicalId).toBe('cfn-notifications');
    expect(saved['Notifications']!.customResourceStackId).toBe(LIVE_ARN);
    expect(saved['Generic']!.customResourceStackId).toBe(LIVE_ARN);
    expect('customResourceStackId' in saved['Queue']!).toBe(false);
  });

  it('a row the user pointed at ANOTHER physical id (--auto --resource) records none', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockTryGetCfnResourceMap.mockResolvedValue({
      stackId: LIVE_ARN,
      resources: new Map([
        ['Notifications', 'cfn-notifications'],
        ['Generic', 'cfn-generic'],
      ]),
    });

    await runImport(['S', '--app', 'x', '--yes', '--auto', '--resource', 'Notifications=user-picked']);

    const saved = savedResources('S');
    expect(saved['Notifications']!.physicalId).toBe('user-picked');
    expect('customResourceStackId' in saved['Notifications']!).toBe(false);
    expect(saved['Generic']!.customResourceStackId).toBe(LIVE_ARN);
  });

  it('a stack whose rows report no StackId records none (the legacy value)', async () => {
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockTryGetCfnResourceMap.mockResolvedValue({
      resources: new Map([['Notifications', 'cfn-notifications']]),
    });

    await runImport(['S', '--app', 'x', '--yes']);

    expect('customResourceStackId' in savedResources('S')['Notifications']!).toBe(false);
  });
});

describe('getCloudFormationResourceTree reads each stack its OWN StackId (go-to-k/cdkd#7411)', () => {
  it('root and nested child each keep the StackId their DescribeStackResources rows report', async () => {
    const send = vi.fn(async (command: { input: { StackName?: string } }) =>
      command.input.StackName === 'Src'
        ? {
            StackResources: [
              { StackId: ROOT_ARN, LogicalResourceId: 'N', PhysicalResourceId: 'n', ResourceType: 'Custom::X' },
              {
                StackId: ROOT_ARN,
                LogicalResourceId: 'Child',
                PhysicalResourceId: CHILD_ARN,
                ResourceType: 'AWS::CloudFormation::Stack',
              },
            ],
          }
        : {
            StackResources: [
              { StackId: CHILD_ARN, LogicalResourceId: 'M', PhysicalResourceId: 'm', ResourceType: 'Custom::X' },
            ],
          }
    );
    const tree = await getCloudFormationResourceTree('Src', { send } as never);
    expect(tree.stackId).toBe(ROOT_ARN);
    expect(tree.nested.get('Child')!.stackId).toBe(CHILD_ARN);
  });

  it('leaves it absent when no row reports one', async () => {
    const send = vi.fn(async () => ({
      StackResources: [{ LogicalResourceId: 'N', PhysicalResourceId: 'n', ResourceType: 'Custom::X' }],
    }));
    const tree = await getCloudFormationResourceTree('Src', { send } as never);
    expect('stackId' in tree).toBe(false);
  });
});

describe('one Ctrl-C during an import (go-to-k/cdkd#10004)', () => {
  let hold: InterruptHold;
  let delivered: string[];
  let others: ReturnType<typeof process.listeners<'SIGINT'>>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    others = process.listeners('SIGINT');
    process.removeAllListeners('SIGINT');
    delivered = [];
    lockInterruptGuardTestSeam.deliver = (signal) => void delivered.push(signal);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit-mock');
    }) as never);
    mockGetState.mockResolvedValue(null);
    mockSaveState.mockResolvedValue('"etag"');
    mockReadDeployedTemplate.mockResolvedValue({ Resources: {} });
    mockTryGetCfnResourceMap.mockResolvedValue(null);
    mockPrepareRetirement.mockResolvedValue({ outcome: 'ready', templateUpdated: false });
    cfnSend.mockRejectedValue(
      Object.assign(new Error('Stack with id Src does not exist'), { name: 'ValidationError' })
    );
    resetAccountInfoCache();
    mockSynthesize.mockResolvedValue({ stacks: [stackInfo('S', template(rootResources()))] });
    mockGetCfnResourceTree.mockResolvedValue({
      stackName: 'Src',
      physicalId: 'Src',
      stackId: ROOT_ARN,
      resources: new Map([
        ['Notifications', 'n'],
        ['Generic', 'g'],
        ['Queue', 'https://sqs/q'],
      ]),
      nested: new Map(),
    });
    // The LockManager is a mock here; the real one holds interrupts like this.
    hold = holdInterrupts({ stackName: 'S', region: 'us-east-1' });
  });
  afterEach(async () => {
    hold.end();
    await new Promise((done) => setImmediate(done));
    vi.restoreAllMocks();
    delete lockInterruptGuardTestSeam.deliver;
    for (const listener of others) process.on('SIGINT', listener);
  });

  const migrate = (): Promise<void> =>
    runImport(['S', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

  it('asks no further resource, writes no state and leaves the CloudFormation stack alone', async () => {
    providerImport.mockImplementationOnce(async (input) => {
      process.emit('SIGINT', 'SIGINT');
      return { physicalId: input.knownPhysicalId ?? 'x', attributes: {} };
    });
    await expect(migrate()).rejects.toThrow();
    expect(providerImport).toHaveBeenCalledTimes(1);
    expect(mockPrepareRetirement).not.toHaveBeenCalled();
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(deleteRetiredCloudFormationStack).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('Nothing was imported.');
    hold.end();
    await new Promise((done) => setImmediate(done));
    expect(delivered).toEqual(['SIGINT']);
  });

  it('while the last resource is read, still writes no state', async () => {
    let reads = 0;
    providerImport.mockImplementation(async (input) => {
      if (++reads === 3) process.emit('SIGINT', 'SIGINT');
      return { physicalId: input.knownPhysicalId ?? 'x', attributes: {} };
    });
    await expect(runImport(['S', '--app', 'x', '--yes'])).rejects.toThrow();
    expect(reads).toBe(3);
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('Nothing was imported.');
  });

  it('right before the first write, still writes no state', async () => {
    providerImport.mockImplementation(async (input) => ({
      physicalId: input.knownPhysicalId ?? 'x',
      attributes: {},
    }));
    beforeFirstWrite = () => void process.emit('SIGINT', 'SIGINT');
    try {
      await expect(runImport(['S', '--app', 'x', '--yes'])).rejects.toThrow();
    } finally {
      beforeFirstWrite = () => undefined;
    }
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('Nothing was imported.');
  });

  it('during the Retain update, still writes no state and does not delete the stack', async () => {
    mockPrepareRetirement.mockImplementationOnce(async () => {
      process.emit('SIGINT', 'SIGINT');
      return { outcome: 'ready', templateUpdated: true };
    });
    await expect(migrate()).rejects.toThrow();
    expect(mockSaveState).not.toHaveBeenCalled();
    expect(deleteRetiredCloudFormationStack).not.toHaveBeenCalled();
    expect(errorSpy.mock.calls.flat().join(' ')).toContain('cdkd state was not written');
    expect(exitSpy).toHaveBeenCalled();
  });
});
