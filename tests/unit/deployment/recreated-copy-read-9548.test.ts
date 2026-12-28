/**
 * go-to-k/cdkd#9548: before re-creating a failed delete-first replacement's old copy under its old
 * id with no stamp, the replay reads who holds that id. Walks the whole input space (type, the two
 * recorded identities, the record's shape, the live answer) against an oracle written apart from
 * the code: only a live identity equal to the record's, which differs from the deleted old
 * resource's, recognises the copy; a live identity that is neither refuses; anything else sends
 * the create as before.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  readRecreatedCopy,
  recreatedCopyHeldRefusal,
  type RecreatedCopyScope,
  type RecreatedCopyVerdict,
} from '../../../src/deployment/rollback-executor/recreated-copy-read.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { FailedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const ROLE = 'AWS::IAM::Role';
const TOPIC = 'AWS::SNS::Topic';
const ID = 'my-role';
const OLD = 'AROAOLD';
const NEW = 'AROANEW';

type Live = 'gone' | 'old' | 'new' | 'other' | 'empty' | 'undefined' | 'throws' | 'hangs';
type Saved = 'old' | 'new' | 'absent';
type RecordShape = 'same' | 'other-id' | 'other-type' | 'missing';

const liveAnswer = (live: Live): Promise<unknown> => {
  switch (live) {
    case 'gone':
      return Promise.resolve(RESOURCE_NOT_FOUND);
    case 'old':
      return Promise.resolve(OLD);
    case 'new':
      return Promise.resolve(NEW);
    case 'other':
      return Promise.resolve('AROAOTHER');
    case 'empty':
      return Promise.resolve('');
    case 'undefined':
      return Promise.resolve(undefined);
    case 'throws':
      return Promise.reject(Object.assign(new Error('AccessDenied'), { name: 'AccessDenied' }));
    case 'hangs':
      return new Promise(() => undefined);
  }
};

function scopeFor(c: {
  type: string;
  prevIdentity: boolean;
  saved: Saved;
  record: RecordShape;
  live: Live;
  interrupted?: boolean;
}) {
  const resourceIdentity = vi.fn(() => liveAnswer(c.live));
  const getProvider = vi.fn(() => ({ resourceIdentity }));
  const attrs = (identity: string | undefined): Record<string, unknown> =>
    identity === undefined ? { Arn: `arn:aws:iam::role/${ID}` } : { RoleId: identity, Arn: 'a' };
  const prev: ResourceState = {
    physicalId: ID,
    resourceType: c.type,
    properties: { RoleName: ID },
    attributes: attrs(c.prevIdentity ? OLD : undefined),
    provisionedBy: 'sdk',
  };
  const savedIdentity = c.saved === 'absent' ? undefined : c.saved === 'old' ? OLD : NEW;
  const record: ResourceState | undefined =
    c.record === 'missing'
      ? undefined
      : {
          ...prev,
          ...(c.record === 'other-id' && { physicalId: 'another-role' }),
          ...(c.record === 'other-type' && { resourceType: 'AWS::IAM::User' }),
          attributes: attrs(savedIdentity),
        };
  const op = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: c.type,
    physicalId: ID,
    oldDeletedBeforeCreate: true,
    previousState: prev,
  } as FailedOperation;
  const s: RecreatedCopyScope = {
    op,
    record,
    ctx: { providerRegistry: { getProvider } as never, region: 'us-east-1' },
    secrets: new Map(),
    isInterrupted: () => c.interrupted === true,
  };
  return { s, resourceIdentity, getProvider };
}

function oracle(c: Parameters<typeof scopeFor>[0]): RecreatedCopyVerdict {
  const gated = c.type === ROLE && c.prevIdentity && c.record === 'same' && c.interrupted !== true;
  if (!gated) return 'create';
  const live =
    c.live === 'old' ? OLD : c.live === 'new' ? NEW : c.live === 'other' ? 'AROAOTHER' : undefined;
  if (live === undefined || live === OLD) return 'create';
  if (c.saved === 'new' && live === NEW) return 'restored';
  return 'held';
}

const lives: Live[] = ['gone', 'old', 'new', 'other', 'empty', 'undefined', 'throws', 'hangs'];
const saves: Saved[] = ['old', 'new', 'absent'];
const records: RecordShape[] = ['same', 'other-id', 'other-type', 'missing'];
const cases = [ROLE, TOPIC].flatMap((type) =>
  [true, false].flatMap((prevIdentity) =>
    saves.flatMap((saved) =>
      records.flatMap((record) => lives.map((live) => ({ type, prevIdentity, saved, record, live })))
    )
  )
);

describe('readRecreatedCopy over its input space (#9548)', () => {
  it('covers every verdict', () => {
    const verdicts = new Set(cases.map(oracle));
    expect([...verdicts].sort()).toEqual(['create', 'held', 'restored']);
    expect(cases.filter((c) => oracle(c) === 'restored').length).toBeGreaterThanOrEqual(1);
    expect(cases.filter((c) => oracle(c) === 'held').length).toBeGreaterThanOrEqual(3);
  });

  for (const c of cases) {
    const name = `${c.type} prev:${c.prevIdentity} saved:${c.saved} record:${c.record} live:${c.live}`;
    it(name, async () => {
      const { s, resourceIdentity } = scopeFor(c);
      expect(await readRecreatedCopy(s, 20)).toBe(oracle(c));
      // No AWS read where no verdict could change the create.
      const reads = c.type === ROLE && c.prevIdentity && c.record === 'same';
      expect(resourceIdentity).toHaveBeenCalledTimes(reads ? 1 : 0);
    });
  }

  it('reads nothing once the rollback is interrupted', async () => {
    const c = {
      type: ROLE,
      prevIdentity: true,
      saved: 'new' as const,
      record: 'same' as const,
      live: 'new' as const,
      interrupted: true,
    };
    const { s, resourceIdentity } = scopeFor(c);
    expect(await readRecreatedCopy(s, 20)).toBe('create');
    expect(resourceIdentity).not.toHaveBeenCalled();
  });

  it("reads the type's own provider at the op's old id, in the stack's region", async () => {
    const { s, resourceIdentity, getProvider } = scopeFor({
      type: ROLE,
      prevIdentity: true,
      saved: 'new',
      record: 'same',
      live: 'new',
    });
    await readRecreatedCopy(s, 20);
    expect(getProvider).toHaveBeenCalledWith(ROLE);
    expect(resourceIdentity).toHaveBeenCalledWith(ID, ROLE, { expectedRegion: 'us-east-1' });
  });

  it('compares a timestamp identity as an instant', async () => {
    const state = 'AWS::StepFunctions::StateMachine';
    const resourceIdentity = vi.fn(async () => '2026-01-02T03:04:05.000Z');
    const prev: ResourceState = {
      physicalId: 'arn:aws:states:us-east-1:111111111111:stateMachine:sm',
      resourceType: state,
      properties: {},
      attributes: { CreationDate: '2026-01-01T00:00:00Z' },
      provisionedBy: 'sdk',
    };
    const s: RecreatedCopyScope = {
      op: {
        logicalId: 'M',
        changeType: 'UPDATE',
        resourceType: state,
        physicalId: prev.physicalId,
        oldDeletedBeforeCreate: true,
        previousState: prev,
      } as FailedOperation,
      record: { ...prev, attributes: { CreationDate: '2026-01-02T03:04:05Z' } },
      ctx: {
        providerRegistry: { getProvider: () => ({ resourceIdentity }) } as never,
        region: 'us-east-1',
      },
      secrets: new Map(),
    };
    expect(await readRecreatedCopy(s, 20)).toBe('restored');
  });
});

describe('the refusal of a held old id (#9548)', () => {
  it('names the logical id, the masked id and the next step, never the identity values', () => {
    const { s } = scopeFor({
      type: ROLE,
      prevIdentity: true,
      saved: 'old',
      record: 'same',
      live: 'other',
    });
    const error = recreatedCopyHeldRefusal({
      op: s.op,
      ctx: {},
      mask: (text) => text.replace(ID, '***'),
    });
    expect(error.message).toContain('Cannot re-create R (AWS::IAM::Role) under its old id');
    expect(error.message).toContain('RoleId');
    expect(error.message).toContain('nothing was sent and the journal is kept');
    expect(error.message).not.toContain(ID);
    expect(error.message).not.toContain(OLD);
    expect((error as { code?: string }).code).toBe('ROLLBACK_RECREATE_ID_HELD');
  });
});
