import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837: the individual provider stops and keep-going arms of the
// per-resource deadline (`--resource-timeout`), each driven through the real
// function under a real `withResourceDeadline`.

const { ccSend, ec2Send, lambdaSend, s3Send, detachStackStages, providerLogger } = vi.hoisted(
  () => ({
    ccSend: vi.fn(),
    ec2Send: vi.fn(),
    lambdaSend: vi.fn(),
    s3Send: vi.fn(),
    detachStackStages: vi.fn(),
    providerLogger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(),
    },
  })
);

vi.mock('../../../src/utils/aws-clients.js', () => {
  const config = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: ccSend, config },
      ec2: { send: ec2Send, config },
      lambda: { send: lambdaSend, config },
      s3: { send: s3Send, config },
      apiGateway: { send: vi.fn(), config },
      dynamoDB: { send: vi.fn(), config },
      cognitoIdentityProvider: { send: vi.fn(), config },
      sns: { send: vi.fn(), config },
      sts: { send: vi.fn(), config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

vi.mock('../../../src/provisioning/providers/apigateway/stage-referent-detach.js', async (o) => ({
  ...(await o<object>()),
  detachStackStages,
}));

import {
  DeleteResourceCommand,
  GetResourceRequestStatusCommand,
  UpdateResourceCommand,
} from '@aws-sdk/client-cloudcontrol';
import {
  DescribeInstancesCommand,
  StartInstancesCommand,
  type EC2Client,
} from '@aws-sdk/client-ec2';
import {
  GetFunctionConfigurationCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import { DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import {
  DescribeKinesisStreamingDestinationCommand,
  DescribeTableCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { deleteThroughCloudControl } from '../../../src/provisioning/cloud-control/delete.js';
import { ccProtectionProperty } from '../../../src/provisioning/cc-protection-properties.js';
import { withFailedStopRestarted } from '../../../src/provisioning/cloud-control/ec2-instance-restart.js';
import { CustomResourceProvider } from '../../../src/provisioning/providers/custom-resource-provider.js';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { DynamoDBGlobalTableProvider } from '../../../src/provisioning/providers/dynamodb-globaltable-provider.js';
import {
  deadlineSleep,
  ResourceDeadlineStoppedError,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';

/** Run `work` under a deadline of `timeoutMs`, advancing fake time to the end. */
async function underDeadline<T>(
  timeoutMs: number,
  work: () => Promise<T>,
  onFire: () => void = () => undefined
): Promise<{ inner: Promise<T>; outer: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    {
      warnAfterMs: 1,
      timeoutMs,
      onTimeout: () => {
        onFire();
        return new Error('deadline fired');
      },
    }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner, outer };
}

const later = <T>(ms: number, value: () => T): Promise<T> =>
  new Promise((resolve, reject) =>
    setTimeout(() => {
      try {
        resolve(value());
      } catch (error) {
        reject(error as Error);
      }
    }, ms)
  );

/** Work that starts only once the deadline (1 s here) has already fired. */
const afterDeadline =
  <T>(work: () => Promise<T>) =>
  async (): Promise<T> => {
    await later(2_000, () => undefined);
    return work();
  };

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'resolved',
    (e: unknown) => e
  );

const sent = (mock: ReturnType<typeof vi.fn>, ctor: abstract new (...args: never[]) => object) =>
  mock.mock.calls.map((c) => c[0] as { input: Record<string, unknown> }).filter(
    (c) => c instanceof ctor
  );

beforeEach(() => {
  providerLogger.child.mockReturnValue(providerLogger);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('Cloud Control delete under --resource-timeout (#8837)', () => {
  const CERT = 'AWS::ApiGateway::ClientCertificate';
  const DSQL = 'AWS::DSQL::Cluster';

  it('a re-send the deadline overtook is not sent, and the previous refusal is thrown', async () => {
    const refusal =
      "Cannot delete client certificate. Certificate ID 'abc', is referenced in stage prod.";
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 't' } };
      return {
        ProgressEvent: {
          Operation: 'DELETE',
          OperationStatus: 'FAILED',
          ErrorCode: 'InvalidRequest',
          StatusMessage: refusal,
        },
      };
    });
    // The stage detach (no wait of its own before the re-send) crosses the deadline.
    detachStackStages.mockImplementation(() => later(120_000, () => 1));
    const provider = new CloudControlProvider();
    const { inner, outer } = await underDeadline(60_000, () =>
      provider.delete('Cert', 'abc', CERT, undefined, { expectedRegion: 'us-east-1' })
    );
    await expect(outer).rejects.toThrow('deadline fired');
    const error = await caught(inner);
    expect((error as Error).message).toContain('is referenced in stage prod');
    expect(isMarkedNotGone(error)).toBe(true);
    expect(detachStackStages).toHaveBeenCalledTimes(1);
    expect(sent(ccSend, DeleteResourceCommand)).toHaveLength(1);
  });

  it('a status wait the deadline stops after an accepted delete latches deleteAccepted', async () => {
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 't' } };
      return { ProgressEvent: { Operation: 'DELETE', OperationStatus: 'IN_PROGRESS' } };
    });
    const provider = new CloudControlProvider();
    const flip = { flippedOffByThisRun: true, deleteAccepted: false };
    const { inner } = await underDeadline(30_000, () =>
      deleteThroughCloudControl.call(
        provider,
        'Db',
        'db-1',
        DSQL,
        { removeProtection: true, expectedRegion: 'us-east-1' },
        undefined,
        flip as never,
        undefined,
        undefined
      )
    );
    expect(await caught(inner)).not.toBe('resolved');
    expect(sent(ccSend, DeleteResourceCommand)).toHaveLength(1);
    expect(flip.deleteAccepted).toBe(true);
  });

  it.each([
    ['FAILED', 'InvalidRequest'],
    ['FAILED', 'AccessDenied'],
  ])(
    'a terminal %s (%s) read after the deadline does not latch deleteAccepted',
    async (status, code) => {
      ccSend.mockImplementation(async (cmd: unknown) => {
        if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 't' } };
        // The status read is in flight when the deadline fires and answers after it.
        return later(60_000, () => ({
          ProgressEvent: {
            Operation: 'DELETE',
            OperationStatus: status,
            ErrorCode: code,
            StatusMessage: 'refused',
          },
        }));
      });
      const provider = new CloudControlProvider();
      const flip = { flippedOffByThisRun: true, deleteAccepted: false };
      const { inner } = await underDeadline(30_000, () =>
        deleteThroughCloudControl.call(
          provider,
          'Db',
          'db-1',
          DSQL,
          { removeProtection: true, expectedRegion: 'us-east-1' },
          undefined,
          flip as never,
          undefined,
          undefined
        )
      );
      expect(await caught(inner)).not.toBe('resolved');
      expect(sent(ccSend, DeleteResourceCommand)).toHaveLength(1);
      // A definitive refusal: the compensation puts the protection back.
      expect(flip.deleteAccepted).toBe(false);
    }
  );

  it('disableCcProtection answers true when the deadline fired during its wait', async () => {
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof UpdateResourceCommand) return { ProgressEvent: { RequestToken: 't' } };
      return { ProgressEvent: { Operation: 'UPDATE', OperationStatus: 'IN_PROGRESS' } };
    });
    const provider = new CloudControlProvider();
    const { inner } = await underDeadline(30_000, () =>
      provider.disableCcProtection('Db', 'db-1', DSQL, ccProtectionProperty(DSQL)!)
    );
    await expect(inner).resolves.toBe(true);
    expect(sent(ccSend, UpdateResourceCommand)).toHaveLength(1);
    expect(sent(ccSend, GetResourceRequestStatusCommand).length).toBeGreaterThan(0);
  });
});

