/**
 * go-to-k/cdkd#7292: a rollback of an in-place `AWS::Batch::JobDefinition`
 * update registers a NEW revision (Cloud Control deregisters the one it
 * updates), so a reader restored from its old record went back to a revision
 * that is no longer active. The replay now reverts the job definition first
 * and sends its readers the revision the revert recorded, as CloudFormation's
 * rollback leaves every reader on the revision the job definition ends on.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import {
  replayRollback,
  type CompletedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { planRollback, replaySteps } from '../../../src/deployment/rollback-executor/plan.js';
import {
  outputsAfterRevisionMoves,
  movedOutputs,
  noteRevisionMove,
  readersLeftOnOldRevision,
  revisionMovesOfReRecords,
  withRevisionReaderProperties,
  substituteRevisions,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState } from '../../../src/types/state.js';

const JD = 'AWS::Batch::JobDefinition';
const POLICY = 'AWS::IAM::Policy';
const PARAM = 'AWS::SSM::Parameter';
const SFN = 'AWS::StepFunctions::StateMachine';
const BASE = 'arn:aws:batch:us-east-1:123456789012:job-definition/hunt-jd';
const PRE = `${BASE}:3`; // before the deploy (deregistered by its update)
const FWD = `${BASE}:4`; // the failed deploy's
const RB = `${BASE}:5`; // the rollback's

function rec(
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  attributes: Record<string, unknown> = {}
): ResourceState {
  return {
    physicalId,
    resourceType,
    properties,
    attributes,
    dependencies,
    provisionedBy: resourceType === JD ? 'cc-api' : 'sdk',
  };
}

const jdProps = (command: string): Record<string, unknown> => ({
  JobDefinitionName: 'hunt-jd',
  Type: 'container',
  ContainerProperties: { Command: ['echo', command] },
});
const policyProps = (arn: string): Record<string, unknown> => ({
  PolicyName: 'pol',
  Roles: ['role'],
  PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'batch:SubmitJob', Resource: arn }] },
});
const paramProps = (arn: string, other = 'x'): Record<string, unknown> => ({
  Name: '/hunt/jd-arn',
  Type: 'String',
  Value: arn,
  Description: other,
});

function op(
  logicalId: string,
  resourceType: string,
  previousState: ResourceState,
  physicalId = previousState.physicalId
): CompletedOperation {
  return {
    logicalId,
    changeType: 'UPDATE',
    resourceType,
    provisionedBy: previousState.provisionedBy,
    physicalId,
    previousState,
    oldResourceRetained: false,
  };
}

const jdOp = (type = JD): CompletedOperation =>
  op('Jd', type, rec('hunt-jd', type, jdProps('v1'), [], { JobDefinitionArn: PRE }));
const policyOp = (deps = ['Jd']): CompletedOperation =>
  op('Pol', POLICY, rec('pol', POLICY, policyProps(PRE), deps));
const paramOp = (): CompletedOperation =>
  op('Param', PARAM, rec('/hunt/jd-arn', PARAM, paramProps(PRE, 'one'), ['Jd']));

/** The state the failed deploy left: every op applied. */
const state = (type = JD): Record<string, ResourceState> => ({
  Jd: rec('hunt-jd', type, jdProps('v2'), [], { JobDefinitionArn: FWD }),
  Pol: rec('pol', POLICY, policyProps(FWD), ['Jd']),
  Param: rec('/hunt/jd-arn', PARAM, paramProps(FWD, 'two'), ['Jd']),
});

/**
 * go-to-k/cdkd#7556: the replay order of a step-1 list (reverse completion
 * order, what `orderAfterRevisionReverts` received before the one replay
 * order replaced it). An op with no record in `s` gets one the deploy
 * changed in place, so it reverts.
 */
const stepOrder = (stepOne: CompletedOperation[], s: Record<string, ResourceState>): string[] => {
  const records = { ...s };
  for (const o of stepOne) {
    if (Object.hasOwn(records, o.logicalId)) continue;
    records[o.logicalId] = {
      ...o.previousState!,
      physicalId: o.physicalId!,
      properties: { ...o.previousState!.properties, Deployed: true },
    };
  }
  return planRollback([...stepOne].reverse(), records).map((item) => item.op.logicalId);
};

