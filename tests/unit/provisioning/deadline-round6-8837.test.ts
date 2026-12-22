import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8837 round 6: a swap is exempt from the deadline only once its
// first write was accepted, its waits after the final write run outside it,
// and what it puts back is exactly what it took off. Each case runs the real
// function, under a real `withResourceDeadline` where the deadline is the
// subject.

const { ccSend, ec2Send, iamSend, providerLogger } = vi.hoisted(() => ({
  ccSend: vi.fn(),
  ec2Send: vi.fn(),
  iamSend: vi.fn(),
  providerLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => {
  const config = { region: () => Promise.resolve('us-east-1') };
  return {
    getAwsClients: () => ({
      cloudControl: { send: ccSend, config },
      ec2: { send: ec2Send, config },
      iam: { send: iamSend, config },
    }),
  };
});

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...providerLogger, child: () => providerLogger }),
}));

import {
  CreateResourceCommand,
  DeleteResourceCommand,
  GetResourceCommand,
  GetResourceRequestStatusCommand,
} from '@aws-sdk/client-cloudcontrol';
import {
  AttachVpnGatewayCommand,
  DescribeVpnGatewaysCommand,
  DetachVpnGatewayCommand,
} from '@aws-sdk/client-ec2';
import {
  DeregisterTargetsCommand,
  ElasticLoadBalancingV2Client,
  RegisterTargetsCommand,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  EntityNotFoundException,
  GetTriggerCommand,
  StartTriggerCommand,
  StopTriggerCommand,
  UpdateTriggerCommand,
} from '@aws-sdk/client-glue';
import {
  AddRoleToInstanceProfileCommand,
  NoSuchEntityException,
  RemoveRoleFromInstanceProfileCommand,
} from '@aws-sdk/client-iam';
import {
  AttachLoadBalancersCommand,
  AttachLoadBalancerTargetGroupsCommand,
  AttachTrafficSourcesCommand,
  DetachLoadBalancerTargetGroupsCommand,
} from '@aws-sdk/client-auto-scaling';
import {
  DescribeStreamSummaryCommand,
  StartStreamEncryptionCommand,
  StopStreamEncryptionCommand,
} from '@aws-sdk/client-kinesis';
import { ChangeResourceRecordSetsCommand } from '@aws-sdk/client-route-53';
import {
  DBProxyTargetNotFoundFault,
  DeregisterDBProxyTargetsCommand,
  DescribeDBProxyTargetsCommand,
  RDSClient,
  RegisterDBProxyTargetsCommand,
} from '@aws-sdk/client-rds';
import type {
  ClassicElbAttachments,
  ClassicElbDetachInput,
  ClassicElbPolicyClient,
} from '../../../src/provisioning/cloud-control/elb-classic-policy-detach.js';
import { runUpdateSteps } from '../../../src/provisioning/cloud-control/update-steps.js';
import { markWaitAbandoned } from '../../../src/provisioning/wait-abandoned.js';
import { switchLakeFormationOffServiceLinkedRole } from '../../../src/provisioning/cloud-control/lakeformation-role-switch.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { EC2Provider } from '../../../src/provisioning/providers/ec2-provider.js';
import { ASGProvider } from '../../../src/provisioning/providers/asg-provider.js';
import { trafficSourcesMovedIn } from '../../../src/provisioning/providers/asg/update-lists.js';
import { IAMInstanceProfileProvider } from '../../../src/provisioning/providers/iam-instance-profile-provider.js';
import { Route53Provider } from '../../../src/provisioning/providers/route53-provider.js';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { GlueTriggerProvider } from '../../../src/provisioning/providers/glue-provider.js';
import {
  prepareRespell,
  putRespelledInlinePolicy,
} from '../../../src/provisioning/providers/iam-policy/respell.js';
import { KinesisStreamProvider } from '../../../src/provisioning/providers/kinesis-provider.js';
import { RDSDBProxyTargetGroupProvider } from '../../../src/provisioning/providers/rds-dbproxy-targetgroup-provider.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
} from '../../../src/provisioning/interrupt-watch.js';
import {
  isResourceDeadlineStop,
  ResourceDeadlineStoppedError,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';

/** Run `work` under a deadline of `timeoutMs`, advancing fake time to the end. */
async function underDeadline<T>(
  timeoutMs: number,
  work: () => Promise<T>
): Promise<{ inner: Promise<T>; outer: Promise<T> }> {
  let inner!: Promise<T>;
  const outer = withResourceDeadline(
    () => {
      inner = work();
      return inner;
    },
    { warnAfterMs: 1, timeoutMs, onTimeout: () => new Error('deadline fired') }
  );
  const settled = Promise.allSettled([outer, inner]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await settled;
  return { inner, outer };
}

/** Run `work` with no deadline, advancing fake time to the end. */
async function unbounded<T>(work: () => Promise<T>): Promise<unknown> {
  const result = caught(work());
  await vi.advanceTimersByTimeAsync(3_600_000);
  return result;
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

const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'resolved',
    (e: unknown) => e
  );

const sent = (
  mock: { mock: { calls: unknown[][] } },
  ctor: abstract new (...args: never[]) => object
) =>
  mock.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof ctor);

/** An AWS refusal shaped as the SDK throws it. */
const refusal = (name: string, message: string): Error =>
  Object.assign(new Error(message), { name });

beforeEach(() => {
  providerLogger.child.mockReturnValue(providerLogger);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Ctrl-C is delivered through the shared interrupt watch, owned by the command. */
function commandOwnsInterrupts(): void {
  beforeEach(() => {
    disarmInterruptWatchForTests();
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
  });
  afterEach(() => {
    disarmInterruptWatchForTests();
    delete interruptWatchTestSeam.commandOwnsInterrupts;
  });
}


describe('IAM inline policy respelling past the deadline (X6-6, X6-13)', () => {
  const OLD_DOC = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }] };
  const NEW_DOC = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: '*' }] });
  // X8-1: an explicit Deny an absent policy would drop.
  const LIVE_DENY = JSON.stringify({
    Version: '2012-10-17',
    Statement: [{ Effect: 'Deny', Action: 's3:DeleteObject', Resource: '*' }],
  });
  const respell = (
    calls: string[],
    over: {
      newDocument?: string;
      oldDocument?: unknown;
      put?: (n: string, d: string) => Promise<unknown>;
      read?: (n: string) => Promise<string | undefined>;
    } = {}
  ) =>
    (async () =>
    putRespelledInlinePolicy({
      what: 'respell',
      newName: 'ReadPolicy',
      newDocument: over.newDocument ?? NEW_DOC,
      prepared: await prepareRespell({
        oldNames: ['readpolicy'],
        newName: 'ReadPolicy',
        oldDocument: 'oldDocument' in over ? over.oldDocument : OLD_DOC,
        read:
          over.read ??
          (async (name) => {
            calls.push(`read ${name}`);
            return encodeURIComponent(LIVE_DENY);
          }),
        v: (value) => value,
      }),
      remove: async (name) => {
        await later(5_000, () => undefined);
        calls.push(`remove ${name}`);
      },
      put:
        over.put ??
        (async (name, document) => {
          const which =
            document === NEW_DOC ? 'new' : document === JSON.stringify(OLD_DOC) ? 'old' : document === LIVE_DENY ? 'live' : 'other';
          calls.push(`put ${name} ${which}`);
        }),
      debug: () => undefined,
      warn: (message) => calls.push(`warn ${message}`),
      v: (value) => value,
    }))();

  it('puts the old spelling and document back when the new document grants something else', async () => {
    const calls: string[] = [];
    const { inner } = await underDeadline(1_000, () => respell(calls));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(calls.slice(0, 2)).toEqual(['remove readpolicy', 'put readpolicy old']);
    expect(calls[2]).toMatch(/^warn The resource timeout passed/);
  });

  // X7-3 / X8-1: a secret-derived (or unrecorded) old document cannot be put
  // back, so the live one is read before the delete and put back past the
  // deadline: never the broader new document, never an absent policy.
  for (const [label, oldDocument] of [
    ['a dynamic reference', { Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '{{resolve:secretsmanager:arn}}' }] }],
    ['no recorded document', undefined],
    ['the mask', '***'],
  ] as const) {
    it(`puts the live old document back past the deadline when the record holds ${label}`, async () => {
      const calls: string[] = [];
      const { inner } = await underDeadline(1_000, () => respell(calls, { oldDocument }));
      expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
      expect(calls.slice(0, 3)).toEqual(['read readpolicy', 'remove readpolicy', 'put readpolicy live']);
      expect(calls[3]).toMatch(/^warn The resource timeout passed/);
      expect(calls.join('\n')).not.toContain('Deny');
    });
  }

  it('reads nothing when the recorded document can be put back', async () => {
    const calls: string[] = [];
    await unbounded(() => respell(calls));
    expect(calls.filter((c) => c.startsWith('read'))).toEqual([]);
  });

  it('refuses before the delete when the live document cannot be read', async () => {
    const calls: string[] = [];
    const error = await unbounded(() =>
      respell(calls, {
        oldDocument: undefined,
        read: async () => {
          throw refusal('AccessDenied', 'no iam:GetRolePolicy');
        },
      })
    );
    expect(String(error)).toMatch(/Could not read inline policy readpolicy .*AccessDenied.*deleted nothing/);
    expect(String(error)).not.toContain('no iam:GetRolePolicy');
    expect(calls).toEqual([]);
  });

  it('sends no delete when IAM holds no such policy, and puts the new one (X8-1)', async () => {
    const calls: string[] = [];
    const { NoSuchEntityException: Gone } = await import('@aws-sdk/client-iam');
    await unbounded(() =>
      respell(calls, {
        oldDocument: undefined,
        read: async () => {
          throw new Gone({ $metadata: {}, message: 'gone' });
        },
      })
    );
    expect(calls).toEqual(['put ReadPolicy new']);
  });

  it('prepares no delete when IAM holds no such policy (X8-1)', async () => {
    const { NoSuchEntityException: Gone } = await import('@aws-sdk/client-iam');
    const prepared = await prepareRespell({
      oldNames: ['readpolicy'],
      newName: 'ReadPolicy',
      oldDocument: undefined,
      read: async () => {
        throw new Gone({ $metadata: {}, message: 'gone' });
      },
      v: (value) => value,
    });
    expect(prepared).toEqual({ oldNames: [] });
  });

  it('sends no delete without a document to put back, whatever it is handed (X8-1)', async () => {
    const calls: string[] = [];
    await unbounded(() =>
      putRespelledInlinePolicy({
        what: 'respell',
        newName: 'ReadPolicy',
        newDocument: NEW_DOC,
        prepared: { oldNames: ['readpolicy'] },
        remove: async (name) => {
          calls.push(`remove ${name}`);
        },
        put: async (name) => {
          calls.push(`put ${name}`);
        },
        debug: () => undefined,
        warn: () => undefined,
        v: (value) => value,
      })
    );
    expect(calls).toEqual(['put ReadPolicy']);
  });

  for (const [label, raw] of [
    ['not URL-encoded', '%E0%A4%A'],
    ['not JSON', encodeURIComponent('not json')],
    ['without a Statement', encodeURIComponent('{"Version":"2012-10-17"}')],
  ] as const) {
    it(`refuses before the delete when the live document is ${label} (X9-2)`, async () => {
      const calls: string[] = [];
      const error = await unbounded(() => respell(calls, { oldDocument: undefined, read: async () => raw }));
      expect(String(error)).toMatch(/Could not read inline policy readpolicy .*deleted nothing/);
      expect(calls).toEqual([]);
    });
  }

  it('a refused read carries no SDK error text or cause (X9-1)', async () => {
    const calls: string[] = [];
    const error = (await unbounded(() =>
      respell(calls, {
        oldDocument: undefined,
        read: async () => {
          throw refusal('AccessDenied', 'arn:aws:iam::123456789012:role/x is not authorized');
        },
      })
    )) as Error;
    expect(error.message).toMatch(/\(AccessDenied\)/);
    expect(error.message).not.toContain('123456789012');
    expect(error.cause).toBeUndefined();
  });

  it('finishes the respelling when the document is unchanged', async () => {
    const calls: string[] = [];
    const same = JSON.stringify(OLD_DOC);
    const { inner } = await underDeadline(1_000, () => respell(calls, { newDocument: same }));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(calls).toEqual(['remove readpolicy', 'put ReadPolicy old']);
  });

  it('puts the new document under the new spelling before the deadline', async () => {
    const calls: string[] = [];
    await unbounded(() => respell(calls));
    expect(calls).toEqual(['remove readpolicy', 'put ReadPolicy new']);
  });

  it('puts the old spelling back when the put fails, and keeps its refusal', async () => {
    const calls: string[] = [];
    const refused = refusal('MalformedPolicyDocument', 'bad');
    const error = await unbounded(() =>
      respell(calls, {
        put: async (name, document) => {
          if (document === NEW_DOC) throw refused;
          calls.push(`put ${name} old`);
        },
      })
    );
    expect(error).toBe(refused);
    expect(calls).toEqual(['remove readpolicy', 'put readpolicy old']);
  });

  it('treats an old spelling already gone as nothing taken off: the put stays deadline-bound', async () => {
    const calls: string[] = [];
    const { inner } = await underDeadline(1_000, () =>
      putRespelledInlinePolicy({
        what: 'respell',
        newName: 'ReadPolicy',
        newDocument: NEW_DOC,
        prepared: { oldNames: ['readpolicy'], restoreDocument: JSON.stringify(OLD_DOC) },
        remove: async () => {
          await later(5_000, () => undefined);
          throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        },
        put: async (name) => {
          calls.push(`put ${name}`);
        },
        debug: () => undefined,
        warn: () => undefined,
        v: (value) => value,
      })
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('Kinesis key change whose new key is refused (S6-2, X6-15)', () => {
  const props = (keyId: string) => ({
    ShardCount: 1,
    RetentionPeriodHours: 24,
    StreamEncryption: { EncryptionType: 'KMS', KeyId: keyId },
  });

  it('starts the old key again and keeps the refusal', async () => {
    const refused = refusal('KMSAccessDeniedException', 'key-b denied');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof DescribeStreamSummaryCommand) {
        return { StreamDescriptionSummary: { StreamStatus: 'ACTIVE', StreamARN: 'arn:stream' } };
      }
      if (cmd instanceof StartStreamEncryptionCommand && cmd.input.KeyId === 'key-b') throw refused;
      return {};
    });
    const provider = new KinesisStreamProvider();
    (provider as unknown as Record<string, unknown>)['client'] = {
      send,
      config: { region: () => Promise.resolve('us-east-1') },
    };
    const error = await unbounded(() =>
      provider.update('Stream', 'stream', 'AWS::Kinesis::Stream', props('key-b'), props('key-a'))
    );
    expect(String((error as Error).message)).toContain('key-b denied');
    expect(sent(send, StopStreamEncryptionCommand)).toHaveLength(1);
    expect(sent(send, StartStreamEncryptionCommand).map((c) => c.input['KeyId'])).toEqual(['key-b', 'key-a']);
  });
});

