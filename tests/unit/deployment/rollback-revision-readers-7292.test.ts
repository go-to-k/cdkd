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
import { planRollback } from '../../../src/deployment/rollback-executor/plan.js';
import {
  orderAfterRevisionReverts,
  outputsAfterRevisionMoves,
  readersLeftOnOldRevision,
  revisionMovesOfReRecords,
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

describe('rollback of a job definition revision and its readers (#7292)', () => {
  let calls: string[];
  let sent: Record<string, Record<string, unknown>>;
  let ctx: RollbackExecutorContext;
  let warnings: string[];
  let failJd: boolean;

  beforeEach(() => {
    calls = [];
    sent = {};
    warnings = [];
    failJd = false;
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
              attributes: { PublicIp: '5.6.7.8', PublicDnsName: 'ec2-5-6-7-8.compute-1.amazonaws.com' },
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
    warnings.filter((w) => w.includes('a new revision ARN or address'));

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
    expect(result.revisionMoves).toEqual(new Map([['Jd', new Map([[PRE, RB]])]]));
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
    // Reverse completion order, each reader at its old value.
    expect(calls).toEqual(['update Param', 'update Pol', 'update Jd']);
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

  it('does not move an op that depends on the job definition but holds none of its revisions', () => {
    const tagOp = op('Tag', PARAM, rec('/hunt/tag', PARAM, { Value: 'plain' }, ['Jd']));
    const ordered = orderAfterRevisionReverts([tagOp, jdOp()], state());
    expect(ordered.map((o) => o.logicalId)).toEqual(['Tag', 'Jd']);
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

  it('keeps a reader in place behind an op that depends on it', async () => {
    // Completion order: Jd, Param, then a resource reading Param.
    const userOp = op('User', PARAM, rec('/hunt/user', PARAM, { Value: 'a' }, ['Param']));
    const s = { ...state(), User: rec('/hunt/user', PARAM, { Value: 'b' }, ['Param']) };
    const ordered = orderAfterRevisionReverts([userOp, paramOp(), jdOp()], s);
    // Nothing between Param and the job definition reads Param: it moves.
    expect(ordered.map((o) => o.logicalId)).toEqual(['User', 'Jd', 'Param']);
    // Param is read by an op between it and the job definition: it keeps its slot.
    const blocked = orderAfterRevisionReverts(
      [paramOp(), op('User', PARAM, rec('/hunt/user', PARAM, { Value: 'a' }, ['Param'])), jdOp()],
      s
    );
    expect(blocked.map((o) => o.logicalId)).toEqual(['Param', 'User', 'Jd']);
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

  it('orders the plan as the replay runs it', () => {
    const plan = planRollback([jdOp(), policyOp(), paramOp()], state());
    expect(plan.map((p) => p.op.logicalId)).toEqual(['Jd', 'Param', 'Pol']);
    const other = planRollback([jdOp('AWS::Lambda::Function'), policyOp()], state());
    expect(other.map((p) => p.op.logicalId)).toEqual(['Pol', 'Jd']);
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