describe('rollback of a job definition revision and its readers (#7292)', () => {
  let calls: string[];
  let sent: Record<string, Record<string, unknown>>;
  let ctx: RollbackExecutorContext;
  let warnings: string[];
  let failJd: boolean;
  let failOn: Set<string>;
  let instIp: string;

  beforeEach(() => {
    calls = [];
    sent = {};
    warnings = [];
    failJd = false;
    failOn = new Set();
    instIp = '5.6.7.8';
    const provider = {
      create: vi.fn(),
      update: vi.fn(
        async (
          logicalId: string,
          physicalId: string,
          _resourceType: string,
          props: Record<string, unknown>
        ) => {
          calls.push(`update ${logicalId}`);
          if (logicalId === 'Jd' && failJd) throw new Error('ClientException');
          if (failOn.has(logicalId)) throw new Error('AccessDenied');
          sent[logicalId] = props;
          // A job definition update registers a new revision.
          if (logicalId === 'Jd') {
            return {
              physicalId,
              wasReplaced: false,
              attributes: { JobDefinitionArn: RB },
            };
          }
          if (logicalId === 'Inst') {
            // A stop / start revert gives the instance a new public address.
            return {
              physicalId,
              wasReplaced: false,
              attributes: { PublicIp: instIp },
            };
          }
          return { physicalId, wasReplaced: false, attributes: {} };
        }
      ),
      delete: vi.fn(),
    };
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn((message: string) => warnings.push(message)),
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    ctx = {
      region: 'us-east-1',
      logger,
      providerRegistry: {
        getProviderFor: (q: { provisionedBy?: string }) => ({
          provider,
          provisionedBy: q.provisionedBy ?? 'sdk',
        }),
        getProvider: () => provider,
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  });

  const policyResource = (props: Record<string, unknown> | undefined): unknown =>
    (props?.['PolicyDocument'] as { Statement: Array<{ Resource: unknown }> } | undefined)
      ?.Statement[0]?.Resource;
  const revisionWarnings = (): string[] =>
    warnings.filter((w) => w.includes('a new physical id, revision ARN or address'));

  it('reverts the job definition first and moves every reader to the revision it recorded', async () => {
    const s = state();
    // Completion order: the job definition, then its readers.
    const result = await replayRollback([jdOp(), policyOp(), paramOp()], s, 'S', ctx);
    expect(result.failures).toBe(0);
    expect(calls).toEqual(['update Jd', 'update Param', 'update Pol']);
    expect(s['Jd']!.attributes?.['JobDefinitionArn']).toBe(RB);
    expect(policyResource(sent['Pol'])).toBe(RB);
    expect(sent['Param']!['Value']).toBe(RB);
    // The rest of each reader's old record is restored as before.
    expect(sent['Param']!['Description']).toBe('one');
    // The records hold what AWS now holds.
    expect(policyResource(s['Pol']!.properties)).toBe(RB);
    expect(s['Param']!.properties['Value']).toBe(RB);
    expect(s['Param']!.properties['Description']).toBe('one');
    expect(result.revisionMoves).toEqual(
      new Map([['Jd', new Map([[PRE, RB], [FWD, RB]])]])
    );
    expect(revisionWarnings()).toEqual([]);
  });

  it('leaves the journaled ops as the deploy wrote them', async () => {
    const ops = [jdOp(), policyOp(), paramOp()];
    await replayRollback(ops, state(), 'S', ctx);
    expect(policyResource(ops[1]!.previousState!.properties)).toBe(PRE);
    expect(ops[2]!.previousState!.properties['Value']).toBe(PRE);
  });

  it('moves a revision embedded in a definition string, never a longer revision', async () => {
    const other = `${BASE}:30`;
    const def = (arn: string): string =>
      JSON.stringify({ States: { A: { Parameters: { JobDefinition: arn, Other: other } } } });
    const sfnOp = op('Sm', SFN, rec('sm', SFN, { DefinitionString: def(PRE) }, ['Jd']));
    const s = { ...state(), Sm: rec('sm', SFN, { DefinitionString: def(FWD) }, ['Jd']) };
    await replayRollback([jdOp(), sfnOp], s, 'S', ctx);
    expect(calls).toEqual(['update Jd', 'update Sm']);
    expect(sent['Sm']!['DefinitionString']).toBe(def(RB));
    expect(substituteRevisions(other, new Map([[PRE, RB]]))).toBe(other);
  });

  it('changes nothing for a type whose update keeps its revision', async () => {
    const LAMBDA = 'AWS::Lambda::Function';
    const s = state(LAMBDA);
    const result = await replayRollback([jdOp(LAMBDA), policyOp(), paramOp()], s, 'S', ctx);
    // Dependencies first (#7377), each reader at its old value.
    expect(calls).toEqual(['update Jd', 'update Param', 'update Pol']);
    expect(policyResource(sent['Pol'])).toBe(PRE);
    expect(sent['Param']!['Value']).toBe(PRE);
    expect(result.revisionMoves).toBeUndefined();
  });

  it('substitutes nothing into a record that does not depend on the job definition', async () => {
    const s = { ...state(), Pol: rec('pol', POLICY, policyProps(FWD), []) };
    await replayRollback([jdOp(), policyOp([]), paramOp()], s, 'S', ctx);
    expect(policyResource(sent['Pol'])).toBe(PRE);
    expect(sent['Param']!['Value']).toBe(RB);
  });

  it('substitutes nothing into a record without the dependency even when it reverts after the job definition', async () => {
    // It depends on another resource, never on the job definition.
    const s = { ...state(), Pol: rec('pol', POLICY, policyProps(FWD), ['Role']) };
    // Completed before the job definition: reverse order reverts it after.
    await replayRollback([policyOp(['Role']), jdOp()], s, 'S', ctx);
    expect(calls).toEqual(['update Jd', 'update Pol']);
    expect(policyResource(sent['Pol'])).toBe(PRE);
  });

  it('reverts an op depending on the job definition after it, whether or not it holds a revision (#7556)', () => {
    const tagOp = op('Tag', PARAM, rec('/hunt/tag', PARAM, { Value: 'plain' }, ['Jd']));
    expect(stepOrder([tagOp, jdOp()], state())).toEqual(['Jd', 'Tag']);
  });

  it('keeps the old value when the job definition revert fails', async () => {
    failJd = true;
    const s = state();
    const result = await replayRollback([jdOp(), policyOp(), paramOp()], s, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(policyResource(sent['Pol'])).toBe(PRE);
    expect(result.revisionMoves).toBeUndefined();
  });

  it('names a reader the rollback did not revert (the deploy never reached it)', async () => {
    const s = { ...state(), Pol: rec('pol', POLICY, policyProps(PRE), ['Jd']) };
    await replayRollback([jdOp(), paramOp()], s, 'S', ctx);
    expect(sent['Param']!['Value']).toBe(RB);
    const lines = revisionWarnings();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Pol');
    expect(lines[0]).not.toContain('Param');
    expect(lines[0]).toContain('cdkd deploy');
  });

  it('reverts a reader after the job definition and the op reading the reader after it (#7556)', async () => {
    // Before #7556, a reader read by an op between it and the job definition
    // kept its slot, and the stale revision.
    const userOp = op('User', PARAM, rec('/hunt/user', PARAM, { Value: 'a' }, ['Param']));
    const s = { ...state(), User: rec('/hunt/user', PARAM, { Value: 'b' }, ['Param']) };
    expect(stepOrder([userOp, paramOp(), jdOp()], s)).toEqual(['Jd', 'Param', 'User']);
    expect(stepOrder([paramOp(), userOp, jdOp()], s)).toEqual(['Jd', 'Param', 'User']);
  });

  it('resumes after the job definition was already reverted (cdkd rollback re-run)', async () => {
    const s = state();
    // A previous run reverted the job definition to revision 5 and stopped.
    s['Jd'] = rec('hunt-jd', JD, jdProps('v1'), [], { JobDefinitionArn: RB });
    await replayRollback([jdOp(), policyOp()], s, 'S', ctx);
    expect(calls).toEqual(['update Pol']);
    expect(policyResource(sent['Pol'])).toBe(RB);
  });

  it('notes the move before the save that follows the revert', async () => {
    const moves: RevisionMoves = new Map();
    const seen: Array<[string, number]> = [];
    await replayRollback([jdOp(), policyOp()], state(), 'S', ctx, {
      revisionMoves: moves,
      afterOp: (logicalId) => {
        seen.push([logicalId, moves.size]);
      },
    });
    expect(seen).toEqual([
      ['Jd', 1],
      ['Pol', 1],
    ]);
  });

  it('moves a reader of an EC2 instance public address its stop / start revert changed', async () => {
    const INSTANCE = 'AWS::EC2::Instance';
    const RECORD = 'AWS::Route53::RecordSet';
    const instAttrs = (ip: string) => ({
      PublicIp: ip,
      PublicDnsName: `ec2-${ip.replace(/\./g, '-')}.compute-1.amazonaws.com`,
    });
    const instOp = op(
      'Inst',
      INSTANCE,
      rec('i-1', INSTANCE, { InstanceType: 't3.micro' }, [], instAttrs('1.2.3.4'))
    );
    // The record holds the address, and a longer one that merely starts with it.
    const recordOp = op(
      'Rec',
      RECORD,
      rec('rec', RECORD, { Name: 'a.example.com', ResourceRecords: ['1.2.3.4', '1.2.3.45'] }, ['Inst'])
    );
    const s: Record<string, ResourceState> = {
      Inst: rec('i-1', INSTANCE, { InstanceType: 't3.small' }, [], instAttrs('9.9.9.9')),
      Rec: rec('rec', RECORD, { Name: 'a.example.com', ResourceRecords: ['9.9.9.9', '1.2.3.45'] }, [
        'Inst',
      ]),
    };
    await replayRollback([instOp, recordOp], s, 'S', ctx);
    expect(calls).toEqual(['update Inst', 'update Rec']);
    expect(sent['Rec']!['ResourceRecords']).toEqual(['5.6.7.8', '1.2.3.45']);
  });

  it('moves nothing when an EC2 instance revert keeps its address', async () => {
    const INSTANCE = 'AWS::EC2::Instance';
    instIp = '1.2.3.4';
    const instOp = op('Inst', INSTANCE, rec('i-1', INSTANCE, { Tags: [] }, [], { PublicIp: '1.2.3.4' }));
    const recOp = op('Rec', PARAM, rec('rec', PARAM, { Value: '1.2.3.4' }, ['Inst']));
    const s: Record<string, ResourceState> = {
      Inst: rec('i-1', INSTANCE, { Tags: [{ Key: 'a', Value: 'b' }] }, [], { PublicIp: '1.2.3.4' }),
      Rec: rec('rec', PARAM, { Value: '1.2.3.4', Description: 'x' }, ['Inst']),
    };
    const result = await replayRollback([instOp, recOp], s, 'S', ctx);
    expect(sent['Rec']!['Value']).toBe('1.2.3.4');
    expect(result.revisionMoves).toBeUndefined();
    expect(revisionWarnings()).toEqual([]);
  });

  it("names a reader whose own revert failed, still on the failed deploy's revision", async () => {
    failOn = new Set(['Pol']);
    const s = state();
    const result = await replayRollback([jdOp(), policyOp(), paramOp()], s, 'S', ctx);
    expect(result.failures).toBe(1);
    expect(policyResource(s['Pol']!.properties)).toBe(FWD);
    const lines = revisionWarnings();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Pol');
    expect(lines[0]).not.toContain('Param');
  });

  it('orders the plan as the replay runs it', () => {
    const plan = planRollback([jdOp(), policyOp(), paramOp()], state());
    expect(plan.map((p) => p.op.logicalId)).toEqual(['Jd', 'Param', 'Pol']);
    const other = planRollback([jdOp('AWS::Lambda::Function'), policyOp()], state());
    // No revision moves, but an in-place reader still waits for its
    // dependency's in-place revert (#7377).
    expect(other.map((p) => p.op.logicalId)).toEqual(['Jd', 'Pol']);
  });
});

describe('revision ordering limits (#7292)', () => {
  const s = state();
  const reader = (deps: string[]): CompletedOperation =>
    op('R', PARAM, rec('/r', PARAM, { Value: PRE }, deps));
  const other = (id: string, type = PARAM, deps: string[] = []): CompletedOperation =>
    op(id, type, rec(`/${id}`, type, { Value: 'x' }, deps));

  it('moves a reader past an in-place dependency of its own (a state machine and its function)', () => {
    const sm = op('Sm', SFN, rec('sm', SFN, { DefinitionString: `{"jd":"${PRE}"}` }, ['Jd', 'F']));
    const fn = other('F', 'AWS::Lambda::Function');
    expect(stepOrder([sm, fn, jdOp()], s)).toEqual(['F', 'Jd', 'Sm']);
  });

  it('moves a reader past a replacement it names: its old copy first, its new copy deleted after (#7556)', () => {
    const replaced = op('K', PARAM, rec('/k-old', PARAM, { Value: 'x' }), '/k-new');
    const both = { ...s, R: rec('/r', PARAM, { Value: FWD }, ['Jd', 'K']) };
    const steps = replaySteps(
      [jdOp(), replaced, reader(['Jd', 'K'])],
      { ...both, K: rec('/k-new', PARAM, { Value: 'x' }) }
    ).map((step) => `${step.op.logicalId}:${step.part}`);
    expect(steps).toEqual(['K:recreate', 'Jd:all', 'R:all', 'K:delete-new']);
    // Only the current record naming it: the reader still leaves the new copy first.
    const current = replaySteps(
      [jdOp(), replaced, reader(['Jd'])],
      { ...both, K: rec('/k-new', PARAM, { Value: 'x' }) }
    ).map((step) => `${step.op.logicalId}:${step.part}`);
    expect(current.indexOf('R:all')).toBeGreaterThan(current.indexOf('Jd:all'));
    expect(current.at(-1)).toMatch(/^K:(all|delete-new)$/);
  });

  it('never moves a reader past a standalone inline policy', () => {
    const rolePolicy = other('Rp', 'AWS::IAM::RolePolicy');
    expect(stepOrder([reader(['Jd']), rolePolicy, jdOp()], s)).toEqual([
      'R',
      'Rp',
      'Jd',
    ]);
  });

  it('moves a reader after the job definition past an op whose CURRENT record depends on it (#7556)', () => {
    // An in-place revert deletes nothing U names, so U's current record holds
    // the reader nowhere; before #7556 it kept the reader on the stale revision.
    const withUser = { ...s, U: rec('/U', PARAM, { Value: 'x' }, ['R']) };
    expect(stepOrder([reader(['Jd']), other('U'), jdOp()], withUser)).toEqual(['Jd', 'R', 'U']);
    expect(stepOrder([reader(['Jd']), other('U'), jdOp()], s)).toEqual(['Jd', 'R', 'U']);
  });

  it('orders a chain of revision readers by their dependencies (#7556)', () => {
    const J1_PRE = 'arn:aws:batch:us-east-1:123456789012:job-definition/one:1';
    const j1 = op('J1', JD, rec('one', JD, jdProps('a'), [], { JobDefinitionArn: J1_PRE }));
    // J2 reads J1's revision; R reads J2's. Before #7556 J2 stayed behind R.
    const j2 = op(
      'J2',
      JD,
      rec('hunt-jd', JD, { ...jdProps('b'), Parent: J1_PRE }, ['J1'], { JobDefinitionArn: PRE })
    );
    const r = op('R', PARAM, rec('/r', PARAM, { Value: PRE }, ['J2']));
    expect(stepOrder([j2, r, j1], s)).toEqual(['J1', 'J2', 'R']);
  });
});

describe('revision helpers (#7292)', () => {
  const moves = new Map([['Jd', new Map([[PRE, RB]])]]);

  it('moves the recorded outputs and export aliases holding the old revision', () => {
    const outputs = { JobDefinitionArn: PRE, 'Stack:ExportsOutputRefJd': PRE, Name: 'hunt-jd' };
    expect(outputsAfterRevisionMoves(outputs, moves)).toEqual({
      JobDefinitionArn: RB,
      'Stack:ExportsOutputRefJd': RB,
      Name: 'hunt-jd',
    });
    expect(outputsAfterRevisionMoves(outputs, undefined)).toBe(outputs);
  });

  it('matches a whole token only, never inside a longer dotted or hyphenated one', () => {
    const ip = new Map([['1.2.3.4', '5.6.7.8']]);
    expect(substituteRevisions('11.2.3.4', ip)).toBe('11.2.3.4');
    expect(substituteRevisions('1.2.3.4.5', ip)).toBe('1.2.3.4.5');
    expect(substituteRevisions('x-1.2.3.4', ip)).toBe('x-1.2.3.4');
    expect(substituteRevisions('1.2.3.4/32 at 1.2.3.4.', ip)).toBe('5.6.7.8/32 at 5.6.7.8.');
  });

  it('warns once per moved export, naming it and never a value', () => {
    const lines: string[] = [];
    const log = { warn: (line: string) => lines.push(line) };
    const state = {
      outputs: { Arn: PRE, ExportsArn: PRE, 'Masked***': PRE, Kept: 'plain' },
      exportNames: ['ExportsArn', 'Masked***', 'Kept'],
    };
    const local = new Map([['Jd', new Map([[PRE, RB]])]]);
    const after = movedOutputs(state, local, 'S', log, 'rollback');
    expect(after).toEqual({ Arn: RB, ExportsArn: RB, 'Masked***': RB, Kept: 'plain' });
    // A second save of the same rollback warns no more.
    movedOutputs(state, local, 'S', log, 'rollback');
    expect(lines).toEqual([
      'S: the rollback moved export ExportsArn to the current physical id, revision or address; stacks importing it keep the previous one until they are redeployed.',
    ]);
    expect(lines.join('\n')).not.toContain('job-definition');
    // A legacy record that lists no exports warns about none.
    movedOutputs({ outputs: { Arn: PRE } }, new Map([['Jd', new Map([[PRE, RB]])]]), 'S', log, 'rollback');
    expect(lines).toHaveLength(1);
    // Nothing moved: nothing said.
    movedOutputs({ outputs: { ExportsArn: 'x' }, exportNames: ['ExportsArn'] }, new Map(), 'S', log, 'rollback');
    expect(lines).toHaveLength(1);
  });

  it('reads values only, never keys', () => {
    const records = { Pol: rec('pol', POLICY, { [PRE]: 'key only' }, ['Jd']) };
    expect(readersLeftOnOldRevision(records, moves)).toEqual([]);
  });

  it('names only a record that depends on the moved resource', () => {
    const records = {
      Dep: rec('d', PARAM, { Value: PRE }, ['Jd']),
      Free: rec('f', PARAM, { Value: PRE }, ['Other']),
    };
    expect(readersLeftOnOldRevision(records, moves)).toEqual(['Dep']);
  });

  it('never builds a pair from a masked or unresolved value', () => {
    for (const masked of ['***', '{{resolve:ssm:/p}}']) {
      const found: RevisionMoves = new Map();
      const masks = op('Jd', JD, rec('hunt-jd', JD, jdProps('v1'), [], { JobDefinitionArn: masked }));
      noteRevisionMove(found, masks, {
        Jd: rec('hunt-jd', JD, jdProps('v1'), [], { JobDefinitionArn: RB }),
      });
      expect(found.size).toBe(0);
      const back: RevisionMoves = new Map();
      noteRevisionMove(back, jdOp(), {
        Jd: rec('hunt-jd', JD, jdProps('v1'), [], { JobDefinitionArn: masked }),
      });
      expect(back.size).toBe(0);
      // Nor does a reader's masked leaf move.
      const reader = op('P', PARAM, rec('/p', PARAM, { Value: masked, Secret: '***' }, ['Jd']));
      expect(withRevisionReaderProperties(reader, found)).toBe(reader);
    }
  });

  it('finds what a drift revert moved and the readers it left', () => {
    const before = state();
    before['Jd'] = rec('hunt-jd', JD, jdProps('v2'), [], { JobDefinitionArn: PRE });
    before['Pol'] = rec('pol', POLICY, policyProps(PRE), ['Jd']);
    before['Param'] = rec('/hunt/jd-arn', PARAM, paramProps(`${BASE}:30`), ['Jd']);
    const found = revisionMovesOfReRecords(
      before,
      new Map([
        ['Jd', { physicalId: 'hunt-jd', attributes: { JobDefinitionArn: RB } }],
        ['Pol', { physicalId: 'pol', attributes: { Arn: 'x' } }],
      ])
    );
    expect(found).toEqual(moves);
    expect(readersLeftOnOldRevision(before, found)).toEqual(['Pol']);
    expect(
      revisionMovesOfReRecords(
        before,
        new Map([['Jd', { physicalId: 'hunt-jd', attributes: { JobDefinitionArn: PRE } }]])
      ).size
    ).toBe(0);
  });
});
