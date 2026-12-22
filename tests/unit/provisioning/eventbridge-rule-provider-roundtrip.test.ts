import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutRuleCommand,
  PutTargetsCommand,
  RemoveTargetsCommand,
} from '@aws-sdk/client-eventbridge';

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

const RULE_NAME = 'my-rule';
const RULE_ARN = `arn:aws:events:us-east-1:123456789012:rule/${RULE_NAME}`;

describe('EventBridgeRuleProvider read-update round-trip', () => {
  let provider: EventBridgeRuleProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new EventBridgeRuleProvider();
  });

  it("Class 1 — schedule-only rule does NOT send EventPattern to AWS on round-trip", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      ScheduleExpression: 'rate(5 minutes)',
      State: 'ENABLED',
      Targets: [],
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putRuleCall = mockSend.mock.calls.find((c) => c[0] instanceof PutRuleCommand);
    expect(putRuleCall).toBeDefined();
    const input = (putRuleCall![0] as PutRuleCommand).input;
    expect(input.EventPattern).toBeUndefined();
    expect(input.ScheduleExpression).toBe('rate(5 minutes)');
  });

  it("Class 1 — pattern-only rule does NOT send ScheduleExpression to AWS on round-trip", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      EventPattern: { source: ['aws.ec2'], 'detail-type': ['EC2 Instance State-change Notification'] },
      State: 'ENABLED',
      Targets: [],
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putRuleCall = mockSend.mock.calls.find((c) => c[0] instanceof PutRuleCommand);
    expect(putRuleCall).toBeDefined();
    const input = (putRuleCall![0] as PutRuleCommand).input;
    expect(input.ScheduleExpression).toBeUndefined();
    expect(typeof input.EventPattern).toBe('string');
    expect(JSON.parse(input.EventPattern as string)).toEqual({
      source: ['aws.ec2'],
      'detail-type': ['EC2 Instance State-change Notification'],
    });
  });

  it("Class 2 — observed EventPattern that is a valid object round-trips identity (no '{}' rejection shape)", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      EventPattern: { source: ['custom.app'] },
      State: 'ENABLED',
      Targets: [],
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putRuleCall = mockSend.mock.calls.find((c) => c[0] instanceof PutRuleCommand);
    expect(putRuleCall).toBeDefined();
    const input = (putRuleCall![0] as PutRuleCommand).input;
    expect(input.EventPattern).not.toBe('{}');
    expect(input.EventPattern).not.toBe('');
    expect(input.EventPattern).toBe('{"source":["custom.app"]}');
  });

  it("truthy-gate — empty Description ('') reaches PutRuleCommand input on round-trip", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      ScheduleExpression: 'rate(5 minutes)',
      State: 'ENABLED',
      Targets: [],
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putRuleCall = mockSend.mock.calls.find((c) => c[0] instanceof PutRuleCommand);
    expect(putRuleCall).toBeDefined();
    const input = (putRuleCall![0] as PutRuleCommand).input;
    expect(input.Description).toBe('');
  });

  it("round-trip on no-target snapshot does not fire a PutTargetsCommand", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      ScheduleExpression: 'rate(5 minutes)',
      State: 'ENABLED',
      Targets: [],
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putTargetsCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof PutTargetsCommand
    );
    expect(putTargetsCalls).toHaveLength(0);
    const removeTargetsCalls = mockSend.mock.calls.filter(
      (c) => c[0] instanceof RemoveTargetsCommand
    );
    expect(removeTargetsCalls).toHaveLength(0);
  });

  it("round-trip on populated-target snapshot ships Targets verbatim (no shape mutation)", async () => {
    mockSend.mockResolvedValue({ RuleArn: RULE_ARN });

    const targets = [
      {
        Id: 'Target1',
        Arn: 'arn:aws:lambda:us-east-1:123456789012:function:my-fn',
        Input: '{"foo":"bar"}',
      },
    ];
    const observed: Record<string, unknown> = {
      Name: RULE_NAME,
      Description: '',
      ScheduleExpression: 'rate(5 minutes)',
      State: 'ENABLED',
      Targets: targets,
      Tags: [],
    };

    await provider.update('L', RULE_ARN, 'AWS::Events::Rule', observed, observed);

    const putTargetsCall = mockSend.mock.calls.find(
      (c) => c[0] instanceof PutTargetsCommand
    );
    expect(putTargetsCall).toBeDefined();
    const input = (putTargetsCall![0] as PutTargetsCommand).input;
    expect(input.Targets).toEqual(targets);
  });
});
