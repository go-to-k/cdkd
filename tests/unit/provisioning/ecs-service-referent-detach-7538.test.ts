/**
 * go-to-k/cdkd#7538: an ECS service keeps a removed LoadBalancers /
 * ServiceRegistries entry as CloudFormation does; when a LATER deploy deletes
 * the target group or Cloud Map service, the delete first detaches the stack's
 * holding service (ELB raises no refusal; Cloud Map refuses only while tasks
 * are registered). A service outside the stack, one whose template still
 * declares the key, one the same operation deletes and a retained one are
 * never touched; the detach sends the LIVE list minus the referent's entries.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { ecsSend, elbSend, sdSend, warn, clientRegion } = vi.hoisted(() => ({
  ecsSend: vi.fn(),
  elbSend: vi.fn(),
  sdSend: vi.fn(),
  warn: vi.fn(),
  clientRegion: { value: 'us-east-1' },
}));

vi.mock('@aws-sdk/client-ecs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-ecs')>()),
  ECSClient: vi.fn(() => ({ send: ecsSend, destroy: vi.fn() })),
}));
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: vi.fn(() => ({
    send: elbSend,
    config: { region: () => Promise.resolve(clientRegion.value) },
  })),
}));
vi.mock('@aws-sdk/client-servicediscovery', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-servicediscovery')>()),
  ServiceDiscoveryClient: vi.fn(() => ({
    send: sdSend,
    config: { region: () => Promise.resolve(clientRegion.value) },
  })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...args: unknown[]) => warn(...args),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: (...args: unknown[]) => warn(...args),
      error: vi.fn(),
    }),
  };
});

import { DescribeServicesCommand, ECSClient, UpdateServiceCommand } from '@aws-sdk/client-ecs';
import { DeleteTargetGroupCommand } from '@aws-sdk/client-elastic-load-balancing-v2';
import {
  DeleteServiceCommand,
  ListInstancesCommand,
  ResourceInUse,
} from '@aws-sdk/client-servicediscovery';
import { ELBv2Provider } from '../../../src/provisioning/providers/elbv2-provider.js';
import { ServiceDiscoveryProvider } from '../../../src/provisioning/providers/servicediscovery-provider.js';
import { INSTANCE_DRAIN_BUDGET_MS } from '../../../src/provisioning/providers/servicediscovery/service.js';
import { stackServicesHolding } from '../../../src/provisioning/providers/ecs/service-removal-keep.js';
import {
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';

const TG = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg/abc';
const TG2 = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/tg2/def';
const TG_OOB = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/oob/fff';
const SD_ID = 'srv-abc';
const SD = `arn:aws:servicediscovery:us-east-1:123456789012:service/${SD_ID}`;
const SVC_ARN = (name: string) => `arn:aws:ecs:us-east-1:123456789012:service/my-cluster/${name}`;
const LB = (tg: string, port = 80) => ({ ContainerName: 'web', ContainerPort: port, TargetGroupArn: tg });
const liveLb = (tg: string, port = 80) => ({ containerName: 'web', containerPort: port, targetGroupArn: tg });

const service = (
  name: string,
  properties: Record<string, unknown>,
  observed: Record<string, unknown>,
  extra: Partial<ResourceState> = {}
): ResourceState =>
  ({
    resourceType: 'AWS::ECS::Service',
    physicalId: SVC_ARN(name),
    properties: { Cluster: 'my-cluster', ...properties },
    observedProperties: { Cluster: 'my-cluster', ...observed },
    ...extra,
  }) as ResourceState;

const deployView = (records: Record<string, ResourceState>, deleting: string[] = []) =>
  deployStackRecordsView(records, { ...records }, new Set(deleting));

/** What ECS holds per service name; UpdateService writes it, DescribeServices reads it. */
let live: Record<string, { status: string; loadBalancers?: unknown[]; serviceRegistries?: unknown[] }>;

const updates = () =>
  ecsSend.mock.calls.map(([c]) => c).filter((c) => c instanceof UpdateServiceCommand);

const deleteTg = (arn = TG) =>
  new ELBv2Provider().delete('Tg', arn, 'AWS::ElasticLoadBalancingV2::TargetGroup', {});