const TOKEN = 'arn:aws:lambda:us-east-1:123456789012:function:Handler';
const OTHER = 'arn:aws:lambda:us-east-1:123456789012:function:Referenced';
const watch = { isInterrupted: () => false, onInterrupted: () => new Error('interrupted') };

/** The private members the cases stub or call. */
type Cr = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const newCr = (): Cr => new CustomResourceProvider() as unknown as Cr;

/** A provider whose invoke loop runs for real over stubbed transport steps. */
function invokingCr(): Cr {
  const provider = newCr();
  provider['resolveSyntheticStackId'] = vi.fn(async () => 'stack-id');
  provider['prepareInvocation'] = vi.fn(async () => ({
    requestId: 'r',
    responseKey: 'k',
    responseURL: 'https://example.invalid',
  }));
  provider['cleanupResponseObject'] = vi.fn(async () => undefined);
  return provider;
}

describe('custom resources under --resource-timeout (#8837)', () => {
  const updates = (): unknown[] =>
    sent(lambdaSend, UpdateFunctionConfigurationCommand).map((c) => c.input['Description']);

  /** The function reads `InProgress` until the restore of its Description. */
  function lambdaRecycling(): void {
    let restored = false;
    lambdaSend.mockImplementation(async (cmd: { input: Record<string, unknown> }) => {
      if (cmd instanceof UpdateFunctionConfigurationCommand) {
        restored = cmd.input.Description === 'original';
        return {};
      }
      const state = {
        FunctionName: 'Handler',
        Description: 'original',
        State: 'Active',
        LastUpdateStatus: restored ? 'Successful' : 'InProgress',
      };
      return cmd instanceof GetFunctionConfigurationCommand ? state : { Configuration: state };
    });
  }

  it('recycleAndRestore sends no update when the deadline already fired', async () => {
    lambdaRecycling();
    const provider = newCr();
    const { inner } = await underDeadline(
      1_000,
      afterDeadline(() => provider['recycleAndRestore'](TOKEN, TOKEN, 'Cr', undefined))
    );
    await inner;
    expect(lambdaSend).not.toHaveBeenCalled();
  });

  it('recycleAndRestore still restores the Description when the marker wait is stopped', async () => {
    lambdaRecycling();
    const provider = newCr();
    const { inner } = await underDeadline(20_000, () =>
      provider['recycleAndRestore'](TOKEN, TOKEN, 'Cr', undefined)
    );
    await inner;
    expect(updates()).toEqual([expect.stringContaining('Cr)'), 'original']);
  });

  it("the restore's settle wait still polls the function after the deadline fired", async () => {
    lambdaRecycling();
    const provider = newCr();
    const { inner } = await underDeadline(20_000, () =>
      provider['recycleAndRestore'](TOKEN, TOKEN, 'Cr', undefined)
    );
    await inner;
    const calls = lambdaSend.mock.calls.map((c) => c[0] as object);
    const restoreAt = calls.findIndex(
      (c) =>
        c instanceof UpdateFunctionConfigurationCommand &&
        (c as unknown as { input: Record<string, unknown> }).input["Description"] === "original"
    );
    expect(restoreAt).toBeGreaterThan(0);
    // The wait for the restore to settle runs past the deadline (it is what
    // keeps the next recycle from a conflict), so it reads the function.
    expect(calls.slice(restoreAt + 1).length).toBeGreaterThan(0);
  });

  it('recycleAndRestore writes no marker when its Description read crosses the deadline', async () => {
    lambdaRecycling();
    const provider = newCr();
    provider['readOriginalDescription'] = vi.fn(() => later(5_000, () => 'original'));
    const { inner } = await underDeadline(1_000, () =>
      provider['recycleAndRestore'](TOKEN, TOKEN, 'Cr', undefined)
    );
    await inner;
    expect(updates()).toEqual([]);
  });

  it('the first invoke is not sent when preparing its response object crosses the deadline', async () => {
    const provider = invokingCr();
    provider['prepareInvocation'] = vi.fn(() =>
      later(5_000, () => ({ requestId: 'r', responseKey: 'k', responseURL: 'https://example.invalid' }))
    );
    const sendRequest = vi.fn(async () => ({ response: { Status: 'SUCCESS' } }));
    provider['sendRequest'] = sendRequest;
    const { inner } = await underDeadline(1_000, () =>
      provider['invokeCustomResourceWithRetry'](TOKEN, 'Cr', 'Create', () => ({}), undefined)
    );
    await expect(inner).rejects.toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sendRequest).not.toHaveBeenCalled();
    // The placeholder the attempt minted is swept.
    expect(provider['cleanupResponseObject']).toHaveBeenCalledWith('k');
  });

  it('a transient-authz FAILED response is not re-invoked once the deadline fired', async () => {
    const provider = invokingCr();
    const sendRequest = vi.fn(async () => ({
      response: {
        Status: 'FAILED',
        Reason: 'User is not authorized to perform: sqs:SendMessage',
      },
    }));
    provider['sendRequest'] = sendRequest;
    provider['recycleBackingFunctionExecEnv'] = vi.fn(() => later(5_000, () => undefined));
    const { inner } = await underDeadline(1_000, () =>
      provider['invokeCustomResourceWithRetry'](TOKEN, 'Cr', 'Create', () => ({}), undefined)
    );
    await expect(inner).rejects.toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(provider['recycleBackingFunctionExecEnv']).toHaveBeenCalledTimes(1);
    expect(sendRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'the GetFunctionConfiguration read',
      () =>
        lambdaSend.mockImplementation(() =>
          later(5_000, () => {
            throw Object.assign(new Error('aborted'), { name: 'AbortError' });
          })
        ),
    ],
    [
      'the Active waiter',
      () =>
        lambdaSend.mockImplementation(async (cmd: unknown) =>
          cmd instanceof GetFunctionConfigurationCommand
            ? { State: 'Pending' }
            : { Configuration: { State: 'Pending' } }
        ),
    ],
  ])('a deadline stop during %s ends the dispatch with no invoke', async (_label, script) => {
    script();
    const provider = invokingCr();
    const sendRequest = vi.fn(async () => ({ response: { Status: 'SUCCESS' } }));
    provider['sendRequest'] = sendRequest;
    const { inner } = await underDeadline(2_000, () =>
      provider['invokeCustomResourceWithRetry'](TOKEN, 'Cr', 'Create', () => ({}), undefined, {
        properties: { ServiceToken: TOKEN, Target: OTHER },
      })
    );
    const error = await caught(inner);
    expect(error).not.toBe('resolved');
    expect(isMarkedNotGone(error)).toBe(true);
    expect(sendRequest).not.toHaveBeenCalled();
  });

  it('waitForReferencedLambdasActive itself rethrows the stopped read', async () => {
    lambdaSend.mockImplementation(() =>
      later(5_000, () => {
        throw new Error('read failed');
      })
    );
    const provider = newCr();
    const { inner } = await underDeadline(1_000, () =>
      provider['waitForReferencedLambdasActive']('Cr', TOKEN, { Target: OTHER }, undefined, watch)
    );
    await expect(inner).rejects.toThrow('read failed');
    expect(lambdaSend).toHaveBeenCalledTimes(1);
  });

  it('delete rethrows a deadline stop instead of answering skipped', async () => {
    lambdaSend.mockResolvedValue({ Configuration: {} });
    const provider = invokingCr();
    provider['sendRequest'] = vi.fn(async () => {
      await deadlineSleep(60_000);
    });
    const { inner } = await underDeadline(2_000, () =>
      provider['delete']('Cr', 'phys', 'Custom::Thing', { ServiceToken: TOKEN }, {})
    );
    const error = await caught(inner);
    expect(error).toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(isMarkedNotGone(error)).toBe(true);
  });

  it('a stopped response poll still deletes the response object and rethrows', async () => {
    s3Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetObjectCommand) {
        throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      }
      return {};
    });
    const provider = newCr();
    provider['responseBucket'] = 'bucket';
    provider['s3Client'] = { send: s3Send };
    const { inner } = await underDeadline(5_000, () =>
      provider['pollS3Response']('resp/key', 'Cr', 'Create', 600_000)
    );
    await expect(inner).rejects.toBeInstanceOf(ResourceDeadlineStoppedError);
    expect(sent(s3Send, DeleteObjectCommand).map((c) => c.input['Key'])).toEqual(['resp/key']);
  });
});

