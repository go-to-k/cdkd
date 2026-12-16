import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';
import {
  parseHttpCodes,
  planHealthWait,
  probeOnce,
  probeHost,
  targetGroupProbe,
  waitForDetachedTask,
  waitForTaskHealth,
} from '../../../src/local/detached-health.js';
import { stringifyJsonLine } from '../../../src/utils/display-safe.js';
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
    const app = container({
      portMappings: [
        { containerPort: 8080, protocol: 'tcp' },
        { containerPort: 9090, protocol: 'tcp' },
      ],
    });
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
    const side = container({ name: 'side', essential: false, portMappings: [{ containerPort: 81, protocol: 'tcp' }] });
    const found = targetGroupProbe(resources, 'TD', [app, side]);
    expect(found).toMatchObject({ probe: { targetGroup: 'TG', containerName: 'app' } });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/Several load balancer registrations .*Waiting on target group TG \(service Svc, container app port 8080\); not on TG2/)
    );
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

describe('review round 1 (go-to-k/cdkd#8403)', () => {
  const app = container({ portMappings: [{ containerPort: 8080, protocol: 'tcp' }] });
  it.each([
    ['an NLB TCP target group checks TCP', { Protocol: 'TCP' }, { protocol: 'TCP' }],
    ['an NLB TLS target group checks TCP', { Protocol: 'TLS' }, { protocol: 'TCP' }],
    ['an NLB QUIC target group checks TCP', { Protocol: 'QUIC' }, { protocol: 'TCP' }],
    [
      'an NLB with an HTTP check defaults to 200-399',
      { Protocol: 'TCP', HealthCheckProtocol: 'HTTP' },
      { protocol: 'HTTP', matcher: '200-399', codes: [[200, 399]] },
    ],
    // ELB: an ALB target group's check defaults to HTTP whatever its protocol.
    ['an HTTPS ALB target group checks HTTP', { Protocol: 'HTTPS' }, { protocol: 'HTTP', matcher: '200' }],
    ['a path without its slash', { HealthCheckPath: 'health' }, { path: '/health' }],
  ])('%s', (_label, tg, expected) => {
    expect(targetGroupProbe(albResources(tg), 'TD', [app])).toMatchObject({ probe: expected });
  });
  it.each([
    ['the check is disabled as a string', { HealthCheckEnabled: 'false' }, /disabled/],
    ['the check is disabled as a capitalised string', { HealthCheckEnabled: 'False' }, /disabled/],
    ['the check protocol is not probed', { HealthCheckProtocol: 'GENEVE' }, /over GENEVE/],
    ['the matcher is not a code list', { Matcher: { HttpCode: 'ok' } }, /Matcher ok is not an HTTP code list/],
    ['the path has a space', { HealthCheckPath: '/a b' }, /not a plain URL path/],
    ['the check port is an intrinsic', { HealthCheckPort: { Ref: 'P' } }, /HealthCheckPort is not a literal/],
  ])('gives the reason when %s', (_label, tg, reason) => {
    const found = targetGroupProbe(albResources(tg), 'TD', [app]);
    expect('reason' in found && found.reason).toMatch(reason);
  });
  it('refuses a target group that is not a target group resource', () => {
    const resources = { ...albResources(), TG: { Type: 'AWS::S3::Bucket' } };
    expect(targetGroupProbe(resources, 'TD', [app])).toMatchObject({ reason: expect.stringMatching(/not literal/) });
  });
  it('a udp-only port mapping is not a published TCP port', () => {
    const udp = container({ portMappings: [{ containerPort: 8080, protocol: 'udp' }] });
    expect(targetGroupProbe(albResources(), 'TD', [udp])).toMatchObject({
      reason: expect.stringMatching(/does not publish port 8080/),
    });
  });
  it('takes the next usable registration and warns, when the first cannot be waited on', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const resources = {
      ...albResources({ HealthCheckEnabled: false }),
      Svc2: {
        Type: 'AWS::ECS::Service',
        Properties: {
          TaskDefinition: { Ref: 'TD' },
          LoadBalancers: [{ ContainerName: 'app', ContainerPort: 8080, TargetGroupArn: { Ref: 'TG2' } }],
        },
      },
      TG2: { Type: 'AWS::ElasticLoadBalancingV2::TargetGroup', Properties: { HealthCheckPath: '/ok' } },
    };
    expect(targetGroupProbe(resources, 'TD', [app])).toMatchObject({ probe: { targetGroup: 'TG2', path: '/ok' } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Waiting on target group TG2 .*not on TG \(service Svc/));
    warn.mockRestore();
  });
  it('warns when two services share one target group', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const resources = {
      ...albResources(),
      Svc2: {
        Type: 'AWS::ECS::Service',
        Properties: {
          TaskDefinition: { Ref: 'TD' },
          LoadBalancers: [{ ContainerName: 'app', ContainerPort: 8080, TargetGroupArn: { Ref: 'TG' } }],
        },
      },
    };
    expect(targetGroupProbe(resources, 'TD', [app])).toMatchObject({ probe: { targetGroup: 'TG' } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/not on TG \(service Svc2/));
    warn.mockRestore();
  });
  it('has nothing to wait on for a target group behind a remote Docker engine', () => {
    vi.stubEnv('DOCKER_HOST', 'tcp://10.0.0.5:2376');
    expect(planHealthWait(task([app], albResources()))).toMatchObject({
      kind: 'none',
      reason: expect.stringMatching(/remote Docker engine/),
    });
    vi.stubEnv('DOCKER_HOST', 'unix:///var/run/docker.sock');
    expect(planHealthWait(task([app], albResources())).kind).toBe('target-group');
    vi.unstubAllEnvs();
  });

  const opts = { timeoutMs: 80, containerHost: '127.0.0.1', intervalMs: 5 };
  it('reads state with the status, exit code and optional health in one inspect', async () => {
    states['c-app'] = ['running 0 healthy'];
    const t = task([container({ healthCheck })]);
    await waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], { kind: 'container', containers: ['app'] }, opts);
    expect(run).toHaveBeenCalledWith([
      'inspect',
      '--format',
      '{{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{end}}',
      'c-app',
    ]);
  });
  it('needs every watched container healthy in the same poll', async () => {
    states['c-a'] = ['running 0 healthy', 'running 0 starting'];
    states['c-b'] = ['running 0 starting', 'running 0 healthy'];
    const t = task([container({ name: 'a', healthCheck }), container({ name: 'b', healthCheck })]);
    const started = [
      { name: 'a', id: 'c-a' },
      { name: 'b', id: 'c-b' },
    ];
    await expect(
      waitForTaskHealth(t, started, { kind: 'container', containers: ['a', 'b'] }, opts)
    ).resolves.toMatchObject({ status: 'timeout', container: 'a' });
  });
  it('times out naming the watched container that is still not healthy', async () => {
    states['c-app'] = ['running 0 healthy'];
    states['c-side'] = ['running 0 starting'];
    const t = task([container({ healthCheck }), container({ name: 'side', healthCheck })]);
    const started = [
      { name: 'app', id: 'c-app' },
      { name: 'side', id: 'c-side' },
    ];
    await expect(
      waitForTaskHealth(t, started, { kind: 'container', containers: ['app', 'side'] }, opts)
    ).resolves.toMatchObject({ status: 'timeout', container: 'side' });
  });
  it('warns when an unreadable registration sits beside the usable one', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
    const resources = {
      ...albResources(),
      Svc2: {
        Type: 'AWS::ECS::Service',
        Properties: {
          TaskDefinition: { Ref: 'TD' },
          LoadBalancers: [{ ContainerName: 'app', ContainerPort: { Ref: 'P' }, TargetGroupArn: { Ref: 'TG' } }],
        },
      },
    };
    expect(targetGroupProbe(resources, 'TD', [app])).toMatchObject({ probe: { targetGroup: 'TG' } });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/service Svc2 \(settings not literal\)/));
    warn.mockRestore();
  });
  it('names a paused essential sidecar, not the healthy watched container, at the timeout', async () => {
    states['c-app'] = ['running 0 healthy'];
    states['c-side'] = ['paused 0'];
    const t = task([container({ healthCheck }), container({ name: 'side' })]);
    const started = [
      { name: 'app', id: 'c-app' },
      { name: 'side', id: 'c-side' },
    ];
    await expect(
      waitForTaskHealth(t, started, { kind: 'container', containers: ['app'] }, opts)
    ).resolves.toMatchObject({ status: 'timeout', container: 'side' });
  });
  it('keeps naming the last known blocker when later polls cannot read', async () => {
    let poll = 0;
    run.mockImplementation((args) => {
      if (args[0] !== 'inspect') return '';
      if (args.at(-1) === 'c-app') poll++;
      if (poll > 1) throw new Error('daemon busy');
      return args.at(-1) === 'c-app' ? 'running 0 healthy' : 'running 0 starting';
    });
    const t = task([container({ healthCheck }), container({ name: 'side', healthCheck })]);
    const started = [
      { name: 'app', id: 'c-app' },
      { name: 'side', id: 'c-side' },
    ];
    await expect(
      waitForTaskHealth(t, started, { kind: 'container', containers: ['app', 'side'] }, opts)
    ).resolves.toMatchObject({ status: 'timeout', container: 'side' });
  });
  it('does not accept a success that lands after the deadline', async () => {
    let polls = 0;
    const original = run.getMockImplementation()!;
    run.mockImplementation((args) => {
      if (args[0] === 'inspect' && ++polls === 1) {
        // The first read takes the whole budget, then reports healthy.
        const until = Date.now() + 40;
        while (Date.now() < until);
        return 'running 0 healthy';
      }
      return original(args);
    });
    const t = task([container({ healthCheck })]);
    await expect(
      waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], { kind: 'container', containers: ['app'] }, { ...opts, timeoutMs: 20 })
    ).resolves.toMatchObject({ status: 'timeout' });
  });
  it('is not healthy while another essential container cannot be inspected', async () => {
    states['c-a'] = ['running 0 healthy'];
    const original = run.getMockImplementation()!;
    run.mockImplementation((args) => {
      if (args[0] === 'inspect' && args.at(-1) === 'c-b') throw new Error('daemon busy');
      return original(args);
    });
    const t = task([container({ name: 'a', healthCheck }), container({ name: 'b' })]);
    const started = [
      { name: 'a', id: 'c-a' },
      { name: 'b', id: 'c-b' },
    ];
    await expect(
      waitForTaskHealth(t, started, { kind: 'container', containers: ['a'] }, opts)
    ).resolves.toMatchObject({ status: 'timeout' });
  });
  it.each([
    ['dead', 'dead 137', 137],
    ['an unreadable exit code', 'exited x', 1],
  ])('treats %s as an essential exit', async (_label, answer, code) => {
    states['c-app'] = [answer];
    const t = task([container({ healthCheck })]);
    await expect(
      waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], { kind: 'container', containers: ['app'] }, opts)
    ).resolves.toMatchObject({ status: 'exited', exitCode: code });
  });

  describe('probes', () => {
    let server: Server | undefined;
    let tcp: TcpServer | undefined;
    afterEach(async () => {
      if (server) await new Promise((r) => server!.close(r));
      if (tcp) await new Promise((r) => tcp!.close(r));
      server = tcp = undefined;
    });
    const listen = async (s: Server | TcpServer): Promise<number> => {
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
      return (s.address() as AddressInfo).port;
    };
    it('counts a TCP connection only when it stays open', async () => {
      const sockets: Socket[] = [];
      tcp = createTcpServer((sock) => sockets.push(sock));
      const port = await listen(tcp);
      await expect(probeOnce('TCP', '127.0.0.1', port, '/', 2000)).resolves.toBe(0);
      sockets.forEach((x) => x.destroy());
    });
    it('does not count a connection the publisher accepts and closes', async () => {
      tcp = createTcpServer((sock) => sock.destroy());
      const port = await listen(tcp);
      await expect(probeOnce('TCP', '127.0.0.1', port, '/', 2000)).resolves.toBeUndefined();
    });
    it('gives up on a response whose headers trickle in past the absolute timeout', async () => {
      const sockets: Socket[] = [];
      tcp = createTcpServer((sock) => {
        sockets.push(sock);
        sock.write('HTTP/1.1 200 OK\r\n');
        const t = setInterval(() => sock.write('X-Slow: 1\r\n'), 30);
        sock.on('close', () => clearInterval(t));
      });
      const port = await listen(tcp);
      const start = Date.now();
      await expect(probeOnce('HTTP', '127.0.0.1', port, '/', 200)).resolves.toBeUndefined();
      expect(Date.now() - start).toBeLessThan(1500);
      sockets.forEach((x) => x.destroy());
    });
    it('does not count a banner followed by a close', async () => {
      tcp = createTcpServer((sock) => sock.end('SSH-2.0-banner\r\n'));
      const port = await listen(tcp);
      await expect(probeOnce('TCP', '127.0.0.1', port, '/', 2000)).resolves.toBeUndefined();
    });
    it('gives up on a response that never completes at the absolute timeout', async () => {
      server = createServer(() => {
        // Never answers.
      });
      const port = await listen(server);
      const start = Date.now();
      await expect(probeOnce('HTTP', '127.0.0.1', port, '/', 150)).resolves.toBeUndefined();
      expect(Date.now() - start).toBeLessThan(1500);
      server.closeAllConnections();
    });
    it('is not healthy while an essential container is paused', async () => {
      server = createServer((_req, res) => res.end());
      const port = await listen(server);
      states['c-app'] = ['paused 0'];
      const t = task([
        container({ portMappings: [{ containerPort: 8080, hostPort: port, protocol: 'tcp' }] }),
      ]);
      const plan = {
        kind: 'target-group' as const,
        probe: {
          containerName: 'app',
          targetGroup: 'TG',
          protocol: 'HTTP' as const,
          containerPort: 8080,
          path: '/',
          codes: [[200, 200]] as [number, number][],
          matcher: '200',
        },
      };
      await expect(
        waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], plan, opts)
      ).resolves.toMatchObject({ status: 'timeout' });
    });
    it('names the probed container once a paused sidecar resumes and the probe still fails', async () => {
      server = createServer((_req, res) => {
        res.statusCode = 503;
        res.end();
      });
      const port = await listen(server);
      states['c-side'] = ['paused 0', 'running 0'];
      const t = task([
        container({ portMappings: [{ containerPort: 8080, hostPort: port, protocol: 'tcp' }] }),
        container({ name: 'side' }),
      ]);
      const plan = {
        kind: 'target-group' as const,
        probe: {
          containerName: 'app',
          targetGroup: 'TG',
          protocol: 'HTTP' as const,
          containerPort: 8080,
          path: '/',
          codes: [[200, 200]] as [number, number][],
          matcher: '200',
        },
      };
      const started = [
        { name: 'app', id: 'c-app' },
        { name: 'side', id: 'c-side' },
      ];
      await expect(
        waitForTaskHealth(t, started, plan, { ...opts, timeoutMs: 300 })
      ).resolves.toMatchObject({ status: 'timeout', container: 'app' });
    });
    it('asks the loopback forwarder that owns the ports when the container has none', async () => {
      server = createServer((_req, res) => res.end());
      const port = await listen(server);
      const original = run.getMockImplementation()!;
      run.mockImplementation((args) => {
        if (args[0] === 'inspect' && args[2] === '{{.HostConfig.NetworkMode}}') return 'container:fwd-1';
        if (args[0] !== 'port') return original(args);
        if (args[1] === 'fwd-1') return `127.0.0.1:${port}\n`;
        throw new Error('no public port');
      });
      const t = task([
        container({ portMappings: [{ containerPort: 8080, hostPort: 0, protocol: 'tcp' }] }),
      ]);
      const plan = {
        kind: 'target-group' as const,
        probe: {
          containerName: 'app',
          targetGroup: 'TG',
          protocol: 'HTTP' as const,
          containerPort: 8080,
          path: '/',
          codes: [[200, 200]] as [number, number][],
          matcher: '200',
        },
      };
      await expect(
        waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], plan, {
          ...opts,
          timeoutMs: 3000,
        })
      ).resolves.toMatchObject({ status: 'healthy', url: `http://127.0.0.1:${port}/` });
    });
    it('answers undefined instead of throwing on a path Node refuses', async () => {
      server = createServer((_req, res) => res.end());
      const port = await listen(server);
      await expect(probeOnce('HTTP', '127.0.0.1', port, '/a b', 2000)).resolves.toBeUndefined();
    });
    it('waits for the TCP target group over the published port', async () => {
      const sockets: Socket[] = [];
      tcp = createTcpServer((sock) => sockets.push(sock));
      const port = await listen(tcp);
      const t = task([container({ portMappings: [{ containerPort: 8080, hostPort: port, protocol: 'tcp' }] })]);
      const plan = {
        kind: 'target-group' as const,
        probe: { containerName: 'app', targetGroup: 'TG', protocol: 'TCP' as const, containerPort: 8080, path: '/', codes: [[200, 200]] as [number, number][], matcher: '200' },
      };
      await expect(
        waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], plan, { ...opts, timeoutMs: 3000 })
      ).resolves.toMatchObject({ status: 'healthy', url: `tcp://127.0.0.1:${port}` });
      sockets.forEach((x) => x.destroy());
    });
    it('asks Docker for the port it assigned to host port 0', async () => {
      server = createServer((_req, res) => res.end());
      const port = await listen(server);
      const original = run.getMockImplementation()!;
      run.mockImplementation((args) => (args[0] === 'port' ? `0.0.0.0:${port}\n[::]:${port}\n` : original(args)));
      const t = task([container({ portMappings: [{ containerPort: 8080, hostPort: 0, protocol: 'tcp' }] })]);
      const plan = {
        kind: 'target-group' as const,
        probe: { containerName: 'app', targetGroup: 'TG', protocol: 'HTTP' as const, containerPort: 8080, path: '/', codes: [[200, 200]] as [number, number][], matcher: '200' },
      };
      await expect(
        waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], plan, { ...opts, timeoutMs: 3000 })
      ).resolves.toMatchObject({ status: 'healthy', url: `http://127.0.0.1:${port}/` });
      expect(run).toHaveBeenCalledWith(['port', 'c-app', '8080/tcp']);
    });
    it('is not healthy while an essential container cannot be inspected', async () => {
      server = createServer((_req, res) => res.end());
      const port = await listen(server);
      run.mockImplementation(() => {
        throw new Error('daemon busy');
      });
      const t = task([container({ portMappings: [{ containerPort: 8080, hostPort: port, protocol: 'tcp' }] })]);
      const plan = {
        kind: 'target-group' as const,
        probe: { containerName: 'app', targetGroup: 'TG', protocol: 'HTTP' as const, containerPort: 8080, path: '/', codes: [[200, 200]] as [number, number][], matcher: '200' },
      };
      await expect(
        waitForTaskHealth(t, [{ name: 'app', id: 'c-app' }], plan, opts)
      ).resolves.toMatchObject({ status: 'timeout' });
    });
  });

  it('a healthy wait leaves the exit code alone and reports no error', async () => {
    const exit = process.exitCode;
    states['c-app'] = ['running 0 healthy'];
    const error = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const result = await waitForDetachedTask(task([container({ healthCheck })]), [{ name: 'app', id: 'c-app' }], {
      timeoutSeconds: 1,
      containerHost: '127.0.0.1',
    });
    expect(result).toMatchObject({ status: 'healthy' });
    expect(process.exitCode).toBe(exit);
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
  it('the JSON line escapes what a terminal would act on', () => {
    expect(stringifyJsonLine({ reason: 'a\u001b[2Jb\u009bc' })).toBe('{"reason":"a\\u001b[2Jb\\u009bc"}');
  });
});