describe('QUIC target swap past the deadline (X6-8)', () => {
  it('re-registers only the targets it deregistered; a plain addition stays deadline-bound', async () => {
    const send = vi
      .spyOn(ElasticLoadBalancingV2Client.prototype, 'send')
      .mockImplementation(async (cmd: unknown) =>
        cmd instanceof DeregisterTargetsCommand ? later(5_000, () => ({})) : {}
      );
    const props = (quic: string, extra: boolean) => ({
      Protocol: 'QUIC',
      Port: 443,
      VpcId: 'vpc-1',
      TargetType: 'instance',
      Targets: [
        { Id: 'i-1', Port: 443, QuicServerId: quic },
        ...(extra ? [{ Id: 'i-2', Port: 443, QuicServerId: '0x1111111111111111' }] : []),
      ],
    });
    const { inner } = await underDeadline(1_000, () =>
      new ELBv2Provider().update(
        'Tg',
        'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/t/1',
        'AWS::ElasticLoadBalancingV2::TargetGroup',
        props('0xfedcba9876543210', true),
        props('0x0123456789abcdef', false)
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, RegisterTargetsCommand).map((c) => c.input['Targets'])).toEqual([
      [{ Id: 'i-1', Port: 443, QuicServerId: '0xfedcba9876543210' }],
    ]);
  });
});

