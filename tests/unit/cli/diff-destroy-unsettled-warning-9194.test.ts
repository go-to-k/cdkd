/**
 * go-to-k/cdkd#9194: `cdkd diff` warns, reading nothing in AWS, when the
 * record says its last destroy was interrupted: the preview shows unchanged
 * what that destroy may have deleted.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

import { loadStateOrEmpty } from '../../../src/cli/commands/diff-recursive/load-state.js';
import { resetRefactorMarkerReadsForTest } from '../../../src/state/refactor-marker.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const record = (extra: Partial<StackState> = {}): StackState => ({
  stackName: 'S',
  region: 'us-east-1',
  version: 19,
  resources: { Q: { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {} } },
  outputs: {},
  lastModified: 0,
  ...extra,
});

const backend = (state: StackState) =>
  ({
    getState: vi.fn(async () => ({ state, etag: 'e' })),
    getObjectText: vi.fn(async () => undefined),
  }) as unknown as S3StateBackend;

const warned = () => warn.mock.calls.map((c) => String(c[0])).join('\n');

describe('cdkd diff after an interrupted destroy (go-to-k/cdkd#9194)', () => {
  beforeEach(() => {
    resetRefactorMarkerReadsForTest();
  });

  it('warns that records may name deleted resources, and blocks nothing', async () => {
    const out = await loadStateOrEmpty('S', 'us-east-1', backend(record({ destroyUnsettled: { since: 1 } })), undefined);
    expect(warned()).toContain('The last cdkd destroy of S was interrupted');
    expect(out.deployRefusals).toEqual([]);
  });

  it("names the deploy for a deploy's marker (go-to-k/cdkd#9207)", async () => {
    await loadStateOrEmpty(
      'S',
      'us-east-1',
      backend(record({ destroyUnsettled: { since: 1, inFlight: ['Q'], by: 'deploy' } })),
      undefined
    );
    expect(warned()).toContain('The last cdkd deploy or rollback of S did not confirm deleting the resources it removed from its template, replaced or rolled back: its state may name resources that it deleted');
    expect(warned()).not.toContain('cdkd destroy');
  });

  it('CONTROL: no marker, no warning', async () => {
    await loadStateOrEmpty('S', 'us-east-1', backend(record()), undefined);
    expect(warned()).not.toContain('interrupted');
  });
});
