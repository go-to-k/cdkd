/**
 * go-to-k/cdkd#9741: `vouches`, the one predicate every arm asks before it acts on a copy a
 * re-create link names. A link of this run, or one to an AWS-minted id, vouches with no read; an
 * earlier run's link vouches only when one live read answers the identity its create returned,
 * and each hop re-created the copy the hop before it made. The property is the twin of TLA+
 * `live-identity/CdkdLiveIdentity.tla` `NoStaleAct`.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  addCarriedLinks,
  noteRunLink,
  recreatedLinkIdentities,
  verifyCarriedCopies,
  vouches,
} from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { readCopyIdentity } from '../../../src/deployment/rollback-executor/recreated-copy-read.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const ROLE = 'AWS::IAM::Role';
const TOPIC = 'AWS::SNS::Topic';
const SECRET = 'AWS::SecretsManager::Secret';
const SECRET_ID = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf';

const record = (physicalId: string, resourceType = ROLE): ResourceState => ({
  physicalId,
  resourceType,
  properties: {},
  attributes: {},
  dependencies: [],
  provisionedBy: 'sdk',
});
const create = (physicalId: string, resourceType = ROLE): CompletedOperation => ({
  logicalId: 'T',
  changeType: 'CREATE',
  resourceType,
  provisionedBy: 'sdk',
  physicalId,
  properties: {},
});

async function carried(
  links: Array<{ from: string; to: string; identity?: string; replacedIdentity?: string }>,
  current: ResourceState,
  live: string | undefined
) {
  const moves = new Map();
  addCarriedLinks(moves, { T: links }, undefined);
  const read = vi.fn(async () => live);
  await verifyCarriedCopies(moves, [create('a', current.resourceType)], { T: current }, read);
  return { verdict: vouches(moves, 'T', 'a', current), read };
}

describe('the three tiers (#9741)', () => {
  it('an identity type vouches only on an exact live match, after one read', async () => {
    const match = await carried([{ from: 'a', to: 'r', identity: 'AROA1' }], record('r'), 'AROA1');
    expect(match.verdict).toBe('vouched');
    expect(match.read).toHaveBeenCalledTimes(1);
    expect((await carried([{ from: 'a', to: 'r', identity: 'AROA1' }], record('r'), 'AROA2')).verdict).toBe('no');
    expect((await carried([{ from: 'a', to: 'r', identity: 'AROA1' }], record('r'), undefined)).verdict).toBe('no');
    // An older cdkd's link has no identity: nothing to compare, nothing read.
    const legacy = await carried([{ from: 'a', to: 'r' }], record('r'), 'AROA1');
    expect(legacy.verdict).toBe('no');
    expect(legacy.read).not.toHaveBeenCalled();
  });

  it('a type with no identity never vouches across runs, and reads nothing', async () => {
    const topic = await carried([{ from: 'a', to: 'r', identity: 'x' }], record('r', TOPIC), 'x');
    expect(topic.verdict).toBe('no');
    expect(topic.read).not.toHaveBeenCalled();
  });

  it('an id AWS minted vouches with no read', async () => {
    const secret = await carried([{ from: 'a', to: SECRET_ID }], record(SECRET_ID, SECRET), undefined);
    expect(secret.verdict).toBe('vouched');
    expect(secret.read).not.toHaveBeenCalled();
  });

  it("this run's own link vouches with no read", async () => {
    const moves = new Map();
    noteRunLink(moves, 'T', { from: 'a', to: 'r' });
    const read = vi.fn(async () => 'AROA9');
    await verifyCarriedCopies(moves, [create('a', TOPIC)], { T: record('r', TOPIC) }, read);
    expect(vouches(moves, 'T', 'a', record('r', TOPIC))).toBe('vouched');
    expect(read).not.toHaveBeenCalled();
  });

  it('a read not yet made says so (the preview); one read per logical id, anew each segment', async () => {
    const moves = new Map();
    addCarriedLinks(moves, { T: [{ from: 'a', to: 'r', identity: 'AROA1' }] }, undefined);
    expect(vouches(moves, 'T', 'a', record('r'))).toBe('needs-read');
    const read = vi.fn(async () => 'AROA1');
    await verifyCarriedCopies(moves, [create('a'), create('a')], { T: record('r') }, read);
    expect(read).toHaveBeenCalledTimes(1);
    await verifyCarriedCopies(moves, [create('a')], { T: record('r') }, read);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('with no carried link, no op reads (failure-free parity)', async () => {
    const moves = new Map();
    const read = vi.fn(async () => 'AROA1');
    await verifyCarriedCopies(moves, [create('a'), create('b')], { T: record('r') }, read);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('chains (#9741)', () => {
  it('a chain ending in an earlier run\'s hop needs the read, even after one of this run\'s', async () => {
    const moves = new Map();
    noteRunLink(moves, 'T', { from: 'a', to: 'm', identity: 'AROA-m' });
    addCarriedLinks(moves, { T: [{ from: 'm', to: 'r', identity: 'AROA-r', replacedIdentity: 'AROA-m' }] }, undefined);
    expect(vouches(moves, 'T', 'a', record('r'))).toBe('needs-read');
  });

  it('a chain through ids AWS minted vouches with no identity on any hop', () => {
    const moves = new Map();
    const second = `${SECRET_ID}2`;
    addCarriedLinks(moves, { T: [{ from: 'a', to: SECRET_ID }, { from: SECRET_ID, to: second }] }, undefined);
    expect(vouches(moves, 'T', 'a', record(second, SECRET))).toBe('vouched');
  });

  it('an interrupted run sends no more reads', async () => {
    const moves = new Map();
    addCarriedLinks(moves, { T: [{ from: 'a', to: 'r', identity: 'AROA1' }] }, undefined);
    const read = vi.fn(async () => 'AROA1');
    await verifyCarriedCopies(moves, [create('a')], { T: record('r') }, read, () => true);
    expect(read).not.toHaveBeenCalled();
  });

  it("a type with no recorded identity journals its create's identity and no replaced one", () => {
    expect(
      recreatedLinkIdentities('AWS::Kinesis::Stream', { copyIdentity: '2026-01-02T03:04:05Z' }, {
        ...record('s', 'AWS::Kinesis::Stream'),
        attributes: { StreamCreationTimestamp: 'earlier' },
      })
    ).toEqual({ identity: '2026-01-02T03:04:05Z' });
  });
});

describe('another row holding the copy (#9741)', () => {
  it('the replacement arm never treats it as already reversed', () => {
    const prev = { ...record('z'), properties: { P: 1 } };
    const op = {
      ...create('d'),
      changeType: 'UPDATE',
      previousState: prev,
      previousResourceType: ROLE,
      wasReplaced: true,
      oldResourceRetained: false,
      properties: { P: 2 },
    } as CompletedOperation;
    const current = { ...record('r'), properties: { P: 1 } };
    const moves = {
      withMoves: (r: ResourceState) => ({ ...r, physicalId: 'copy' }),
      recreatedFrom: () => true,
    } as never;
    expect(classifyRollbackOp(op, { T: current }, new Set(), moves)).toBe('skip-already-done');
    expect(classifyRollbackOp(op, { T: current, U: { ...record('r') } }, new Set(), moves)).not.toBe(
      'skip-already-done'
    );
  });
});

describe('the live read (#9741)', () => {
  const ctx = (provider: Record<string, unknown>) =>
    ({ region: 'us-east-1', providerRegistry: { getProvider: () => provider } }) as never;

  it('asks a survivor type resourceIdentity and any other type recreatedCopyIdentity', async () => {
    const provider = {
      resourceIdentity: vi.fn(async () => 'AROA1'),
      recreatedCopyIdentity: vi.fn(async () => '2026-01-02T03:04:05Z'),
    };
    expect(await readCopyIdentity(ctx(provider), record('r'), 'T')).toBe('AROA1');
    expect(await readCopyIdentity(ctx(provider), record('s', 'AWS::Kinesis::Stream'), 'T')).toBe(
      '2026-01-02T03:04:05Z'
    );
    expect(provider.resourceIdentity).toHaveBeenCalledTimes(1);
    expect(provider.recreatedCopyIdentity).toHaveBeenCalledTimes(1);
    // A read past its deadline is aborted, not left running.
    expect(provider.recreatedCopyIdentity).toHaveBeenCalledWith('s', 'AWS::Kinesis::Stream', {
      expectedRegion: 'us-east-1',
      signal: expect.any(AbortSignal),
    });
  });

  it('answers nothing when gone, unanswered, failing or without a reader', async () => {
    expect(await readCopyIdentity(ctx({ resourceIdentity: async () => RESOURCE_NOT_FOUND }), record('r'), 'T')).toBe(
      undefined
    );
    expect(
      await readCopyIdentity(ctx({ resourceIdentity: async () => { throw new Error('AccessDenied'); } }), record('r'), 'T')
    ).toBe(undefined);
    expect(await readCopyIdentity(ctx({}), record('r', TOPIC), 'T')).toBe(undefined);
    const never = { resourceIdentity: () => new Promise<string>(() => undefined) };
    expect(await readCopyIdentity(ctx(never), record('r'), 'T', 10)).toBe(undefined);
  });
});

describe('NoStaleAct, as a property (#9741)', () => {
  // Incarnations: each id's copy over time. A link names the incarnation its create made.
  const ids = ['a', 'b', 'c', 'd'] as const;
  const link = fc.record({
    from: fc.constantFrom(...ids),
    to: fc.constantFrom('b', 'c', 'd'),
    identity: fc.constantFrom('i1', 'i2', 'i3', 'i4'),
    replacedIdentity: fc.constantFrom('i0', 'i1', 'i2', 'i3', 'i4'),
  });

  it('a vouched act lands on the copy a chain of re-creates from the op made', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(link, { maxLength: 5 }),
        fc.constantFrom('b', 'c', 'd'),
        fc.option(fc.constantFrom('i1', 'i2', 'i3', 'i4', 'i9'), { nil: undefined }),
        async (links, recordId, live) => {
          const moves = new Map();
          addCarriedLinks(moves, { T: links }, undefined);
          const current = record(recordId);
          await verifyCarriedCopies(moves, [create('a')], { T: current }, async () => live);
          if (vouches(moves, 'T', 'a', current) !== 'vouched') return;
          // Some chain from a to the record's id whose hops agree ends in AWS's live identity.
          const chains = (at: string, prev: string | undefined, used: Set<number>): boolean =>
            links.some((l, i) => {
              if (used.has(i) || l.from !== at) return false;
              if (prev !== undefined && l.replacedIdentity !== prev) return false;
              if (l.to === recordId && l.identity === live) return true;
              return chains(l.to, l.identity, new Set([...used, i]));
            });
          expect(chains('a', undefined, new Set())).toBe(true);
        }
      ),
      { numRuns: 500 }
    );
  });
});
