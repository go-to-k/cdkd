/**
 * What a segment's run holds for a record a newer deploy left that still reads it, and what it
 * still runs: the held set is closed over what a held op reads, the replay order's edges (cycle
 * edges included) and the failed ops replayed after the completed ones.
 */
import { describe, it, expect } from 'vite-plus/test';
import { segmentHolds } from '../../../src/deployment/rollback-executor/segment-holds.js';
import type { ResourceState } from '../../../src/types/state.js';
import type {
  CompletedOperation,
  FailedOperation,
} from '../../../src/deployment/rollback-executor/types.js';

const TYPE = 'AWS::SNS::Topic';
const rec = (physicalId: string, dependencies: string[] = [], tag = physicalId): ResourceState => ({
  physicalId,
  resourceType: TYPE,
  properties: { DisplayName: tag },
  attributes: {},
  dependencies,
  provisionedBy: 'sdk',
});
/** An in-place update the deploy made: its revert writes `oldDeps`' old configuration. */
const update = (logicalId: string, oldDeps: string[] = []): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: logicalId.toLowerCase(),
  previousState: rec(logicalId.toLowerCase(), oldDeps, 'before'),
});
const create = (logicalId: string): CompletedOperation => ({
  logicalId,
  changeType: 'CREATE',
  resourceType: TYPE,
  provisionedBy: 'sdk',
  physicalId: logicalId.toLowerCase(),
});

const holds = (
  operations: CompletedOperation[],
  stateResources: Record<string, ResourceState>,
  newer: string[],
  extra: Partial<Parameters<typeof segmentHolds>[0]> = {}
) =>
  segmentHolds({
    operations,
    failedOperations: [],
    stateResources,
    newerIds: new Set(newer),
    orphanLogicalIds: new Set(),
    moves: new Map(),
    laterFailed: [],
    ...extra,
  });

const heldOf = (h: ReturnType<typeof segmentHolds>): string[] => [...h.held].sort();

