/**
 * go-to-k/cdkd#9741: `vouches`, the one predicate every arm asks before it acts on a copy a
 * re-create link names. A link of this run, or one to an AWS-minted id, vouches. An earlier run's
 * link vouches only for a type whose create never adopts a taken name and whose delete route
 * compares the recorded identity with the live one, when the record carries the identity the
 * link's create returned, and each hop re-created the copy the hop before it made. The property is
 * the twin of TLA+ `live-identity/CdkdLiveIdentity.tla` `NoStaleAct`.
 */
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  addCarriedLinks,
  assertCrossRunIdentitySent,
  carriedCopyAt,
  clearCrossRunVouches,
  runLinksRecord,
  crossRunVouchable,
  noteRunLink,
  recreatedLinkIdentities,
  vouches,
} from '../../../src/deployment/rollback-executor/recreated-copy-vouch.js';
import { EMPTY_DELETE_REGISTRY, sendGatedDelete } from '../../../src/deployment/rollback-executor/delete-gate.js';
import { noteRecreatedCopy, replayMovesOf } from '../../../src/deployment/rollback-executor/revision-readers.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor/plan/classify.js';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';
import {
  CREATE_RESPONSE_IDENTITY,
  DELETE_IDENTITY_ATTRIBUTES,
  SURVIVOR_IDENTITY_ATTRIBUTES,
} from '../../../src/deployment/recorded-identity-attributes.js';
import { nameAdoptingSdkCreateTypes } from '../../../src/deployment/replacement-name-holder/deploy-name.js';

const ROLE = 'AWS::IAM::Role';
const TOPIC = 'AWS::SNS::Topic';
const SECRET = 'AWS::SecretsManager::Secret';
const SECRET_ID = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:s-AbCdEf';

const record = (
  physicalId: string,
  roleId: string | undefined,
  resourceType = ROLE,
  provisionedBy: 'sdk' | 'cc-api' = 'sdk'
): ResourceState => ({
  physicalId,
  resourceType,
  properties: {},
  attributes: roleId === undefined ? {} : { RoleId: roleId },
  dependencies: [],
  provisionedBy,
});

const carried = (links: Array<{ from: string; to: string; identity?: string; replacedIdentity?: string }>) => {
  const moves = new Map();
  addCarriedLinks(moves, { T: links }, undefined);
  return moves;
};

