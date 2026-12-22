/**
 * A current access key kept for its readers is persisted in the stack's `heldAccessKeys` list,
 * which every state builder carries (`stack-instance-id-carriers.test.ts` fences the builders);
 * a writer that rebuilds or moves the record keeps the hold, one that drops the record ends it.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { applyHeldAccessKeys, liftHeldAccessKeys } from '../../../src/state/held-access-keys.js';
import { stackInstanceIdCarriedFrom } from '../../../src/types/state/helpers.js';
import { stateSchemaVersionFor, type ResourceState, type StackState } from '../../../src/types/state.js';
import {
  noteOwnAccessKey,
  recordStackAccessKeys,
  strippableAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { JournalS3, type Proc } from './_journal-s3.js';

vi.mock('../../../src/utils/logger.js', () => {
  const l: Record<string, unknown> = {};
  Object.assign(l, {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => l,
  });
  return { getLogger: () => l };
});

vi.mock('../../../src/utils/aws-region-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-region-resolver.js')>()),
  resolveBucketRegion: vi.fn(async () => 'us-east-1'),
}));

const STACK = 'held-key-stack';
const REGION = 'us-east-1';
const KEY = 'AKIAHELDCURRENT1';
const HOLD = { holders: [{ logicalId: 'Param' }] };

const keyRecord = (extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: KEY,
  resourceType: 'AWS::IAM::AccessKey',
  provisionedBy: 'sdk',
  properties: { UserName: 'u', Serial: 1 },
  ...extra,
});

const stack = (resources: Record<string, ResourceState>, extra: Partial<StackState> = {}): StackState =>
  ({
    version: 18,
    stackName: STACK,
    region: REGION,
    resources,
    outputs: {},
    lastModified: 1,
    stackInstanceId: 'inst-1',
    ...extra,
  }) as StackState;

function backend(): { s3: JournalS3; backend: S3StateBackend } {
  const s3 = new JournalS3(() => undefined);
  const proc: Proc = { id: 'p', dead: false, deletesFailed: 0 };
  return {
    s3,
    backend: new S3StateBackend(s3.clientFor(proc), {
      bucket: `held-${Math.random().toString(36).slice(2)}`,
      prefix: 'cdkd',
    }),
  };
}

/** A rollback's `--orphan` marked the record in memory; the save persists it. */
async function heldStack(): Promise<{ b: S3StateBackend; s3: JournalS3; loaded: StackState }> {
  const { s3, backend: b } = backend();
  await b.saveState(STACK, REGION, stack({ Key: keyRecord({ heldForCredentialReaders: HOLD }) }));
  const loaded = (await b.getState(STACK, REGION))!.state;
  return { b, s3, loaded };
}

function persisted(s3: JournalS3, b: S3StateBackend): Record<string, unknown> {
  return JSON.parse(s3.objects.get(b.getStateKey(STACK, REGION))!.body) as Record<string, unknown>;
}

