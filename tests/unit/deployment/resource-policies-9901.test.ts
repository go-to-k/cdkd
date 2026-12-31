import { describe, expect, it } from 'vite-plus/test';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { withResolvedPolicies } from '../../../src/deployment/resource-policies.js';
import { settleJournaledPolicies, settleRecordedPolicies, policyAssumedRetain } from '../../../src/state/recorded-policies.js';
import { shouldRetainResource } from '../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const template = (resource: Record<string, unknown>): CloudFormationTemplate =>
  ({
    Parameters: { Policy: { Type: 'String', Default: 'Retain' }, Stage: { Type: 'String', Default: 'prod' } },
    Mappings: { M: { prod: { p: 'Snapshot' } } },
    Conditions: { IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] } },
    Resources: { Q: { Type: 'AWS::SQS::Queue', ...resource }, Other: { Type: 'AWS::SQS::Queue' } },
  }) as unknown as CloudFormationTemplate;

async function settle(t: CloudFormationTemplate, verdict = true) {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const context = {
    template: t,
    resources: { Other: { physicalId: 'Retain', resourceType: 'AWS::SQS::Queue', properties: {} } },
    parameters: { Policy: 'Retain', Stage: 'prod' },
    conditions: { IsProd: verdict },
  };
  return withResolvedPolicies(t, (value) => resolver.resolve(value, context as never), {
    conditions: { IsProd: verdict },
  });
}

describe('policy intrinsics settle before anything reads them', () => {
  it.each<[string, unknown, string]>([
    ['Fn::If', { 'Fn::If': ['IsProd', 'Retain', 'Delete'] }, 'Retain'],
    ['a nested Ref', { 'Fn::If': ['IsProd', { Ref: 'Policy' }, 'Delete'] }, 'Retain'],
    ['Ref', { Ref: 'Policy' }, 'Retain'],
    ['Fn::Sub', { 'Fn::Sub': '${Policy}ExceptOnCreate' }, 'RetainExceptOnCreate'],
    ['Fn::FindInMap', { 'Fn::FindInMap': ['M', { Ref: 'Stage' }, 'p'] }, 'Snapshot'],
    ['Fn::Join', { 'Fn::Join': ['', ['Del', 'ete']] }, 'Delete'],
    ['Fn::Select', { 'Fn::Select': [1, ['Delete', 'Retain']] }, 'Retain'],
  ])('resolves %s in both attributes', async (_name, value, expected) => {
    const t = template({ DeletionPolicy: value, UpdateReplacePolicy: value });
    const before = structuredClone(t);
    const row = (await settle(t)).Resources['Q']!;
    expect([row.DeletionPolicy, row.UpdateReplacePolicy]).toEqual([expected, expected]);
    expect(t).toEqual(before);
  });

  it.each<[string, unknown]>([
    ['Fn::ImportValue', { 'Fn::ImportValue': 'x' }],
    ['a resource', { Ref: 'Other' }],
    ['a resource inside Fn::Sub', { 'Fn::Sub': '${Other}' }],
    ['AWS::NoValue', { 'Fn::If': ['IsProd', { Ref: 'AWS::NoValue' }, 'Delete'] }],
    ['an unknown policy', { 'Fn::If': ['IsProd', 'Keep', 'Delete'] }],
  ])('refuses %s, as CloudFormation does', async (_name, value) => {
    await expect(settle(template({ DeletionPolicy: value }))).rejects.toThrow(
      /The DeletionPolicy of Q does not resolve to Delete, Retain, RetainExceptOnCreate or Snapshot/
    );
  });

  it('returns the same template when every policy is a literal, and skips an excluded resource', async () => {
    const literal = template({ DeletionPolicy: 'Retain' });
    expect(await settle(literal)).toBe(literal);
    const excluded = template({ Condition: 'IsProd', DeletionPolicy: { Ref: 'Other' } });
    expect(await settle(excluded, false)).toBe(excluded);
  });
});

describe('a policy an older cdkd recorded unresolved', () => {
  const object = { 'Fn::If': ['IsProd', 'Retain', 'Delete'] };

  it('reads as Retain in every record of a state, and says so', () => {
    const record = () => ({ deletionPolicy: object, updateReplacePolicy: object });
    const state = {
      resources: { Q: record(), Lit: { deletionPolicy: 'Delete' }, Bad: null },
      orphans: [{ logicalId: 'O', state: record() }],
      supersededResources: [{ logicalId: 'S', state: record(), updateReplacePolicy: object }],
    };
    settleRecordedPolicies(state);
    const { supersededResources, ...others } = state;
    expect(JSON.stringify(others)).not.toContain('Fn::If');
    // The copy's own policy survives a save unread, so every later run still keeps it.
    expect(supersededResources[0]!.updateReplacePolicy).toEqual(object);
    expect(JSON.stringify(supersededResources[0]!.state)).not.toContain('Fn::If');
    expect(state.resources.Lit.deletionPolicy).toBe('Delete');
    expect(policyAssumedRetain(state.resources.Q, 'deletionPolicy')).toBe(true);
    expect(policyAssumedRetain(state.resources.Lit, 'deletionPolicy')).toBe(false);
    for (const damaged of [undefined, null, 'x', { resources: 'x', orphans: 3 }]) {
      expect(() => settleRecordedPolicies(damaged)).not.toThrow();
    }
  });

  it('reads as Retain in a rollback journal', () => {
    const op = { previousState: { deletionPolicy: object } };
    const journal = { segments: [{ operations: [op], failedOperations: [structuredClone(op)] }] };
    settleJournaledPolicies(journal);
    expect(JSON.stringify(journal)).not.toContain('Fn::If');
  });

  it('never reads as "delete"', () => {
    expect(shouldRetainResource(object as never)).toBe(true);
    expect(shouldRetainResource('Delete')).toBe(false);
  });
});

describe('where recorded policies are read', () => {
  it('settles them in every state body and rollback journal cdkd parses', async () => {
    const { parseStateBody } = await import('../../../src/state/s3-state-backend/legacy.js');
    const { STATE_SCHEMA_VERSION_CURRENT } = await import('../../../src/types/state.js');
    const { parseRollbackJournal } = await import('../../../src/types/rollback-journal.js');
    const policy = { Ref: 'Policy' };
    const row = { physicalId: 'q', resourceType: 'AWS::SQS::Queue', properties: {}, deletionPolicy: policy };
    const body = JSON.stringify({
      version: STATE_SCHEMA_VERSION_CURRENT,
      stackName: 'S',
      region: 'us-east-1',
      resources: { Q: row },
      outputs: {},
      lastModified: 0,
    });
    const state = parseStateBody.call({ displayName: (n: string) => n } as never, body, 'S');
    expect(state.resources['Q']!.deletionPolicy).toBe('Retain');
    const operation = { properties: { deletionPolicy: { mode: 'archive' } }, logicalId: 'Q', changeType: 'UPDATE', resourceType: 'AWS::SQS::Queue', physicalId: 'q', previousState: row };
    const journal = parseRollbackJournal(
      JSON.stringify({ journalVersion: 1, segments: [{ operations: [operation] }] }),
      'S'
    );
    expect(journal.segments[0]!.operations[0]!.previousState!.deletionPolicy).toBe('Retain');
    expect(JSON.stringify(journal)).toContain('"deletionPolicy":{"mode":"archive"}');
  });
});
