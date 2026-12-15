import { describe, expect, it } from 'vite-plus/test';
import { ChangeAllowance } from '../../../src/analyzer/allow-change.js';
import { renderApprovalRequest } from '../../../src/cli/commands/require-approval.js';
import { requireDeploymentApproval } from '../../../src/deployment/deployment-approval.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const queue = 'AWS::SQS::Queue';
const update = (logicalId: string, path: string, requiresReplacement: boolean): ResourceChange => ({
  logicalId, resourceType: queue, changeType: 'UPDATE',
  currentProperties: { [path]: 30 }, desiredProperties: { [path]: 60 },
  propertyChanges: [{ path, oldValue: 30, newValue: 60, requiresReplacement }],
});
const policy = (logicalId: string, changeType: 'CREATE' | 'DELETE', action = 's3:GetObject'): ResourceChange => ({
  logicalId, resourceType: 'AWS::IAM::Policy', changeType,
  [changeType === 'CREATE' ? 'desiredProperties' : 'currentProperties']: {
    Roles: ['Role'], PolicyName: 'Read',
    PolicyDocument: { Statement: [{ Effect: 'Allow', Action: action, Resource: '*' }] },
  },
});

async function prompt(
  level: 'destructive' | 'broadening' | 'any-change', changes: ResourceChange[], ...rules: string[]
) {
  const records: Record<string, ResourceState> = {};
  const template: CloudFormationTemplate = { Resources: {} };
  for (const { logicalId: id, resourceType, currentProperties, desiredProperties } of changes) {
    const path = `S/${id}/Resource`;
    if (currentProperties) records[id] = {
      physicalId: id, resourceType, properties: currentProperties, constructPath: path,
      ...(id === 'Kept' && { deletionPolicy: 'Retain' as const }),
    };
    if (desiredProperties) template.Resources[id] = {
      Type: resourceType, Properties: desiredProperties, Metadata: { 'aws:cdk:path': path },
    };
  }
  let rendered = '';
  await requireDeploymentApproval({
    stackName: 'S', changes, records, template,
    options: {
      requireApproval: level,
      allowChange: rules.length ? new ChangeAllowance(rules) : undefined,
      approveDeployment: async request => {
        rendered = renderApprovalRequest(request);
        return true;
      },
    },
  });
  return rendered;
}

describe('approval context with --allow-change (#8319)', () => {
  for (const level of ['destructive', 'broadening', 'any-change'] as const) {
    it.each(['S/Updated', queue, 'S/Updated#VisibilityTimeout'])(
      `${level} counts every update not listed as allowed by %s`, async selector => {
        const changes = [
          update('Updated', 'VisibilityTimeout', false),
          level === 'broadening' ? policy('Added', 'CREATE') : {
            ...update('Replaced', 'TableName', true), resourceType: 'AWS::DynamoDB::Table',
          },
        ];
        const before = structuredClone(changes);
        const text = await prompt(level, changes, `${level}=${selector}`);
        expect(text).toContain(level === 'destructive' ? '2 to update' : '1 to update');
        expect(text.includes('allowed by --allow-change')).toBe(level === 'any-change');
        expect(changes).toEqual(before);
      }
    );
  }

  it.each([
    ['whole role', ['S/Role'], 0],
    ['all properties', ['S/Role#*'], 1],
    ['separate rules', ['S/Role#ManagedPolicyArns', 'S/Role#Description'], 1],
    ['only the grant', ['S/Role#ManagedPolicyArns'], 1],
  ] as const)('counts a mixed role update unless fully listed: %s', async (_, rules, count) => {
    const before = { ManagedPolicyArns: [], Description: 'before' };
    const after = { ManagedPolicyArns: ['arn:aws:iam::aws:policy/ReadOnlyAccess'], Description: 'after' };
    const role: ResourceChange = {
      logicalId: 'Role', resourceType: 'AWS::IAM::Role', changeType: 'UPDATE',
      currentProperties: before, desiredProperties: after,
      propertyChanges: (['ManagedPolicyArns', 'Description'] as const).map(path => ({
        path, oldValue: before[path], newValue: after[path], requiresReplacement: false,
      })),
    };
    const text = await prompt('broadening', [role, policy('Added', 'CREATE')], ...rules);
    expect(text).toContain(`${count} to update`);
    expect(text).toContain(count ? 'S/Role#ManagedPolicyArns (allowed by' : 'S/Role (allowed by');
    expect(text).not.toContain('S/Role#Description (allowed by');
  });

  it('keeps retained deletions separate from actual deletes in the broadening summary', async () => {
    const text = await prompt('broadening', [
      policy('Added', 'CREATE'),
      ...['Kept', 'Gone'].map(logicalId => ({
        logicalId, resourceType: queue, changeType: 'DELETE' as const, currentProperties: {},
      })),
    ], queue);
    expect(text).toContain('1 to delete, 1 to orphan');
  });

  it.each(['destructive', 'any-change'] as const)('uses both sides of a move for %s hints', async level => {
    const props = { VisibilityTimeout: 30 };
    const text = await prompt(level, [
      { logicalId: 'Old', resourceType: queue, changeType: 'DELETE', currentProperties: props },
      { logicalId: 'New', resourceType: queue, changeType: 'CREATE', desiredProperties: props },
    ], 'S/New');
    expect(text).toContain('Old will be destroyed (moved to S.New');
    expect(text).toContain(level === 'destructive' ? '1 to create' : '0 to create');
  });

  it('explains only a broadening exposed by allowing one side of a permission move', async () => {
    const move = [policy('Old', 'DELETE'), policy('New', 'CREATE')];
    expect(await prompt('broadening', move)).toBe('');
    const text = await prompt('broadening', move, 'S/Old');
    expect(text).toContain('no longer cancel out');
    expect(text).toContain('s3:GetObject');
    expect(text).toContain('1 to create, 0 to update, 0 to delete');
    expect(await prompt('broadening', move, 'S/New')).toBe('');
    const addition = await prompt('broadening', [...move, policy('Other', 'CREATE', 's3:PutObject')], 'S/Old');
    expect(addition).toContain('s3:PutObject');
    expect(addition).not.toContain('no longer cancel out');
  });
});