describe('segmentHolds (#9469)', () => {
  it('holds nothing where no newer record reads the segment: the run is main', () => {
    const state = { A: rec('a'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A')], state, []))).toEqual([]);
    expect(heldOf(holds([update('A')], { ...state, T: rec('t') }, ['T']))).toEqual([]);
  });

  it('holds what a newer record reads, and names it', () => {
    const h = holds([update('A'), update('B')], { A: rec('a'), B: rec('b'), T: rec('t', ['A']) }, ['T']);
    expect(heldOf(h)).toEqual(['A']);
    expect(h.hits).toEqual([{ reader: 'T', target: 'A' }]);
  });

  it('holds what a held op reads: it stays on its new copy', () => {
    const state = { A: rec('a', ['B']), B: rec('b'), C: rec('c'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A'), update('B'), update('C')], state, ['T']))).toEqual(['A', 'B']);
  });

  it('holds an op the replay order puts after a held one', () => {
    // C's revert writes its old configuration, which reads A: it runs after A's revert.
    const state = { A: rec('a'), C: rec('c'), T: rec('t', ['A']) };
    expect(heldOf(holds([update('A'), update('C', ['A'])], state, ['T']))).toEqual(['A', 'C']);
  });

  it('takes an order edge the replay drops to break a cycle', () => {
    // Each old record reads the other: the replay drops A before C, which the hold still takes.
    const state = { A: rec('a'), C: rec('c'), T: rec('t', ['A']) };
    const ops = [update('A', ['C']), update('C', ['A'])];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['A', 'C']);
  });

  it('holds the failed ops replayed after the completed ones once a completed op is held', () => {
    const state = { A: rec('a'), T: rec('t', ['A']) };
    const late = { logicalId: 'F', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'f' } as FailedOperation;
    const h = holds([update('A')], state, ['T'], { failedOperations: [late], laterFailed: ['F'] });
    expect(heldOf(h)).toEqual(['A', 'F']);
    // With nothing completed held, the late op runs.
    const free = holds([update('A')], { A: rec('a'), T: rec('t') }, ['T'], {
      failedOperations: [late],
      laterFailed: ['F'],
    });
    expect(heldOf(free)).toEqual([]);
  });

  it('holds a failed op a newer record reads, not the completed ops beside it', () => {
    const failed = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'f',
      previousState: rec('f', [], 'before'),
      attemptedProperties: { DisplayName: 'after' },
    } as FailedOperation;
    const h = holds([update('A')], { A: rec('a'), F: rec('f'), T: rec('t', ['F']) }, ['T'], {
      failedOperations: [failed],
    });
    expect(heldOf(h)).toEqual(['F']);
  });

  it('holds the ops a record a kept copy reads names, as a repoint would send it a call', () => {
    const state = { A: rec('a'), R: rec('r', ['A']), Other: rec('o') };
    const h = holds([create('A'), update('Other')], state, [], {
      leftLive: [{ logicalId: 'L', physicalId: 'l-kept', resourceType: TYPE, reads: ['R'] }],
    });
    expect(h.hits).toEqual([{ reader: 'L', target: 'R', copy: { physicalId: 'l-kept', resourceType: TYPE } }]);
    expect(heldOf(h)).toEqual(['A']);
  });
});

describe('segmentHolds closure edges (#9469)', () => {
  it("orders a failed update's restore by its old record too: an op reading that op waits", () => {
    // F's old record reads H; W's old record reads F. W's revert runs after H's through F.
    const failed = {
      logicalId: 'F',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: 'f',
      previousState: rec('f', ['H'], 'before'),
      attemptedProperties: { DisplayName: 'after' },
    } as FailedOperation;
    const state = { H: rec('h'), F: rec('f'), W: rec('w'), T: rec('t', ['H']) };
    const h = holds([update('H'), update('W', ['F'])], state, ['T'], { failedOperations: [failed] });
    expect(h.hits).toEqual([{ reader: 'T', target: 'H' }]);
    expect(heldOf(h)).toEqual(['H', 'W']);
  });

  it('does not hold an op a held record reads when that op sends no call', () => {
    // B has no record left: its op skips, so A staying on its new copy asks nothing of B.
    const state = { A: rec('a', ['B']), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A']);
  });

  it('holds every completed op with a record that a held record reads, whatever its verdict now', () => {
    // B skips now (its record is as the segment leaves it), but a step before its own may change that.
    const state = { A: rec('a', ['B']), B: rec('b', [], 'before'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A', 'B']);
  });
  it('does not hold an op a held record reads that takes --orphan: the orphan still applies', () => {
    const state = { A: rec('a', ['B']), B: rec('b'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T'], { orphanLogicalIds: new Set(['B']) });
    expect(heldOf(h)).toEqual(['A']);
    expect([...(h.inert ?? [])]).toEqual(['B']);
  });
  it('does not hold an op a held record reads whose routing refuses: the refusal still fails the run', () => {
    // The journal names two types for B's old resource: a refusal read from the op alone.
    const routing: CompletedOperation = {
      ...update('B'),
      physicalId: 'b-new',
      previousResourceType: 'AWS::SQS::Queue',
      previousState: rec('b-old', [], 'before'),
    };
    const state = { A: rec('a', ['B']), B: rec('b-new'), T: rec('t', ['A']) };
    const h = holds([update('A'), routing], state, ['T']);
    expect(heldOf(h)).toEqual(['A']);
    expect([...(h.inert ?? [])]).toEqual(['B']);
  });
  it('holds an op a held record reads whose update refuses as stale: another record may lift it', () => {
    // B's record names a copy neither the deploy made nor replaced: a later deploy changed it.
    const state = { A: rec('a', ['B']), B: rec('b-later'), T: rec('t', ['A']) };
    const h = holds([update('A'), update('B')], state, ['T']);
    expect(heldOf(h)).toEqual(['A', 'B']);
    expect([...(h.inert ?? [])]).toEqual([]);
  });
  it('holds a failed op a held record reads only when the failed pass sends it a call', () => {
    const failed = () =>
      ({
        logicalId: 'F',
        changeType: 'UPDATE',
        resourceType: TYPE,
        physicalId: 'f',
        previousState: rec('f', [], 'before'),
        attemptedProperties: { DisplayName: 'after' },
        properties: { DisplayName: 'after' },
      }) as unknown as FailedOperation;
    const reads = { A: rec('a', ['F']), T: rec('t', ['A']) };
    const sends = holds([update('A')], { ...reads, F: rec('f', [], 'after') }, ['T'], {
      failedOperations: [failed()],
    });
    expect(heldOf(sends)).toEqual(['A', 'F']);
    // F has no record left: the failed pass skips it and sends no call.
    const idle = holds([update('A')], reads, ['T'], {
      failedOperations: [failed()],
    });
    expect(heldOf(idle)).toEqual(['A']);
  });
});

describe('segmentHolds inline policies (#9469)', () => {
  const POLICY = 'AWS::IAM::Policy';
  const policy = (name: string, roles: string[], physicalId = `${name}-id`): ResourceState => ({
    physicalId,
    resourceType: POLICY,
    properties: { PolicyName: name, Roles: roles, PolicyDocument: { Version: '2012-10-17', Statement: [] } },
    attributes: {},
    dependencies: [],
    provisionedBy: 'sdk',
  });
  const policyOp = (
    logicalId: string,
    changeType: 'CREATE' | 'DELETE',
    previousState?: ResourceState
  ): CompletedOperation => ({
    logicalId,
    changeType,
    resourceType: POLICY,
    provisionedBy: 'sdk',
    physicalId: previousState?.physicalId ?? `${logicalId}-id`,
    ...(previousState ? { previousState } : {}),
  });

  it('holds the delete of an old policy naming the held policy’s name on its role: its revert would overwrite it', () => {
    const state = { W: policy('P', ['r'], 'W-id'), T: rec('t', ['W']) };
    const ops = [policyOp('W', 'CREATE'), policyOp('X', 'DELETE', policy('P', ['r'], 'X-id'))];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['W', 'X']);
  });

  it('holds a created policy naming the held policy’s name on its role: its delete would remove it', () => {
    const state = { W: policy('P', ['r'], 'W-id'), X: policy('P', ['r'], 'X-id'), T: rec('t', ['W']) };
    const ops = [policyOp('W', 'CREATE'), policyOp('X', 'CREATE')];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['W', 'X']);
  });

  it('runs a policy naming another name, or the same name on another role', () => {
    const state = {
      W: policy('P', ['r'], 'W-id'),
      X: policy('Q', ['r'], 'X-id'),
      Y: policy('P', ['s'], 'Y-id'),
      T: rec('t', ['W']),
    };
    const ops = [policyOp('W', 'CREATE'), policyOp('X', 'CREATE'), policyOp('Y', 'CREATE')];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['W']);
  });

  it('holds an op naming the held record set: its revert would write over it', () => {
    const rs = (name: string, id: string): ResourceState => ({
      physicalId: id,
      resourceType: 'AWS::Route53::RecordSet',
      properties: { HostedZoneId: 'Z1', Name: name, Type: 'A', TTL: '60', ResourceRecords: ['1.1.1.1'] },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    });
    const op = (logicalId: string, changeType: 'CREATE' | 'DELETE', previousState?: ResourceState) =>
      ({
        logicalId,
        changeType,
        resourceType: 'AWS::Route53::RecordSet',
        provisionedBy: 'sdk',
        physicalId: previousState?.physicalId ?? `${logicalId}-id`,
        ...(previousState ? { previousState } : {}),
      }) as CompletedOperation;
    const state = { W: rs('a.example.com', 'W-id'), T: rec('t', ['W']) };
    const ops = [op('W', 'CREATE'), op('X', 'DELETE', rs('A.example.com.', 'X-id')), op('Y', 'DELETE', rs('b.example.com', 'Y-id'))];
    expect(heldOf(holds(ops, state, ['T']))).toEqual(['W', 'X']);
  });
});