describe('Glue trigger update waits out DEACTIVATING (X5-9, C6-4)', () => {
  const update = (send: ReturnType<typeof vi.fn>) => {
    const provider = new GlueTriggerProvider();
    (provider as unknown as Record<string, unknown>)['getClient'] = () => ({ send });
    const props = { Type: 'SCHEDULED', Schedule: 'cron(0 1 * * ? *)', Actions: [{ JobName: 'j' }] };
    return provider.update('Trigger', 'trig', 'AWS::Glue::Trigger', props, {
      ...props,
      Schedule: 'cron(0 2 * * ? *)',
    });
  };

  it('updates and starts the trigger only once it reads DEACTIVATED', async () => {
    const states = ['ACTIVATED', 'DEACTIVATING', 'DEACTIVATING', 'DEACTIVATED'];
    const send = vi.fn(async (cmd: unknown) =>
      cmd instanceof GetTriggerCommand ? { Trigger: { State: states.shift() ?? 'DEACTIVATED' } } : {}
    );
    expect(await unbounded(() => update(send))).toBe('resolved');
    const order = send.mock.calls.map(([c]) => (c as object).constructor.name);
    expect(order.filter((n) => n !== 'GetTriggerCommand')).toEqual([
      'StopTriggerCommand',
      'UpdateTriggerCommand',
      'StartTriggerCommand',
    ]);
    expect(order.lastIndexOf('GetTriggerCommand')).toBeLessThan(order.indexOf('UpdateTriggerCommand'));
  });

  it('sends no update to a trigger that never settles, and fails', async () => {
    let reads = 0;
    const send = vi.fn(async (cmd: unknown) =>
      cmd instanceof GetTriggerCommand ? { Trigger: { State: reads++ === 0 ? 'ACTIVATED' : 'DEACTIVATING' } } : {}
    );
    const error = await unbounded(() => update(send));
    expect(error).toBeInstanceOf(Error);
    expect(sent(send, StopTriggerCommand)).toHaveLength(1);
    expect(sent(send, UpdateTriggerCommand)).toHaveLength(0);
    // Re-activation also needs the settled state, so none is sent either.
    expect(sent(send, StartTriggerCommand)).toHaveLength(0);
  });

  it('propagates a refused StopTrigger, updating nothing', async () => {
    const refused = refusal('ConcurrentModificationException', 'busy');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof GetTriggerCommand) return { Trigger: { State: 'ACTIVATED' } };
      if (cmd instanceof StopTriggerCommand) throw refused;
      return {};
    });
    const error = await unbounded(() => update(send));
    expect(String((error as Error).message)).toContain('busy');
    expect(sent(send, UpdateTriggerCommand)).toHaveLength(0);
  });

  it('reports a trigger deleted out of band as not found (C7-2)', async () => {
    let reads = 0;
    const gone = new EntityNotFoundException({ message: 'Trigger not found', $metadata: {} });
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof GetTriggerCommand) {
        if (reads++ === 0) return { Trigger: { State: 'ACTIVATED' } };
        throw gone;
      }
      return {};
    });
    const error = await unbounded(() => update(send));
    expect(String((error as Error).message)).toContain('EntityNotFoundException');
    expect(String((error as Error).message)).not.toContain('DEACTIVATED');
    expect(sent(send, UpdateTriggerCommand)).toHaveLength(0);
    expect(sent(send, StartTriggerCommand)).toHaveLength(0);
    expect(providerLogger.warn).not.toHaveBeenCalled();
  });
});

