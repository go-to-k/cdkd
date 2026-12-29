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
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { boundPrintingBags } from '../../../src/deployment/resource-secrets-scope.js';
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
type Forward = 'absent' | 'none' | 'left';
/** The live copy's re-create tag, against the token the op journals (#9625). */
type Marker = 'no-token' | 'untagged' | 'ours' | 'foreign' | 'throws' | 'hangs';
const TOKEN = 'token-1';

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
  forward?: Forward;
  interrupted?: boolean;
  marker?: Marker;
}) {
  const marker = c.marker ?? 'no-token';
  const readCurrentState = vi.fn((): Promise<unknown> => {
    if (marker === 'throws') return Promise.reject(new Error('denied'));
    if (marker === 'hangs') return new Promise(() => undefined);
    const tag = { Key: 'cdkd:rollback-recreate', Value: marker === 'ours' ? TOKEN : 'token-2' };
    return Promise.resolve({ Tags: marker === 'ours' || marker === 'foreign' ? [tag] : [] });
  });
  const resourceIdentity = vi.fn(() => liveAnswer(c.live));
  const getProvider = vi.fn(() => ({ resourceIdentity, readCurrentState }));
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
    ...(c.forward !== 'absent' && { forwardCopyLeft: c.forward === 'left' }),
    ...(marker !== 'no-token' && { recreateToken: TOKEN }),
  } as FailedOperation;
  const s: RecreatedCopyScope = {
    op,
    record,
    ctx: { providerRegistry: { getProvider } as never, region: 'us-east-1' },
    secrets: new Map(),
    isInterrupted: () => c.interrupted === true,
  };
  return { s, resourceIdentity, getProvider, readCurrentState };
}

function oracle(c: Parameters<typeof scopeFor>[0]): RecreatedCopyVerdict {
  const gated = c.type === ROLE && c.prevIdentity && c.record === 'same' && c.interrupted !== true;
  if (!gated) return 'create';
  const live =
    c.live === 'old' ? OLD : c.live === 'new' ? NEW : c.live === 'other' ? 'AROAOTHER' : undefined;
  if (live === undefined || live === OLD) return 'create';
  // The failed create's own copy may be what the record names: only a journal saying it left none
  // lets the record prove a re-create.
  if ((c.forward ?? 'none') === 'none' && c.saved === 'new' && live === NEW) return 'restored';
  return 'held';
}

