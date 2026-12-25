/**
 * go-to-k/cdkd#4705: every path that removes a stack's record releases its
 * registry marker after it, non-fatally, so "a marker exists" keeps meaning
 * "a record exists under its prefix".
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const quiet = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn((): unknown => quiet) };
  return { getLogger: () => quiet };
});

import { releaseRegistryMarkerQuietly } from '../../../src/cli/commands/registry-release.js';
import { removeExportedStackRecord } from '../../../src/cli/commands/export.js';
import { crossPrefixEngineOptions } from '../../../src/cli/commands/cross-prefix-gate.js';

const logger = () => ({ warn: vi.fn(), debug: vi.fn() });

describe('releaseRegistryMarkerQuietly', () => {
  it('releases a top-level stack by the version known, and skips a nested child', async () => {
    const backend = { releaseRegistryMarker: vi.fn(async () => 'released' as const) };
    const known = { prefix: 'cdkd', etag: '"e"' };
    await releaseRegistryMarkerQuietly(backend, 'App', 'us-east-1', logger(), known);
    await releaseRegistryMarkerQuietly(backend, 'App~Child', 'us-east-1', logger());
    expect(backend.releaseRegistryMarker.mock.calls).toEqual([['App', 'us-east-1', known]]);
  });

  it('warns on a failure, never throws', async () => {
    const backend = {
      releaseRegistryMarker: vi.fn(async () => {
        throw new Error('S3 down');
      }),
    };
    const log = logger();
    await expect(releaseRegistryMarkerQuietly(backend, 'App', 'us-east-1', log)).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('Could not delete the stack registry marker'));
  });
});

const exportIndex = (order: string[]) => ({
  removeStack: vi.fn(async (_stack: string, _region?: string, opts?: { recordIs?: string }) => {
    order.push(opts?.recordIs === 'deleted' ? 'exports again' : 'exports');
    return { ok: true, heldIn: [] };
  }),
});

const exportBackend = (order: string[]) => ({
  deleteState: vi.fn(async () => {
    order.push('delete');
  }),
  ensureRetainedTombstone: vi.fn(async () => {
    order.push('tombstone');
  }),
  loadRetainedRecord: vi.fn(async () => null),
  saveRetainedResources: vi.fn(async () => undefined),
  releaseRegistryMarker: vi.fn(async () => {
    order.push('release');
    return 'released' as const;
  }),
});

describe('export removes the record, writes the tombstone, then releases the marker', () => {
  it('in that order (review m1: the tombstone ends the older-cdkd history license)', async () => {
    const order: string[] = [];
    await removeExportedStackRecord(exportBackend(order), exportIndex(order), 'App', 'us-east-1', undefined, logger());
    expect(order).toEqual(['exports', 'delete', 'exports again', 'tombstone', 'release']);
  });

  it('a nested node gets its tombstone too, and no marker', async () => {
    const order: string[] = [];
    await removeExportedStackRecord(exportBackend(order), exportIndex(order), 'App~Child', 'us-east-1', undefined, logger());
    expect(order).toEqual(['exports', 'delete', 'exports again', 'tombstone']);
  });

  it('a failed record delete throws and releases nothing', async () => {
    const backend = {
      deleteState: vi.fn(async () => {
        throw new Error('denied');
      }),
      releaseRegistryMarker: vi.fn(async () => 'released' as const),
      ensureRetainedTombstone: vi.fn(async () => undefined),
      loadRetainedRecord: vi.fn(async () => null),
      saveRetainedResources: vi.fn(async () => undefined),
    };
    await expect(removeExportedStackRecord(backend, exportIndex([]), 'App', 'us-east-1', undefined, logger())).rejects.toThrow('denied');
    expect(backend.ensureRetainedTombstone).not.toHaveBeenCalled();
    expect(backend.releaseRegistryMarker).not.toHaveBeenCalled();
  });
});

describe('a failed first deploy that left no record (crossPrefixEngineOptions)', () => {
  const guard = {
    full: vi.fn(),
    firstDeploy: vi.fn(),
    knownMarker: vi.fn(async () => ({ prefix: 'cdkd', etag: '' })),
  };
  it('releases this stack\'s marker by the version this run read; not for another (nested) stack', async () => {
    const backend = { releaseRegistryMarker: vi.fn(async () => 'released' as const) };
    const opts = crossPrefixEngineOptions({
      stackName: 'App',
      region: 'us-east-1',
      bucket: 'b',
      guard: guard as never,
      backend,
    });
    await opts.onFirstDeployLeftNoRecord!('App~Child');
    // G-b: another TOP-LEVEL stack of the same run is not this gate's.
    await opts.onFirstDeployLeftNoRecord!('Other');
    expect(backend.releaseRegistryMarker).not.toHaveBeenCalled();
    await opts.onFirstDeployLeftNoRecord!('App');
    expect(backend.releaseRegistryMarker).toHaveBeenCalledWith('App', 'us-east-1', { prefix: 'cdkd', etag: '' });
  });
  it('offers no hook without a backend', () => {
    const opts = crossPrefixEngineOptions({ stackName: 'App', region: 'us-east-1', bucket: 'b', guard: guard as never });
    expect(opts.onFirstDeployLeftNoRecord).toBeUndefined();
  });
});
