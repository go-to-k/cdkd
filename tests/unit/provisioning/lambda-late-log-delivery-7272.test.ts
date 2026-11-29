/**
 * go-to-k/cdkd#7272: a Lambda function's late log delivery re-creates its log
 * group when the group is deleted seconds after an invoke. cdkd's invoke (a
 * custom resource request) opens a window for `/aws/lambda/<name>`; a deleted
 * function writing to `LoggingConfig.LogGroup` carries it there; the log
 * group's delete inside a window watches for the group to come back and
 * deletes it again, and every other log-group delete returns at once.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DeleteLogGroupCommand,
  DescribeLogGroupsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { DeleteFunctionCommand, ResourceNotFoundException as LambdaNotFound } from '@aws-sdk/client-lambda';

const { lambdaSend, ec2Send, logsSend, stsSend, accountInfo } = vi.hoisted(() => ({
  lambdaSend: vi.fn(),
  ec2Send: vi.fn(),
  logsSend: vi.fn(),
  stsSend: vi.fn(),
  accountInfo: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: lambdaSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: ec2Send },
    cloudWatchLogs: { send: logsSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: stsSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAccountInfo: accountInfo,
}));

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { ...log, child: () => child };
  return { getLogger: () => ({ ...log, child: () => child }) };
});

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import type { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { invokeLambda } from '../../../src/provisioning/providers/custom-resource/dispatch.js';
import {
  LATE_LOG_DELIVERY_WINDOW_MS,
  lambdaLogGroupName,
  lateLogDeliveryWindowEnd,
  noteLambdaInvoked,
  parseLambdaFunctionArn,
  resetLateLogDeliveries,
} from '../../../src/provisioning/lambda-late-log-delivery.js';

const ACCOUNT = '111111111111';
const ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:echo`;
const GROUP = '/aws/lambda/echo';
type Group = { logGroupName: string; retentionInDays?: number; kmsKeyId?: string };
const listed = (groups: Group[]) => ({ logGroups: groups });
const calls = (cls: new (...a: never[]) => unknown) =>
  logsSend.mock.calls.filter(([c]) => c instanceof cls);

/** A log-group provider whose watch polls without real waits, on a clock the sleeps advance. */
function logGroupProvider(clock: { now: number }) {
  const provider = new LogsLogGroupProvider();
  provider.lateLogPollMs = 2000;
  provider.sleep = vi.fn(async (ms: number) => {
    clock.now += ms;
  });
  return provider;
}