const deleteSd = () =>
  new ServiceDiscoveryProvider().delete('Sd', SD_ID, 'AWS::ServiceDiscovery::Service', {});

beforeEach(() => {
  vi.clearAllMocks();
  clientRegion.value = 'us-east-1';
  live = {};
  ecsSend.mockImplementation(async (command: unknown) => {
    if (command instanceof DescribeServicesCommand) {
      const name = command.input.services![0]!;
      return { services: live[name] ? [{ serviceName: name, ...live[name] }] : [] };
    }
    if (command instanceof UpdateServiceCommand) {
      // Yield so two concurrent detaches would interleave without the lock.
      await new Promise((resolve) => setImmediate(resolve));
      const entry = live[command.input.service!]!;
      if (command.input.loadBalancers) entry.loadBalancers = command.input.loadBalancers;
      if (command.input.serviceRegistries) entry.serviceRegistries = command.input.serviceRegistries;
      return {};
    }
    return {};
  });
  elbSend.mockResolvedValue({});
  sdSend.mockResolvedValue({});
});

describe('stackServicesHolding (go-to-k/cdkd#7538)', () => {
  it('names only a surviving, unretained stack service holding the referent as a kept removal', () => {
    const records = {
      Kept: service('kept', {}, { LoadBalancers: [LB(TG)], ServiceRegistries: [{ RegistryArn: SD }] }),
      Declared: service('declared', { LoadBalancers: [LB(TG)] }, { LoadBalancers: [LB(TG)] }),
      Other: service('other', {}, { LoadBalancers: [LB(TG2)] }),
      Going: service('going', {}, { LoadBalancers: [LB(TG)] }),
      Retained: service('retained', {}, { LoadBalancers: [LB(TG)] }, { deletionPolicy: 'Retain' }),
      Redacted: service('redacted', {}, { LoadBalancers: '***' }),
    };
    withStackRecords(deployView(records, ['Going']), () => {
      expect(stackServicesHolding({ kind: 'target-group', arn: TG }).map((s) => s.logicalId)).toEqual([
        'Kept',
      ]);
      expect(stackServicesHolding({ kind: 'registry', id: SD_ID }).map((s) => s.logicalId)).toEqual([
        'Kept',
      ]);
    });
    // No bound view (outside an operation), and a destroy (nothing survives): none.
    expect(stackServicesHolding({ kind: 'target-group', arn: TG })).toEqual([]);
    withStackRecords(destroyStackRecordsView(records), () => {
      expect(stackServicesHolding({ kind: 'target-group', arn: TG })).toEqual([]);
    });
  });
});