describe('DynamoDB GlobalTable under --resource-timeout (#8837)', () => {
  it('the Kinesis disable settle wait reads nothing after the stopped sleep', async () => {
    const describe = vi.fn(async () => ({
      KinesisDataStreamDestinations: [{ StreamArn: 's', DestinationStatus: 'DISABLING' }],
    }));
    const provider = new DynamoDBGlobalTableProvider();
    let readsAtFire = 0;
    const { inner } = await underDeadline(
      2_500,
      () => provider.waitForKinesisDisableSettled({ send: describe } as never, 't', 's', 'r', (t) => t),
      () => {
        readsAtFire = describe.mock.calls.length;
      }
    );
    await expect(inner).resolves.toBeUndefined();
    expect(readsAtFire).toBeGreaterThan(0);
    expect(describe).toHaveBeenCalledTimes(readsAtFire);
    expect(
      (describe.mock.calls[0] as unknown[])[0]
    ).toBeInstanceOf(DescribeKinesisStreamingDestinationCommand);
    expect(providerLogger.warn).toHaveBeenCalledWith(expect.stringContaining('had not settled'));
  });

  it.each([
    // The regional table never settles, before or after the flip-off write.
    ['the wait before the flip write', 'UPDATING'],
    ['the wait for the flip to settle', 'ACTIVE'],
  ])(
    'a deadline during %s restores the protection and drops no replica',
    async (_label, status) => {
      const regional = vi.fn(async (cmd: unknown) =>
        cmd instanceof DescribeTableCommand
          ? { Table: { TableStatus: status, DeletionProtectionEnabled: true } }
          : {}
      );
      const home = vi.fn(async () => ({ Table: { TableStatus: status } }));
      const provider = new DynamoDBGlobalTableProvider();
      const loose = provider as unknown as Record<string, unknown>;
      loose['dynamoDBClient'] = { send: home };
      loose['getRegionalClient'] = () => ({ send: regional });
      const { inner } = await underDeadline(20_000, () =>
        provider.dropReplicasForDelete(
          't',
          ['eu-west-1'],
          [],
          true,
          'Table',
          undefined as never,
          (t) => t
        )
      );
      expect(await caught(inner)).not.toBe('resolved');
      const flips = sent(regional, UpdateTableCommand).map(
        (c) => c.input['DeletionProtectionEnabled']
      );
      expect(flips.at(-1)).toBe(true);
      expect(flips).toEqual(status === 'ACTIVE' ? [false, true] : [true]);
      expect(sent(home, UpdateTableCommand)).toEqual([]);
    }
  );
});