describe('go-to-k/cdkd#7272 late Lambda log delivery', () => {
  let clock: { now: number };

  beforeEach(() => {
    resetLateLogDeliveries();
    clock = { now: 1_000_000 };
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    accountInfo.mockResolvedValue({ accountId: ACCOUNT, region: 'us-east-1', partition: 'aws' });
  });

  it('reads a function ARN, qualified or not, and nothing else', () => {
    expect(parseLambdaFunctionArn(ARN)).toEqual({ region: 'us-east-1', account: ACCOUNT, name: 'echo' });
    expect(parseLambdaFunctionArn(`${ARN}:live`)?.name).toBe('echo');
    expect(parseLambdaFunctionArn('echo')).toBeUndefined();
    expect(parseLambdaFunctionArn(`arn:aws:sns:us-east-1:${ACCOUNT}:topic`)).toBeUndefined();
  });

  it('names the group a function writes to: LoggingConfig.LogGroup, else /aws/lambda/<name>', () => {
    expect(lambdaLogGroupName('echo', {})).toBe(GROUP);
    expect(lambdaLogGroupName('echo', undefined)).toBe(GROUP);
    expect(lambdaLogGroupName('echo', { LoggingConfig: { LogGroup: 'custom' } })).toBe('custom');
    expect(lambdaLogGroupName('echo', { LoggingConfig: { LogGroup: '' } })).toBe(GROUP);
    expect(lambdaLogGroupName('echo', { LoggingConfig: 'junk' })).toBe(GROUP);
  });

  it("an invoke opens the window for the function's default group, in its account and region only", () => {
    noteLambdaInvoked(ARN);
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', GROUP)).toBe(
      clock.now + LATE_LOG_DELIVERY_WINDOW_MS
    );
    expect(lateLogDeliveryWindowEnd('222222222222', 'us-east-1', GROUP)).toBeUndefined();
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-west-2', GROUP)).toBeUndefined();
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', '/aws/lambda/other')).toBeUndefined();
  });

  it("a custom resource's invoke opens the window, also when the invoke throws", async () => {
    const send = vi.fn().mockResolvedValueOnce({ StatusCode: 200 });
    const provider = { lambdaClient: { send } } as unknown as CustomResourceProvider;
    await invokeLambda.call(provider, ARN, { RequestType: 'Delete' });
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', GROUP)).toBeDefined();

    resetLateLogDeliveries();
    send.mockRejectedValueOnce(new Error('timeout after the handler ran'));
    await expect(invokeLambda.call(provider, ARN, { RequestType: 'Delete' })).rejects.toThrow();
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', GROUP)).toBeDefined();
  });

  it('an invoked function deleted moments later carries the window to its LoggingConfig group', async () => {
    noteLambdaInvoked(ARN);
    clock.now += 3000;
    lambdaSend.mockResolvedValue({});
    await new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: 'custom-group' },
    });
    expect(lambdaSend.mock.calls[0]![0]).toBeInstanceOf(DeleteFunctionCommand);
    // The invoke's end, not a new one from the delete.
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', 'custom-group')).toBe(
      1_000_000 + LATE_LOG_DELIVERY_WINDOW_MS
    );
  });

  it("a cr.Provider framework carries its invoke's window to the user handler it calls", async () => {
    const framework = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:framework-onEvent`;
    const user = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:user-onEvent`;
    noteLambdaInvoked(framework);
    clock.now += 2000;
    lambdaSend.mockResolvedValue({});
    // The framework goes first (its environment references the user handler).
    await new LambdaFunctionProvider().delete('Framework', 'framework-onEvent', 'AWS::Lambda::Function', {
      Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: user, OTHER: 'not-an-arn', N: 3 } },
    });
    const end = 1_000_000 + LATE_LOG_DELIVERY_WINDOW_MS;
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', '/aws/lambda/user-onEvent')).toBe(end);
    // Then the user handler, writing to its declared group, carries it on.
    await new LambdaFunctionProvider().delete('User', 'user-onEvent', 'AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: 'user-group' },
    });
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', 'user-group')).toBe(end);
  });

  it('a retried delete finding the function gone carries the window too', async () => {
    noteLambdaInvoked(ARN);
    lambdaSend.mockRejectedValue(new LambdaNotFound({ message: 'gone', $metadata: {} }));
    await new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: 'custom-group' },
    });
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', 'custom-group')).toBeDefined();
  });

  it('a function nothing invoked opens no window and resolves no account', async () => {
    lambdaSend.mockResolvedValue({});
    await new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: 'custom-group' },
    });
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', 'custom-group')).toBeUndefined();
    expect(accountInfo).not.toHaveBeenCalled();
  });

  it('a function whose delete failed carries no window', async () => {
    noteLambdaInvoked(ARN);
    lambdaSend.mockRejectedValue(Object.assign(new Error('boom'), { name: 'ServiceException' }));
    await expect(
      new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {
        LoggingConfig: { LogGroup: 'custom-group' },
      })
    ).rejects.toThrow();
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', 'custom-group')).toBeUndefined();
  });

  it('inside the window, a group Lambda re-created is deleted again, each time it comes back', async () => {
    noteLambdaInvoked(ARN);
    let polls = 0;
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeLogGroupsCommand) {
        polls++;
        return listed(polls === 2 || polls === 4 ? [{ logGroupName: GROUP }] : []);
      }
      return {};
    });
    await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    const deletes = calls(DeleteLogGroupCommand);
    expect(deletes).toHaveLength(3);
    expect(deletes.every(([c]) => (c as DeleteLogGroupCommand).input.logGroupName === GROUP)).toBe(true);
    // It watched until the window's end, no longer.
    expect(clock.now).toBe(1_000_000 + LATE_LOG_DELIVERY_WINDOW_MS);
    expect(polls).toBe(Math.ceil(LATE_LOG_DELIVERY_WINDOW_MS / 2000));
  });

  it('a group back with a retention or a KMS key is not Lambda\'s: left in place, warned', async () => {
    for (const shape of [{ retentionInDays: 7 }, { kmsKeyId: 'arn:aws:kms:us-east-1:1:key/k' }]) {
      resetLateLogDeliveries();
      logsSend.mockReset();
      log.warn.mockReset();
      noteLambdaInvoked(ARN);
      logsSend.mockImplementation(async (command: unknown) =>
        command instanceof DescribeLogGroupsCommand ? listed([{ logGroupName: GROUP, ...shape }]) : {}
      );
      await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
      expect(calls(DeleteLogGroupCommand)).toHaveLength(1);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('left in place'));
    }
  });

  it('a prefix sibling coming back is not this group', async () => {
    noteLambdaInvoked(ARN);
    logsSend.mockImplementation(async (command: unknown) =>
      command instanceof DescribeLogGroupsCommand ? listed([{ logGroupName: `${GROUP}-other` }]) : {}
    );
    await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(calls(DeleteLogGroupCommand)).toHaveLength(1);
  });

  it('a group already gone at the delete is still watched, and a gone-again re-delete is fine', async () => {
    noteLambdaInvoked(ARN);
    let deletes = 0;
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DeleteLogGroupCommand) {
        deletes++;
        throw new ResourceNotFoundException({ message: 'gone', $metadata: {} });
      }
      return listed(deletes === 1 ? [{ logGroupName: GROUP }] : []);
    });
    await expect(
      logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {})
    ).resolves.toBeUndefined();
    expect(deletes).toBe(2);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('outside any window the delete returns at once: one call, no wait, no account lookup', async () => {
    logsSend.mockResolvedValue({});
    const provider = logGroupProvider(clock);
    await provider.delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(logsSend.mock.calls.map(([c]) => c.constructor.name)).toEqual(['DeleteLogGroupCommand']);
    expect(provider.sleep).not.toHaveBeenCalled();
    expect(accountInfo).not.toHaveBeenCalled();
  });

  it("another account's window is no window", async () => {
    noteLambdaInvoked(`arn:aws:lambda:us-east-1:222222222222:function:echo`);
    logsSend.mockResolvedValue({});
    const provider = logGroupProvider(clock);
    await provider.delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(calls(DescribeLogGroupsCommand)).toHaveLength(0);
    expect(provider.sleep).not.toHaveBeenCalled();
  });

  it('an expired window is no window', async () => {
    noteLambdaInvoked(ARN, clock.now - LATE_LOG_DELIVERY_WINDOW_MS);
    expect(lateLogDeliveryWindowEnd(ACCOUNT, 'us-east-1', GROUP)).toBeUndefined();
    logsSend.mockResolvedValue({});
    const provider = logGroupProvider(clock);
    await provider.delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(provider.sleep).not.toHaveBeenCalled();
  });

  it('a failing watch warns by class, keeps the AWS text at debug, and the delete succeeds', async () => {
    noteLambdaInvoked(ARN);
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeLogGroupsCommand) {
        throw Object.assign(new Error('User: arn:aws:sts::1:assumed-role/x/s is not authorized'), {
          name: 'AccessDeniedException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      return {};
    });
    await expect(
      logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {})
    ).resolves.toBeUndefined();
    const warned = log.warn.mock.calls.map(([m]) => String(m)).join('\n');
    expect(warned).toContain('late logs');
    expect(warned).not.toContain('assumed-role');
    expect(log.debug.mock.calls.map(([m]) => String(m)).join('\n')).toContain('assumed-role');
    expect(calls(DescribeLogGroupsCommand)).toHaveLength(1);
  });
});
