/**
 * go-to-k/cdkd#6865, through the real `DeployEngine`: a producer whose custom
 * resource is updated in place (a fresh `Timestamp`) and whose export reads
 * that resource, while a stack outside the run imports the export.
 *
 * CloudFormation (measured 2026-11-23) updates the custom resource first and
 * refuses only when the export's value then differs, rolling back by
 * re-invoking the handler with the old properties. The deploy does the same:
 * the same value deploys; a different value fails the deploy after the update
 * and the automatic rollback re-sends the previous properties; under
 * `--no-rollback` nothing is reverted and the journal keeps the update.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { ExportInUseError } from '../../../src/utils/error-handler.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const CR = 'Custom::Probe';
const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:handler';
const EXPORT = 'Producer:Value';

interface UpdateCall {
  ts: unknown;
  previousTs: unknown;
}

async function deploy(opts: {
  returns: string;
  noRollback?: boolean;
  consumerImports?: boolean;
  /** A queue record the template drops: the plan DELETEs it. */
  withDelete?: boolean;
  /** A queue whose name changes: the plan REPLACES it. */
  withReplacement?: boolean;
  replace?: boolean;
  forceStatefulRecreation?: boolean;
  /** The updated resource's type; a custom resource by default. */
  type?: string;
  /** What the export publishes and the record holds. */
  published?: string;
  /** A private-type resource with an edit, and a queue whose create-only name reads it. */
  withUnmeasuredReader?: boolean;
  /** What the gateway's `Name` reads before its update; `q1` by default. */
  recordedGatewayName?: string;
  /** What it reads after the update; `q1` by default. */
  gatewayName?: string;
  /** The gateway reader's type; a queue by default. */
  readerType?: string;
  /** The updated resource's recorded and template properties, and its recorded attributes. */
  resource?: { recorded: object; template: object; attributes: object };
  /** The updated resource's recorded `Value`; `v1` by default. */
  recorded?: string;
  /** The exported value; an attribute of the updated resource by default. */
  exports?: unknown;
  /** A parameter that reads the gateway's name and an access key's secret, which state masks. */
  withSecretReader?: boolean;
}): Promise<{
  provider: {
    update: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn> };
  updates: UpdateCall[];
  thrown: unknown;
  listStacks: ReturnType<typeof vi.fn>;
  listRetiringExports: ReturnType<typeof vi.fn>;
  journalReasons: unknown[];
}> {
  const type = opts.type ?? CR;
  const published = opts.published ?? 'v1';
  const updates: UpdateCall[] = [];
  const listRetiringExports = vi.fn().mockResolvedValue(undefined);
  const provider = {
    create: vi.fn(async () => ({
      physicalId: 'new-queue',
      attributes: { QueueName: opts.gatewayName ?? 'q2' },
    })),
    update: vi.fn(
      async (
        _logicalId: string,
        pid: string,
        _type: string,
        props: Record<string, unknown>,
        prev: Record<string, unknown>
      ) => {
        if (props['Ts'] === undefined) return { physicalId: pid, attributes: { Name: opts.gatewayName ?? 'q1' } };
        updates.push({ ts: props['Ts'], previousTs: prev['Ts'] });
        // The handler: the deploy's update returns `opts.returns`; the
        // rollback's re-send of the old properties returns the old value.
        const value = props['Ts'] === '1' ? 'v1' : opts.returns;
        return { physicalId: pid, attributes: { Value: value } };
      }
    ),
    delete: vi.fn(async () => undefined),
    getAttribute: vi.fn(),
  };
  const queue = (name: string): ResourceState =>
    ({
      physicalId: `https://sqs.us-east-1.amazonaws.com/123456789012/${name}`,
      resourceType: 'AWS::SQS::Queue',
      properties: { QueueName: name },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    }) as ResourceState;
  const producer: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: 'Producer',
    region: 'us-east-1',
    resources: {
      Cr: {
        physicalId: 'cr-1',
        resourceType: type,
        properties: opts.resource?.recorded ?? { ServiceToken: TOKEN, Ts: '1' },
        attributes: opts.resource?.attributes ?? { Value: opts.recorded ?? 'v1' },
        dependencies: [],
        provisionedBy: 'sdk',
      } as ResourceState,
      ...(opts.withDelete === true && { Gone: queue('gone-q') }),
      ...(opts.withReplacement === true && { Q: queue('q1') }),
      ...(opts.withUnmeasuredReader === true && {
        G: {
          physicalId: 'gw-1',
          resourceType: 'MyOrg::Net::Gateway',
          properties: { Size: '1' },
          attributes: { Name: opts.recordedGatewayName ?? 'q1' },
          dependencies: [],
          provisionedBy: 'sdk',
        } as ResourceState,
        Q:
          opts.readerType === undefined
            ? { ...queue('q1'), dependencies: ['G'] }
            : {
                ...queue('q1'),
                resourceType: opts.readerType,
                properties: { Name: 'q1' },
                attributes: { Name: 'q1' },
                dependencies: ['G'],
              },
      }),
      ...(opts.withSecretReader === true && {
        Key: {
          physicalId: 'AKIAEXAMPLE',
          resourceType: 'AWS::IAM::AccessKey',
          properties: { UserName: 'u' },
          attributes: { SecretAccessKey: '***' },
          dependencies: [],
          provisionedBy: 'sdk',
        } as ResourceState,
        Reader: {
          physicalId: 'reader',
          resourceType: 'AWS::Lambda::Function',
          properties: {
            FunctionName: 'reader',
            Environment: { Variables: { NAME: 'q1', KEY: '***' } },
          },
          attributes: {},
          dependencies: ['G', 'Key'],
          provisionedBy: 'sdk',
        } as ResourceState,
      }),
    },
    outputs: { Exported: published, [EXPORT]: published },
    exportNames: [EXPORT],
    lastModified: 0,
  } as StackState;
  const consumer = {
    imports:
      opts.consumerImports === false
        ? []
        : [{ sourceStack: 'Producer', sourceRegion: 'us-east-1', exportName: EXPORT }],
  };
  const template = {
    Resources: {
      Cr: {
        Type: type,
        Properties: opts.resource?.template ?? { ServiceToken: TOKEN, Ts: '2' },
      },
      ...(opts.withReplacement === true && {
        Q: { Type: 'AWS::SQS::Queue', Properties: { QueueName: 'q2' } },
      }),
      ...(opts.withUnmeasuredReader === true && {
        G: { Type: 'MyOrg::Net::Gateway', Properties: { Size: '2' } },
        Q: {
          Type: opts.readerType ?? 'AWS::SQS::Queue',
          Properties: {
            [opts.readerType === undefined ? 'QueueName' : 'Name']: { 'Fn::GetAtt': ['G', 'Name'] },
          },
        },
      }),
      ...(opts.withSecretReader === true && {
        Key: { Type: 'AWS::IAM::AccessKey', Properties: { UserName: 'u' } },
        Reader: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            FunctionName: 'reader',
            Environment: {
              Variables: {
                NAME: { 'Fn::GetAtt': ['G', 'Name'] },
                KEY: { 'Fn::GetAtt': ['Key', 'SecretAccessKey'] },
              },
            },
          },
        },
      }),
    },
    Outputs: {
      Exported: { Value: opts.exports ?? { 'Fn::GetAtt': ['Cr', 'Value'] }, Export: { Name: EXPORT } },
    },
  } as unknown as CloudFormationTemplate;
  const listStacks = vi.fn().mockResolvedValue([
    { stackName: 'Producer', region: 'us-east-1' },
    { stackName: 'Consumer', region: 'us-east-1' },
  ]);
  const getState = vi.fn(async (name: string) =>
    name === 'Producer' ? { state: producer, etag: 'e0' } : { state: consumer, etag: 'c0' }
  );
  const journalReasons: unknown[] = [];
  const engine = new DeployEngine(
    {
      getState,
      listStacks,
      saveState: vi.fn(async () => 'etag'),
      getStateIfExists: vi.fn(async () => ({ state: producer, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
        journalReasons.push((segment as { reason?: unknown }).reason);
      }),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn(),
      listRetiringExports,
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi
        .fn()
        .mockReturnValue(
          opts.withUnmeasuredReader === true
            ? [['Cr', 'G', ...(opts.withSecretReader === true ? ['Key'] : [])], ['Q', ...(opts.withSecretReader === true ? ['Reader'] : [])]]
            : [opts.withReplacement === true ? ['Cr', 'Q'] : ['Cr']]
        ),
      getDirectDependencies: vi
        .fn()
        .mockImplementation((_dag: unknown, id: string) =>
          (id === 'Q' || (id === 'Cr' && opts.resource !== undefined)) &&
          opts.withUnmeasuredReader === true
            ? ['G']
            : id === 'Reader'
              ? ['G', 'Key']
              : []
        ),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    {
      dryRun: false,
      ...(opts.noRollback === true && { noRollback: true }),
      ...(opts.replace === true && { replace: true }),
      ...(opts.forceStatefulRecreation === true && { forceStatefulRecreation: true }),
    },
    'us-east-1'
  );
  let thrown: unknown;
  await engine.deploy('Producer', template).catch((e: unknown) => {
    thrown = e;
  });
  return { provider, updates, thrown, listStacks, listRetiringExports, journalReasons };
}

beforeEach(() => {
  log.warn.mockClear();
});

describe('a custom resource feeding an imported export (#6865)', () => {
  it('deploys when the handler returns the published value, as CloudFormation does', async () => {
    const run = await deploy({ returns: 'v1' });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([{ ts: '2', previousTs: '1' }]);
    // The value did not move, so no consumer was looked for.
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('fails after the update when the value moved, and the rollback re-sends the old properties', async () => {
    const run = await deploy({ returns: 'v2' });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
    expect((run.thrown as Error).message).toContain('so this deploy fails and is rolled back');
    // The deploy's update, then the rollback's re-send of Ts=1 (from Ts=2).
    expect(run.updates).toEqual([
      { ts: '2', previousTs: '1' },
      { ts: '1', previousTs: '2' },
    ]);
    expect(run.journalReasons).toContain('auto-rollback-started');
    // An UPDATE's rollback deletes nothing.
    expect(run.provider.delete).not.toHaveBeenCalled();
  });

  // The post-update check runs after the create / update phase, where a
  // replacement's old copy and a nested child's deletes are already gone: such
  // a plan keeps the plan-time refusal, before anything is touched.
  it.each([
    ['a DELETE', { withDelete: true }],
    ['a replacement', { withReplacement: true }],
    ['--replace', { replace: true }],
    ['--force-stateful-recreation', { forceStatefulRecreation: true }],
  ])('refuses at plan time, touching nothing, when the plan also has %s', async (_label, extra) => {
    const run = await deploy({ returns: 'v1', ...extra });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
    expect((run.thrown as Error).message).toContain('Nothing was changed.');
    expect(run.updates).toEqual([]);
    expect(run.provider.create).not.toHaveBeenCalled();
    expect(run.provider.delete).not.toHaveBeenCalled();
  });

  it('under --no-rollback, fails without reverting and journals the update for cdkd rollback', async () => {
    const run = await deploy({ returns: 'v2', noRollback: true });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
    expect(run.updates).toEqual([{ ts: '2', previousTs: '1' }]);
    expect(run.journalReasons).toEqual(['no-rollback-failure']);
  });

  it('deploys a moved value no stack imports', async () => {
    const run = await deploy({ returns: 'v2', consumerImports: false });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([{ ts: '2', previousTs: '1' }]);
    // #9308: the post-update scan lists the moved export in the lock before it reads consumers.
    expect(run.listRetiringExports.mock.calls).toEqual([['Producer', 'us-east-1', [EXPORT]]]);
    expect(run.listRetiringExports.mock.invocationCallOrder[0]).toBeLessThan(
      run.listStacks.mock.invocationCallOrder[0]!
    );
    expect(run.listStacks).toHaveBeenCalled();
  });
});

describe('an attribute no audit settled, feeding an imported export (#9627)', () => {
  const type = 'MyOrg::Net::Gateway';
  const alsoIrreversible = [
    ['a DELETE', { withDelete: true }],
    ['a replacement', { withReplacement: true }],
    ['--replace', { replace: true }],
    ['a reader the update may replace', { withUnmeasuredReader: true }],
  ] as const;

  it('deploys when the value did not move', async () => {
    const run = await deploy({ type, returns: 'v1' });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toHaveLength(1);
    expect(run.listStacks).not.toHaveBeenCalled();
  });

  it('fails after the update and rolls back when it moved', async () => {
    const run = await deploy({ type, returns: 'v2' });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
    expect(run.updates).toHaveLength(2);
  });

  it.each(alsoIrreversible)('is not refused when the plan also has %s', async (_label, extra) => {
    const run = await deploy({ type, returns: 'v1', ...extra });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toHaveLength(1);
    expect(run.listRetiringExports).not.toHaveBeenCalled();
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain(EXPORT);
  });

  it('warns, naming the export, when it moved in a plan that cannot be rolled back', async () => {
    const run = await deploy({ type, returns: 'v2', withDelete: true });
    expect(run.thrown).toBeUndefined();
    const said = log.warn.mock.calls.flat().join('\n');
    expect(said).toContain(`changed the value of export ${EXPORT}`);
    expect(said).toMatch(/The old value stays in \S+ until you deploy it again/);
    // Before the scan, so a consumer deploying at the same time reads it.
    expect(run.listRetiringExports.mock.calls).toEqual([['Producer', 'us-east-1', [EXPORT]]]);
    expect(run.listRetiringExports.mock.invocationCallOrder[0]).toBeLessThan(
      run.listStacks.mock.invocationCallOrder.at(-1)!
    );
  });

  it('warns of nothing when no other stack imports the moved export', async () => {
    const run = await deploy({ type, returns: 'v2', withDelete: true, consumerImports: false });
    expect(run.thrown).toBeUndefined();
    expect(run.listStacks).toHaveBeenCalled();
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain(EXPORT);
  });

  it('is not refused over a published value state holds only as a mask', async () => {
    const run = await deploy({ type, returns: 'v1', published: '***' });
    expect(run.thrown).toBeUndefined();
  });

  it('leaves a custom resource export deferred beside a reader only it may replace', async () => {
    const run = await deploy({ returns: 'v1', withUnmeasuredReader: true });
    expect(run.thrown).toBeUndefined();
    expect(run.updates).toEqual([{ ts: '2', previousTs: '1' }]);
  });

  it('compares an export of a resource only such an attribute brings into the plan', async () => {
    const run = await deploy({
      type,
      returns: 'v1',
      withUnmeasuredReader: true,
      readerType: 'MyOrg::Net::Route',
      gatewayName: 'q9',
      exports: { 'Fn::GetAtt': ['Q', 'Name'] },
      published: 'q1',
    });
    expect(run.provider.update.mock.calls.map(([id]) => id)).toContain('Q');
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
  });

  it('compares an export of a property whose own change also reads such an attribute', async () => {
    const ontap = (HAPairs: unknown, WeeklyMaintenanceStartTime: string) => ({
      FileSystemType: 'ONTAP',
      OntapConfiguration: { HAPairs, WeeklyMaintenanceStartTime },
    });
    const run = await deploy({
      type: 'AWS::FSx::FileSystem',
      returns: 'v1',
      withUnmeasuredReader: true,
      readerType: 'MyOrg::Net::Route',
      recordedGatewayName: '1',
      gatewayName: '2',
      resource: {
        recorded: ontap('1', '1:01:00'),
        template: ontap({ 'Fn::GetAtt': ['G', 'Name'] }, '2:01:00'),
        attributes: { OntapInterclusterIpAddresses: 'v1' },
      },
      exports: { 'Fn::GetAtt': ['Cr', 'OntapInterclusterIpAddresses'] },
    });
expect(run.updates).toEqual([]);
    expect(run.provider.update.mock.calls.map(([id]) => id)).toContain('Cr');
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
  });

  it('refuses a replacement that turns up late, where the plan would only warn', async () => {
    const run = await deploy({
      type,
      returns: 'v1',
      withUnmeasuredReader: true,
      gatewayName: 'q9',
      exports: { 'Fn::GetAtt': ['Q', 'QueueName'] },
      published: 'q1',
    });
    expect((run.thrown as Error | undefined)?.cause).toBeInstanceOf(ExportInUseError);
    expect(run.provider.create).not.toHaveBeenCalled();
  });

  it('is not refused over a published value state masks in part', async () => {
    const run = await deploy({
      type,
      returns: 'v1',
      published: 'x-***',
      recorded: '***',
      exports: { 'Fn::Join': ['', ['x-', { 'Fn::GetAtt': ['Cr', 'Value'] }]] },
    });
    expect(run.thrown).toBeUndefined();
  });

  it('is refused beside a custom resource value that moved', async () => {
    const run = await deploy({
      returns: 'v2',
      withUnmeasuredReader: true,
      exports: { 'Fn::Join': ['-', [{ 'Fn::GetAtt': ['Cr', 'Value'] }, { 'Fn::GetAtt': ['G', 'Name'] }]] },
      published: 'v1-q1',
    });
    expect(run.thrown).toBeInstanceOf(ExportInUseError);
  });

  it('leaves a reader that also needs a secret cdkd cannot send again, and says so', async () => {
    const run = await deploy({
      type,
      returns: 'v1',
      withUnmeasuredReader: true,
      withSecretReader: true,
    });
    expect(run.thrown).toBeUndefined();
    expect(run.provider.update.mock.calls.map(([id]) => id)).not.toContain('Reader');
    expect(log.warn.mock.calls.flat().join('\n')).toContain('Reader: Environment may read a new');
  });
});
