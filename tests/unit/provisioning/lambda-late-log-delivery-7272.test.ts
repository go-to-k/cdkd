/**
 * go-to-k/cdkd#7272: a Lambda function's late log delivery re-creates its log
 * group when the group is deleted seconds after the function. The function's
 * delete opens a window for the group it writes to; the log group's delete
 * inside that window watches for the group to come back and deletes it again,
 * and every other log-group delete returns at once.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DeleteLogGroupCommand,
  DescribeLogGroupsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch-logs';
import { DeleteFunctionCommand } from '@aws-sdk/client-lambda';

const { lambdaSend, ec2Send, logsSend, stsSend } = vi.hoisted(() => ({
  lambdaSend: vi.fn(),
  ec2Send: vi.fn(),
  logsSend: vi.fn(),
  stsSend: vi.fn(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambda: { send: lambdaSend, config: { region: () => Promise.resolve('us-east-1') } },
    ec2: { send: ec2Send },
    cloudWatchLogs: { send: logsSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: stsSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { ...log, child: () => child };
  return { getLogger: () => ({ ...log, child: () => child }) };
});

import { LambdaFunctionProvider } from '../../../src/provisioning/providers/lambda-function-provider.js';
import { LogsLogGroupProvider } from '../../../src/provisioning/providers/logs-loggroup-provider.js';
import {
  LATE_LOG_DELIVERY_WINDOW_MS,
  lambdaLogGroupName,
  lateLogDeliveryWindowEnd,
  noteLambdaFunctionDeleted,
  resetLateLogDeliveries,
} from '../../../src/provisioning/lambda-late-log-delivery.js';

const GROUP = '/aws/lambda/echo';
const listed = (names: string[]) => ({ logGroups: names.map((logGroupName) => ({ logGroupName })) });
const commandsOf = (send: typeof logsSend) => send.mock.calls.map(([c]) => c.constructor.name);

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
  });

  it('names the group a function writes to: LoggingConfig.LogGroup, else /aws/lambda/<name>', () => {
    expect(lambdaLogGroupName('echo', {})).toBe('/aws/lambda/echo');
    expect(lambdaLogGroupName('echo', undefined)).toBe('/aws/lambda/echo');
    expect(lambdaLogGroupName('echo', { LoggingConfig: { LogGroup: 'custom' } })).toBe('custom');
    expect(lambdaLogGroupName('echo', { LoggingConfig: { LogGroup: '' } })).toBe('/aws/lambda/echo');
    expect(lambdaLogGroupName('echo', { LoggingConfig: 'junk' })).toBe('/aws/lambda/echo');
  });

  it('a deleted function opens the window for its own group, in its region, and only it', async () => {
    lambdaSend.mockResolvedValue({});
    await new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {
      LoggingConfig: { LogGroup: 'custom-group' },
    });
    expect(lambdaSend.mock.calls[0]![0]).toBeInstanceOf(DeleteFunctionCommand);
    expect(lateLogDeliveryWindowEnd('us-east-1', 'custom-group')).toBe(
      clock.now + LATE_LOG_DELIVERY_WINDOW_MS
    );
    expect(lateLogDeliveryWindowEnd('us-east-1', GROUP)).toBeUndefined();
    expect(lateLogDeliveryWindowEnd('us-west-2', 'custom-group')).toBeUndefined();
  });

  it('a function whose delete failed opens no window', async () => {
    lambdaSend.mockRejectedValue(Object.assign(new Error('boom'), { name: 'ServiceException' }));
    await expect(
      new LambdaFunctionProvider().delete('Fn', 'echo', 'AWS::Lambda::Function', {})
    ).rejects.toThrow();
    expect(lateLogDeliveryWindowEnd('us-east-1', GROUP)).toBeUndefined();
  });

  it('inside the window, a group that comes back is deleted again', async () => {
    noteLambdaFunctionDeleted('us-east-1', GROUP, clock.now);
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeLogGroupsCommand) {
        // Back on the second poll, gone after the second delete.
        const polls = logsSend.mock.calls.filter(([c]) => c instanceof DescribeLogGroupsCommand);
        return listed(polls.length === 2 ? [GROUP] : []);
      }
      return {};
    });
    await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});

    const deletes = logsSend.mock.calls.filter(([c]) => c instanceof DeleteLogGroupCommand);
    expect(deletes).toHaveLength(2);
    expect(deletes.map(([c]) => (c as DeleteLogGroupCommand).input.logGroupName)).toEqual([
      GROUP,
      GROUP,
    ]);
    // It watched until the window's end, no longer.
    const polls = logsSend.mock.calls.filter(([c]) => c instanceof DescribeLogGroupsCommand);
    expect(polls).toHaveLength(Math.ceil(LATE_LOG_DELIVERY_WINDOW_MS / 2000));
  });

  it('a prefix sibling coming back is not this group', async () => {
    noteLambdaFunctionDeleted('us-east-1', GROUP, clock.now);
    logsSend.mockImplementation(async (command: unknown) =>
      command instanceof DescribeLogGroupsCommand ? listed([`${GROUP}-other`]) : {}
    );
    await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(logsSend.mock.calls.filter(([c]) => c instanceof DeleteLogGroupCommand)).toHaveLength(1);
  });

  it('a group already gone at the delete is still watched', async () => {
    noteLambdaFunctionDeleted('us-east-1', GROUP, clock.now);
    let deletes = 0;
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DeleteLogGroupCommand) {
        deletes++;
        if (deletes === 1) {
          throw new ResourceNotFoundException({ message: 'gone', $metadata: {} });
        }
        return {};
      }
      return listed(deletes === 1 ? [GROUP] : []);
    });
    await logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(deletes).toBe(2);
  });

  it('outside any window the delete returns at once: one call, no wait', async () => {
    logsSend.mockResolvedValue({});
    const provider = logGroupProvider(clock);
    await provider.delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(commandsOf(logsSend)).toEqual(['DeleteLogGroupCommand']);
    expect(provider.sleep).not.toHaveBeenCalled();
  });

  it('an expired window is no window', async () => {
    noteLambdaFunctionDeleted('us-east-1', GROUP, clock.now - LATE_LOG_DELIVERY_WINDOW_MS);
    expect(lateLogDeliveryWindowEnd('us-east-1', GROUP)).toBeUndefined();
    logsSend.mockResolvedValue({});
    const provider = logGroupProvider(clock);
    await provider.delete('Logs', GROUP, 'AWS::Logs::LogGroup', {});
    expect(commandsOf(logsSend)).toEqual(['DeleteLogGroupCommand']);
  });

  it('a failing watch warns and keeps the delete a success', async () => {
    noteLambdaFunctionDeleted('us-east-1', GROUP, clock.now);
    logsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeLogGroupsCommand) {
        throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      }
      return {};
    });
    await expect(
      logGroupProvider(clock).delete('Logs', GROUP, 'AWS::Logs::LogGroup', {})
    ).resolves.toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('late logs'));
    expect(logsSend.mock.calls.filter(([c]) => c instanceof DescribeLogGroupsCommand)).toHaveLength(1);
  });
});
