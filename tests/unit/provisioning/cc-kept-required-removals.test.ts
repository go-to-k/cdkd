/**
 * go-to-k/cdkd#8169: a `kept-cfn-parity` row on a schema-required property
 * (`schemaRequired`). CloudFormation's handler sends the update without the
 * key and AWS keeps the value; a Cloud Control `remove` of it fails model
 * validation. `ccKeptRequiredKeysToOmit` names the keys the update leaves out
 * of both sides of its patch; the deploy and the diff preview never refuse
 * such a removal.
 */
import { describe, it, expect } from 'vite-plus/test';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRequiredKeysToOmit,
  findCcTopLevelRemovalRefusals,
  measuredTable,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const SSM = 'AWS::SSM::Association';
const ROW = { measuredOn: '2026-12-12', evidence: '#8169' } as const;
const table = measuredTable([
  [
    'AWS::Test::Thing',
    {
      Name: { ...ROW, verdict: 'kept-cfn-parity', schemaRequired: true },
      Other: { ...ROW, verdict: 'kept-cfn-parity', schemaRequired: true },
      Kept: { ...ROW, verdict: 'kept-cfn-parity' },
      Reset: { ...ROW, verdict: 'reset' },
      Refused: { ...ROW, verdict: 'refuse-cfn-fails', cause: 'c', nextStep: 'n' },
    } satisfies Record<string, CcRemovalMeasurement>,
  ],
]);

describe('ccKeptRequiredKeysToOmit (#8169)', () => {
  it('names the SSM Association Name removal from the shipped table', () => {
    expect(CC_TOP_LEVEL_REMOVALS.get(SSM)?.['Name']).toMatchObject({
      verdict: 'kept-cfn-parity',
      schemaRequired: true,
    });
    const previous = { Name: 'AWS-UpdateSSMAgent', MaxErrors: '1' };
    expect([...ccKeptRequiredKeysToOmit(SSM, { MaxErrors: '2' }, previous)]).toEqual(['Name']);
  });

  it('omits a flagged key only when the desired side lacks it and the previous side holds it', () => {
    const omit = (desired: Record<string, unknown> | undefined, previous?: Record<string, unknown>) =>
      [...ccKeptRequiredKeysToOmit('AWS::Test::Thing', desired, previous, table)];
    expect(omit({}, { Name: 'a', Other: 'b' })).toEqual(['Name', 'Other']);
    expect(omit(undefined, { Name: 'a' })).toEqual(['Name']);
    expect(omit({ Name: null }, { Name: 'a' })).toEqual(['Name']);
    expect(omit({ Name: undefined }, { Name: 'a' })).toEqual(['Name']);
    // A desired value is a change, sent as one.
    expect(omit({ Name: 'b' }, { Name: 'a' })).toEqual([]);
    expect(omit({ Name: 'a' }, { Name: 'a' })).toEqual([]);
    // Nothing recorded: nothing to remove.
    expect(omit({}, {})).toEqual([]);
    expect(omit({}, { Name: null })).toEqual([]);
    expect(omit({}, undefined)).toEqual([]);
  });

  it('never names an unflagged row, another verdict, or a type with no row', () => {
    const previous = { Kept: 'x', Reset: 'y', Refused: 'z' };
    expect([...ccKeptRequiredKeysToOmit('AWS::Test::Thing', {}, previous, table)]).toEqual([]);
    expect([...ccKeptRequiredKeysToOmit('AWS::Test::Other', {}, { Name: 'a' }, table)]).toEqual([]);
  });

  it('reads only own keys of the desired bag', () => {
    const desired = Object.create({ Name: 'inherited' }) as Record<string, unknown>;
    expect([...ccKeptRequiredKeysToOmit('AWS::Test::Thing', desired, { Name: 'a' }, table)]).toEqual([
      'Name',
    ]);
  });
});

describe('a kept schema-required removal is never refused (#8169)', () => {
  it('passes the deploy plan check and the diff preview, which share findCcTopLevelRemovalRefusals', () => {
    const change: ResourceChange = {
      logicalId: 'A',
      resourceType: SSM,
      changeType: 'UPDATE',
      propertyChanges: [{ path: 'Name', oldValue: 'AWS-UpdateSSMAgent', newValue: undefined }],
    } as ResourceChange;
    const record = {
      physicalId: 'assoc-id',
      resourceType: SSM,
      properties: { Name: 'AWS-UpdateSSMAgent', Targets: [] },
    } as unknown as ResourceState;
    expect(
      findCcTopLevelRemovalRefusals({ changes: new Map([['A', change]]), stateResources: { A: record } })
    ).toEqual([]);
  });
});