describe('cleanups under an expired deadline (#8837)', () => {
  it('restoreMfaConfig sends its restore, with its ConcurrentModification retry', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('busy'), { name: 'ConcurrentModificationException' })
      )
      .mockResolvedValue({});
    const provider = new CognitoUserPoolProvider();
    (provider as unknown as Record<string, unknown>)['getClient'] = () => ({ send });
    const { inner } = await underDeadline(
      1_000,
      afterDeadline(() =>
        provider.restoreMfaConfig('pool-1', { MfaConfiguration: 'OFF', $metadata: {} })
      )
    );
    await inner;
    expect(send).toHaveBeenCalledTimes(2);
    expect(providerLogger.warn).not.toHaveBeenCalled();
  });

  it('a restart of a stopped instance begun before the deadline finishes past it', async () => {
    const states = ['running', 'stopping', 'stopping', 'stopping', 'stopped', 'pending', 'running'];
    let read = 0;
    let startedAfterDeadline = false;
    let fired = false;
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof StartInstancesCommand) {
        startedAfterDeadline = fired;
        return {};
      }
      const Name = states[Math.min(read++, states.length - 1)];
      return { Reservations: [{ Instances: [{ State: { Name } }] }] };
    });
    const warn = vi.fn();
    const { inner } = await underDeadline(
      8_000,
      () =>
        withFailedStopRestarted(
          {
            logicalId: 'I',
            physicalId: 'i-1',
            ec2: async () => ({ send }) as unknown as EC2Client,
            warn,
            debug: vi.fn(),
          },
          async (): Promise<never> => {
            throw new Error('refused');
          }
        ),
      () => {
        fired = true;
      }
    );
    await expect(inner).rejects.toThrow('refused');
    expect(startedAfterDeadline).toBe(true);
    expect(sent(send, StartInstancesCommand)).toHaveLength(1);
    expect(sent(send, DescribeInstancesCommand)).toHaveLength(states.length);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cdkd started it again'));
  });
});
