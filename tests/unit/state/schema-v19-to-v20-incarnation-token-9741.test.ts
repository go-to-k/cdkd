import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import type { S3Client } from '@aws-sdk/client-s3';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import {
  classifyStateRecordAccess,
  minReaderVersionFor,
  STATE_SCHEMA_VERSION_CURRENT,
  STATE_SCHEMA_VERSIONS_READABLE,
  stateSchemaVersionFor,
  type StackState,
} from '../../../src/types/state.js';
import {
  recreatedTokenOf,
  withMintedIncarnation,
  withoutTokens,
} from '../../../src/types/state/incarnation.js';
import { clearBucketRegionCache } from '../../../src/utils/aws-region-resolver.js';

/**
 * Schema v20 — `ResourceState.incarnation` (go-to-k/cdkd#9741), a CONDITIONAL bump: a save stamps
 * 20 only while a record carries a re-create token, and then `minReaderVersion` names the version
 * the record would otherwise be, so a cdkd from v0.353.0 on opens it read-only. The save that ends
 * the journal strips the tokens, so the record returns to 16-19 with no command run.
 */
vi.mock('@aws-sdk/client-sts', () => ({
  STSClient: vi.fn(() => ({
    send: vi.fn().mockResolvedValue({ Account: '999999999999' }),
    destroy: vi.fn(),
  })),
  GetCallerIdentityCommand: vi.fn((input) => ({ ...input })),
}));

vi.mock('../../../src/utils/aws-region-resolver.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../src/utils/aws-region-resolver.js')
  >('../../../src/utils/aws-region-resolver.js');
  return { ...actual, resolveBucketRegion: vi.fn() };
});

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});

function makeClient(): { send: ReturnType<typeof vi.fn> } & Record<string, unknown> {
  return {
    send: vi.fn(),
    destroy: vi.fn(),
    config: {
      region: () => Promise.resolve('us-east-1'),
      credentials: () =>
        Promise.resolve({ accessKeyId: 'AKIAFAKE', secretAccessKey: 'fake-secret' }),
    },
  };
}

const plain = (physicalId: string) => ({
  physicalId,
  resourceType: 'AWS::SNS::Topic',
  properties: { DisplayName: 'v1' },
  attributes: {},
  dependencies: [],
});

const tokened = (physicalId: string, from = 'topic-a') =>
  withMintedIncarnation(plain(physicalId) as never, from);

const stateOf = (extra: Partial<StackState>): StackState =>
  ({
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: { T: plain('topic-a') },
    outputs: {},
    lastModified: 0,
    ...extra,
  }) as StackState;

describe('State schema v20 — conditional on a re-create token (go-to-k/cdkd#9741)', () => {
  let client: ReturnType<typeof makeClient>;
  let backend: S3StateBackend;

  beforeEach(async () => {
    vi.clearAllMocks();
    clearBucketRegionCache();
    const { resolveBucketRegion } = await import('../../../src/utils/aws-region-resolver.js');
    vi.mocked(resolveBucketRegion).mockResolvedValue('us-east-1');
    client = makeClient();
    backend = new S3StateBackend(
      client as unknown as S3Client,
      { bucket: 'b', prefix: 'cdkd' },
      { region: 'us-east-1' }
    );
  });

  const saved = async (state: StackState): Promise<Record<string, unknown>> => {
    client.send.mockResolvedValue({ ETag: '"new"' });
    await backend.saveState('S', 'us-east-1', state, { expectedEtag: '"e"' });
    const body = client.send.mock.calls
      .map(([command]) => (command as { input?: { Body?: unknown } }).input?.Body)
      .find((b): b is string => typeof b === 'string');
    return JSON.parse(body!) as Record<string, unknown>;
  };

  const loaded = async (body: unknown): Promise<StackState> => {
    client.send.mockReset();
    client.send.mockResolvedValueOnce({
      Body: { transformToString: () => Promise.resolve(JSON.stringify(body)) },
      ETag: '"e"',
    });
    return (await backend.getState('S', 'us-east-1'))!.state;
  };

  it('20 is current and readable', () => {
    expect(STATE_SCHEMA_VERSION_CURRENT).toBe(20);
    expect(STATE_SCHEMA_VERSIONS_READABLE).toContain(20);
  });

  it('a state with no token saves the bytes it did before: no minReaderVersion, 16', async () => {
    const body = await saved(stateOf({}));
    expect(body.version).toBe(16);
    expect('minReaderVersion' in body).toBe(false);
    expect(minReaderVersionFor(stateOf({}))).toBeUndefined();
  });

  it.each([
    ['a resource', stateOf({ resources: { T: tokened('topic-b') } as never })],
    ['an orphan record', stateOf({ orphans: [{ logicalId: 'O', state: tokened('o-2') }] as never })],
    [
      'a superseded record',
      stateOf({
        supersededResources: [{ logicalId: 'T', supersededAt: 1, state: tokened('t-2') }] as never,
      }),
    ],
  ])('a token on %s saves 20 with minReaderVersion 16', async (_l, state) => {
    expect(stateSchemaVersionFor(state)).toBe(20);
    const body = await saved(state);
    expect(body.version).toBe(20);
    expect(body.minReaderVersion).toBe(16);
  });

  it('v19 → v20 → v19: the token survives a load, and the strip returns the record to 19 bytes', async () => {
    const v19Body = await saved(
      stateOf({
        supersededResources: [
          { logicalId: 'K', supersededAt: 1, heldForCredentialReaders: ['R'], state: plain('k-1') },
        ],
      } as never)
    );
    expect(v19Body.version).toBe(19);
    const v19 = v19Body.version;
    const withToken = await loaded({
      ...v19Body,
      resources: { T: tokened('topic-b') },
    });
    const v20Body = await saved(withToken);
    expect(v20Body.version).toBe(20);
    expect(v20Body.minReaderVersion).toBe(v19);
    const reloaded = await loaded(v20Body);
    expect(recreatedTokenOf(reloaded.resources['T']!)).toBe(
      (v20Body.resources as Record<string, { incarnation: { token: string } }>)['T']!.incarnation
        .token
    );
    const back = await saved(withoutTokens(reloaded));
    expect(back.version).toBe(v19);
    expect('minReaderVersion' in back).toBe(false);
    expect(JSON.stringify(back.resources)).not.toContain('incarnation');
  });

  it('a newer record whose oldest reader this cdkd knows opens read-only; one with none is refused', () => {
    // An older binary runs this classifier with 20 beyond its list: the integ fixture
    // `schema-v19-to-v20-migration` runs a released binary against a v20 record.
    expect(classifyStateRecordAccess(21, 16)).toEqual({ kind: 'read-only', version: 21 });
    expect(classifyStateRecordAccess(21, undefined)).toEqual({ kind: 'unsupported' });
  });

  it('a token bound to another id is dropped at the save, and then the state is not v20', async () => {
    const moved = { ...tokened('topic-b'), physicalId: 'topic-c' };
    expect(recreatedTokenOf(moved as never)).toBeUndefined();
    const body = await saved(stateOf({ resources: { T: moved } as never }));
    expect(body.version).toBe(16);
    expect(JSON.stringify(body)).not.toContain('incarnation');
  });
});