describe('DB proxy target change (X6-9)', () => {
  const ARN = 'arn:aws:rds:us-east-1:111111111111:target-group:prx-tg-1';

  it('a deregister answered not-found past the deadline took nothing off: the register is not sent', async () => {
    const send = vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DeregisterDBProxyTargetsCommand) {
        return later(5_000, () => {
          throw new DBProxyTargetNotFoundFault({ message: 'gone', $metadata: {} });
        });
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new RDSDBProxyTargetGroupProvider().update(
        'TG',
        ARN,
        'AWS::RDS::DBProxyTargetGroup',
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c2'] },
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1'] }
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, RegisterDBProxyTargetsCommand)).toHaveLength(0);
  });

  it('a target list that never stops paging ends as unreadable', async () => {
    const send = vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async (cmd: unknown) =>
      cmd instanceof DescribeDBProxyTargetsCommand ? { Targets: [], Marker: 'same' } : {}
    );
    const error = await unbounded(() =>
      new RDSDBProxyTargetGroupProvider().update(
        'TG',
        ARN,
        'AWS::RDS::DBProxyTargetGroup',
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1', 'c2'] },
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1'] }
      )
    );
    expect(error).toBeInstanceOf(Error);
    expect(sent(send, DescribeDBProxyTargetsCommand).length).toBeLessThanOrEqual(2);
  });

  it('reads no further page once the deadline passed (X7-8)', async () => {
    let page = 0;
    const send = vi.spyOn(RDSClient.prototype, 'send').mockImplementation(async (cmd: unknown) =>
      cmd instanceof DescribeDBProxyTargetsCommand
        ? later(2_000, () => ({ Targets: [], Marker: `m${++page}` }))
        : {}
    );
    const { inner } = await underDeadline(1_000, () =>
      new RDSDBProxyTargetGroupProvider().update(
        'TG',
        ARN,
        'AWS::RDS::DBProxyTargetGroup',
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1', 'c2'] },
        { DBProxyName: 'Proxy', TargetGroupName: 'default', DBClusterIdentifiers: ['c1'] }
      )
    );
    expect(await caught(inner)).toBeInstanceOf(Error);
    expect(sent(send, RegisterDBProxyTargetsCommand)).toHaveLength(1);
    expect(sent(send, DescribeDBProxyTargetsCommand)).toHaveLength(1);
  });
});

