/**
 * go-to-k/cdkd#7673: a DynamoDB table's stream ARN is a value its revert
 * moves while AWS disables the old stream. The rollback replay finds that
 * move and moves the readers it can (an IAM policy, a re-created mapping);
 * an event source mapping's `EventSourceArn` is create-only, so an IN-PLACE
 * revert of a mapping keeps the old ARN (UpdateEventSourceMapping cannot move
 * it, and recording a value AWS does not hold would hide the stale mapping)
 * and the replay names it as left behind.
 */
import { describe, it, expect } from 'vite-plus/test';
import type { CompletedOperation } from '../../../src/deployment/rollback-executor.js';
import {
  noteRevisionMove,
  readersLeftOnOldRevision,
  revertMayMoveRevision,
  withRevisionReaderProperties,
  type RevisionMoves,
} from '../../../src/deployment/rollback-executor/revision-readers.js';
import type { ResourceState } from '../../../src/types/state.js';

const TABLE = 'AWS::DynamoDB::Table';
const ESM = 'AWS::Lambda::EventSourceMapping';
const POLICY = 'AWS::IAM::Policy';
const ARN = 'arn:aws:dynamodb:us-east-1:123456789012:table/hunt-tbl';
const PRE = `${ARN}/stream/2026-12-04T11:20:21.251`; // before the deploy
const FWD = `${ARN}/stream/2026-12-04T11:25:00.000`; // the failed deploy's
const RB = `${ARN}/stream/2026-12-04T11:27:55.377`; // the rollback's

const rec = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  dependencies: string[] = [],
  attributes: Record<string, unknown> = {}
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes,
  dependencies,
  provisionedBy: 'sdk',
});

const op = (
  logicalId: string,
  resourceType: string,
  previousState: ResourceState,
  physicalId = previousState.physicalId
): CompletedOperation => ({
  logicalId,
  changeType: 'UPDATE',
  resourceType,
  provisionedBy: 'sdk',
  physicalId,
  previousState,
  oldResourceRetained: false,
});

const tableProps = (view: string): Record<string, unknown> => ({
  TableName: 'hunt-tbl',
  StreamSpecification: { StreamViewType: view },
});
const esmProps = (stream: string, batch = 10): Record<string, unknown> => ({
  FunctionName: 'fn',
  EventSourceArn: stream,
  StartingPosition: 'LATEST',
  BatchSize: batch,
});
const policyProps = (stream: string): Record<string, unknown> => ({
  PolicyName: 'pol',
  Roles: ['role'],
  PolicyDocument: {
    Statement: [{ Effect: 'Allow', Action: 'dynamodb:GetRecords', Resource: stream }],
  },
});

const tableOp = (): CompletedOperation =>
  op('Tbl', TABLE, rec('hunt-tbl', TABLE, tableProps('NEW_IMAGE'), [], { StreamArn: PRE }));

describe('rollback of a DynamoDB stream move (#7673)', () => {
  const moves: RevisionMoves = new Map([['Tbl', new Map([[PRE, RB]])]]);

  it("notes the table revert's new stream ARN, the failed deploy's too", () => {
    expect(revertMayMoveRevision(tableOp())).toBe(true);
    const found: RevisionMoves = new Map();
    noteRevisionMove(
      found,
      tableOp(),
      {
        Tbl: rec('hunt-tbl', TABLE, tableProps('NEW_IMAGE'), [], {
          StreamArn: RB,
        }),
      },
      new Map([['StreamArn', FWD]])
    );
    expect(found).toEqual(
      new Map([
        [
          'Tbl',
          new Map([
            [PRE, RB],
            [FWD, RB],
          ]),
        ],
      ])
    );
  });

  it('moves a policy reader to the new stream', () => {
    const reader = op('Pol', POLICY, {
      ...rec('pol', POLICY, policyProps(PRE), ['Tbl']),
      observedProperties: policyProps(PRE),
    });
    const moved = withRevisionReaderProperties(reader, moves);
    expect(moved.previousState!.properties).toEqual(policyProps(RB));
    expect(moved.previousState!.observedProperties).toEqual(policyProps(RB));
  });

  it("keeps the create-only EventSourceArn in an in-place mapping revert's observed baseline too", () => {
    // The observed baseline records what AWS holds: moving it would hide the
    // stale mapping from the next drift check.
    const tags = (v: string): Record<string, unknown> => ({ Tags: [{ Key: 'src', Value: v }] });
    const reader = op('Esm', ESM, {
      ...rec('uuid-1', ESM, esmProps(PRE), ['Tbl']),
      observedProperties: { ...esmProps(PRE), ...tags(PRE) },
    });
    const moved = withRevisionReaderProperties(reader, moves);
    expect(moved.previousState!.observedProperties).toEqual({ ...esmProps(PRE), ...tags(RB) });
  });

  it("keeps an in-place mapping revert's create-only EventSourceArn, moving the rest", () => {
    const reader = op(
      'Esm',
      ESM,
      rec('uuid-1', ESM, { ...esmProps(PRE, 10), Tags: [{ Key: 'src', Value: PRE }] }, ['Tbl'])
    );
    const moved = withRevisionReaderProperties(reader, moves);
    expect(moved.previousState!.properties).toEqual({
      ...esmProps(PRE, 10),
      Tags: [{ Key: 'src', Value: RB }],
    });
    // Nothing but the create-only key: the op comes back unchanged.
    const only = op('Esm', ESM, rec('uuid-1', ESM, esmProps(PRE, 10), ['Tbl']));
    expect(withRevisionReaderProperties(only, moves)).toBe(only);
    // ...and the replay names the mapping its record still leaves on PRE.
    expect(
      readersLeftOnOldRevision(
        {
          Tbl: rec('hunt-tbl', TABLE, tableProps('NEW_IMAGE'), [], {
            StreamArn: RB,
          }),
          Esm: only.previousState!,
          Pol: rec('pol', POLICY, policyProps(RB), ['Tbl']),
        },
        moves
      )
    ).toEqual(['Esm']);
  });

  it('moves the create-only EventSourceArn of a mapping the replay re-creates', () => {
    // A replacement (a new physical id) is reversed by re-creating the old
    // mapping: a create takes any EventSourceArn.
    const reader = op('Esm', ESM, rec('uuid-1', ESM, esmProps(PRE), ['Tbl']), 'uuid-2');
    const moved = withRevisionReaderProperties(reader, moves);
    expect(moved.previousState!.properties).toEqual(esmProps(RB));
  });
});
