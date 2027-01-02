/**
 * go-to-k/cdkd#9357: `cdkd import --migrate-from-cloudformation` records each nested child's
 * CloudFormation stack name, read from its StackId, as `migratedStackName`, so its
 * `AWS::StackName` stays the name CloudFormation named its resources from. Driven through
 * `cdkd import` itself, child and grandchild, with the store answering what the import saved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { CfnStackResourceTree } from '../../../src/cli/commands/retire-cfn-stack.js';

const errorSpy = vi.hoisted(() => vi.fn());
const warnSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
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
    stackInstanceIdForFirstWrite: vi.fn(async () => '00000000-0000-4000-8000-000000000000'),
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
import { resetAccountInfoCache } from '../../../src/deployment/intrinsic-function-resolver.js';
import { cfnStackNameOfArn } from '../../../src/cli/commands/import/migrated-stack-ids.js';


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

type Saved = {
  migratedStackName?: string;
  migratedStackId?: string;
  resources: Record<string, { properties: Record<string, unknown> }>;
};
function saved(stackName: string): Saved {
  const call = mockSaveState.mock.calls.find((c) => c[0] === stackName);
  expect(call, `no state saved for ${stackName}`).toBeDefined();
  return call![2] as Saved;
}
const ROOT_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:stack/Src/11111111-aaaa';
const CHILD_ARN =
  'arn:aws:cloudformation:us-east-1:123456789012:stack/Src-Child-1ABCDEFGHIJK/22222222-bbbb';
const GRAND_ARN =
  'arn:aws:cloudformation:us-east-1:123456789012:stack/Src-Child-1ABCDEFGHIJK-Grand-2LMNOPQRSTUV/33333333-cccc';

const NAMED = {
  Type: 'AWS::SQS::Queue',
  Properties: { QueueName: { 'Fn::Sub': '${AWS::StackName}-q' } },
};

function tree(childArn: string, grandArn: string): CfnStackResourceTree {
  return {
    stackName: 'Src',
    physicalId: 'Src',
    stackId: ROOT_ARN,
    resources: new Map([['Child', childArn]]),
    nested: new Map([
      [
        'Child',
        {
          stackName: childArn,
          physicalId: childArn,
          stackId: childArn,
          resources: new Map([
            ['Grand', grandArn],
            ['Q', 'https://sqs/child-q'],
          ]),
          nested: new Map([
            [
              'Grand',
              {
                stackName: grandArn,
                physicalId: grandArn,
                stackId: grandArn,
                resources: new Map([['Q', 'https://sqs/grand-q']]),
                nested: new Map(),
              },
            ],
          ]),
        },
      ],
    ]),
  };
}

describe('cdkd import --migrate-from-cloudformation keeps a nested child its CloudFormation name (go-to-k/cdkd#9357)', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let dir: string;
  const store = new Map<string, unknown>();

  beforeEach(() => {
    store.clear();
    mockGetState.mockImplementation(async (name: string) =>
      store.has(name) ? { state: structuredClone(store.get(name)), etag: '"e"' } : null
    );
    mockSaveState.mockImplementation(async (...args: unknown[]) => {
      store.set(args[0] as string, structuredClone(args[2]));
      return '"etag"';
    });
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
    dir = mkdtempSync(join(tmpdir(), 'cdkd-import-9357-'));
    const childPath = join(dir, 'Child.nested.template.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Resources: {
          Q: NAMED,
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'g' },
            Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
          },
        },
      })
    );
    writeFileSync(join(dir, 'Grand.nested.template.json'), JSON.stringify({ Resources: { Q: NAMED } }));
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          ...stackInfo(
            'P',
            template({ Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } } })
          ),
          nestedTemplates: { Child: childPath },
        },
      ],
    });
  });
  afterEach(() => {
    exitSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('records the child and grandchild CloudFormation names, and resolves their resources from them', async () => {
    mockGetCfnResourceTree.mockResolvedValue(tree(CHILD_ARN, GRAND_ARN));

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    const child = saved('P~Child');
    expect(child.migratedStackName).toBe('Src-Child-1ABCDEFGHIJK');
    expect(child.resources['Q']!.properties['QueueName']).toBe('Src-Child-1ABCDEFGHIJK-q');
    const grand = saved('P~Child~Grand');
    expect(grand.migratedStackName).toBe('Src-Child-1ABCDEFGHIJK-Grand-2LMNOPQRSTUV');
    expect(grand.resources['Q']!.properties['QueueName']).toBe(
      'Src-Child-1ABCDEFGHIJK-Grand-2LMNOPQRSTUV-q'
    );
    expect('migratedStackName' in saved('P')).toBe(false);
  });

  it('a child whose StackId is not a stack ARN records no name and warns', async () => {
    mockGetCfnResourceTree.mockResolvedValue(tree('not-an-arn', GRAND_ARN));

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    expect('migratedStackName' in saved('P~Child')).toBe(false);
    expect(saved('P~Child~Grand').migratedStackName).toBe(
      'Src-Child-1ABCDEFGHIJK-Grand-2LMNOPQRSTUV'
    );
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(
      'Could not read the CloudFormation stack name of nested stack P~Child'
    );
  });

  it('a re-import of a child keeps the spelling its record has for a database name (#9987)', async () => {
    writeFileSync(
      join(dir, 'Child.nested.template.json'),
      JSON.stringify({
        Resources: { Q: { Type: 'AWS::RDS::DBInstance', Properties: { DBInstanceIdentifier: 'MyDb' } } },
      })
    );
    const source = tree(CHILD_ARN, GRAND_ARN);
    source.nested.get('Child')!.resources = new Map([['Q', 'mydb']]);
    source.nested.get('Child')!.nested = new Map();
    mockGetCfnResourceTree.mockResolvedValue(source);
    const run = async (): Promise<unknown> => {
      mockSaveState.mockClear();
      await runImport(['P', '--app', 'x', '--yes', '--force', '--migrate-from-cloudformation', 'Src']);
      return (saved('P~Child').resources['Q'] as { physicalId?: string }).physicalId;
    };
    expect(await run()).toBe('mydb');
    (store.get('P~Child') as { resources: { Q: { physicalId: string } } }).resources.Q.physicalId = 'MyDb';
    expect(await run()).toBe('MyDb');
  });

  it('a re-import whose child StackId is unreadable drops the name an earlier record carried', async () => {
    // The earlier record's name is no evidence about this CloudFormation child.
    store.set('P~Child', {
      version: 16,
      stackName: 'P~Child',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      stackInstanceId: '00000000-0000-4000-8000-000000000001',
      migratedStackName: 'Old-Name',
      parentStack: 'P',
      parentLogicalId: 'Child',
      parentRegion: 'us-east-1',
      lastModified: 0,
    });
    mockGetCfnResourceTree.mockResolvedValue(tree('not-an-arn', GRAND_ARN));

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    const child = saved('P~Child');
    expect('migratedStackName' in child).toBe(false);
    expect(child.resources['Q']!.properties['QueueName']).toMatch(/^P-Child-[A-Z0-9]{12}-q$/);
  });

  it('a child whose tree node has no StackId (no resources) reads its name from its physical id', async () => {
    const t = tree(CHILD_ARN, GRAND_ARN);
    delete (t.nested.get('Child') as { stackId?: string }).stackId;
    mockGetCfnResourceTree.mockResolvedValue(t);

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    expect(saved('P~Child').migratedStackName).toBe('Src-Child-1ABCDEFGHIJK');
    expect(saved('P~Child').migratedStackId).toBe(CHILD_ARN);
  });

  // go-to-k/cdkd#9363: each keeps its CloudFormation StackId, whose tail CloudFormation built
  // resources from.
  it('records the root, child and grandchild CloudFormation StackIds, and resolves their resources from them', async () => {
    const tailBuilt = {
      Type: 'AWS::SQS::Queue',
      Properties: {
        QueueName: { 'Fn::Select': [2, { 'Fn::Split': ['/', { Ref: 'AWS::StackId' }] }] },
      },
    };
    writeFileSync(
      join(dir, 'Child.nested.template.json'),
      JSON.stringify({
        Resources: {
          Q: tailBuilt,
          Grand: {
            Type: 'AWS::CloudFormation::Stack',
            Properties: { TemplateURL: 'g' },
            Metadata: { 'aws:asset:path': 'Grand.nested.template.json' },
          },
        },
      })
    );
    writeFileSync(join(dir, 'Grand.nested.template.json'), JSON.stringify({ Resources: { Q: tailBuilt } }));
    mockSynthesize.mockResolvedValue({
      stacks: [
        {
          ...stackInfo(
            'P',
            template({
              Q: tailBuilt,
              Child: { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'u' } },
            })
          ),
          nestedTemplates: { Child: join(dir, 'Child.nested.template.json') },
        },
      ],
    });
    const t = tree(CHILD_ARN, GRAND_ARN);
    (t.resources as Map<string, string>).set('Q', 'https://sqs/root-q');
    mockGetCfnResourceTree.mockResolvedValue(t);

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    for (const [record, arn] of [
      ['P', ROOT_ARN],
      ['P~Child', CHILD_ARN],
      ['P~Child~Grand', GRAND_ARN],
    ] as const) {
      expect(saved(record).migratedStackId).toBe(arn);
      expect(saved(record).resources['Q']!.properties['QueueName']).toBe(arn.split('/')[2]);
    }
  });

  it('a root whose StackId is unreadable drops the StackId an earlier record carried, and warns', async () => {
    store.set('P', {
      version: 16,
      stackName: 'P',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      stackInstanceId: '00000000-0000-4000-8000-000000000002',
      migratedStackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/Old/55555555-eeee',
      lastModified: 0,
    });
    const t = tree(CHILD_ARN, GRAND_ARN);
    delete (t as { stackId?: string }).stackId;
    mockGetCfnResourceTree.mockResolvedValue(t);

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src', '--force']);

    expect('migratedStackId' in saved('P')).toBe(false);
    expect(saved('P~Child').migratedStackId).toBe(CHILD_ARN);
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(
      'Could not read the CloudFormation StackId of stack P;'
    );
  });

  it('a stack whose StackId is unreadable drops the StackId an earlier record carried, and warns', async () => {
    store.set('P~Child', {
      version: 16,
      stackName: 'P~Child',
      region: 'us-east-1',
      resources: {},
      outputs: {},
      stackInstanceId: '00000000-0000-4000-8000-000000000001',
      migratedStackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/Old/44444444-dddd',
      parentStack: 'P',
      parentLogicalId: 'Child',
      parentRegion: 'us-east-1',
      lastModified: 0,
    });
    mockGetCfnResourceTree.mockResolvedValue(tree('not-an-arn', GRAND_ARN));

    await runImport(['P', '--app', 'x', '--yes', '--migrate-from-cloudformation', 'Src']);

    expect('migratedStackId' in saved('P~Child')).toBe(false);
    expect(saved('P~Child~Grand').migratedStackId).toBe(GRAND_ARN);
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(
      'Could not read the CloudFormation StackId of stack P~Child'
    );
  });
});

describe('cfnStackNameOfArn (go-to-k/cdkd#9357)', () => {
  it('reads the name of a stack ARN in any partition, and nothing else', () => {
    expect(cfnStackNameOfArn(CHILD_ARN)).toBe('Src-Child-1ABCDEFGHIJK');
    expect(
      cfnStackNameOfArn('arn:aws-cn:cloudformation:cn-north-1:123456789012:stack/A-b-1/uuid')
    ).toBe('A-b-1');
    for (const bad of [
      undefined,
      'Src-Child',
      'arn:aws:cloudformation:us-east-1:123456789012:stackset/A/uuid',
      'arn:aws:cloudformation:us-east-1:123456789012:stack/1bad/uuid',
      'arn:aws:cloudformation:us-east-1:123456789012:stack/A~b/uuid',
      'arn:aws:cloudformation:us-east-1:123456789012:stack/A',
    ]) {
      expect(cfnStackNameOfArn(bad)).toBeUndefined();
    }
  });
});