describe('Lake Formation deregister that failed (X6-12)', () => {
  const ARN = 'arn:aws:s3:::bucket';
  const SLR =
    'arn:aws:iam::123456789012:role/aws-service-role/lakeformation.amazonaws.com/AWSServiceRoleForLakeFormationDataAccess';

  it('registers nothing back over a location still registered, and keeps the refusal', async () => {
    ccSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof GetResourceCommand) {
        return { ResourceDescription: { Properties: JSON.stringify({ ResourceArn: ARN, RoleArn: SLR }) } };
      }
      if (cmd instanceof DeleteResourceCommand) return { ProgressEvent: { RequestToken: 'del' } };
      if (cmd instanceof GetResourceRequestStatusCommand) {
        return {
          ProgressEvent: { OperationStatus: 'FAILED', ErrorCode: 'InvalidRequest', StatusMessage: 'deregister refused' },
        };
      }
      return {};
    });
    const error = (await unbounded(() =>
      switchLakeFormationOffServiceLinkedRole(new CloudControlProvider(), {
        logicalId: 'Lf',
        physicalId: ARN,
        resourceType: 'AWS::LakeFormation::Resource',
        properties: { ResourceArn: ARN, UseServiceLinkedRole: false, RoleArn: 'arn:aws:iam::123456789012:role/own' },
        previousProperties: { ResourceArn: ARN, UseServiceLinkedRole: true },
        log: providerLogger,
      })
    )) as Error;
    expect(error.message).toContain('deregister refused');
    expect(sent(ccSend, CreateResourceCommand)).toHaveLength(0);
  });
});