describe('the tiers (#9741)', () => {
  it("an admitted type vouches only when the record carries the link's identity", () => {
    const moves = carried([{ from: 'a', to: 'r', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', record('r', 'AROA1'))).toBe(true);
    expect(vouches(moves, 'T', 'a', record('r', 'AROA2'))).toBe(false);
    expect(vouches(moves, 'T', 'a', record('r', undefined))).toBe(false);
  });

  it('a link with no identity (an older cdkd) never vouches across runs', () => {
    expect(vouches(carried([{ from: 'a', to: 'r' }]), 'T', 'a', record('r', 'AROA1'))).toBe(false);
  });

  it('a type outside the admitted set never vouches across runs', () => {
    const moves = carried([{ from: 'a', to: 'r', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', { ...record('r', 'AROA1'), resourceType: TOPIC })).toBe(false);
  });

  it('an id AWS minted vouches with no identity', () => {
    expect(vouches(carried([{ from: 'a', to: SECRET_ID }]), 'T', 'a', record(SECRET_ID, undefined, SECRET))).toBe(true);
  });

  it("this run's own link vouches with no identity", () => {
    const moves = new Map();
    noteRunLink(moves, 'T', { from: 'a', to: 'r' });
    expect(vouches(moves, 'T', 'a', record('r', undefined, TOPIC))).toBe(true);
  });
});

describe('the admitted types (#9741)', () => {
  const admitted = (provisionedBy: 'sdk' | 'cc-api') =>
    Object.keys(SURVIVOR_IDENTITY_ATTRIBUTES).filter((type) =>
      crossRunVouchable({ resourceType: type, provisionedBy })
    );

  it('are the SDK types whose recorded identity is the create call\'s own answer', () => {
    expect(admitted('sdk').sort()).toEqual(Object.keys(CREATE_RESPONSE_IDENTITY).sort());
    expect(admitted('sdk').length).toBeGreaterThan(0);
    // A Cloud Control create reads the identity after the create.
    expect(admitted('cc-api')).toEqual([]);
  });

  it('never include an adopting create, and each has a delete guard (ratchet)', () => {
    for (const type of admitted('sdk')) {
      expect(nameAdoptingSdkCreateTypes().includes(type), type).toBe(false);
      expect(Object.hasOwn(DELETE_IDENTITY_ATTRIBUTES, type), type).toBe(true);
    }
  });
});

describe('the delete carries the vouched identity (#9741)', () => {
  it('refuses a send whose context lacks it or names another', () => {
    const moves = carried([{ from: 'a', to: 'r-send', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', record('r-send', 'AROA1'))).toBe(true);
    const target = { logicalId: 'T', physicalId: 'r-send' };
    expect(() => assertCrossRunIdentitySent(target, ROLE, { recordedAttributes: { RoleId: 'AROA1' } })).not.toThrow();
    expect(() => assertCrossRunIdentitySent(target, ROLE, { recordedAttributes: {} })).toThrow(
      'the delete would not carry the identity'
    );
    expect(() => assertCrossRunIdentitySent(target, ROLE, undefined)).toThrow();
    expect(() => assertCrossRunIdentitySent(target, ROLE, { recordedAttributes: { RoleId: 'AROA9' } })).toThrow();
  });

  it('the rollback delete gate sends nothing without it', async () => {
    const moves = carried([{ from: 'a', to: 'r-gate', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', record('r-gate', 'AROA1'))).toBe(true);
    const del = vi.fn(async () => undefined);
    const send = (recordedAttributes: Record<string, unknown>) =>
      sendGatedDelete({
        target: { kind: 'created', logicalId: 'T', physicalId: 'r-gate', resourceType: ROLE },
        registry: EMPTY_DELETE_REGISTRY,
        provider: { delete: del, disableOuterRetry: true } as never,
        resourceType: ROLE,
        properties: {},
        context: { expectedRegion: 'us-east-1', recordedAttributes } as never,
        printing: { ctx: {}, op: { logicalId: 'T' }, secrets: undefined } as never,
        retry: { logger: { debug: vi.fn(), warn: vi.fn() }, isInterrupted: undefined, mask: (m: string) => m } as never,
      });
    await expect(send({})).rejects.toThrow('the delete would not carry the identity');
    expect(del).not.toHaveBeenCalled();
    await send({ RoleId: 'AROA1' });
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('asks nothing of a copy no earlier run vouched for', () => {
    expect(() => assertCrossRunIdentitySent({ logicalId: 'T', physicalId: 'never' }, ROLE, undefined)).not.toThrow();
  });
});

describe('chains (#9741)', () => {
  it("a chain ending in an earlier run's hop needs the record's identity, even after one of this run's", () => {
    const moves = new Map();
    noteRunLink(moves, 'T', { from: 'a', to: 'm', identity: 'AROA-m' });
    addCarriedLinks(moves, { T: [{ from: 'm', to: 'r', identity: 'AROA-r', replacedIdentity: 'AROA-m' }] }, undefined);
    expect(vouches(moves, 'T', 'a', record('r', undefined))).toBe(false);
    expect(vouches(moves, 'T', 'a', record('r', 'AROA-r'))).toBe(true);
  });

  it('a hop whose replaced identity is not the previous hop\'s breaks the chain', () => {
    const moves = carried([
      { from: 'a', to: 'm', identity: 'AROA-m' },
      { from: 'm', to: 'r', identity: 'AROA-r', replacedIdentity: 'AROA-x' },
    ]);
    expect(vouches(moves, 'T', 'a', record('r', 'AROA-r'))).toBe(false);
  });

  it('a chain through ids AWS minted vouches with no identity on any hop', () => {
    const second = `${SECRET_ID}2`;
    const moves = carried([{ from: 'a', to: SECRET_ID }, { from: SECRET_ID, to: second }]);
    expect(vouches(moves, 'T', 'a', record(second, undefined, SECRET))).toBe(true);
  });

  it("a link journals its create's recorded identity and the replaced copy's", () => {
    expect(
      recreatedLinkIdentities(ROLE, { attributes: { RoleId: 'AROA-new' } }, { attributes: { RoleId: 'AROA-old' } })
    ).toEqual({ identity: 'AROA-new', replacedIdentity: 'AROA-old' });
    expect(recreatedLinkIdentities(TOPIC, { attributes: { RoleId: 'x' } }, undefined)).toEqual({});
  });
});

describe('another row holding the copy (#9741)', () => {
  it('the replacement arm never treats it as already reversed', () => {
    const prev = { ...record('z', undefined), properties: { P: 1 } };
    const op = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: ROLE,
      provisionedBy: 'sdk',
      physicalId: 'd',
      previousState: prev,
      previousResourceType: ROLE,
      wasReplaced: true,
      oldResourceRetained: false,
      properties: { P: 2 },
    } as CompletedOperation;
    const current = { ...record('r', undefined), properties: { P: 1 } };
    const moves = {
      withMoves: (r: ResourceState) => ({ ...r, physicalId: 'copy' }),
      recreatedFrom: () => true,
    } as never;
    expect(classifyRollbackOp(op, { T: current }, new Set(), moves)).toBe('skip-already-done');
    expect(classifyRollbackOp(op, { T: current, U: { ...record('r', undefined) } }, new Set(), moves)).not.toBe(
      'skip-already-done'
    );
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

  it("a vouched act's record carries the identity a chain of re-creates from the op made", () => {
    fc.assert(
      fc.property(
        fc.array(link, { maxLength: 5 }),
        fc.constantFrom('b', 'c', 'd'),
        fc.option(fc.constantFrom('i1', 'i2', 'i3', 'i4', 'i9'), { nil: undefined }),
        (links, recordId, saved) => {
          const moves = carried(links);
          if (!vouches(moves, 'T', 'a', record(recordId, saved))) return;
          const chains = (at: string, prev: string | undefined, used: Set<number>): boolean =>
            links.some((l, i) => {
              if (used.has(i) || l.from !== at) return false;
              if (prev !== undefined && l.replacedIdentity !== prev) return false;
              if (l.to === recordId && l.identity === saved) return true;
              return chains(l.to, l.identity, new Set([...used, i]));
            });
          expect(chains('a', undefined, new Set())).toBe(true);
        }
      ),
      { numRuns: 500 }
    );
  });
});

describe('a copy only an earlier run re-created, under any op (#9741)', () => {
  const createOp = (resourceType: string): CompletedOperation =>
    ({
      logicalId: 'T',
      changeType: 'CREATE',
      resourceType,
      provisionedBy: 'sdk',
      physicalId: 'd',
      properties: {},
    }) as CompletedOperation;
  const classified = (resourceType: string, roleId: string | undefined) => {
    const moves = carried([{ from: 'd', to: 'd', identity: 'AROA1' }]);
    const state = { T: record('d', roleId, resourceType) };
    return classifyRollbackOp(createOp(resourceType), state, new Set(), replayMovesOf(moves));
  };

  it('deletes a same-id copy whose record carries the link identity, behind the guard', () => {
    expect(classified(ROLE, 'AROA1')).toBe('delete');
  });

  it('leaves a same-id copy it cannot vouch for: another identity, none, or another type', () => {
    expect(classified(ROLE, 'AROA2')).toBe('skip-mismatch');
    expect(classified(ROLE, undefined)).toBe('skip-mismatch');
    expect(classified(TOPIC, 'AROA1')).toBe('skip-mismatch');
  });

  it("never takes it as already reverted: nothing would ask AWS", () => {
    const prev = { ...record('z', undefined), properties: { P: 1 } };
    const op = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: ROLE,
      provisionedBy: 'sdk',
      physicalId: 'd',
      previousState: prev,
      previousResourceType: ROLE,
      wasReplaced: true,
      oldResourceRetained: false,
      properties: { P: 2 },
    } as CompletedOperation;
    const moves = carried([{ from: 'z', to: 'r', identity: 'AROA1' }]);
    const current = { ...record('r', 'AROA1'), properties: { P: 1 } };
    expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(moves))).toBe('skip-mismatch');
    const inRun = new Map();
    noteRunLink(inRun, 'T', { from: 'z', to: 'r' });
    expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(inRun))).toBe('skip-already-done');
  });

  describe('a reversal the earlier run stamped as finished is taken as done, as before (#9452)', () => {
    const replaced = (resourceType: string, physicalId: string, deleteFirst: boolean) =>
      ({
        logicalId: 'T',
        changeType: 'UPDATE',
        resourceType,
        provisionedBy: 'sdk',
        physicalId: deleteFirst ? physicalId : `${physicalId}-new`,
        previousState: { ...record(physicalId, undefined, resourceType), properties: { P: 1 } },
        previousResourceType: resourceType,
        wasReplaced: true,
        ...(deleteFirst && { oldDeletedBeforeCreate: true }),
        oldResourceRetained: false,
        properties: { P: 2 },
      }) as CompletedOperation;
    const stamped = (op: CompletedOperation, newCopyDeleted: 'first' | 'after') =>
      ({ ...op, reversal: { newCopy: 'deleted', oldCopy: 'recreated', newCopyDeleted } }) as CompletedOperation;

    it('a delete-first role re-created under its own name, with the identity vouched', () => {
      const op = replaced(ROLE, 'r', true);
      const moves = carried([{ from: 'r', to: 'r', identity: 'AROA1' }]);
      const current = { ...record('r', 'AROA1'), properties: { P: 1 } };
      expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(moves))).toBe('skip-mismatch');
      expect(
        classifyRollbackOp(stamped(op, 'first'), { T: current }, new Set(), replayMovesOf(moves))
      ).toBe('skip-already-done');
    });

    it('a create-first inline policy re-created under its old id, with no identity', () => {
      const POLICY = 'AWS::IAM::RolePolicy';
      const op = replaced(POLICY, 'role|old', false);
      const moves = carried([{ from: 'role|old', to: 'role|old' }]);
      const current = { ...record('role|old', undefined, POLICY), properties: { P: 1 } };
      expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(moves))).toBe('skip-mismatch');
      expect(
        classifyRollbackOp(stamped(op, 'after'), { T: current }, new Set(), replayMovesOf(moves))
      ).toBe('skip-already-done');
    });
  });

  it("an in-place revert the earlier run stamped with the masked values it left is taken as done (#9807)", () => {
    const op = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: ROLE,
      provisionedBy: 'sdk',
      physicalId: 'r',
      previousState: { ...record('r', 'AROA1'), properties: { P: 1 } },
      previousResourceType: ROLE,
      properties: { P: 2 },
    } as CompletedOperation;
    // The earlier run's re-create of the op's own copy vouches for it (#9445: a revert needs that).
    const moves = replayMovesOf(carried([{ from: 'r', to: 'r', identity: 'AROA1' }]));
    const current = { ...record('r', 'AROA1'), properties: { P: 1 }, unsettledProperties: ['Secret'] };
    expect(classifyRollbackOp(op, { T: current }, new Set(), moves)).toBe('revert');
    const left = { ...op, maskedValuesLeft: ['Secret'] } as CompletedOperation;
    expect(classifyRollbackOp(left, { T: current }, new Set(), moves)).toBe('skip-already-done');
    const settled = { ...current, unsettledProperties: undefined };
    expect(classifyRollbackOp(op, { T: settled }, new Set(), moves)).toBe('skip-mismatch');
    expect(classifyRollbackOp({ ...op, maskedValuesLeft: [] }, { T: settled }, new Set(), moves)).toBe(
      'skip-already-done'
    );
  });

  it('acts on a copy whose id AWS minted: no other resource can take that id', () => {
    const SUB = 'AWS::SNS::Subscription';
    const sub = 'arn:aws:sns:us-east-1:123456789012:t:5f0c1a2e-0000-4000-8000-000000000001';
    const op = {
      logicalId: 'T',
      changeType: 'UPDATE',
      resourceType: SUB,
      provisionedBy: 'sdk',
      physicalId: 'x-new',
      previousState: { ...record('x-old', undefined, SUB), properties: { P: 1 } },
      previousResourceType: SUB,
      wasReplaced: true,
      oldResourceRetained: false,
      properties: { P: 2 },
    } as CompletedOperation;
    const moves = carried([{ from: 'x-old', to: sub }]);
    const current = { ...record(sub, undefined, SUB), properties: { P: 1 } };
    expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(moves))).toBe('skip-already-done');
    // An older state's SDK record names no route.
    const { provisionedBy: _route, ...legacy } = current;
    expect(classifyRollbackOp(op, { T: legacy }, new Set(), replayMovesOf(moves))).toBe('skip-already-done');
  });
});

describe('the vouch registry and self-links (#9741)', () => {
  it("this run's re-create of the copy drops an earlier run's vouch for it", () => {
    const moves = carried([{ from: 'a', to: 'r-own', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', record('r-own', 'AROA1'))).toBe(true);
    noteRunLink(moves, 'T', { from: 'a', to: 'r-own', identity: 'AROA2' });
    expect(() =>
      assertCrossRunIdentitySent({ logicalId: 'T', physicalId: 'r-own' }, ROLE, { recordedAttributes: { RoleId: 'AROA2' } } as never)
    ).not.toThrow();
  });

  it('a new run starts with no vouch', () => {
    const moves = carried([{ from: 'a', to: 'r-clear', identity: 'AROA1' }]);
    expect(vouches(moves, 'T', 'a', record('r-clear', 'AROA1'))).toBe(true);
    clearCrossRunVouches();
    expect(() => assertCrossRunIdentitySent({ logicalId: 'T', physicalId: 'r-clear' }, ROLE, undefined)).not.toThrow();
  });

  it('a self-link with no identity is saved, so a re-run knows the copy is not its own', () => {
    const moves = new Map();
    noteRunLink(moves, 'T', { from: 'q', to: 'q' });
    expect(runLinksRecord(moves, () => true)).toEqual({ T: [{ from: 'q', to: 'q' }] });
    const reloaded = carried([{ from: 'q', to: 'q' }]);
    expect(carriedCopyAt(reloaded, 'T', 'q')).toBe(true);
  });

  it('a re-create that answered the id it replaced still notes a link (#9741)', () => {
    const moves = new Map();
    noteRecreatedCopy(moves, {}, { logicalId: 'T', fromId: 'q', createdId: 'q', replacedId: 'q' }, []);
    expect(runLinksRecord(moves, () => true)).toEqual({ T: [{ from: 'q', to: 'q' }] });
  });
});

describe('an in-place update on a copy an earlier run re-created under a new id (#9445)', () => {
  const op = {
    logicalId: 'T',
    changeType: 'UPDATE',
    resourceType: ROLE,
    provisionedBy: 'sdk',
    physicalId: 'd',
    previousState: { ...record('d', 'AROA0'), properties: { P: 1 } },
    properties: { P: 2 },
  } as CompletedOperation;
  const current = { ...record('d2', 'AROA1'), properties: { P: 2 } };
  const moves = () => replayMovesOf(carried([{ from: 'd', to: 'd2', identity: 'AROA1' }]));

  it('reverts it on a vouched link, refuses it on none', () => {
    expect(classifyRollbackOp(op, { T: current }, new Set(), moves())).toBe('revert');
    expect(classifyRollbackOp(op, { T: current }, new Set(), replayMovesOf(new Map()))).toBe('refuse-stale-update');
  });

  it('refuses it while another row records the same id', () => {
    const state = { T: current, U: { ...record('d2', 'AROA1') } };
    expect(classifyRollbackOp(op, state, new Set(), moves())).toBe('refuse-stale-update');
  });
});