describe('target group delete (go-to-k/cdkd#7538)', () => {
  it('detaches from the LIVE list, keeping an out-of-band entry, then deletes', async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81)] }) };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG), liveLb(TG2, 81), liveLb(TG_OOB, 82)] };
    await withStackRecords(deployView(records), () => deleteTg());
    expect(updates()).toHaveLength(1);
    expect(updates()[0]!.input).toEqual({
      service: 'svc',
      cluster: 'my-cluster',
      loadBalancers: [liveLb(TG2, 81), liveLb(TG_OOB, 82)],
    });
    expect(elbSend.mock.calls.some(([c]) => c instanceof DeleteTargetGroupCommand)).toBe(true);
    // The record drops the detached entry from its own stored list.
    expect(records.Svc.observedProperties?.['LoadBalancers']).toEqual([LB(TG2, 81)]);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Svc \(AWS::ECS::Service\): detached/));
  });

  it('targets the deleting client region', async () => {
    clientRegion.value = 'eu-west-1';
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG)] }) };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG)] };
    await withStackRecords(deployView(records), () => deleteTg());
    expect(vi.mocked(ECSClient)).toHaveBeenCalledWith(expect.objectContaining({ region: 'eu-west-1' }));
  });

  it('serializes two concurrent target group deletes on one service, ending with neither', async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81)] }) };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG), liveLb(TG2, 81)] };
    const view = deployView(records);
    await withStackRecords(view, () => Promise.all([deleteTg(TG), deleteTg(TG2)]));
    expect(live['svc']!.loadBalancers).toEqual([]);
    expect(records.Svc.observedProperties?.['LoadBalancers']).toEqual([]);
  });

  it("filters the previous detach's answered list, not a stale DescribeServices", async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81)] }) };
    // DescribeServices keeps answering the pre-detach list; UpdateService answers what it applied.
    ecsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeServicesCommand) {
        return { services: [{ serviceName: 'svc', status: 'ACTIVE', loadBalancers: [liveLb(TG), liveLb(TG2, 81)] }] };
      }
      if (command instanceof UpdateServiceCommand) {
        return { service: { loadBalancers: command.input.loadBalancers } };
      }
      return {};
    });
    await withStackRecords(deployView(records), () => Promise.all([deleteTg(TG), deleteTg(TG2)]));
    expect(updates().map((c) => c.input.loadBalancers)).toEqual([[liveLb(TG2, 81)], []]);
  });

  it('uses a recent detach answer for a later, sequential delete, and re-reads once it is old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81), LB(TG_OOB, 82)] }) };
      const stale = [liveLb(TG), liveLb(TG2, 81), liveLb(TG_OOB, 82)];
      ecsSend.mockImplementation(async (command: unknown) => {
        if (command instanceof DescribeServicesCommand) {
          return { services: [{ serviceName: 'svc', status: 'ACTIVE', loadBalancers: stale }] };
        }
        if (command instanceof UpdateServiceCommand) {
          return { service: { loadBalancers: command.input.loadBalancers } };
        }
        return {};
      });
      const view = deployView(records);
      await withStackRecords(view, () => deleteTg(TG));
      await withStackRecords(view, () => deleteTg(TG2));
      expect(updates().map((c) => c.input.loadBalancers)).toEqual([
        [liveLb(TG2, 81), liveLb(TG_OOB, 82)],
        [liveLb(TG_OOB, 82)],
      ]);
      vi.setSystemTime(Date.now() + 120_000);
      // Past the TTL, the same operation re-reads the live list.
      const describes = () =>
        ecsSend.mock.calls.filter(([c]) => c instanceof DescribeServicesCommand).length;
      const before = describes();
      await withStackRecords(view, () => deleteTg(TG_OOB));
      expect(describes()).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cached lists of one service apart per key', async () => {
    const records = {
      Svc: service('svc', {}, { LoadBalancers: [LB(TG)], ServiceRegistries: [{ RegistryArn: SD }] }),
    };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG)], serviceRegistries: [{ registryArn: SD }] };
    await withStackRecords(deployView(records), () => Promise.all([deleteTg(TG), deleteSd()]));
    const inputs = updates().map((c) => c.input);
    expect(inputs).toHaveLength(2);
    expect(Object.keys(inputs[0]!).filter((k) => /^(load|serviceReg)/.test(k))).toHaveLength(1);
    // The later one also sends the list the first one changed (go-to-k/cdkd#9349).
    expect(inputs[1]).toMatchObject({ loadBalancers: [], serviceRegistries: [] });
  });

  it('caches what UpdateService answered, not only what it sent', async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81)] }) };
    ecsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeServicesCommand) {
        return { services: [{ serviceName: 'svc', status: 'ACTIVE', loadBalancers: [liveLb(TG), liveLb(TG2, 81)] }] };
      }
      if (command instanceof UpdateServiceCommand) {
        // AWS holds one more entry than was sent (attached out of band meanwhile).
        return { service: { loadBalancers: [...command.input.loadBalancers!, liveLb(TG_OOB, 82)] } };
      }
      return {};
    });
    await withStackRecords(deployView(records), () => Promise.all([deleteTg(TG), deleteTg(TG2)]));
    expect(updates()[1]!.input.loadBalancers).toEqual([liveLb(TG_OOB, 82)]);
  });

  it('sends nothing to ECS when no stack service holds it', async () => {
    const records = { Svc: service('svc', { LoadBalancers: [LB(TG)] }, { LoadBalancers: [LB(TG)] }) };
    await withStackRecords(deployView(records), () => deleteTg());
    expect(ecsSend).not.toHaveBeenCalled();
    expect(elbSend.mock.calls.some(([c]) => c instanceof DeleteTargetGroupCommand)).toBe(true);
  });

  it('sends no update when the live service no longer holds it', async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG)] }) };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [] };
    await withStackRecords(deployView(records), () => deleteTg());
    expect(updates()).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('still deletes, warning, when the detach fails', async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG)] }) };
    ecsSend.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
    await withStackRecords(deployView(records), () => deleteTg());
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not detach.*AccessDeniedException/));
    expect(elbSend.mock.calls.some(([c]) => c instanceof DeleteTargetGroupCommand)).toBe(true);
  });

  it('skips a holding service that is gone or draining and detaches the next one', async () => {
    const records = {
      A: service('a', {}, { LoadBalancers: [LB(TG)] }),
      B: service('b', {}, { LoadBalancers: [LB(TG)] }),
      C: service('c', {}, { LoadBalancers: [LB(TG)] }),
    };
    live['b'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG)] };
    live['c'] = { status: 'DRAINING', loadBalancers: [liveLb(TG)] };
    // `a` is missing; `b` answers ServiceNotActive on its update.
    let first = true;
    const base = ecsSend.getMockImplementation()!;
    ecsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof UpdateServiceCommand && first) {
        first = false;
        throw Object.assign(new Error('not active'), { name: 'ServiceNotActiveException' });
      }
      return base(command);
    });
    await withStackRecords(deployView(records), () => deleteTg());
    expect(updates().map((c) => c.input.service)).toEqual(['b']);
    expect(warn).not.toHaveBeenCalled();
    expect(records.B.observedProperties?.['LoadBalancers']).toEqual([LB(TG)]);
  });

  it("records the detach on a rollback replay's view too", async () => {
    const records = { Svc: service('svc', {}, { LoadBalancers: [LB(TG)] }) };
    live['svc'] = { status: 'ACTIVE', loadBalancers: [liveLb(TG)] };
    await withStackRecords(replayStackRecordsView(records), () => deleteTg());
    expect(records.Svc.observedProperties?.['LoadBalancers']).toEqual([]);
  });
});