describe('VPN gateway swap whose detach is answered past the deadline (X6-5)', () => {
  it('finishes the swap and returns the new attachment id', async () => {
    const attached: Record<string, string> = { 'vgw-old': 'attached', 'vgw-new': 'detached' };
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DetachVpnGatewayCommand) {
        return later(5_000, () => {
          attached[cmd.input.VpnGatewayId!] = 'detached';
          return {};
        });
      }
      if (cmd instanceof AttachVpnGatewayCommand) attached[cmd.input.VpnGatewayId!] = 'attached';
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        const id = cmd.input.VpnGatewayIds![0]!;
        return { VpnGateways: [{ VpnGatewayId: id, VpcAttachments: [{ VpcId: 'vpc-1', State: attached[id] }] }] };
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new EC2Provider().updateVpcGatewayAttachment(
        'Attach',
        'vgw-old|vpc-1',
        'AWS::EC2::VPCGatewayAttachment',
        { VpcId: 'vpc-1', VpnGatewayId: 'vgw-new' },
        { VpcId: 'vpc-1', VpnGatewayId: 'vgw-old' }
      )
    );
    // The whole swap landed: the record must name the new gateway.
    expect(await inner).toMatchObject({ physicalId: expect.stringContaining('vgw-new') });
    expect(attached).toEqual({ 'vgw-old': 'detached', 'vgw-new': 'attached' });
  });

  const swap = () =>
    new EC2Provider().updateVpcGatewayAttachment(
      'Attach',
      'vgw-old|vpc-1',
      'AWS::EC2::VPCGatewayAttachment',
      { VpcId: 'vpc-1', VpnGatewayId: 'vgw-new' },
      { VpcId: 'vpc-1', VpnGatewayId: 'vgw-old' }
    );

  it('sends no detach when the attachment preflight read crosses the deadline (X7-5)', async () => {
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        return later(5_000, () => ({
          VpnGateways: [{ VpnGatewayId: 'vgw-old', VpcAttachments: [{ VpcId: 'vpc-1', State: 'attached' }] }],
        }));
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, swap);
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ec2Send, DetachVpnGatewayCommand)).toHaveLength(0);
    expect(sent(ec2Send, AttachVpnGatewayCommand)).toHaveLength(0);
  });

  it('attaches no gateway when its preflight read crosses the deadline (X7-5)', async () => {
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        return later(5_000, () => ({ VpnGateways: [{ VpnGatewayId: 'vgw-new', VpcAttachments: [] }] }));
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, () =>
      new EC2Provider().updateVpcGatewayAttachment(
        'Attach',
        'igw-old|vpc-1',
        'AWS::EC2::VPCGatewayAttachment',
        { VpcId: 'vpc-1', VpnGatewayId: 'vgw-new' },
        { VpcId: 'vpc-1', InternetGatewayId: 'igw-old' }
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ec2Send, AttachVpnGatewayCommand)).toHaveLength(0);
  });

  it('a detach refused as already detaching took nothing off: the new gateway stays deadline-bound (X7-5)', async () => {
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DetachVpnGatewayCommand) throw refusal('IncorrectState', 'detaching');
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        // The earlier detach is still under way when the deadline passes.
        return later(5_000, () => ({
          VpnGateways: [{ VpnGatewayId: 'vgw-old', VpcAttachments: [{ VpcId: 'vpc-1', State: 'detaching' }] }],
        }));
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, async () => {
      // The preflight read answers at once.
      ec2Send.mockImplementationOnce(async () => ({
        VpnGateways: [{ VpnGatewayId: 'vgw-old', VpcAttachments: [{ VpcId: 'vpc-1', State: 'attached' }] }],
      }));
      return swap();
    });
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(ec2Send, AttachVpnGatewayCommand)).toHaveLength(0);
  });

  it('once the gateway refused as detaching reads detached, the swap finishes past the deadline (C8-1)', async () => {
    const attached: Record<string, string> = { 'vgw-old': 'attached', 'vgw-new': 'detached' };
    let reads = 0;
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DetachVpnGatewayCommand) throw refusal('IncorrectState', 'detaching');
      if (cmd instanceof AttachVpnGatewayCommand) attached[cmd.input.VpnGatewayId!] = 'attached';
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        const id = cmd.input.VpnGatewayIds![0]!;
        reads += 1;
        // The preflight answers at once; the wait's read settles the earlier
        // detach after the deadline.
        if (id === 'vgw-old' && reads > 1) {
          return later(5_000, () => {
            attached['vgw-old'] = 'detached';
            return { VpnGateways: [{ VpnGatewayId: id, VpcAttachments: [{ VpcId: 'vpc-1', State: 'detached' }] }] };
          });
        }
        return { VpnGateways: [{ VpnGatewayId: id, VpcAttachments: [{ VpcId: 'vpc-1', State: attached[id] }] }] };
      }
      return {};
    });
    const { inner } = await underDeadline(1_000, swap);
    expect(await inner).toMatchObject({ physicalId: expect.stringContaining('vgw-new') });
    expect(attached).toEqual({ 'vgw-old': 'detached', 'vgw-new': 'attached' });
  });

  it('an old gateway already off, a new attach accepted and its confirmation failing: the new one is detached and the old put back (X8-2)', async () => {
    const attached: Record<string, string> = { 'vgw-old': 'detached', 'vgw-new': 'detached' };
    let confirmFails = true;
    ec2Send.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DetachVpnGatewayCommand) attached[cmd.input.VpnGatewayId!] = 'detached';
      if (cmd instanceof AttachVpnGatewayCommand) attached[cmd.input.VpnGatewayId!] = 'attached';
      if (cmd instanceof DescribeVpnGatewaysCommand) {
        const id = cmd.input.VpnGatewayIds![0]!;
        if (id === 'vgw-new' && attached[id] === 'attached' && confirmFails) {
          confirmFails = false;
          throw refusal('UnauthorizedOperation', 'describe denied');
        }
        return { VpnGateways: [{ VpnGatewayId: id, VpcAttachments: [{ VpcId: 'vpc-1', State: attached[id] }] }] };
      }
      return {};
    });
    const error = await unbounded(swap);
    expect(String(error)).toContain('describe denied');
    expect(sent(ec2Send, DetachVpnGatewayCommand).map((c) => c.input.VpnGatewayId)).toEqual(['vgw-new']);
    expect(attached).toEqual({ 'vgw-old': 'attached', 'vgw-new': 'detached' });
  });
});

