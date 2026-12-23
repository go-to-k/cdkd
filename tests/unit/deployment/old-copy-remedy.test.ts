/** The text a user reads when the delete of a replaced copy finds another resource under its name. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const printed = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const sink = (message: unknown): void => void printed.push(String(message));
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: sink, error: sink, child: (): unknown => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => ({}), setAwsClients: vi.fn(), AwsClients: vi.fn() }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { deleteReplacedAfterCreate, retryDeferredReplacedDeletes } from '../../../src/deployment/deploy-engine/replacement.js';
import { retryCarriedSupersededResources } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import { assertRecordedIdentity } from '../../../src/provisioning/recorded-identity.js';
import { runMovedIdCleanups } from '../../../src/deployment/rollback-executor/replay-moved-id-cleanup.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';
import type { DeleteContext } from '../../../src/provisioning/region-check.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::Athena::WorkGroup';
const record = (physicalId: string, CreationTime: string): ResourceState =>
  ({ physicalId, resourceType: TYPE, properties: { Name: physicalId }, attributes: { CreationTime }, dependencies: [], provisionedBy: 'cc-api' }) as unknown as ResourceState;
const OLD = record('wg-old', '1797970666');
const NEW = record('wg-new', '1797970700');

let stranger: string;
const provider = {
  create: vi.fn(),
  update: vi.fn(),
  getAttribute: vi.fn(),
  delete: async (logicalId: string, physicalId: string, resourceType: string, _p: unknown, context: DeleteContext) => {
    await assertRecordedIdentity({ label: resourceType, resourceType, logicalId, physicalId, liveId: stranger, reread: async () => stranger, context });
  },
} as unknown as ResourceProvider;

function engineFor(): DeployEngine {
  return new DeployEngine({} as never, {} as never, {} as never, {} as never, { getProvider: () => provider, getProviderFor: () => ({ provider }) } as never, { concurrency: 1 } as never, 'us-east-1');
}
async function run(work: () => Promise<unknown>): Promise<string> {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    let done = false;
    const all = work().finally(() => (done = true));
    all.catch(() => undefined);
    while (!done) await vi.advanceTimersByTimeAsync(1000);
    await all;
  } finally {
    vi.useRealTimers();
  }
  return printed.join('\n');
}
beforeEach(() => {
  printed.length = 0;
  stranger = '1797999999';
});

const paths: Array<[string, () => Promise<unknown>]> = [
  ['(a) the end of the deploy that replaced it', async () => {
    const engine = engineFor();
    const state = engine.replacementRun;
    state.deferredReplacedDeletes = new Map();
    state.supersededHost = {};
    await deleteReplacedAfterCreate(state, engine.replacementDeps(), 'WG', TYPE, OLD, provider, OLD.properties, undefined, undefined, new Map(), 'cc-api');
    await retryDeferredReplacedDeletes(state, engine.replacementDeps(), 'S', { updated: 1, updatePartial: 0 });
    console.log('ROWS LEFT', state.supersededHost.supersededResources?.length);
  }],
  ['(b1) a later deploy', async () => {
    const host: Pick<StackState, 'supersededResources'> = { supersededResources: [{ logicalId: 'WG', supersededAt: 1, state: OLD }] };
    await retryCarriedSupersededResources(engineFor(), host, host.supersededResources!, { WG: NEW });
    printed.push('ROWS LEFT ' + String(host.supersededResources?.length));
  }],
  ['(b2) a destroy', async () => {
    const state = { version: 8, stackName: 'S', region: 'us-east-1', resources: {}, outputs: {}, lastModified: 1, supersededResources: [{ logicalId: 'WG', supersededAt: 1, state: OLD }] } as unknown as StackState;
    const save = vi.fn(async () => '"e"');
    const drop = vi.fn();
    const result = await runDestroyForStack('S', state, {
      stateBackend: { saveState: save, loadCreateTokenLedger: async () => null, deleteState: drop, getState: async () => ({ state, etag: 'e' }), listStacks: async () => [] },
      lockManager: { acquireLock: async () => true, releaseLock: vi.fn() },
      providerRegistry: { getProviderFor: () => ({ provider }), getProvider: () => provider },
      baseAwsClients: {}, baseRegion: 'us-east-1', stateBucket: 'b', skipConfirmation: true, stackDestroy: true,
    } as never);
    console.log('ERRORS', result.errorCount, 'STATE DELETED', drop.mock.calls.length);
  }],
  ['(c) a rollback that moved off it', () =>
    runMovedIdCleanups(
      { pending: [{ logicalId: 'WG', sent: OLD, provider, provisionedBy: 'cc-api', superseded: { logicalId: 'WG', supersededAt: 1, state: OLD }, secrets: new Map(), mask: (t: string) => t }] } as never,
      { stateResources: { WG: NEW }, stackName: 'S', ctx: { region: 'us-east-1', logger: { warn: (m: string) => printed.push(m), info: vi.fn(), debug: vi.fn(), error: vi.fn() } } as never, result: { warnings: 0 } as never, afterOp: undefined, interrupted: false }
    )],
];

describe('another resource holds the name of a replaced copy', () => {
  it.each(paths)('%s names no command that drops or re-points the live record', async (name, work) => {
    const text = await run(work);
    console.log(`==== ${name}\n${text}`);
    expect(text).toContain('CreationTime differs from the recorded one');
    expect(text).not.toMatch(/state orphan|cdkd import/);
  });
});
