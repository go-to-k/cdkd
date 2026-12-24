/**
 * go-to-k/cdkd#9139 through the real deploy engine: a collision over a name an earlier, unfinished
 * deploy of this stack sent names that deploy as its cause, and a successful deploy whose template
 * no longer has the resource warns of it and forgets its intent.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { generatedNameFor, withStackScope } from '../../../src/provisioning/resource-name.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { awsSdkError } from '../_aws-sdk-error.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  return { getLogger: () => logger };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) => Promise.resolve(props)),
    resolveParameters: vi.fn().mockReturnValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
  getAccountInfo: vi.fn(async () => ({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

const STACK = 'App';
const STREAM = 'AWS::Kinesis::Stream';
const INSTANCE_ID = '00000000-0000-4000-8000-000000000000';
const nameOf = (logicalId: string): string =>
  withStackScope({ stackName: STACK, stackInstanceId: INSTANCE_ID, nameGenerations: new Map() }, () =>
    generatedNameFor(STREAM, logicalId)
  );

function buildEngine(opts: {
  creates: string[];
  ledger: Record<string, string>;
  collides?: boolean;
  /** A logical id the template names explicitly. */
  named?: Record<string, string>;
}) {
  let ledgerDoc: unknown = {
    ledgerVersion: 1,
    nonce: 'n-1',
    stateRecorded: true,
    sent: Object.fromEntries(
      Object.entries(opts.ledger).map(([id, name]) => [id, { base: `create-by-name:${STREAM}`, token: name, firstSentAt: 1 }])
    ),
  };
  const provider = {
    create: vi.fn(async (logicalId: string, _type: string, props: Record<string, unknown>) => {
      const name = (props['Name'] as string | undefined) ?? generatedNameFor(STREAM, logicalId);
      if (opts.collides) {
        throw new ProvisioningError(
          `Failed to create Kinesis stream ${logicalId}: Stream ${name} under account already exists.`,
          STREAM,
          logicalId,
          name,
          awsSdkError(`Stream ${name} under account already exists.`, 'ResourceInUseException')
        );
      }
      return { physicalId: name, attributes: {} };
    }),
    update: vi.fn(),
    delete: vi.fn(async () => undefined),
    import: vi.fn(async () => null),
  };
  const state: StackState = {
    version: 1,
    stackName: STACK,
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 1,
    stackInstanceId: INSTANCE_ID,
  } as StackState;
  const stateBackend = {
    getState: vi.fn(async () => ({ state, etag: 'e0' })),
    saveState: vi.fn().mockResolvedValue('e1'),
    stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue(INSTANCE_ID),
    listStacks: vi.fn(async () => []),
    loadRollbackJournal: vi.fn(async () => null),
    saveRollbackJournal: vi.fn(async () => undefined),
    purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
    rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
    warmConnections: vi.fn().mockResolvedValue(undefined),
    loadRetainedResources: vi.fn(async () => []),
    loadRetainedRecord: vi.fn(async () => null),
    earlierStateResources: vi.fn(async () => []),
    getRawObject: vi.fn(async () => null),
    listRawKeys: vi.fn(async () => []),
    saveRetainedResources: vi.fn(async () => undefined),
    deleteRollbackJournal: vi.fn(async () => undefined),
    loadCreateTokenLedger: vi.fn(async () => structuredClone(ledgerDoc)),
    saveCreateTokenLedger: vi.fn(async (_s: string, _r: string, doc: unknown) => {
      ledgerDoc = structuredClone(doc);
    }),
  };
  const change = (logicalId: string): ResourceChange => ({
    logicalId,
    changeType: 'CREATE',
    resourceType: STREAM,
    desiredProperties: opts.named?.[logicalId] ? { Name: opts.named[logicalId] } : {},
    propertyChanges: [],
  });
  const engine = new DeployEngine(
    stateBackend as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn().mockResolvedValue(undefined) } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(opts.creates.length > 0 ? [opts.creates] : []),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    {
      calculateDiff: vi.fn().mockResolvedValue(new Map(opts.creates.map((id) => [id, change(id)]))),
      hasChanges: vi.fn().mockReturnValue(opts.creates.length > 0),
      filterByType: vi.fn((changes: Map<string, ResourceChange>, type: string) =>
        [...changes.values()].filter((c) => c.changeType === type)
      ),
    } as never,
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      getCloudControlProvider: vi.fn(),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { concurrency: 4 },
    'us-east-1'
  );
  const template: CloudFormationTemplate = {
    Resources: Object.fromEntries(
      opts.creates.map((id) => [id, { Type: STREAM, Properties: opts.named?.[id] ? { Name: opts.named[id] } : {} }])
    ),
  };
  return { engine, template, ledger: () => ledgerDoc as { sent: Record<string, unknown> } };
}

const lines = (fn: ReturnType<typeof vi.fn>): string[] => fn.mock.calls.map((c) => String(c[0]));

describe('killed name-refusing creates through the deploy engine (go-to-k/cdkd#9139)', () => {
  beforeEach(() => vi.clearAllMocks());

  it("a collision over an earlier unfinished deploy's name names that deploy", async () => {
    const { engine, template, ledger } = buildEngine({
      creates: ['S'],
      ledger: { S: nameOf('S') },
      collides: true,
    });
    await expect(engine.deploy(STACK, template)).rejects.toThrow();
    expect(lines(vi.mocked(getLogger().error)).join('\n')).toContain(
      'an earlier deploy of this stack was about to send this create under that name'
    );
    // The failed re-run keeps the earlier intent: the resource it names may still exist.
    expect(Object.keys(ledger().sent)).toEqual(['S']);
  });

  it('a successful deploy without the resource warns of it by name and forgets it', async () => {
    const { engine, template, ledger } = buildEngine({ creates: ['T'], ledger: { S: nameOf('S') } });
    await engine.deploy(STACK, template);
    const warned = lines(vi.mocked(getLogger().warn)).filter((l) => l.includes('and did not finish'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(`S (${STREAM})`);
    expect(warned[0]).toContain(nameOf('S'));
    expect(ledger().sent).toEqual({});
  });

  it('a no-change deploy warns of it too: dropping the killed resource leaves nothing to diff', async () => {
    const { engine, template, ledger } = buildEngine({ creates: [], ledger: { S: nameOf('S') } });
    await engine.deploy(STACK, template);
    const warned = lines(vi.mocked(getLogger().warn)).filter((l) => l.includes('and did not finish'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(nameOf('S'));
    expect(ledger().sent).toEqual({});
  });

  it('a create this deploy made under an explicit name leaves the killed one named', async () => {
    const { engine, template } = buildEngine({
      creates: ['S'],
      ledger: { S: nameOf('S') },
      named: { S: 'explicit-stream' },
    });
    await engine.deploy(STACK, template);
    const warned = lines(vi.mocked(getLogger().warn)).filter((l) => l.includes('and did not finish'));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(nameOf('S'));
  });
});
