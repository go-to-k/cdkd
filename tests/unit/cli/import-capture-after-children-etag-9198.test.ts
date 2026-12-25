/**
 * go-to-k/cdkd#9198: a stack whose outputs pass runs after its children saves again with the etag
 * `captureAfterChildren` hands back: the etag of its own save when it captured, else the one given.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/cli/commands/import/observed-capture.js', () => ({
  captureObservedForImportedResources: vi.fn(async () => undefined),
}));
vi.mock('../../../src/deployment/cross-stack-writers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/cross-stack-writers.js')>()),
  loadCrossStackWriters: vi.fn(async () => ({ siblings: {}, unreadable: [] })),
}));

const { captureAfterChildren } = await import(
  '../../../src/cli/commands/import/capture-with-other-stacks.js'
);

function stack() {
  const saveState = vi.fn(async () => '"after-capture"');
  return {
    saveState,
    stack: {
      stateBackend: { saveState } as never,
      logger: { warn: vi.fn() } as never,
      stackName: 'P',
      region: 'us-east-1',
    },
  };
}
const capture = [{ resources: {} }, {}, {}, {}, new Set(), 'reconcile-with-aws'] as never;

describe('captureAfterChildren (#9198)', () => {
  it('returns the given etag and saves nothing when no baseline was refused', async () => {
    const { saveState, stack: s } = stack();
    expect(await captureAfterChildren(s, capture, new Set(), '"first"')).toBe('"first"');
    expect(saveState).not.toHaveBeenCalled();
  });

  it('returns the etag of its own save, made over the given one', async () => {
    const { saveState, stack: s } = stack();
    expect(await captureAfterChildren(s, capture, new Set(['Q']), '"first"')).toBe('"after-capture"');
    expect(saveState).toHaveBeenCalledWith('P', 'us-east-1', { resources: {} }, { expectedEtag: '"first"' });
  });
});
