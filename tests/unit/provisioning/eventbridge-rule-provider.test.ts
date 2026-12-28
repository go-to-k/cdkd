import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { ResourceNotFoundException } from '@aws-sdk/client-eventbridge';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    eventBridge: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { EventBridgeRuleProvider } from '../../../src/provisioning/providers/eventbridge-rule-provider.js';
import { PutRuleCommand } from '@aws-sdk/client-eventbridge';

describe('EventBridgeRuleProvider', () => {
  let provider: EventBridgeRuleProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EventBridgeRuleProvider();
  });

  describe('create', () => {
    it('should create a rule without targets', async () => {
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      const result = await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        ScheduleExpression: 'rate(5 minutes)',
        State: 'ENABLED',
      });

      expect(result.physicalId).toBe('arn:aws:events:us-east-1:123456789012:rule/my-rule');
      expect(result.attributes).toEqual({
        Arn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      expect(mockSend).toHaveBeenCalledTimes(1);

      const putRuleCall = mockSend.mock.calls[0][0];
      expect(putRuleCall.constructor.name).toBe('PutRuleCommand');
    });

    it('should create a rule with targets', async () => {
      // DescribeRule before the create (go-to-k/cdkd#4403): the name is free.
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      // PutTargets
      mockSend.mockResolvedValueOnce({});

      const result = await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        ScheduleExpression: 'rate(5 minutes)',
        Targets: [
          { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func' },
        ],
      });

      expect(result.physicalId).toBe('arn:aws:events:us-east-1:123456789012:rule/my-rule');
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[0][0].constructor.name).toBe('DescribeRuleCommand');

      const putTargetsCall = mockSend.mock.calls[2][0];
      expect(putTargetsCall.constructor.name).toBe('PutTargetsCommand');
      // Non-ECS targets pass through the #1381 conversion unchanged.
      expect(putTargetsCall.input.Targets).toEqual([
        { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:my-func' },
      ]);
    });

    it('converts CFn-shaped EcsParameters to the SDK shape on PutTargets (#1381)', async () => {
      // DescribeRule before the create (go-to-k/cdkd#4403): the name is free.
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      // PutTargets
      mockSend.mockResolvedValueOnce({});

      await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        ScheduleExpression: 'rate(5 minutes)',
        Targets: [
          {
            Id: 'Target0',
            Arn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
            RoleArn: 'arn:aws:iam::123456789012:role/events-role',
            EcsParameters: {
              TaskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/td:1',
              LaunchType: 'FARGATE',
              TaskCount: 1,
              NetworkConfiguration: {
                AwsVpcConfiguration: {
                  Subnets: ['subnet-1', 'subnet-2'],
                  SecurityGroups: ['sg-1'],
                  AssignPublicIp: 'ENABLED',
                },
              },
              TagList: [{ Key: 'k', Value: 'v' }],
              PlacementStrategies: [{ Type: 'spread', Field: 'attribute:ecs.availability-zone' }],
              PlacementConstraints: [{ Type: 'memberOf', Expression: 'attribute:x == y' }],
              CapacityProviderStrategy: [{ CapacityProvider: 'FARGATE_SPOT', Weight: 2, Base: 1 }],
            },
          },
        ],
      });

      const putTargetsCall = mockSend.mock.calls[2][0];
      const ecs = putTargetsCall.input.Targets[0].EcsParameters;
      expect(ecs.NetworkConfiguration).toEqual({
        awsvpcConfiguration: {
          Subnets: ['subnet-1', 'subnet-2'],
          SecurityGroups: ['sg-1'],
          AssignPublicIp: 'ENABLED',
        },
      });
      expect(ecs.Tags).toEqual([{ Key: 'k', Value: 'v' }]);
      expect(ecs.TagList).toBeUndefined();
      expect(ecs.PlacementStrategy).toEqual([
        { type: 'spread', field: 'attribute:ecs.availability-zone' },
      ]);
      expect(ecs.PlacementStrategies).toBeUndefined();
      expect(ecs.PlacementConstraints).toEqual([
        { type: 'memberOf', expression: 'attribute:x == y' },
      ]);
      expect(ecs.CapacityProviderStrategy).toEqual([
        { capacityProvider: 'FARGATE_SPOT', weight: 2, base: 1 },
      ]);
      // Same-spelling members pass through untouched.
      expect(ecs.TaskDefinitionArn).toBe(
        'arn:aws:ecs:us-east-1:123456789012:task-definition/td:1'
      );
      expect(ecs.LaunchType).toBe('FARGATE');
    });

    it('should use logicalId as rule name when Name is not provided', async () => {
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/MyRule',
      });

      await provider.create('MyRule', 'AWS::Events::Rule', {
        ScheduleExpression: 'rate(1 hour)',
      });

      const putRuleCall = mockSend.mock.calls[0][0];
      expect(putRuleCall.input.Name).toBe('MyRule');
    });

    it('should stringify EventPattern if it is an object', async () => {
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      const eventPattern = { source: ['aws.s3'], 'detail-type': ['Object Created'] };

      await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        EventPattern: eventPattern,
      });

      const putRuleCall = mockSend.mock.calls[0][0];
      expect(putRuleCall.input.EventPattern).toBe(JSON.stringify(eventPattern));
    });

    it('should pass EventPattern as-is if it is already a string', async () => {
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      const eventPattern = '{"source":["aws.s3"]}';

      await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        EventPattern: eventPattern,
      });

      const putRuleCall = mockSend.mock.calls[0][0];
      expect(putRuleCall.input.EventPattern).toBe(eventPattern);
    });

    it('should pass all supported properties to PutRuleCommand', async () => {
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      await provider.create('MyRule', 'AWS::Events::Rule', {
        Name: 'my-rule',
        Description: 'My test rule',
        EventBusName: 'custom-bus',
        State: 'DISABLED',
        ScheduleExpression: 'rate(1 hour)',
        RoleArn: 'arn:aws:iam::123456789012:role/my-role',
      });

      const putRuleCall = mockSend.mock.calls[0][0];
      expect(putRuleCall.input.Name).toBe('my-rule');
      expect(putRuleCall.input.Description).toBe('My test rule');
      expect(putRuleCall.input.EventBusName).toBe('custom-bus');
      expect(putRuleCall.input.State).toBe('DISABLED');
      expect(putRuleCall.input.ScheduleExpression).toBe('rate(1 hour)');
      expect(putRuleCall.input.RoleArn).toBe('arn:aws:iam::123456789012:role/my-role');
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.create('MyRule', 'AWS::Events::Rule', {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
        })
      ).rejects.toThrow('Failed to create EventBridge rule MyRule');
    });
  });

  describe('update', () => {
    it('should update rule properties', async () => {
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      const result = await provider.update(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule',
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(10 minutes)',
          State: 'ENABLED',
        },
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
          State: 'ENABLED',
        }
      );

      expect(result.physicalId).toBe('arn:aws:events:us-east-1:123456789012:rule/my-rule');
      expect(result.wasReplaced).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('converts CFn-shaped EcsParameters on the update-path PutTargets (#1381)', async () => {
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      // PutTargets
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule',
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
          Targets: [
            {
              Id: 'Target0',
              Arn: 'arn:aws:ecs:us-east-1:123456789012:cluster/my-cluster',
              EcsParameters: {
                TaskDefinitionArn: 'arn:aws:ecs:us-east-1:123456789012:task-definition/td:1',
                NetworkConfiguration: {
                  AwsVpcConfiguration: { Subnets: ['subnet-1'] },
                },
              },
            },
          ],
        },
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
        }
      );

      const putTargetsCall = mockSend.mock.calls[1][0];
      expect(putTargetsCall.constructor.name).toBe('PutTargetsCommand');
      expect(putTargetsCall.input.Targets[0].EcsParameters.NetworkConfiguration).toEqual({
        awsvpcConfiguration: { Subnets: ['subnet-1'] },
      });
    });

    it('should remove old targets and add new targets', async () => {
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      // RemoveTargets (old target not in new list)
      mockSend.mockResolvedValueOnce({});
      // PutTargets (new targets)
      mockSend.mockResolvedValueOnce({});

      const result = await provider.update(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule',
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
          Targets: [
            { Id: 'Target2', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:new-func' },
          ],
        },
        {
          Name: 'my-rule',
          ScheduleExpression: 'rate(5 minutes)',
          Targets: [
            { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:old-func' },
          ],
        }
      );

      expect(result.wasReplaced).toBe(false);
      expect(mockSend).toHaveBeenCalledTimes(3);

      const removeTargetsCall = mockSend.mock.calls[1][0];
      expect(removeTargetsCall.constructor.name).toBe('RemoveTargetsCommand');
      expect(removeTargetsCall.input.Ids).toEqual(['Target1']);

      const putTargetsCall = mockSend.mock.calls[2][0];
      expect(putTargetsCall.constructor.name).toBe('PutTargetsCommand');
    });

    it('should not call RemoveTargets if no old targets need removal', async () => {
      // PutRule
      mockSend.mockResolvedValueOnce({
        RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });
      // PutTargets
      mockSend.mockResolvedValueOnce({});

      await provider.update(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule',
        {
          Name: 'my-rule',
          Targets: [
            { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:func' },
          ],
        },
        {
          Name: 'my-rule',
          Targets: [
            { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:func-old' },
          ],
        }
      );

      // PutRule + PutTargets only (no RemoveTargets since Target1 is still present)
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.update(
          'MyRule',
          'arn:aws:events:us-east-1:123456789012:rule/my-rule',
          'AWS::Events::Rule',
          { Name: 'my-rule' },
          { Name: 'my-rule' }
        )
      ).rejects.toThrow('Failed to update EventBridge rule MyRule');
    });
  });

  describe('delete', () => {
    it('should remove targets and delete rule', async () => {
      // ListTargetsByRule
      mockSend.mockResolvedValueOnce({
        Targets: [
          { Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:func' },
        ],
      });
      // RemoveTargets
      mockSend.mockResolvedValueOnce({});
      // DeleteRule
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule'
      );

      expect(mockSend).toHaveBeenCalledTimes(3);

      const listTargetsCall = mockSend.mock.calls[0][0];
      expect(listTargetsCall.constructor.name).toBe('ListTargetsByRuleCommand');

      const removeTargetsCall = mockSend.mock.calls[1][0];
      expect(removeTargetsCall.constructor.name).toBe('RemoveTargetsCommand');
      expect(removeTargetsCall.input.Ids).toEqual(['Target1']);

      const deleteRuleCall = mockSend.mock.calls[2][0];
      expect(deleteRuleCall.constructor.name).toBe('DeleteRuleCommand');
      expect(deleteRuleCall.input.Name).toBe('my-rule');
    });

    // Issue #955: a custom-bus rule MUST be addressed with EventBusName —
    // the Name-only form targets the DEFAULT bus, so a standalone diff-driven
    // delete of a custom-bus rule (bus kept) reported ResourceNotFound,
    // silently no-oped, and orphaned the rule on AWS.
    it('passes EventBusName to all three calls when deleting a custom-bus rule', async () => {
      mockSend.mockResolvedValueOnce({
        Targets: [{ Id: 'Target1', Arn: 'arn:aws:lambda:us-east-1:123456789012:function:func' }],
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
        'AWS::Events::Rule'
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      const [listCall, removeCall, deleteCall] = mockSend.mock.calls.map((c) => c[0]);
      expect(listCall.input).toMatchObject({ Rule: 'my-rule', EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus' });
      expect(removeCall.input).toMatchObject({
        Rule: 'my-rule',
        Ids: ['Target1'],
        EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus',
      });
      expect(deleteCall.input).toMatchObject({ Name: 'my-rule', EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus' });
    });

    it('names the default bus by its ARN when deleting a default-bus rule', async () => {
      mockSend.mockResolvedValueOnce({ Targets: [] });
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule'
      );

      const listCall = mockSend.mock.calls[0][0];
      const deleteCall = mockSend.mock.calls[1][0];
      const EventBusName = 'arn:aws:events:us-east-1:123456789012:event-bus/default';
      expect(listCall.input.EventBusName).toBe(EventBusName);
      expect(deleteCall.input.EventBusName).toBe(EventBusName);
    });

    it.each([
      ['rule/orders/my-rule', 'orders'],
      ['rule/my-rule', 'default'],
    ])('addresses another account\'s bus in every call for %s', async (resource, bus) => {
      const arn = `arn:aws:events:us-east-1:999999999999:${resource}`;
      const EventBusName = `arn:aws:events:us-east-1:999999999999:event-bus/${bus}`;
      mockSend.mockResolvedValueOnce({ Targets: [{ Id: 'T' }] });
      mockSend.mockResolvedValue({ Arn: arn, Name: 'my-rule' });

      await provider.delete('MyRule', arn, 'AWS::Events::Rule');
      await provider.getAttribute(arn, 'AWS::Events::Rule', 'Arn');
      await provider.readCurrentState(arn, 'MyRule', 'AWS::Events::Rule');

      const calls = mockSend.mock.calls
        .map((c) => [c[0].constructor.name, c[0].input.EventBusName])
        .filter(([name]) => name !== 'ListTagsForResourceCommand');
      expect(calls).toEqual(
        [
          'ListTargetsByRuleCommand',
          'RemoveTargetsCommand',
          'DeleteRuleCommand',
          'DescribeRuleCommand',
          'DescribeRuleCommand',
          'ListTargetsByRuleCommand',
        ].map((name) => [name, EventBusName])
      );
    });

    // Partner-bus NAMES contain slashes (aws.partner/foo.com/...), while rule
    // names cannot — the bus is everything between the first and last slash.
    // The old parts.length === 3 check returned 'default' for these ARNs.
    it('extracts the full partner-bus name (slashes included) when deleting', async () => {
      mockSend.mockResolvedValueOnce({ Targets: [] });
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/aws.partner/foo.com/123/my-rule',
        'AWS::Events::Rule'
      );

      const listCall = mockSend.mock.calls[0][0];
      const deleteCall = mockSend.mock.calls[1][0];
      expect(listCall.input).toMatchObject({
        Rule: 'my-rule',
        EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/aws.partner/foo.com/123',
      });
      expect(deleteCall.input).toMatchObject({
        Name: 'my-rule',
        EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/aws.partner/foo.com/123',
      });
    });

    it('should delete rule with no targets', async () => {
      // ListTargetsByRule - empty
      mockSend.mockResolvedValueOnce({ Targets: [] });
      // DeleteRule
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule'
      );

      // ListTargets + DeleteRule (no RemoveTargets)
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should skip deletion when rule does not exist (ResourceNotFoundException on ListTargets)', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule'
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('should handle ResourceNotFoundException during DeleteRule gracefully', async () => {
      // ListTargetsByRule - empty
      mockSend.mockResolvedValueOnce({ Targets: [] });
      // DeleteRule - rule already gone
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ $metadata: {}, message: 'not found' })
      );

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule'
      );

      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('should extract rule name from ARN correctly', async () => {
      // ListTargetsByRule
      mockSend.mockResolvedValueOnce({ Targets: [] });
      // DeleteRule
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyRule',
        'arn:aws:events:us-east-1:123456789012:rule/custom-bus/my-rule',
        'AWS::Events::Rule'
      );

      const listTargetsCall = mockSend.mock.calls[0][0];
      expect(listTargetsCall.input.Rule).toBe('my-rule');

      const deleteRuleCall = mockSend.mock.calls[1][0];
      expect(deleteRuleCall.input.Name).toBe('my-rule');
    });

    it('should handle non-ARN physicalId (already a rule name)', async () => {
      // ListTargetsByRule
      mockSend.mockResolvedValueOnce({ Targets: [] });
      // DeleteRule
      mockSend.mockResolvedValueOnce({});

      await provider.delete('MyRule', 'my-rule', 'AWS::Events::Rule');

      const listTargetsCall = mockSend.mock.calls[0][0];
      expect(listTargetsCall.input.Rule).toBe('my-rule');
    });

    it('should throw ProvisioningError on unexpected failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.delete(
          'MyRule',
          'arn:aws:events:us-east-1:123456789012:rule/my-rule',
          'AWS::Events::Rule'
        )
      ).rejects.toThrow('Failed to delete EventBridge rule MyRule');
    });
  });

  describe('getAttribute', () => {
    it('should return Arn from DescribeRule', async () => {
      mockSend.mockResolvedValueOnce({
        Arn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule',
      });

      const arn = await provider.getAttribute(
        'arn:aws:events:us-east-1:123456789012:rule/my-rule',
        'AWS::Events::Rule',
        'Arn'
      );

      expect(arn).toBe('arn:aws:events:us-east-1:123456789012:rule/my-rule');

      const describeCall = mockSend.mock.calls[0][0];
      expect(describeCall.constructor.name).toBe('DescribeRuleCommand');
    });

    it('passes EventBusName to DescribeRule for a custom-bus rule (issue #955)', async () => {
      mockSend.mockResolvedValueOnce({
        Arn: 'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
      });

      await provider.getAttribute(
        'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
        'AWS::Events::Rule',
        'Arn'
      );

      const describeCall = mockSend.mock.calls[0][0];
      expect(describeCall.input).toMatchObject({ Name: 'my-rule', EventBusName: 'arn:aws:events:us-east-1:123456789012:event-bus/my-bus' });
    });

    it('should throw for unsupported attribute', async () => {
      await expect(
        provider.getAttribute(
          'arn:aws:events:us-east-1:123456789012:rule/my-rule',
          'AWS::Events::Rule',
          'UnsupportedAttr'
        )
      ).rejects.toThrow('Unsupported attribute: UnsupportedAttr');
    });
  });

  describe('import', () => {
    function makeInput(overrides: Record<string, unknown> = {}) {
      return {
        logicalId: 'MyRule',
        resourceType: 'AWS::Events::Rule',
        stackName: 'MyStack',
        region: 'us-east-1',
        properties: {},
        ...overrides,
      };
    }

    it('explicit override (custom-bus ARN): bus name is derived from the ARN, not the template property', async () => {
      mockSend.mockResolvedValueOnce({
        Arn: 'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
      });

      const result = await provider.import({
        logicalId: 'MyRule',
        resourceType: 'AWS::Events::Rule',
        stackName: 'MyStack',
        region: 'us-east-1',
        // At import time the template property can still be an unresolved
        // intrinsic object — it must NOT be forwarded to DescribeRule.
        properties: { EventBusName: { Ref: 'Bus' } as unknown as string },
        knownPhysicalId: 'arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule',
      });

      const describeCall = mockSend.mock.calls[0][0];
      expect(describeCall.input).toMatchObject({ Name: 'my-rule', EventBusName: 'my-bus' });
      expect(result?.physicalId).toBe('arn:aws:events:us-east-1:123456789012:rule/my-bus/my-rule');
    });

    describe('a rule on the bus of another account', () => {
      const FOREIGN = 'arn:aws:events:us-east-1:999999999999';
      const LOCAL = 'arn:aws:events:us-east-1:123456789012';

      it.each([
        [`${FOREIGN}:rule/orders/r`, 'orders', 'orders', 'rule/orders/r'],
        [`${FOREIGN}:event-bus/orders|r`, 'orders', 'orders', 'rule/orders/r'],
        [`${FOREIGN}:rule/orders/r`, { Ref: 'Bus' }, 'orders', 'rule/orders/r'],
        [`${FOREIGN}:rule/r`, undefined, undefined, 'rule/r'],
        [`${FOREIGN}:event-bus/default|r`, undefined, undefined, 'rule/r'],
      ])(
        'is not imported for %s when the template gives no bus ARN',
        async (knownPhysicalId, EventBusName, sent, local) => {
          mockSend.mockResolvedValueOnce({ Arn: `${LOCAL}:${local}`, Name: 'r' });

          const result = await provider.import(
            makeInput({ knownPhysicalId, properties: { EventBusName } })
          );

          expect(mockSend.mock.calls[0][0].input).toEqual({
            Name: 'r',
            ...(sent && { EventBusName: sent }),
          });
          expect(result).toBeNull();
        }
      );

      it.each([
        [`${FOREIGN}:rule/orders/r`, 'orders', 'rule/orders/r'],
        [`${FOREIGN}:event-bus/orders|r`, 'orders', 'rule/orders/r'],
        [`${FOREIGN}:rule/r`, 'default', 'rule/r'],
        [`${FOREIGN}:event-bus/default|r`, 'default', 'rule/r'],
        [`${FOREIGN}:rule/aws.partner/x.com/1/r`, 'aws.partner/x.com/1', 'rule/aws.partner/x.com/1/r'],
        ['orders|r', 'orders', 'rule/orders/r'],
        ['aws.partner/x.com/1|r', 'aws.partner/x.com/1', 'rule/aws.partner/x.com/1/r'],
      ])(
        'is imported for %s when the template gives that bus as an ARN',
        async (knownPhysicalId, bus, rule) => {
          const EventBusName = `${FOREIGN}:event-bus/${bus}`;
          mockSend.mockResolvedValueOnce({ Arn: `${FOREIGN}:${rule}`, Name: 'r' });

          const result = await provider.import(
            makeInput({ knownPhysicalId, properties: { EventBusName } })
          );

          expect(mockSend.mock.calls[0][0].input).toEqual({ Name: 'r', EventBusName });
          expect(result?.physicalId).toBe(`${FOREIGN}:${rule}`);
        }
      );
    });

    it('explicit override (ARN): DescribeRule returns the rule ARN', async () => {
      const arn = 'arn:aws:events:us-east-1:123456789012:rule/adopted';
      mockSend.mockResolvedValueOnce({ Arn: arn, Name: 'adopted' });

      const result = await provider.import(makeInput({ knownPhysicalId: arn }));

      expect(result).toEqual({ physicalId: arn, attributes: {} });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('DescribeRuleCommand');
      expect(call.input).toEqual({ Name: 'adopted' });
    });

    it('template Name lookup: DescribeRule verifies and returns the rule ARN', async () => {
      const arn = 'arn:aws:events:us-east-1:123456789012:rule/named-rule';
      mockSend.mockResolvedValueOnce({ Arn: arn, Name: 'named-rule' });

      const result = await provider.import(makeInput({ properties: { Name: 'named-rule' } }));

      expect(result).toEqual({ physicalId: arn, attributes: {} });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('DescribeRuleCommand');
      expect(call.input).toEqual({ Name: 'named-rule' });
    });

    // The `aws:cdk:path` tag walk was removed (issue #1134): AWS rejects
    // `aws:`-prefixed tag writes, so the tag never exists on a real rule.
    // With no explicit id and no template Name, import returns null without
    // issuing any AWS call.
    it('returns null without any AWS call when no explicit id and no template Name are given', async () => {
      const result = await provider.import(makeInput());

      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});

describe('EventBridgeRuleProvider update region guard (issue #2613)', () => {
  let provider: EventBridgeRuleProvider;
  const desired = { Name: 'my-rule', ScheduleExpression: 'rate(10 minutes)', State: 'ENABLED' };
  const previous = { Name: 'my-rule', ScheduleExpression: 'rate(5 minutes)', State: 'ENABLED' };

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EventBridgeRuleProvider();
  });

  it('refuses an update from a wrong-region client before any call', async () => {
    await expect(
      provider.update('MyRule', 'arn:aws:events:us-east-1:123456789012:rule/my-rule', 'AWS::Events::Rule', desired, previous, {
        expectedRegion: 'us-west-2',
      })
    ).rejects.toThrow(/Refusing to update MyRule .*does not match stack state region us-west-2/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('updates when the client region matches the recorded one', async () => {
    mockSend.mockResolvedValue({ RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule' });
    await provider.update('MyRule', 'arn:aws:events:us-east-1:123456789012:rule/my-rule', 'AWS::Events::Rule', desired, previous, {
      expectedRegion: 'us-east-1',
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(PutRuleCommand);
  });

  it('without a recorded region proceeds and never resolves the client region', async () => {
    const region = vi.fn(() => Promise.resolve('us-west-2'));
    ((provider as unknown as { eventBridgeClient: { config: { region: unknown } } }).eventBridgeClient).config.region = region;
    mockSend.mockResolvedValue({ RuleArn: 'arn:aws:events:us-east-1:123456789012:rule/my-rule' });
    await provider.update('MyRule', 'arn:aws:events:us-east-1:123456789012:rule/my-rule', 'AWS::Events::Rule', desired, previous);
    expect(region).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0]![0]).toBeInstanceOf(PutRuleCommand);
  });
});
