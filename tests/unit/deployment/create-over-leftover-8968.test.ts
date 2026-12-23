import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8968: an interrupted create's leftover can be what AWS refuses the next create for.
 * The refused create deletes it, when it is provably this logical id's own, and creates once more.
 */
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import { createOverOwnLeftover } from '../../../src/deployment/deploy-engine/create-over-leftover.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::EC2::VPCEndpoint';
const LEFT = 'vpce-0aaaaaaaaaaaaaaaa';
const REGION = 'us-east-1';

const awsError = (name = 'InvalidParameter', status = 400): Error =>
  Object.assign(new Error('private-dns-enabled cannot be set'), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: status },
  });
const refusal = (cause: Error = awsError()): ProvisioningError =>
  new ProvisioningError('Failed to create VPC endpoint Vpce', TYPE, 'Vpce', undefined, cause);

const failedCreate = (extra: Record<string, unknown> = {}) => ({
  logicalId: 'Vpce',
  changeType: 'CREATE',
  resourceType: TYPE,
  physicalId: LEFT,
  provisionedBy: 'sdk',
  physicalIdRecoveredFromError: true,
  attemptedProperties: {},
  ...extra,
});

const calls: string[] = [];
const del = vi.fn(async (_l: string, id: string) => {
  calls.push(`delete ${id}`);
});

function engineWith(
  opts: {
    failed?: unknown[];
    own?: Record<string, unknown>;
    other?: Record<string, unknown>;
    unreadable?: boolean;
    interrupted?: boolean;
    orphans?: unknown[];
  } = {}
) {
  const loadRollbackJournal = vi.fn(async () => {
    calls.push('journal');
    return { segments: [{ operations: [], failedOperations: opts.failed ?? [failedCreate()] }] };
  });
  const state = (resources: Record<string, unknown>) => ({ state: { resources, outputs: {} } });
  const stateBackend = {
    loadRollbackJournal,
    listStacks: vi.fn(async () => [
      { stackName: 'App', region: REGION },
      { stackName: 'Other', region: REGION },
    ]),
    getState: vi.fn(async (name: string) => {
      if (opts.unreadable) throw new Error('denied');
      return state(name === 'Other' ? (opts.other ?? {}) : {});
    }),
  };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger };
  const deps = {
    logger,
    options: {},
    stackRegion: REGION,
    stateBackend,
    providerRegistry: {
      getProviderFor: () => ({ provider: { delete: del }, provisionedBy: 'sdk' }),
    },
    secretsRun: () => ({ perResourceSecrets: new Map(), previousGenerationIds: new Set() }),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    crossStackReadKeyNormalizer: () => undefined,
    interrupted: () => opts.interrupted === true,
    recordEvent: vi.fn(),
  };
  const engine = {
    interrupted: opts.interrupted === true,
    logger,
    stateAtStart: { resources: opts.own ?? {}, outputs: {}, orphans: opts.orphans },
    rollbackDeps: () => deps,
  } as unknown as DeployEngine;
  return { engine, loadRollbackJournal, logger };
}

const input = { logicalId: 'Vpce', resourceType: TYPE, stackName: 'App', stateResources: {} };

function refusedOnce(error: unknown = refusal()) {
  let n = 0;
  return vi.fn(async () => {
    calls.push('create');
    if (n++ === 0) throw error;
    return 'made';
  });
}

beforeEach(() => {
  calls.length = 0;
  del.mockClear();
});

describe('createOverOwnLeftover (go-to-k/cdkd#8968)', () => {
  it('deletes the leftover a refused create meets, then creates once more', async () => {
    const { engine } = engineWith();
    await expect(createOverOwnLeftover(engine, input, refusedOnce())).resolves.toBe('made');
    expect(calls).toEqual(['create', 'journal', `delete ${LEFT}`, 'create']);
  });

  it('reads nothing when the create is not refused', async () => {
    const { engine } = engineWith();
    await createOverOwnLeftover(engine, input, async () => 'made');
    expect(calls).toEqual([]);
  });

  it('surfaces the second refusal and does not loop', async () => {
    const { engine } = engineWith();
    const second = refusal(awsError('Second'));
    const create = vi.fn().mockRejectedValueOnce(refusal()).mockRejectedValue(second);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(second);
    expect(create).toHaveBeenCalledTimes(2);
    expect(del).toHaveBeenCalledOnce();
  });

  const tracked = { resourceType: TYPE, physicalId: LEFT, properties: {} };
  it.each<[string, Parameters<typeof engineWith>[0]]>([
    ['the journal names no leftover', { failed: [] }],
    ['the leftover is another logical id’s', { failed: [failedCreate({ logicalId: 'Twin' })] }],
    ['the id came from no proven create', { failed: [failedCreate({ physicalIdRecoveredFromError: false })] }],
    ['the leftover is kept by policy', { failed: [failedCreate({ deletionPolicy: 'Retain' })] }],
    ['a snapshot policy applies', { failed: [failedCreate({ deletionPolicy: 'Snapshot' })] }],
    ['a Cloud Control id is not proof', { failed: [failedCreate({ provisionedBy: 'cc-api' })] }],
    ['this stack records it', { own: { Adopted: tracked } }],
    ['another stack records it', { other: { Theirs: tracked } }],
    ['another stack cannot be read', { unreadable: true }],
    ['the deploy is stopping', { interrupted: true }],
  ])('deletes nothing and keeps the refusal when %s', async (_why, opts) => {
    const { engine } = engineWith(opts);
    const error = refusal();
    const create = refusedOnce(error);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(error);
    expect(create).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps a leftover whose id is a name', async () => {
    const type = 'AWS::SQS::Queue';
    const { engine } = engineWith({ failed: [failedCreate({ resourceType: type, physicalId: 'q' })] });
    const error = refusal();
    await expect(
      createOverOwnLeftover(engine, { ...input, resourceType: type }, refusedOnce(error))
    ).rejects.toBe(error);
    expect(del).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ['a server error, which may have created it', refusal(awsError('InternalError', 500))],
    ['an error AWS did not write', new Error('local')],
    [
      'a create that made its resource',
      markCreatedBeforeFailure(refusal(), 'Vpce', TYPE, 'vpce-0bbbbbbbbbbbbbbbb'),
    ],
  ])('does not look for a leftover after %s', async (_why, error) => {
    const { engine } = engineWith();
    await expect(createOverOwnLeftover(engine, input, refusedOnce(error))).rejects.toBe(error);
    expect(calls).toEqual(['create']);
  });

  it('keeps the refusal when the leftover cannot be deleted', async () => {
    del.mockRejectedValueOnce(new Error('denied'));
    const { engine } = engineWith();
    const error = refusal();
    const create = refusedOnce(error);
    await expect(createOverOwnLeftover(engine, input, create)).rejects.toBe(error);
    expect(create).toHaveBeenCalledOnce();
  });
});
