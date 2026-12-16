import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';
import {
  parseHttpCodes,
  planHealthWait,
  probeHost,
  targetGroupProbe,
  waitForDetachedTask,
  waitForTaskHealth,
} from '../../../src/local/detached-health.js';
import { getLogger } from '../../../src/utils/logger.js';

// go-to-k/cdkd#8403: `run-task --detach` waits until the task is healthy.

const { run } = vi.hoisted(() => ({ run: vi.fn<(args: string[]) => string>() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: (
    _command: string,
    args: string[],
    _opts: unknown,
    cb?: (err: unknown, result?: { stdout: string; stderr: string }) => void
  ) => {
    const done = (cb ?? _opts) as (err: unknown, result?: { stdout: string; stderr: string }) => void;
    try {
      done(null, { stdout: run(args), stderr: '' });
    } catch (err) {
      done(err);
    }
  },
}));

function container(over: Partial<ResolvedEcsContainer> = {}): ResolvedEcsContainer {
  return {
    name: 'app',
    image: { kind: 'public', uri: 'nginx:alpine' },
    environment: {},
    secrets: [],
    portMappings: [],
    mountPoints: [],
    dependsOn: [],
    links: [],
    essential: true,
    ulimits: [],
    warnings: [],
    ...over,
  } as ResolvedEcsContainer;
}

function task(containers: ResolvedEcsContainer[], resources: Record<string, unknown> = {}): ResolvedEcsTask {
  return {
    stack: {
      stackName: 'S1',
      displayName: 'S1',
      artifactId: 'S1',
      template: { Resources: { TD: { Type: 'AWS::ECS::TaskDefinition' }, ...resources } },
      dependencyNames: [],
    },
    taskDefinitionLogicalId: 'TD',
    resource: { Type: 'AWS::ECS::TaskDefinition' },
    family: 'fam',
    networkMode: 'bridge',
    containers,
    volumes: [],
    warnings: [],
  } as unknown as ResolvedEcsTask;
}

const healthCheck = { command: ['CMD-SHELL', 'true'] };

/** An ALB service registering container `app` on port 8080 in target group TG. */
function albResources(tg: Record<string, unknown> = {}, port: number | string = 8080) {
  return {
    Svc: {
      Type: 'AWS::ECS::Service',
      Properties: {
        TaskDefinition: { Ref: 'TD' },
        LoadBalancers: [{ ContainerName: 'app', ContainerPort: port, TargetGroupArn: { Ref: 'TG' } }],
      },
    },
    TG: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: { Protocol: 'HTTP', ...tg } },
  };
}

/** container name -> `docker inspect` answers, one per poll (the last repeats). */
let states: Record<string, string[]>;
const polls: Record<string, number> = {};

beforeEach(() => {
  states = {};
  for (const k of Object.keys(polls)) delete polls[k];
  run.mockReset();
  run.mockImplementation((args) => {
    const id = args.at(-1)!;
    if (args[0] === 'inspect') {
      const seq = states[id] ?? ['running 0'];
      const i = (polls[id] = (polls[id] ?? -1) + 1);
      return seq[Math.min(i, seq.length - 1)]!;
    }
    if (args[0] === 'logs') return `line one\nline two\u001b[2J`;
    return '';
  });
});

describe('parseHttpCodes', () => {
  it.each([
    ['200', [[200, 200]]],
    ['200,202', [[200, 200], [202, 202]]],
    ['200-299', [[200, 299]]],
    [' 200 - 204 ', [[200, 204]]],
  ])('%s', (value, ranges) => expect(parseHttpCodes(value)).toEqual(ranges));
  it.each(['', 'ok', '299-200', '2000', '200,'])('refuses %j', (value) =>
    expect(parseHttpCodes(value)).toBeUndefined()
  );
});