describe('Classic ELB update refused after the detach (X4-3)', () => {
  const proxy = (ports: string[]) => ({
    PolicyName: 'pp',
    PolicyType: 'ProxyProtocolPolicyType',
    Attributes: [{ Name: 'ProxyProtocol', Value: 'true' }],
    InstancePorts: ports,
  });
  const http = [{ LoadBalancerPort: '80', InstancePort: '80', Protocol: 'HTTP', PolicyNames: [] }];
  const PROVIDER = { cloudControlClient: { config: { region: async () => 'us-east-1' } } } as unknown as CloudControlProvider;
  const steps = (send: () => Promise<undefined>, calls: string[], warn = vi.fn(), failSet = false, slowRead = false) => {
    const live: ClassicElbAttachments = {
      backend: new Map([['80', ['pp']]]),
      listener: new Map([['80', []]]),
      stickiness: new Set(),
    };
    let sets = 0;
    const client: ClassicElbPolicyClient = {
      describe: async () => {
        if (slowRead) await later(5_000, () => undefined);
        calls.push('describe');
        return live;
      },
      setBackend: async (_n, port, names) => {
        calls.push(`setBackend ${port} [${names.join(',')}]`);
        if (failSet && ++sets > 1) throw new Error('policy gone');
      },
      setListener: async (_n, port, names) => {
        calls.push(`setListener ${port} [${names.join(',')}]`);
      },
      deletePolicy: async (_n, name) => {
        calls.push(`delete ${name}`);
      },
      referencePolicyAttributes: async () => undefined,
      destroy: () => undefined,
    };
    return runUpdateSteps(
      PROVIDER,
      {
        logicalId: 'Lb',
        physicalId: 'lb',
        resourceType: 'AWS::ElasticLoadBalancing::LoadBalancer',
        properties: { Policies: [proxy([])], Listeners: http },
        previousProperties: { Policies: [proxy(['80'])], Listeners: http },
        log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() } as unknown as ClassicElbDetachInput['log'],
      },
      send,
      async () => client
    );
  };

  it('puts the detached policies back and keeps the refusal', async () => {
    const calls: string[] = [];
    const refused = refusal('InvalidRequest', 'handler refused');
    const error = await unbounded(() => steps(async () => Promise.reject(refused), calls));
    expect(error).toBe(refused);
    expect(calls).toEqual(['describe', 'setBackend 80 []', 'setBackend 80 [pp]']);
  });

  it('keeps the refusal, warning, when the put-back fails too', async () => {
    const calls: string[] = [];
    const warn = vi.fn();
    const refused = refusal('InvalidRequest', 'handler refused');
    const error = await unbounded(() => steps(async () => Promise.reject(refused), calls, warn, true));
    expect(error).toBe(refused);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('putting back the detached Classic ELB policies failed too'));
  });

  it('puts nothing back over an update cdkd lost sight of', async () => {
    const calls: string[] = [];
    const lost = markWaitAbandoned(new Error('lost sight of the update'));
    const error = await unbounded(() => steps(async () => Promise.reject(lost), calls));
    expect(error).toBe(lost);
    expect(calls).toEqual(['describe', 'setBackend 80 []']);
  });

  it('a stop at the deadline during the preflight read detaches nothing', async () => {
    const calls: string[] = [];
    const send = vi.fn(async () => undefined);
    const { inner } = await underDeadline(1_000, () => steps(send, calls, vi.fn(), false, true));
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(calls).toEqual(['describe']);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('AutoScalingGroup traffic lists (X6-7, X7-1, X7-2)', () => {
  function asg(send: ReturnType<typeof vi.fn>): ASGProvider {
    const provider = new ASGProvider();
    const loose = provider as unknown as Record<string, unknown>;
    loose['getClient'] = () => ({ send });
    loose['waitForTargetGroupArnsConvergence'] = async () => undefined;
    return provider;
  }

  it('attaches a target group moved to TrafficSources in its own swap, past the deadline', async () => {
    const send = vi.fn(async (cmd: unknown) =>
      cmd instanceof DetachLoadBalancerTargetGroupsCommand ? later(5_000, () => ({})) : {}
    );
    const moved = [{ Identifier: 'tg-1', Type: 'elbv2' }];
    const { inner } = await underDeadline(1_000, () =>
      asg(send).applyTargetGroupArnsDiff('asg', [], ['tg-1'], undefined, [], moved)
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, AttachTrafficSourcesCommand).map((c) => c.input['TrafficSources'])).toEqual([
      moved,
    ]);
  });

  it('with nothing detached, the moved-in attach after a slow attach stops at the deadline (X7-2)', async () => {
    const absent = refusal('ValidationError', 'Trying to remove Target Groups that are not part of the group: tg-1');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof DetachLoadBalancerTargetGroupsCommand) throw absent;
      if (cmd instanceof AttachLoadBalancerTargetGroupsCommand) return later(5_000, () => ({}));
      return {};
    });
    const moved = [{ Identifier: 'tg-1', Type: 'elbv2' }];
    const { inner } = await underDeadline(1_000, () =>
      asg(send).applyTargetGroupArnsDiff('asg', ['tg-2'], ['tg-1'], undefined, [], moved)
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(send, AttachLoadBalancerTargetGroupsCommand)).toHaveLength(1);
    expect(sent(send, AttachTrafficSourcesCommand)).toHaveLength(0);
  });

  it("masks the group name in the failed put-back warning with the update's masker (X8-4)", async () => {
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof AttachLoadBalancersCommand) throw refusal('ValidationError', 'attach refused');
      return {};
    });
    const warnings: string[] = [];
    const provider = asg(send);
    const logger = (provider as unknown as { logger: { warn: (m: string) => void } }).logger;
    const spy = vi.spyOn(logger, 'warn').mockImplementation((m) => {
      warnings.push(m);
    });
    try {
      await unbounded(() =>
        provider.applyLoadBalancerNamesDiff('secret-asg', ['lb-new'], ['lb-old'], [], (t) =>
          t.split('secret-asg').join('***')
        )
      );
    } finally {
      spy.mockRestore();
    }
    expect(warnings.join('\n')).toMatch(/AutoScalingGroup \*\*\* load balancer change did not complete/);
    expect(warnings.join('\n')).not.toContain('secret-asg');
  });

  it('counts a member moved in from another list as attached at the TrafficSources step', async () => {
    const next = [
      { Identifier: 'tg-1', Type: 'elbv2' },
      { Identifier: 'tg-2', Type: 'elbv2' },
    ];
    const moved = trafficSourcesMovedIn(['tg-1', 'tg-9'], next, []);
    expect(moved).toEqual([{ Identifier: 'tg-1', Type: 'elbv2' }]);
    const send = vi.fn(async (_cmd: unknown) => ({}));
    await asg(send).applyTrafficSourcesDiff('asg', next, moved);
    expect(sent(send, AttachTrafficSourcesCommand).map((c) => c.input['TrafficSources'])).toEqual([
      [{ Identifier: 'tg-2', Type: 'elbv2' }],
    ]);
  });

  it('puts back the detached load balancers when the attach is refused, ordinary path', async () => {
    const refused = refusal('ValidationError', 'attach refused');
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof AttachLoadBalancersCommand && cmd.input.LoadBalancerNames?.[0] === 'lb-new') {
        throw refused;
      }
      return {};
    });
    const error = await unbounded(() =>
      asg(send).applyLoadBalancerNamesDiff('asg', ['lb-new'], ['lb-old'])
    );
    expect(error).toBe(refused);
    expect(sent(send, AttachLoadBalancersCommand).map((c) => c.input['LoadBalancerNames'])).toEqual([
      ['lb-new'],
      ['lb-old'],
    ]);
  });

  it('puts back an accepted detach batch when a later one is refused', async () => {
    const refused = refusal('ValidationError', 'detach refused');
    const absent = refusal('ValidationError', "Trying to remove Target Groups that are not part of the group: tg-x");
    const send = vi.fn(async (cmd: unknown) => {
      if (cmd instanceof DetachLoadBalancerTargetGroupsCommand) {
        const arns = cmd.input.TargetGroupARNs ?? [];
        if (arns.length > 1) throw absent;
        if (arns[0] === 'tg-b') throw refused;
      }
      return {};
    });
    const error = await unbounded(() =>
      asg(send).applyTargetGroupArnsDiff('asg', [], ['tg-a', 'tg-b'])
    );
    expect(error).toBe(refused);
    expect(sent(send, AttachLoadBalancerTargetGroupsCommand).map((c) => c.input['TargetGroupARNs'])).toEqual([
      ['tg-a'],
    ]);
  });

  it('an add-only list attaches nothing past the deadline', async () => {
    const send = vi.fn(async () => ({}));
    const { inner } = await underDeadline(1_000, async () => {
      await later(5_000, () => undefined);
      return asg(send).applyTargetGroupArnsDiff('asg', ['tg-new'], []);
    });
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('IAM instance profile role change (X6-11)', () => {
  it('adds the new role past the deadline once the old one was removed', async () => {
    iamSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof RemoveRoleFromInstanceProfileCommand ? later(5_000, () => ({})) : {}
    );
    const { inner } = await underDeadline(1_000, () =>
      new IAMInstanceProfileProvider().update(
        'Profile',
        'profile',
        'AWS::IAM::InstanceProfile',
        { Roles: ['new-role'] },
        { Roles: ['old-role'] }
      )
    );
    expect(isResourceDeadlineStop(await caught(inner))).toBe(true);
    expect(sent(iamSend, AddRoleToInstanceProfileCommand).map((c) => c.input['RoleName'])).toEqual(['new-role']);
  });

  it('puts the removed role back when the add is refused, and keeps the refusal (S7-2)', async () => {
    const refused = refusal('LimitExceeded', 'add refused');
    iamSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof AddRoleToInstanceProfileCommand && cmd.input.RoleName === 'new-role') throw refused;
      return {};
    });
    const error = await unbounded(() =>
      new IAMInstanceProfileProvider().update(
        'Profile',
        'profile',
        'AWS::IAM::InstanceProfile',
        { Roles: ['new-role'] },
        { Roles: ['old-role'] }
      )
    );
    expect((error as Error).message).toContain('add refused');
    expect(sent(iamSend, AddRoleToInstanceProfileCommand).map((c) => c.input['RoleName'])).toEqual([
      'new-role',
      'old-role',
    ]);
  });
});