const lives: Live[] = ['gone', 'old', 'new', 'other', 'empty', 'undefined', 'throws', 'hangs'];
const saves: Saved[] = ['old', 'new', 'absent'];
const records: RecordShape[] = ['same', 'other-id', 'other-type', 'missing'];
const forwards: Forward[] = ['absent', 'none', 'left'];
const cases = [ROLE, TOPIC].flatMap((type) =>
  [true, false].flatMap((prevIdentity) =>
    saves.flatMap((saved) =>
      records.flatMap((record) =>
        lives.flatMap((live) =>
          forwards.map((forward) => ({ type, prevIdentity, saved, record, live, forward }))
        )
      )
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
    const name = `${c.type} prev:${c.prevIdentity} saved:${c.saved} record:${c.record} live:${c.live} forward:${c.forward}`;
    it(name, async () => {
      const { s, resourceIdentity } = scopeFor(c);
      expect((await readRecreatedCopy(s, 20)).verdict).toBe(oracle(c));
      // No AWS read where no verdict could change the create.
      const reads = c.type === ROLE && c.prevIdentity && c.record === 'same';
      expect(resourceIdentity).toHaveBeenCalledTimes(reads ? 1 : 0);
    });
  }

  for (const marker of ['untagged', 'ours', 'foreign', 'throws', 'hangs'] as const) {
    it(`a re-create tag that reads ${marker} proves a copy only as ours, over every input (#9625)`, async () => {
      const inputs = cases.map((c) => ({ ...c, marker }));
      let marked = 0;
      await Promise.all(
        inputs.map(async (c) => {
          const { s, readCurrentState } = scopeFor(c);
          const gated = c.type === ROLE && c.record === 'same';
          const unproven = gated && (!c.prevIdentity || oracle(c) === 'held');
          const expected = unproven && marker === 'ours' ? 'marked' : oracle(c);
          const read = await readRecreatedCopy(s, 20);
          expect({ c, verdict: read.verdict }).toEqual({ c, verdict: expected });
          // The tag is read only where nothing else decided.
          expect({ c, reads: readCurrentState.mock.calls.length }).toEqual({ c, reads: unproven ? 1 : 0 });
          if (expected === 'marked') {
            marked++;
            const live = { old: OLD, new: NEW, other: 'AROAOTHER' }[c.live as string];
            expect({ c, identity: read.identity }).toEqual({ c, identity: live });
          }
        })
      );
      expect(marked > 0).toBe(marker === 'ours');
    });
  }

  it('reads nothing once the rollback is interrupted', async () => {
    const c = {
      type: ROLE,
      prevIdentity: true,
      saved: 'new' as const,
      record: 'same' as const,
      live: 'new' as const,
      forward: 'none' as const,
      interrupted: true,
    };
    const { s, resourceIdentity } = scopeFor(c);
    expect((await readRecreatedCopy(s, 20)).verdict).toBe('create');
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

  it('reads inside the op\'s printing scopes', async () => {
    const { s, resourceIdentity } = scopeFor({
      type: ROLE,
      prevIdentity: true,
      saved: 'new',
      record: 'same',
      live: 'new',
    });
    const deployBag = new Map([['plain-secret', '{{resolve:ssm-secure:p}}']]);
    s.ctx = { ...s.ctx, logOnlyNeedlesFor: () => deployBag as never };
    let bound: readonly unknown[] = [];
    resourceIdentity.mockImplementation(() => {
      bound = boundPrintingBags();
      return Promise.resolve(NEW);
    });
    expect((await readRecreatedCopy(s, 20)).verdict).toBe('restored');
    expect(bound).toContain(s.secrets);
    expect(bound).toContain(deployBag);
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
        forwardCopyLeft: false,
      } as FailedOperation,
      record: { ...prev, attributes: { CreationDate: '2026-01-02T03:04:05Z' } },
      ctx: {
        providerRegistry: { getProvider: () => ({ resourceIdentity }) } as never,
        region: 'us-east-1',
      },
      secrets: new Map(),
    };
    expect((await readRecreatedCopy(s, 20)).verdict).toBe('restored');
  });

  it('sends the create, never refusing, where the SDK create adopts an identical holder', async () => {
    for (const forward of ['none', 'left'] as const) {
      const { s } = scopeFor({
        type: ROLE,
        prevIdentity: true,
        saved: 'old',
        record: 'same',
        live: 'other',
        forward,
      });
      const machine = 'AWS::StepFunctions::StateMachine';
      s.op.previousState = {
        ...s.op.previousState!,
        resourceType: machine,
        attributes: { CreationDate: '2026-01-01T00:00:00Z' },
      };
      s.record = { ...s.op.previousState, attributes: { CreationDate: '2026-01-01T00:00:00Z' } };
      s.ctx = {
        ...s.ctx,
        providerRegistry: {
          getProvider: () => ({ resourceIdentity: async () => '2026-02-02T00:00:00Z' }),
        } as never,
      };
      expect((await readRecreatedCopy(s, 20)).verdict).toBe('create');
    }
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

describe('the journal parser reads the forward-copy fact (#9548)', () => {
  const journal = (forwardCopyLeft: unknown) =>
    JSON.stringify({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          operations: [],
          failedOperations: [
            {
              logicalId: 'R',
              changeType: 'UPDATE',
              resourceType: ROLE,
              physicalId: ID,
              oldDeletedBeforeCreate: true,
              ...(forwardCopyLeft !== undefined && { forwardCopyLeft }),
            },
          ],
        },
      ],
    });
  for (const ok of [undefined, true, false]) {
    it(`reads ${JSON.stringify(ok)}`, () => {
      expect(() => parseRollbackJournal(journal(ok), 'S')).not.toThrow();
    });
  }
  for (const bad of [null, '', 'true', 0, {}, []]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      expect(() => parseRollbackJournal(journal(bad), 'S')).toThrow(/forwardCopyLeft/);
    });
  }
});