describe('target group lookup', () => {
  const app = container({ portMappings: [{ containerPort: 8080, protocol: 'tcp' }] });
  it('applies the ELB defaults: path /, traffic-port, code 200', () => {
    expect(targetGroupProbe(albResources(), 'TD', [app])).toEqual({
      probe: {
        containerName: 'app',
        targetGroup: 'TG',
        protocol: 'HTTP',
        containerPort: 8080,
        path: '/',
        codes: [[200, 200]],
        matcher: '200',
      },
    });
  });
  it('reads HealthCheckPath / Port / Protocol / Matcher', () => {
    const found = targetGroupProbe(
      albResources({
        HealthCheckPath: '/health',
        HealthCheckPort: '9090',
        HealthCheckProtocol: 'HTTPS',
        Matcher: { HttpCode: '200-299' },
      }),
      'TD',
      [app]
    );
    expect(found).toMatchObject({
      probe: { path: '/health', containerPort: 9090, protocol: 'HTTPS', codes: [[200, 299]] },
    });
  });
  it.each([
    ['no service runs the task definition', {}, /no ECS service/],
    ['the health check is disabled', albResources({ HealthCheckEnabled: false }), /disabled/],
    ['it is gRPC', albResources({ ProtocolVersion: 'GRPC' }), /gRPC/],
    ['the path is an intrinsic', albResources({ HealthCheckPath: { 'Fn::Sub': '/x' } }), /literal/],
    ['the container port is an intrinsic', albResources({}, { Ref: 'P' } as never), /not literal/],
    ['a service of another task definition', { ...albResources(), Svc: { Type: 'AWS::ECS::Service', Properties: { TaskDefinition: { Ref: 'Other' } } } }, /no ECS service/],
  ])('gives the reason when %s', (_label, resources, reason) => {
    const found = targetGroupProbe(resources as never, 'TD', [app]);
    expect('reason' in found && found.reason).toMatch(reason);
  });
  it('warns which target group it took when several match, preferring an essential container', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const resources = {
      Svc: {
        Type: 'AWS::ECS::Service',
        Properties: {
          TaskDefinition: { Ref: 'TD' },
          LoadBalancers: [
            { ContainerName: 'side', ContainerPort: 81, TargetGroupArn: { Ref: 'TG2' } },
            { ContainerName: 'app', ContainerPort: 8080, TargetGroupArn: { Ref: 'TG' } },
          ],
        },
      },
      TG: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: {} },
      TG2: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: {} },
    };
    const found = targetGroupProbe(resources, 'TD', [app, container({ name: 'side', essential: false })]);
    expect(found).toMatchObject({ probe: { targetGroup: 'TG', containerName: 'app' } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Several target groups .*Waiting on TG/));
    warn.mockRestore();
  });
  it('a container HealthCheck wins over the target group', () => {
    const t = task([container({ ...app, healthCheck })], albResources());
    expect(planHealthWait(t)).toEqual({ kind: 'container', containers: ['app'] });
    expect(planHealthWait(task([app], albResources()))).toMatchObject({ kind: 'target-group' });
    expect(planHealthWait(task([app]))).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/^no essential container defines a HealthCheck, and no ECS service/),
    });
  });
  it('has nothing to wait on when the checked port is not published', () => {
    expect(planHealthWait(task([container()], albResources()))).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/container app does not publish port 8080/),
    });
  });
  it('ignores the HealthCheck of a non-essential container', () => {
    const t = task([app, container({ name: 'side', essential: false, healthCheck })]);
    expect(planHealthWait(t).kind).toBe('none');
  });
  it.each([
    ['0.0.0.0', '127.0.0.1'],
    ['::', '::1'],
    ['127.0.0.1', '127.0.0.1'],
    ['192.168.1.5', '192.168.1.5'],
  ])('probes %s at %s', (bind, at) => expect(probeHost(bind)).toBe(at));
});

describe('waitForTaskHealth: container HealthCheck', () => {
  const started = [
    { name: 'app', id: 'c-app' },
    { name: 'side', id: 'c-side' },
  ];
  const t = task([container({ healthCheck }), container({ name: 'side', essential: false })]);
  const plan = { kind: 'container' as const, containers: ['app'] };
  const opts = { timeoutMs: 2000, containerHost: '127.0.0.1', intervalMs: 5 };
  it('returns once every watched container reports healthy', async () => {
    states['c-app'] = ['running 0 starting', 'running 0 starting', 'running 0 healthy'];
    await expect(waitForTaskHealth(t, started, plan, opts)).resolves.toEqual({
      status: 'healthy',
      source: 'container-health-check',
      containers: ['app'],
    });
    expect(polls['c-app']).toBe(2);
  });
  it('fails at once on unhealthy', async () => {
    states['c-app'] = ['running 0 unhealthy'];
    await expect(waitForTaskHealth(t, started, plan, opts)).resolves.toMatchObject({
      status: 'unhealthy',
      container: 'app',
    });
  });
  it('fails at once when an essential container exits', async () => {
    states['c-app'] = ['running 0 starting', 'exited 3 unhealthy'];
    await expect(waitForTaskHealth(t, started, plan, opts)).resolves.toMatchObject({
      status: 'exited',
      container: 'app',
      exitCode: 3,
    });
  });
  it('ignores a non-essential container exiting', async () => {
    states['c-side'] = ['exited 0'];
    states['c-app'] = ['running 0 starting', 'running 0 healthy'];
    await expect(waitForTaskHealth(t, started, plan, opts)).resolves.toMatchObject({ status: 'healthy' });
  });
  it('times out naming the container', async () => {
    states['c-app'] = ['running 0 starting'];
    await expect(
      waitForTaskHealth(t, started, plan, { ...opts, timeoutMs: 30 })
    ).resolves.toMatchObject({ status: 'timeout', container: 'app' });
  });
  it('retries a failed inspect, as a HEALTHY dependency does', async () => {
    let n = 0;
    const original = run.getMockImplementation()!;
    run.mockImplementation((args) => {
      if (args[0] === 'inspect' && n++ === 0) throw new Error('No such container');
      return original(args);
    });
    states['c-app'] = ['running 0 healthy'];
    await expect(waitForTaskHealth(t, started, plan, opts)).resolves.toMatchObject({ status: 'healthy' });
  });
});

