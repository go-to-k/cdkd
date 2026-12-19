/**
 * go-to-k/cdkd#8649 -- the Cloud Control delete runs what an SDK provider's
 * delete runs first. A cc-api record of an `sdk-coverage` sticky-exempt type
 * is deleted through Cloud Control (the exemption flips only with a template
 * bag, which no delete carries, #8640), so a step the SDK delete takes on
 * another resource -- the #7603 pipe detach of a leaving KMS key, the #7538
 * ECS service detach of a target group or Cloud Map service -- was skipped.
 *
 * Generated over the population: every `sdk-coverage` type has exactly one
 * row in `SDK_PRE_DELETE_PARITY`, so a new exemption cannot land without
 * saying what its Cloud Control delete does about the SDK delete's steps;
 * every row's dispatch is checked; and the Cloud Control delete of every
 * `cc-runs` step type runs its step before the delete, in the Cloud Control
 * client's region.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';

const { order, pipesSend, kmsSend, ccSend, ccRegion, detachHolders, drain, sdConfigs } =
  vi.hoisted(() => ({
    order: [] as string[],
    pipesSend: vi.fn(),
    kmsSend: vi.fn(),
    ccSend: vi.fn(),
    ccRegion: { value: 'us-east-1' },
    detachHolders: vi.fn(),
    drain: vi.fn(),
    sdConfigs: [] as Array<Record<string, unknown>>,
  }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: ccSend, config: { region: () => Promise.resolve(ccRegion.value) } },
  }),
}));
vi.mock('@aws-sdk/client-pipes', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-pipes')>('@aws-sdk/client-pipes');
  return {
    ...actual,
    PipesClient: vi.fn(() => ({
      send: pipesSend,
      config: { region: () => Promise.resolve(ccRegion.value) },
    })),
  };
});
vi.mock('@aws-sdk/client-kms', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-kms')>('@aws-sdk/client-kms');
  return {
    ...actual,
    KMSClient: class {
      send = kmsSend;
      config = { region: () => Promise.resolve(ccRegion.value) };
      destroy = vi.fn();
    },
  };
});
vi.mock('@aws-sdk/client-servicediscovery', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-servicediscovery')>(
    '@aws-sdk/client-servicediscovery'
  );
  return {
    ...actual,
    ServiceDiscoveryClient: class {
      constructor(config: Record<string, unknown>) {
        sdConfigs.push(config);
      }
      send = vi.fn();
      destroy = vi.fn();
    },
  };
});
vi.mock('../../../src/provisioning/providers/ecs/service-removal-keep.js', async (orig) => ({
  ...(await orig<object>()),
  detachKeptServiceHolders: detachHolders,
}));
vi.mock('../../../src/provisioning/providers/servicediscovery/service.js', async (orig) => ({
  ...(await orig<object>()),
  waitForInstancesDrained: drain,
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { STICKY_CC_MIGRATION_EXEMPT } from '../../../src/provisioning/provider-registry/sticky-exempt.js';
import {
  SDK_PRE_DELETE_PARITY,
  runCcPreDeleteStep,
} from '../../../src/provisioning/cloud-control/sdk-pre-delete-parity.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';

const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';
const ROLE = 'arn:aws:iam::123456789012:role/pipe';
const TG_ARN =
  'arn:aws:elasticloadbalancing:eu-west-1:123456789012:targetgroup/tg/0123456789abcdef';

const SDK_COVERAGE = [...STICKY_CC_MIGRATION_EXEMPT]
  .filter(([, entry]) => entry.mode === 'sdk-coverage')
  .map(([type]) => type)
  .sort();

/** The `cc-runs` rows with a step this module dispatches. */
const STEP_TYPES = [...SDK_PRE_DELETE_PARITY]
  .filter(([, row]) => row.kind === 'cc-runs' && 'step' in row)
  .map(([type]) => type);

function newProvider(): CloudControlProvider {
  const provider = new CloudControlProvider();
  (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = () =>
    Promise.resolve();
  return provider;
}

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  sdConfigs.length = 0;
  ccRegion.value = 'us-east-1';
  ccSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    order.push(cmd.constructor.name);
    if (cmd.constructor.name === 'DeleteResourceCommand') {
      return { ProgressEvent: { RequestToken: 'tok-1' } };
    }
    if (cmd.constructor.name === 'GetResourceRequestStatusCommand') {
      return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
    }
    return {};
  });
  kmsSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    order.push(cmd.constructor.name);
    return cmd.constructor.name === 'DescribeKeyCommand'
      ? { KeyMetadata: { KeyState: 'PendingDeletion' } }
      : {};
  });
  detachHolders.mockImplementation(async () => {
    order.push('detachKeptServiceHolders');
    return 0;
  });
  drain.mockImplementation(async () => {
    order.push('waitForInstancesDrained');
  });
});

