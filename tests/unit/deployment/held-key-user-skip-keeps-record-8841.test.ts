/**
 * go-to-k/cdkd#8841: a deploy delete of an IAM user that owns a kept access key is skipped by
 * the provider guard; the deploy keeps the user's record instead of dropping it untracked.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  deleteReplacedAfterCreate,
  retryDeferredReplacedDeletes,
} from '../../../src/deployment/deploy-engine/replacement.js';
import { carriedSupersededRetrier } from '../../../src/deployment/deploy-engine/superseded-retry.js';
import { HELD_KEY_SKIP_REASON } from '../../../src/deployment/held-credential-registry.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../../src/types/state.js';

const USER = { physicalId: 'u', resourceType: 'AWS::IAM::User', properties: {} } as unknown as ResourceState;

describe('a skipped delete of a user owning a kept key keeps its record', () => {
  let reason: string;
  let provider: ResourceProvider;

  beforeEach(() => {
    reason = HELD_KEY_SKIP_REASON;
    provider = {
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(async () => ({ outcome: 'skipped', reason })),
    } as unknown as ResourceProvider;
  });

  function engine(deferred = false): { engine: DeployEngine; host: Pick<StackState, 'supersededResources'> } {
    const e = new DeployEngine(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { getProviderFor: () => ({ provider }), getProvider: () => provider } as never,
      { concurrency: 1 } as never,
      'us-east-1'
    );
    const host: Pick<StackState, 'supersededResources'> = {};
    e.replacementRun.supersededHost = host;
    if (deferred) e.replacementRun.deferredReplacedDeletes = new Map();
    return { engine: e, host };
  }

  const replace = (e: DeployEngine) =>
    deleteReplacedAfterCreate(e.replacementRun, e.replacementDeps(), 'User', 'AWS::IAM::User', USER, provider, {}, undefined, undefined, new Map(), 'sdk');

  it.each([
    ['inline', false],
    ['deferred to the cleanup', true],
  ])('the replaced user, %s, is recorded as an old copy and stays recorded', async (_l, deferred) => {
    const { engine: e, host } = engine(deferred);
    await replace(e);
    if (deferred) {
      await retryDeferredReplacedDeletes(e.replacementRun, e.replacementDeps(), 'S', { updated: 1, updatePartial: 0 });
    }
    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect(host.supersededResources?.map((r) => r.state)).toEqual([USER]);
    expect(e.replacementRun.replacedOldMaySurvive.get('User')).toBe('kept');
    expect(e.replacementRun.replacedDeleteSkips.has('User')).toBe(false);
  });

  it('another skip leaves it untracked (the control)', async () => {
    reason = 'some other reason';
    const { engine: e, host } = engine(false);
    await replace(e);
    expect(host.supersededResources ?? []).toEqual([]);
    expect(e.replacementRun.replacedDeleteSkips.has('User')).toBe(true);
  });

  it.each([
    [HELD_KEY_SKIP_REASON, 1],
    ['some other reason', 0],
  ])('a carried old user skipped for %s stays recorded: %i', async (why, kept) => {
    reason = why;
    const { engine: e } = engine();
    const entry: SupersededResourceRecord = { logicalId: 'User', supersededAt: 1, state: USER };
    const host: Pick<StackState, 'supersededResources'> = { supersededResources: [entry] };
    await carriedSupersededRetrier(e, host, {})(entry);
    expect(provider.delete).toHaveBeenCalledTimes(1);
    expect((host.supersededResources ?? []).length).toBe(kept);
  });
});