describe('a current access key held for its readers survives every record rewrite (#8841)', () => {
  it('a save moves the record mark into the stack list, in schema 19; a load marks the record', async () => {
    const { b, s3, loaded } = await heldStack();
    const body = persisted(s3, b);
    expect(body['version']).toBe(19);
    expect(body['heldAccessKeys']).toEqual([
      { logicalId: 'Key', physicalId: KEY, heldForCredentialReaders: HOLD },
    ]);
    expect((body['resources'] as Record<string, Record<string, unknown>>)['Key']).not.toHaveProperty(
      'heldForCredentialReaders'
    );
    expect(loaded.resources['Key']?.heldForCredentialReaders).toEqual(HOLD);
  });

  // Each writer rebuilds the state from the loaded one through `stackInstanceIdCarriedFrom`.
  it.each<[string, (loaded: StackState) => StackState]>([
    [
      'deploy (in-place update), drift --revert / --accept, import, scrub: the record is rebuilt',
      (loaded) =>
        stack(
          { Key: keyRecord({ properties: { UserName: 'u', Serial: 1, Status: 'Inactive' } }) },
          stackInstanceIdCarriedFrom(loaded)
        ),
    ],
    [
      'refactor / logical-id rename: the record moves to another logical id',
      (loaded) => stack({ Renamed: keyRecord() }, stackInstanceIdCarriedFrom(loaded)),
    ],
    [
      'state refresh-observed and other in-place edits: the loaded state is spread',
      (loaded) => ({
        ...loaded,
        resources: { Key: { ...keyRecord(), observedProperties: { Status: 'Active' } } },
      }),
    ],
    [
      'a rollback replay: the record is restored from the journal without the mark',
      (loaded) => stack({ Key: keyRecord() }, stackInstanceIdCarriedFrom(loaded)),
    ],
  ])('%s', async (_writer, rewrite) => {
    const { b, s3, loaded } = await heldStack();
    const rewritten = rewrite(loaded);
    expect(JSON.stringify(rewritten.resources)).not.toContain('heldForCredentialReaders');
    await b.saveState(STACK, REGION, rewritten);
    expect(persisted(s3, b)['version']).toBe(19);
    const reloaded = (await b.getState(STACK, REGION))!.state;
    const record = Object.values(reloaded.resources)[0]!;
    expect(record.heldForCredentialReaders).toEqual(HOLD);
    withStackAccessKeys(false, () => {
      recordStackAccessKeys(reloaded);
      noteOwnAccessKey(KEY);
      expect(strippableAccessKey(KEY)).toBe(false);
    });
  });

  it.each<[string, (loaded: StackState) => StackState]>([
    ['a successful rotation: the record names a new key', (l) => stack({ Key: keyRecord({ physicalId: 'AKIANEWKEY000001' }) }, stackInstanceIdCarriedFrom(l))],
    ['state orphan / a template removal: the record is gone', (l) => stack({}, stackInstanceIdCarriedFrom(l))],
  ])('ends with the record: %s', async (_writer, rewrite) => {
    const { b, s3, loaded } = await heldStack();
    await b.saveState(STACK, REGION, rewrite(loaded));
    expect(persisted(s3, b)).not.toHaveProperty('heldAccessKeys');
    expect(persisted(s3, b)['version']).toBeLessThan(19);
  });

  it('the scope reads the carried list even where a record lost the mark in memory', () => {
    const state = stack({ Key: keyRecord() }, {
      heldAccessKeys: [{ logicalId: 'Key', physicalId: KEY, heldForCredentialReaders: HOLD }],
    });
    withStackAccessKeys(false, () => {
      recordStackAccessKeys(state);
      expect(strippableAccessKey(KEY)).toBe(false);
    });
    withStackAccessKeys(true, () => {
      recordStackAccessKeys(state);
      expect(strippableAccessKey(KEY)).toBe(true);
    });
  });

  it('keeps an entry it cannot read, and lets a record mark override a carried entry', () => {
    const odd = { logicalId: 'X' };
    const newer = { holders: [{ logicalId: 'Fn' }] };
    const lifted = liftHeldAccessKeys(
      stack(
        { Key: keyRecord({ heldForCredentialReaders: newer }) },
        {
          heldAccessKeys: [
            odd as never,
            { logicalId: 'Key', physicalId: KEY, heldForCredentialReaders: HOLD },
          ],
        }
      )
    );
    expect(lifted.heldAccessKeys).toEqual([
      { logicalId: 'Key', physicalId: KEY, heldForCredentialReaders: newer },
      odd,
    ]);
    expect(stateSchemaVersionFor(lifted)).toBe(19);
  });

  it('applies only to an access key record of that id, and never overwrites a mark', () => {
    const own = { holders: [{ logicalId: 'Own' }] };
    const state = stack(
      {
        Key: keyRecord({ heldForCredentialReaders: own }),
        Other: keyRecord({ physicalId: 'AKIAOTHER0000001' }),
        Param: { physicalId: KEY, resourceType: 'AWS::SSM::Parameter', properties: {} },
      },
      { heldAccessKeys: [{ logicalId: 'Key', physicalId: KEY, heldForCredentialReaders: HOLD }] }
    );
    applyHeldAccessKeys(state);
    expect(state.resources['Key']?.heldForCredentialReaders).toBe(own);
    expect(state.resources['Other']?.heldForCredentialReaders).toBeUndefined();
    expect(state.resources['Param']?.heldForCredentialReaders).toBeUndefined();
  });

  it('leaves a state with nothing held untouched', () => {
    const state = stack({ Key: keyRecord() });
    expect(liftHeldAccessKeys(state)).toBe(state);
  });
});