describe('SDK_PRE_DELETE_PARITY covers every sdk-coverage type (#8649)', () => {
  it('has exactly one row per sdk-coverage sticky-exempt type, and no other', () => {
    // A floor, so an empty filter cannot pass vacuously.
    expect(SDK_COVERAGE.length).toBeGreaterThanOrEqual(60);
    expect([...SDK_PRE_DELETE_PARITY.keys()].sort()).toEqual(SDK_COVERAGE);
  });

  it('names a tracked issue for every gap and an existing file for every cc-runs path', () => {
    for (const [type, row] of SDK_PRE_DELETE_PARITY) {
      if (row.kind === 'gap') expect(row.issue, type).toBeGreaterThan(0);
      if (row.kind === 'cc-runs' && 'where' in row) {
        const file = /cloud-control\/[\w-]+\.ts/.exec(row.where)?.[0] ?? 'cloud-control/delete.ts';
        expect(existsSync(join(__dirname, '../../../src/provisioning', file)), type).toBe(true);
      }
    }
  });

  it('the step types include the KMS key and both #7538 referents', () => {
    expect(STEP_TYPES.sort()).toEqual([
      'AWS::ElasticLoadBalancingV2::TargetGroup',
      'AWS::KMS::Key',
      'AWS::ServiceDiscovery::Service',
    ]);
  });

  it.each(SDK_COVERAGE)('%s: the dispatcher runs a step exactly when the row has one', async (type) => {
    // A records view holding one pipe that keeps the key, so the KMS step reads it.
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribePipeCommand'
        ? { Name: 'p', RoleArn: ROLE, CurrentState: 'RUNNING', KmsKeyIdentifier: 'other-key' }
        : { Pipes: [] }
    );
    const pipe = {
      physicalId: 'p',
      resourceType: 'AWS::Pipes::Pipe',
      properties: { RoleArn: ROLE },
    } as ResourceState;
    const records = () => [['Pipe', pipe]] as Array<[string, ResourceState]>;
    await withStackRecords({ live: records, survivors: records, removing: () => [] }, () =>
      runCcPreDeleteStep(newProvider(), type, 'Res', TG_ARN)
    );
    const ran = detachHolders.mock.calls.length > 0 || pipesSend.mock.calls.length > 0;
    expect(ran).toBe(STEP_TYPES.includes(type));
  });
});