describe('waitForTaskHealth: target group probe', () => {
  let server: Server;
  let codes: number[];
  let paths: string[];
  beforeEach(async () => {
    codes = [];
    paths = [];
    server = createServer((req, res) => {
      paths.push(req.url ?? '');
      res.statusCode = codes.length > 1 ? codes.shift()! : (codes[0] ?? 200);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });
  const port = () => (server.address() as AddressInfo).port;
  const probe = (matcher = '200') => ({
    kind: 'target-group' as const,
    probe: {
      containerName: 'app',
      targetGroup: 'TG',
      protocol: 'HTTP' as const,
      containerPort: 8080,
      path: '/health',
      codes: parseHttpCodes(matcher)!,
      matcher,
    },
  });
  const appOn = (hostPort: number) =>
    task([container({ portMappings: [{ containerPort: 8080, hostPort, protocol: 'tcp' }] })]);
  const started = [{ name: 'app', id: 'c-app' }];
  const opts = { timeoutMs: 2000, containerHost: '0.0.0.0', intervalMs: 5 };
  it('returns once the path answers a code the matcher accepts, on the published host port', async () => {
    codes = [503, 503, 200];
    await expect(waitForTaskHealth(appOn(port()), started, probe(), opts)).resolves.toEqual({
      status: 'healthy',
      source: 'target-group',
      containers: ['app'],
      url: `http://127.0.0.1:${port()}/health`,
    });
    expect(paths).toEqual(['/health', '/health', '/health']);
  });
  it('accepts a matcher range', async () => {
    codes = [204];
    await expect(waitForTaskHealth(appOn(port()), started, probe('200-299'), opts)).resolves.toMatchObject({
      status: 'healthy',
    });
  });
  it('times out while the code never matches', async () => {
    codes = [302];
    await expect(
      waitForTaskHealth(appOn(port()), started, probe(), { ...opts, timeoutMs: 60 })
    ).resolves.toMatchObject({ status: 'timeout', container: 'app', source: 'target-group' });
  });
  it('fails at once when the essential container exits during the probe', async () => {
    codes = [503];
    states['c-app'] = ['running 0', 'exited 1'];
    await expect(waitForTaskHealth(appOn(port()), started, probe(), opts)).resolves.toMatchObject({
      status: 'exited',
      exitCode: 1,
    });
  });
  it('refuses a container port that is not published', async () => {
    await expect(waitForTaskHealth(task([container()]), started, probe(), opts)).rejects.toThrow(
      /does not publish port 8080/
    );
  });
});

describe('waitForDetachedTask', () => {
  let exitCode: typeof process.exitCode;
  beforeEach(() => {
    exitCode = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = exitCode;
  });
  it('says once that there is nothing to wait on, and leaves the exit code alone', async () => {
    const info = vi.spyOn(getLogger(), 'info').mockImplementation(() => {});
    const result = await waitForDetachedTask(task([container()]), [{ name: 'app', id: 'c-app' }], {
      timeoutSeconds: 1,
      containerHost: '127.0.0.1',
    });
    expect(result).toMatchObject({ status: 'none' });
    expect(info.mock.calls.filter(([m]) => /Nothing to wait on/.test(String(m)))).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(exitCode);
    info.mockRestore();
  });
  it('on a failure names the container, prints its last log lines and the kept task, and exits 1', async () => {
    states['c-app'] = ['running 0 unhealthy'];
    const error = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const result = await waitForDetachedTask(
      task([container({ healthCheck })]),
      [{ name: 'app', id: 'c-app' }],
      { timeoutSeconds: 1, containerHost: '127.0.0.1', stopCommand: 'cdkd local stop-task abc' }
    );
    expect(result).toMatchObject({ status: 'unhealthy', container: 'app' });
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith('Container app reported unhealthy.');
    expect(error).toHaveBeenCalledWith(
      'The task is kept for inspection. To clean up, run: cdkd local stop-task abc'
    );
    expect(run).toHaveBeenCalledWith(['logs', '--tail', '20', 'c-app']);
    const printed = stderr.mock.calls.map(([s]) => String(s)).join('');
    expect(printed).toContain('[app] line one\n');
    // A terminal control sequence in the container's output is not replayed.
    expect(printed).not.toContain('\u001b[2J');
    error.mockRestore();
    stderr.mockRestore();
  });
});
