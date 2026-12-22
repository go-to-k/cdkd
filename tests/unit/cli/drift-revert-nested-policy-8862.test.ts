import { describe, expect, it } from 'vite-plus/test';
import { verbatimEchoDriftKeys } from '../../../src/analyzer/drift-verbatim-paths.js';
import { preFixBaselineUncomparedDriftKeys } from '../../../src/cli/commands/drift/baseline-keys.js';
import { findRevertUnbaselinedAwsKeys } from '../../../src/cli/commands/drift/revert-merge.js';
import { buildRevertNewProperties } from '../../../src/cli/commands/drift/revert-payload.js';
import { reverseMapStreamPolicy, streamPolicyMatchesDeclared } from '../../../src/provisioning/dynamodb-stream-members.js';

const statement = { Effect: 'Deny', Principal: '*', Action: 'dynamodb:GetRecords', Resource: '*' };
const stream = (document: unknown, extra: Record<string, unknown> = {}) => ({
  StreamSpecification: {
    StreamViewType: 'KEYS_ONLY',
    ResourcePolicy: { PolicyDocument: document },
    ...extra,
  },
});

describe('a policy document nested in a block that is not one', () => {
  const declared = stream({ Statement: statement });
  const live = stream(
    { Id: 'added', Statement: [{ ...statement, Condition: { Bool: { x: 'true' } } }] },
    { Tags: [{ Key: 'aws-side', Value: '1' }] }
  );
  const verbatimKeys = verbatimEchoDriftKeys('AWS::DynamoDB::Table');
  const path = 'StreamSpecification.ResourcePolicy.PolicyDocument.Id';
  const drifts = [{ path, stateValue: undefined, awsValue: 'added' }];

  it('is restored whole while its neighbours keep what only AWS holds', () => {
    const sent = buildRevertNewProperties(drifts, declared, live, {
      preserveUntemplated: true,
      verbatimKeys,
    });
    expect(sent).toEqual(
      stream({ Statement: statement }, { Tags: [{ Key: 'aws-side', Value: '1' }] })
    );
  });

  it('is not named among the AWS keys the revert keeps', () => {
    expect(findRevertUnbaselinedAwsKeys(drifts, declared, live, verbatimKeys)).toEqual([
      'StreamSpecification.Tags',
    ]);
  });
});

describe('a DynamoDB policy read back with the Version AWS adds', () => {
  it('matches the declaration that omits it, and nothing with another member', () => {
    const block = { ResourcePolicy: { PolicyDocument: { Statement: [statement] } } };
    const read = (extra: Record<string, unknown>) =>
      JSON.stringify({ Version: '2008-10-17', Statement: [{ ...statement, ...extra }] });
    expect(streamPolicyMatchesDeclared(read({}), block)).toBe(true);
    expect(streamPolicyMatchesDeclared(read({ Condition: {} }), block)).toBe(false);
    expect(streamPolicyMatchesDeclared('not json', block)).toBe(false);
    const text = JSON.stringify({ Statement: [statement] });
    const asText = { ResourcePolicy: { PolicyDocument: text } };
    expect(reverseMapStreamPolicy(read({}), asText)).toEqual({ PolicyDocument: text });
    expect(reverseMapStreamPolicy(read({ Condition: {} }), asText)).toEqual({
      PolicyDocument: read({ Condition: {} }),
    });
  });

  it('is not drift on a snapshot an earlier version recorded without that Version', () => {
    const declared = stream({ Statement: [statement] });
    const heals = (live: unknown, recorded: Record<string, unknown> = declared) =>
      preFixBaselineUncomparedDriftKeys(
        'AWS::DynamoDB::Table',
        recorded,
        declared,
        stream(live)
      ).includes('StreamSpecification.ResourcePolicy');
    expect(heals({ Version: '2008-10-17', Statement: [statement] })).toBe(true);
    expect(heals({ Version: '2008-10-17', Statement: [{ ...statement, Condition: {} }] })).toBe(false);
    const other = stream({ Statement: [{ ...statement, Principal: { AWS: '999999999999' } }] });
    expect(heals({ Version: '2008-10-17', Statement: [statement] }, other)).toBe(false);
  });
});
