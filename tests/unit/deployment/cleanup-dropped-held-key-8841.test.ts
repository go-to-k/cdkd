/**
 * go-to-k/cdkd#8841: the cleanup run that drops a kept key IAM reports gone no longer holds the
 * removal of its IAM user, which `cdkd diff` listed as a template removal.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const deferred = vi.hoisted(() => ({ removals: [] as unknown[] }));
vi.mock('../../../src/deployment/deploy-engine/replacement.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/deploy-engine/replacement.js')>()),
  retryDeferredReplacedDeletes: vi.fn(async (..._args: unknown[]) => {
    deferred.removals.push(_args[5]);
  }),
}));

import { runCleanupPhase } from '../../../src/deployment/deploy-engine/nested-cleanup.js';
import { setGoneRereadDelayMs } from '../../../src/deployment/held-copy-gone.js';
import { settleHeldCredentialCopies } from '../../../src/deployment/deploy-engine/credential-held-superseded.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource/read-state.js';
import type { SupersededResourceRecord } from '../../../src/types/state.js';

const keyRow = (): SupersededResourceRecord => ({
  logicalId: 'Key',
  supersededAt: 1,
  state: {
    physicalId: 'AKIAHELDEXAMPLE',
    resourceType: 'AWS::IAM::AccessKey',
    provisionedBy: 'sdk',
    properties: { UserName: 'u' },
  } as SupersededResourceRecord['state'],
  heldForCredentialReaders: { holders: [{ logicalId: 'Param' }] },
});

function engine(gone: boolean) {
  return {
    stackRegion: 'us-east-1',
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    stateBackend: { listStacks: vi.fn(async () => []), getState: vi.fn() },
    providerRegistry: {
      getProviderFor: () => ({
        provider: { readCurrentState: vi.fn(async () => (gone ? RESOURCE_NOT_FOUND : { UserName: 'u' })) },
        provisionedBy: 'sdk',
      }),
    },
    replacementRun: { deferredReplacedDeletes: undefined, replacedOldMaySurvive: new Map() },
    replacementDeps: () => ({}),
  } as never;
}

describe('the cleanup over a kept key', () => {
  it.each([
    [true, false],
    [false, true],
  ])('key gone %s: its removed IAM user held %s', async (gone, heldUser) => {
    setGoneRereadDelayMs(0);
    const row = keyRow();
    const removals = {
      removals: [{ logicalId: 'User', resourceType: 'AWS::IAM::User', physicalId: 'U' }],
      held: new Map<string, string>(),
    };
    const deploy = engine(gone);
    const host = { supersededResources: [row] };
    await settleHeldCredentialCopies(deploy, 'S', host);
    await runCleanupPhase(deploy, {
      stackName: 'S',
      counts: { updated: 0, updatePartial: 0 },
      completedOperations: [],
      host,
      carried: [row],
      resources: {},
      releasedSomething: false,
      removals: removals as never,
    });
    expect(removals.held.has('User')).toBe(heldUser);
  });
});