describe('Route 53 record set group delete whose zone wait stops at the deadline (X6-14)', () => {
  it('reports the mutation refusal it was waiting out, not the stop', async () => {
    const refused = refusal('InvalidChangeBatch', 'HostedZone Z1 is marked disabled for mutation');
    const send = vi.fn(async (_cmd: unknown) => {
      throw refused;
    });
    const p = new Route53Provider();
    const loose = p as unknown as Record<string, unknown>;
    loose['getClient'] = () => ({ send, config: { region: async () => 'us-east-1' } });
    loose['findLiveRecordSet'] = async () => undefined;
    // The waiter itself stops at the deadline.
    loose['waitForAcceleratedRecoveryMutable'] = () =>
      later(5_000, () => {
        throw new ResourceDeadlineStoppedError();
      });
    const { inner } = await underDeadline(1_000, () =>
      p.deleteRecordSetGroup('Group', 'Z1|group', 'AWS::Route53::RecordSetGroup', {
        HostedZoneId: 'Z1',
        RecordSets: [{ Name: 'www.example.com.', Type: 'A', TTL: '300', ResourceRecords: ['192.0.2.1'] }],
      })
    );
    const error = (await caught(inner)) as Error;
    expect(error.message).toContain('is marked disabled for mutation');
    expect(sent(send, ChangeResourceRecordSetsCommand)).toHaveLength(1);
  });
});