describe('two detaches of one service in a run (go-to-k/cdkd#9349)', () => {
  type Lists = { loadBalancers: unknown[]; serviceRegistries: unknown[] };
  const START: Lists = {
    loadBalancers: [liveLb(TG), liveLb(TG2, 81), liveLb(TG_OOB, 82)],
    serviceRegistries: [{ registryArn: SD }],
  };
  /** How ECS treats each update after the first: what it builds on, answers, or refuses. */
  const ECS = {
    'uses its current copy': {},
    'builds from the older copy': { older: true },
    'answers with the older lists': { answersOlder: true },
    'ignores a sent list once': { ignores: 1 },
    'ignores a sent list every time': { ignores: Infinity },
    'refuses the update': { refuses: true },
    'answers with the older lists and refuses the correction': {
      answersOlder: true,
      refusesCorrection: true,
    },
  } as const;
  const DETACHES = {
    'the registry alone': [deleteSd],
    'a target group alone': [() => deleteTg(TG)],
    'the registry, then a target group': [deleteSd, () => deleteTg(TG)],
    'a target group, then the registry': [() => deleteTg(TG), deleteSd],
    'one target group, then another': [() => deleteTg(TG), () => deleteTg(TG2)],
  } as const;

  const DETACHED: Readonly<Record<keyof typeof DETACHES, readonly string[]>> = {
    'the registry alone': [SD],
    'a target group alone': [TG],
    'the registry, then a target group': [SD, TG],
    'a target group, then the registry': [TG, SD],
    'one target group, then another': [TG, TG2],
  };

  const run = async (
    how: keyof typeof ECS,
    what: keyof typeof DETACHES,
    between = async () => {},
    then: Array<() => Promise<unknown>> = []
  ) => {
    const behavior: {
      older?: true;
      answersOlder?: true;
      ignores?: number;
      refuses?: true;
      refusesCorrection?: true;
    } = ECS[how];
    let current = START;
    let older = START;
    let ignores = behavior.ignores ?? 0;
    let sent = 0;
    ecsSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeServicesCommand) {
        return { services: [{ status: 'ACTIVE', ...current }] };
      }
      const { loadBalancers, serviceRegistries } = (command as UpdateServiceCommand).input;
      const later = sent++ > 0;
      if ((later && behavior.refuses) || (sent === 3 && behavior.refusesCorrection)) {
        throw Object.assign(new Error('x'), { name: 'ServerException' });
      }
      const before = current;
      current = {
        ...(later && behavior.older ? older : current),
        ...(loadBalancers && { loadBalancers }),
        ...(serviceRegistries && { serviceRegistries }),
      };
      if (later && ignores-- > 0) current = START;
      older = before;
      return { service: later && behavior.answersOlder ? older : current };
    });
    const records = {
      Svc: service('svc', {}, { LoadBalancers: [LB(TG), LB(TG2, 81)], ServiceRegistries: [{ RegistryArn: SD }] }),
    };
    const view = deployView(records);
    for (const [i, detach] of [...DETACHES[what], ...then].entries()) {
      if (i > 0) await between();
      await withStackRecords(view, detach);
    }
    return { records, current, inputs: updates().map((c) => c.input) };
  };
  const targetGroups = (lists: Lists) =>
    lists.loadBalancers.map((l) => (l as { targetGroupArn: string }).targetGroupArn);

  const rows = (Object.keys(ECS) as Array<keyof typeof ECS>).flatMap((how) =>
    (Object.keys(DETACHES) as Array<keyof typeof DETACHES>).map((what) => [how, what] as const)
  );
  it('covers the whole table', () => expect(rows).toHaveLength(35));

  it.each(rows)('ECS %s: %s', async (how, what) => {
    const { records, current, inputs } = await run(how, what);
    const two = DETACHES[what].length === 2;
    const showsItAgain = two && (how.startsWith('answers') || how.startsWith('ignores'));
    // One request per detach, and one correction only when an answer shows a detached entry.
    expect(inputs).toHaveLength(DETACHES[what].length + (showsItAgain ? 1 : 0));
    const stuck = two && how === 'ignores a sent list every time';
    const uncorrected = two && how.endsWith('refuses the correction');
    expect(warn.mock.calls.some(([m]) => /ECS still shows/.test(String(m)))).toBe(stuck || uncorrected);
    const lastRefused = two && how === 'refuses the update';
    const done = lastRefused ? DETACHED[what].slice(0, -1) : DETACHED[what];
    // Every detach ECS accepted is recorded, whatever happened to its correction.
    expect(records.Svc.observedProperties).toMatchObject({
      LoadBalancers: [LB(TG), LB(TG2, 81)].filter((lb) => !done.includes(lb.TargetGroupArn)),
      ServiceRegistries: done.includes(SD) ? [] : [{ RegistryArn: SD }],
    });
    if (stuck) return;
    expect(targetGroups(current)).toEqual([TG, TG2, TG_OOB].filter((arn) => !done.includes(arn)));
    expect(current.serviceRegistries).toHaveLength(done.includes(SD) ? 0 : 1);
    expect(warn.mock.calls.some(([m]) => /Could not detach/.test(String(m)))).toBe(lastRefused);
  });

  it('sends a single detach once more when its own answer still shows the entry', async () => {
    const base = ecsSend.getMockImplementation()!;
    live['svc'] = { status: 'ACTIVE', serviceRegistries: [{ registryArn: SD }] };
    let first = true;
    ecsSend.mockImplementation(async (command: unknown) => {
      await base(command);
      if (!(command instanceof UpdateServiceCommand)) return base(command);
      const shown = first ? [{ registryArn: SD }] : [];
      first = false;
      return { service: { serviceRegistries: shown } };
    });
    const records = { Svc: service('svc', {}, { ServiceRegistries: [{ RegistryArn: SD }] }) };
    await withStackRecords(deployView(records), () => deleteSd());
    expect(updates().map((c) => c.input.serviceRegistries)).toEqual([[], []]);
    expect(warn.mock.calls.some(([m]) => /ECS still shows/.test(String(m)))).toBe(false);
  });

  it('never sends back an entry ECS kept showing', async () => {
    const { inputs } = await run(
      'ignores a sent list every time',
      'the registry, then a target group',
      undefined,
      [() => deleteTg(TG2)]
    );
    expect(inputs).toHaveLength(5);
    for (const { loadBalancers, serviceRegistries } of inputs.slice(1)) {
      expect(serviceRegistries).toEqual([]);
      expect(loadBalancers!.map((l) => l.targetGroupArn)).not.toContain(TG);
    }
  });

  it('past 60 s it leaves the other list alone, and still corrects an answer that brings it back', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const wait = async () => void vi.setSystemTime(Date.now() + 61_000);
      const fresh = await run('uses its current copy', 'the registry, then a target group', wait);
      expect(fresh.inputs).toHaveLength(2);
      expect(fresh.inputs[1]).not.toHaveProperty('serviceRegistries');
      ecsSend.mockClear();
      const stale = await run('builds from the older copy', 'the registry, then a target group', wait);
      expect(stale.inputs).toHaveLength(3);
      expect(stale.current.serviceRegistries).toEqual([]);
      expect(targetGroups(stale.current)).toEqual([TG2, TG_OOB]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cloud Map service delete (go-to-k/cdkd#7538)', () => {
  const refusal = () =>
    new ResourceInUse({
      message:
        'Service contains registered instances; delete the instances before deleting the service',
      $metadata: {},
    });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** `ListInstances` answers `counts` in turn (the last repeating); the first delete is refused. */
  const cloudMap = (counts: number[], refuseAlways = false) => {
    let lists = 0;
    let deletes = 0;
    sdSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DeleteServiceCommand) {
        deletes++;
        if (deletes === 1 || refuseAlways) throw refusal();
        return {};
      }
      if (command instanceof ListInstancesCommand) {
        const n = counts[Math.min(lists++, counts.length - 1)]!;
        return { Instances: Array.from({ length: n }, () => ({})) };
      }
      return {};
    });
  };
  const sdHolder = () => ({ Svc: service('svc', {}, { ServiceRegistries: [{ RegistryArn: SD }] }) });

  it('detaches, waits for the tasks to deregister on the refusal, then deletes once more', async () => {
    vi.useFakeTimers();
    const records = sdHolder();
    live['svc'] = { status: 'ACTIVE', serviceRegistries: [{ registryArn: SD }] };
    cloudMap([1, 0]);
    const done = withStackRecords(deployView(records), () => deleteSd());
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(updates()[0]!.input).toEqual({ service: 'svc', cluster: 'my-cluster', serviceRegistries: [] });
    expect(sdSend.mock.calls.filter(([c]) => c instanceof ListInstancesCommand)).toHaveLength(2);
    expect(sdSend.mock.calls.filter(([c]) => c instanceof DeleteServiceCommand)).toHaveLength(2);
    expect(records.Svc.observedProperties?.['ServiceRegistries']).toEqual([]);
  });

  it('reports the refusal once the drain budget runs out', async () => {
    vi.useFakeTimers();
    live['svc'] = { status: 'ACTIVE', serviceRegistries: [{ registryArn: SD }] };
    cloudMap([1], true);
    const done = withStackRecords(deployView(sdHolder()), () => deleteSd());
    const outcome = expect(done).rejects.toThrow(/Failed to delete service discovery service Sd/);
    await vi.advanceTimersByTimeAsync(INSTANCE_DRAIN_BUDGET_MS + 10_000);
    await outcome;
    expect(sdSend.mock.calls.filter(([c]) => c instanceof DeleteServiceCommand)).toHaveLength(2);
  });

  it('lets the refusal stand when it detached nothing', async () => {
    cloudMap([1], true);
    await expect(withStackRecords(deployView({}), () => deleteSd())).rejects.toThrow(
      /Failed to delete service discovery service Sd/
    );
    expect(ecsSend).not.toHaveBeenCalled();
    expect(sdSend.mock.calls.some(([c]) => c instanceof ListInstancesCommand)).toBe(false);
  });
});