describe('the Cloud Control delete runs the step before the delete (#8649)', () => {
  it('a cc-api KMS key detaches a pipe keeping it as a removed KmsKeyIdentifier, then is deleted', async () => {
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
      order.push(cmd.constructor.name);
      if (cmd.constructor.name === 'DescribePipeCommand') {
        return {
          Name: 'p',
          RoleArn: ROLE,
          CurrentState: 'RUNNING',
          KmsKeyIdentifier: order.includes('UpdatePipeCommand') ? undefined : KEY_ID,
          LastModifiedTime: new Date(0),
        };
      }
      if (cmd.constructor.name === 'ListPipesCommand') return { Pipes: [{ Name: 'p' }] };
      return { LastModifiedTime: new Date(0), CurrentState: 'RUNNING' };
    });
    const pipe = {
      physicalId: 'p',
      resourceType: 'AWS::Pipes::Pipe',
      properties: { Source: 's', Target: 't', RoleArn: ROLE },
    } as ResourceState;
    const dropped: Array<[string, string]> = [];
    const view = {
      live: () => [['Pipe', pipe]] as Array<[string, ResourceState]>,
      survivors: () => [['Pipe', pipe]] as Array<[string, ResourceState]>,
      removing: () => [],
      recordObservedDropped: (logicalId: string, key: string) => {
        dropped.push([logicalId, key]);
        return true;
      },
    };
    for (const properties of [{}, { PendingWindowInDays: 7 }]) {
      order.length = 0;
      await withStackRecords(view, () =>
        newProvider().delete('Key', KEY_ID, 'AWS::KMS::Key', properties, {
          expectedRegion: 'us-east-1',
        })
      );
      const update = order.indexOf('UpdatePipeCommand');
      const del = Math.max(
        order.indexOf('DeleteResourceCommand'),
        order.indexOf('ScheduleKeyDeletionCommand')
      );
      expect(update, JSON.stringify(order)).toBeGreaterThanOrEqual(0);
      expect(del, JSON.stringify(order)).toBeGreaterThan(update);
    }
    expect(dropped).toContainEqual(['Pipe', 'KmsKeyIdentifier']);
  });

  it('a cc-api KMS key in a stack without pipes makes no Pipes call', async () => {
    await withStackRecords(
      { live: () => [], survivors: () => [], removing: () => [] },
      () => newProvider().delete('Key', KEY_ID, 'AWS::KMS::Key', {}, { expectedRegion: 'us-east-1' })
    );
    expect(pipesSend).not.toHaveBeenCalled();
    expect(order).toContain('DeleteResourceCommand');
  });

  it('a cc-api target group detaches its kept ECS services in the Cloud Control region, then is deleted', async () => {
    ccRegion.value = 'eu-west-1';
    await newProvider().delete('Tg', TG_ARN, 'AWS::ElasticLoadBalancingV2::TargetGroup', {}, {
      expectedRegion: 'eu-west-1',
    });
    expect(detachHolders).toHaveBeenCalledTimes(1);
    const [referent, client] = detachHolders.mock.calls[0]!;
    expect(referent).toEqual({ kind: 'target-group', arn: TG_ARN });
    expect(await client.config.region()).toBe('eu-west-1');
    expect(order.indexOf('detachKeptServiceHolders')).toBeLessThan(
      order.indexOf('DeleteResourceCommand')
    );
  });

  it('a cc-api Cloud Map service detaches, waits for the drain in the Cloud Control region, then is deleted', async () => {
    ccRegion.value = 'eu-west-1';
    detachHolders.mockImplementation(async () => {
      order.push('detachKeptServiceHolders');
      return 1;
    });
    await newProvider().delete('Svc', 'srv-1', 'AWS::ServiceDiscovery::Service', {}, {
      expectedRegion: 'eu-west-1',
    });
    expect(detachHolders.mock.calls[0]![0]).toEqual({ kind: 'registry', id: 'srv-1' });
    expect(drain).toHaveBeenCalledTimes(1);
    expect(drain.mock.calls[0]![1]).toBe('srv-1');
    expect(sdConfigs.map((c) => c['region'])).toEqual(['eu-west-1']);
    expect(order).toEqual(
      expect.arrayContaining(['detachKeptServiceHolders', 'waitForInstancesDrained'])
    );
    expect(order.indexOf('waitForInstancesDrained')).toBeLessThan(
      order.indexOf('DeleteResourceCommand')
    );
  });

  it('a Cloud Map service gone during the drain wait leaves the outcome to the delete; another failure stops it', async () => {
    detachHolders.mockResolvedValue(1);
    drain.mockRejectedValueOnce(Object.assign(new Error('gone'), { name: 'ServiceNotFound' }));
    await newProvider().delete('Svc', 'srv-1', 'AWS::ServiceDiscovery::Service', {}, {
      expectedRegion: 'us-east-1',
    });
    expect(order).toContain('DeleteResourceCommand');
    order.length = 0;
    drain.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await expect(
      newProvider().delete('Svc', 'srv-1', 'AWS::ServiceDiscovery::Service', {}, {
        expectedRegion: 'us-east-1',
      })
    ).rejects.toThrow('denied');
    expect(order).not.toContain('DeleteResourceCommand');
  });

  it.each(STEP_TYPES)(
    '%s: a record another surviving record of the stack holds is left, with no step run',
    async (type) => {
      const id = type === 'AWS::KMS::Key' ? KEY_ID : TG_ARN;
      const holder = { physicalId: id, resourceType: type, provisionedBy: 'cc-api', properties: {} };
      const records = () => [['Holder', holder]] as unknown as Array<[string, ResourceState]>;
      await withStackRecords({ live: records, survivors: records, removing: () => [] }, () =>
        newProvider().delete('Res', id, type, {}, { expectedRegion: 'us-east-1' })
      );
      expect(pipesSend).not.toHaveBeenCalled();
      expect(detachHolders).not.toHaveBeenCalled();
      expect(order).not.toContain('DeleteResourceCommand');
    }
  );

  it('an unresolvable Cloud Control region is refused before any step call', async () => {
    ccRegion.value = '';
    detachHolders.mockResolvedValue(1);
    const pipe = {
      physicalId: 'p',
      resourceType: 'AWS::Pipes::Pipe',
      properties: { RoleArn: ROLE },
    } as ResourceState;
    const records = () => [['Pipe', pipe]] as Array<[string, ResourceState]>;
    await expect(
      withStackRecords({ live: records, survivors: records, removing: () => [] }, () =>
        runCcPreDeleteStep(newProvider(), 'AWS::KMS::Key', 'Key', KEY_ID)
      )
    ).rejects.toThrow(/could not\s+resolve the Cloud Control client's region/);
    await expect(
      runCcPreDeleteStep(newProvider(), 'AWS::ServiceDiscovery::Service', 'Svc', 'srv-1')
    ).rejects.toThrow(/could not\s+resolve/);
    expect(pipesSend).not.toHaveBeenCalled();
    expect(sdConfigs).toHaveLength(0);
    // A stack without pipes needs no region for the KMS step at all.
    await expect(
      withStackRecords({ live: () => [], survivors: () => [], removing: () => [] }, () =>
        runCcPreDeleteStep(newProvider(), 'AWS::KMS::Key', 'Key', KEY_ID)
      )
    ).resolves.toBeUndefined();
  });

  it('a Cloud Map service with nothing detached does not wait', async () => {
    await newProvider().delete('Svc', 'srv-1', 'AWS::ServiceDiscovery::Service', {}, {
      expectedRegion: 'us-east-1',
    });
    expect(detachHolders).toHaveBeenCalledTimes(1);
    expect(drain).not.toHaveBeenCalled();
    expect(sdConfigs).toHaveLength(0);
  });
});
