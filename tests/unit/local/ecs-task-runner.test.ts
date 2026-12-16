import { describe, expect, it } from 'vite-plus/test';
import {
  buildDependencyGraph,
  buildDockerRunArgs,
  cleanupEcsRun,
  createEcsRunState,
  describeDetachedForwarders,
  EcsTaskRunnerError,
  loopbackPortClash,
  mergeHostGatewayAddHostFlags,
  topoSort,
} from '../../../src/local/ecs-task-runner.js';
import type {
  ResolvedEcsContainer,
  ResolvedEcsTask,
  ResolvedEcsVolume,
} from '../../../src/local/ecs-task-resolver.js';
import { healthCmd } from '../../../src/local/ecs-task-runner/docker-run-args.js';

function makeContainer(over: Partial<ResolvedEcsContainer> = {}): ResolvedEcsContainer {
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
  };
}

function makeTask(over: Partial<ResolvedEcsTask> = {}): ResolvedEcsTask {
  return {
    stack: {
      stackName: 'S1',
      displayName: 'S1',
      artifactId: 'S1',
      template: { Resources: {} },
      dependencyNames: [],
    },
    taskDefinitionLogicalId: 'TD',
    resource: { Type: 'AWS::ECS::TaskDefinition' },
    family: 'fam',
    networkMode: 'bridge',
    containers: [makeContainer()],
    volumes: [],
    warnings: [],
    ...over,
  };
}

describe('buildDependencyGraph', () => {
  it('rejects cyclic dependsOn', () => {
    const a = makeContainer({
      name: 'a',
      dependsOn: [{ containerName: 'b', condition: 'START' }],
    });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'START' }],
    });
    expect(() => buildDependencyGraph([a, b])).toThrow(EcsTaskRunnerError);
  });
  it('accepts a chain', () => {
    const a = makeContainer({ name: 'a' });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'START' }],
    });
    expect(() => buildDependencyGraph([a, b])).not.toThrow();
  });
});

describe('buildDockerRunArgs', () => {
  it('carries --pull never before an ECR image only (#6187)', () => {
    const c = makeContainer({});
    const run = (image: string): string[] =>
      buildDockerRunArgs({
        task: makeTask({ containers: [c] }),
        container: c,
        image,
        network: 'n',
        volumeByName: new Map(),
        secrets: [],
        envOverrides: undefined,
        containerHost: '127.0.0.1',
        roleArn: undefined,
        platformOverride: undefined,
        region: undefined,
      }).args;
    const ecr = '123456789012.dkr.ecr.us-east-1.amazonaws.com/app:1';
    const withEcr = run(ecr);
    const i = withEcr.indexOf(ecr);
    expect(withEcr.slice(i - 2, i)).toEqual(['--pull', 'never']);
    expect(run('nginx:alpine')).not.toContain('--pull');
  });

  it('emits --network --network-alias and port mapping with default host', () => {
    const c = makeContainer({
      portMappings: [{ containerPort: 80, hostPort: 8080, protocol: 'tcp' }],
    });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx:alpine',
      network: 'cdkd-local-task-xx',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('cdkd-local-task-xx');
    expect(args).toContain('--network-alias');
    expect(args[args.indexOf('--network-alias') + 1]).toBe('app');
    const pFlag = args.indexOf('-p');
    expect(pFlag).toBeGreaterThan(-1);
    expect(args[pFlag + 1]).toBe('127.0.0.1:8080:80/tcp');
  });

  it('uses containerPort as hostPort when HostPort not declared', () => {
    const c = makeContainer({
      portMappings: [{ containerPort: 80, protocol: 'tcp' }],
    });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args.join(' ')).toContain('127.0.0.1:80:80/tcp');
  });

  it('omits ALL -p flags when skipHostPortPublish is true (Issue #585 multi-replica)', () => {
    const c = makeContainer({
      portMappings: [
        { name: 'api', containerPort: 80, hostPort: 8081, protocol: 'tcp' },
        { name: 'admin', containerPort: 9000, protocol: 'tcp' },
      ],
    });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'cdkd-local-svc-shared',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      skipHostPortPublish: true,
    });
    // No `-p` at all — both the explicit-hostPort and the
    // defaulted-hostPort mappings are dropped.
    expect(args).not.toContain('-p');
    // The container still joins the network so peer comms works.
    expect(args).toContain('--network');
    expect(args).toContain('--network-alias');
  });

  it('emits -p normally when skipHostPortPublish is false (single-replica default)', () => {
    const c = makeContainer({
      portMappings: [{ name: 'api', containerPort: 80, hostPort: 8081, protocol: 'tcp' }],
    });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      skipHostPortPublish: false,
    });
    const pFlag = args.indexOf('-p');
    expect(pFlag).toBeGreaterThan(-1);
    expect(args[pFlag + 1]).toBe('127.0.0.1:8081:80/tcp');
  });

  it('threads metadata env + secrets + template env into the -e block', () => {
    const c = makeContainer({
      name: 'svc',
      environment: { LOG_LEVEL: 'debug' },
      secrets: [{ name: 'X', valueFrom: 'irrelevant' }],
    });
    const { args, sensitiveEnv } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [{ name: 'X', value: 'resolved-value' }],
      envOverrides: { svc: { LOG_LEVEL: 'info' } },
      containerHost: '127.0.0.1',
      roleArn: 'arn:aws:iam::123:role/r',
      platformOverride: undefined,
      region: undefined,
    });
    const joined = args.join(' ');
    expect(joined).toContain('ECS_CONTAINER_METADATA_URI_V4=');
    expect(joined).toContain('AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/creds');
    expect(joined).toContain('LOG_LEVEL=info'); // override beats template literal
    // A resolved secret is passed value-LESS on argv (`-e X`) and its value is
    // handed to the container through the spawn env instead, so it never lands
    // on `/proc/<pid>/cmdline` (issue #2183).
    expect(args).toContain('X');
    expect(joined).not.toContain('X=resolved-value');
    expect(joined).not.toContain('resolved-value');
    expect(sensitiveEnv['X']).toBe('resolved-value');
  });

  it('delivers a template env var named __proto__ as a -e flag (#3515)', () => {
    // `Object.assign(finalEnv, container.environment)` used [[Set]], so an own
    // `__proto__` key ran Object.prototype's setter and never reached argv.
    const environment = JSON.parse('{"__proto__": "proto-value", "PLAIN": "p"}') as Record<
      string,
      string
    >;
    const c = makeContainer({ name: 'svc', environment });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: { svc: { OVR: 'o' } },
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args).toContain('__proto__=proto-value');
    expect(args).toContain('PLAIN=p');
    expect(args).toContain('OVR=o');
  });

  it('passes a resolved SECRET named __proto__ through the spawn env, never the argv (#3515)', () => {
    const c = makeContainer({ name: 'svc', environment: { PLAIN: 'p' } });
    const { args, sensitiveEnv } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [{ name: '__proto__', value: 'proto-secret-value' }],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    // Value-less flag on the argv; the value only in the spawn env.
    expect(args).toContain('__proto__');
    expect(args.join(' ')).not.toContain('proto-secret-value');
    expect(Object.hasOwn(sensitiveEnv, '__proto__')).toBe(true);
    expect(sensitiveEnv['__proto__']).toBe('proto-secret-value');
  });

  it('applies an --env-vars override named __proto__ (#3515)', () => {
    const c = makeContainer({ name: 'svc', environment: { PLAIN: 'p' } });
    const overrides = JSON.parse('{"svc": {"__proto__": "from-override"}}') as Record<
      string,
      Record<string, string | null>
    >;
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: overrides,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args).toContain('__proto__=from-override');
  });

  it('keeps AWS credential env out of argv even when set from the template (issue #2183)', () => {
    const c = makeContainer({
      name: 'svc',
      environment: {
        AWS_SECRET_ACCESS_KEY: 'template-set-secret',
        PUBLIC_CFG: 'ok',
      },
    });
    const { args, sensitiveEnv } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const joined = args.join(' ');
    // Even a credential key that arrives via the task-definition environment
    // (not the Secrets block) is emitted value-less and routed through the
    // spawn env, so it never reaches `/proc/<pid>/cmdline`.
    expect(args).toContain('AWS_SECRET_ACCESS_KEY');
    expect(joined).not.toContain('AWS_SECRET_ACCESS_KEY=template-set-secret');
    expect(joined).not.toContain('template-set-secret');
    expect(sensitiveEnv['AWS_SECRET_ACCESS_KEY']).toBe('template-set-secret');
    // Non-credential env stays inline.
    expect(joined).toContain('PUBLIC_CFG=ok');
  });

  it('uses Parameters global override when no container-specific override', () => {
    const c = makeContainer({ name: 'svc', environment: { K: 'orig' } });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: { Parameters: { K: 'global' } },
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args.join(' ')).toContain('K=global');
  });

  it('emits docker-volume bind-mount entries', () => {
    const c = makeContainer({
      mountPoints: [{ sourceVolume: 'data', containerPath: '/d', readOnly: true }],
    });
    const dockerVol: ResolvedEcsVolume & { dockerVolumeName?: string } = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: { scope: 'task' },
      dockerVolumeName: 'cdkd-local-data-xxxx',
    };
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c], volumes: [dockerVol] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map([['data', dockerVol]]),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args.join(' ')).toContain('cdkd-local-data-xxxx:/d:ro');
  });

  it('honors RuntimePlatform.CpuArchitecture for --platform', () => {
    const c = makeContainer();
    const { args } = buildDockerRunArgs({
      task: makeTask({
        containers: [c],
        runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' },
      }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const idx = args.indexOf('--platform');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('linux/arm64');
  });

  it('platformOverride takes precedence over RuntimePlatform', () => {
    const c = makeContainer();
    const { args } = buildDockerRunArgs({
      task: makeTask({
        containers: [c],
        runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' },
      }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: 'linux/amd64',
      region: undefined,
    });
    expect(args[args.indexOf('--platform') + 1]).toBe('linux/amd64');
  });

  it('emits ulimit and healthcheck flags', () => {
    const c = makeContainer({
      ulimits: [{ name: 'nofile', softLimit: 1024, hardLimit: 2048 }],
      healthCheck: { command: ['CMD', 'curl', '-f', 'http://localhost/'], interval: 5, retries: 3 },
    });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    expect(args).toContain('--ulimit');
    expect(args[args.indexOf('--ulimit') + 1]).toBe('nofile=1024:2048');
    expect(args).toContain('--health-cmd');
    // The ECS marker is not part of the command Docker runs (go-to-k/cdkd#8419).
    expect(args[args.indexOf('--health-cmd') + 1]).toBe('curl -f http://localhost/');
    expect(args[args.indexOf('--health-interval') + 1]).toBe('5s');
    expect(args[args.indexOf('--health-retries') + 1]).toBe('3');
  });

  it.each([
    [['CMD-SHELL', 'wget -q -O /dev/null http://127.0.0.1/ || exit 1'], 'wget -q -O /dev/null http://127.0.0.1/ || exit 1'],
    [['CMD', 'curl', '-f', 'http://x/a b'], "curl -f 'http://x/a b'"],
    [['CMD', 'sh', '-c', "echo 'hi'"], "sh -c 'echo '\\''hi'\\'''"],
    [['curl', '-f'], 'curl -f'],
  ])('maps HealthCheck.Command %j to --health-cmd without the ECS marker (go-to-k/cdkd#8419)', (command, expected) => {
    expect(healthCmd(command)).toBe(expected);
  });

  it('handles EntryPoint by passing first arg via --entrypoint, rest before CMD', () => {
    const c = makeContainer({ entryPoint: ['/bin/sh', '-c'], command: ['echo hi'] });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const epIdx = args.indexOf('--entrypoint');
    expect(args[epIdx + 1]).toBe('/bin/sh');
    // Trailing args order: image, then '-c', then CMD 'echo hi'
    const imgIdx = args.indexOf('nginx');
    expect(args.slice(imgIdx)).toEqual(['nginx', '-c', 'echo hi']);
  });
});

describe('mergeHostGatewayAddHostFlags (issue #784 / cdk-local #483)', () => {
  const gw = { host: 'host.docker.internal', ip: 'host-gateway' };

  it('returns empty when neither source is provided', () => {
    expect(mergeHostGatewayAddHostFlags(undefined, undefined)).toEqual([]);
  });

  it('emits only the host-gateway --add-host pair when no Cloud Map flags', () => {
    expect(mergeHostGatewayAddHostFlags(undefined, [gw])).toEqual([
      '--add-host',
      'host.docker.internal:host-gateway',
    ]);
  });

  it('passes the Cloud Map peer flags through unchanged when no host-gateway mapping', () => {
    const peer = ['--add-host', 'svc.ns:169.254.170.5'];
    expect(mergeHostGatewayAddHostFlags(peer, undefined)).toEqual(peer);
    expect(mergeHostGatewayAddHostFlags(peer, [])).toEqual(peer);
  });

  it('appends the host-gateway pair after the Cloud Map peer flags', () => {
    const peer = ['--add-host', 'svc.ns:169.254.170.5', '--add-host', 'api.ns:169.254.170.6'];
    expect(mergeHostGatewayAddHostFlags(peer, [gw])).toEqual([
      ...peer,
      '--add-host',
      'host.docker.internal:host-gateway',
    ]);
  });
});

describe('buildDockerRunArgs Service Connect aliases', () => {
  it('emits extra --network-alias for each entry in networkAliases', () => {
    const c = makeContainer();
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'cdkd-local-svc-shared',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      networkAliases: ['orders', 'orders.cdkd-sc.local'],
    });
    // The first --network-alias (line 813) is the container.name; extra
    // aliases follow. Walk every --network-alias and confirm presence.
    const aliasValues: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--network-alias') aliasValues.push(args[i + 1]!);
    }
    expect(aliasValues).toContain('app');
    expect(aliasValues).toContain('orders.cdkd-sc.local');
  });

  it('de-duplicates a networkAlias that matches container.name (already added by line 813)', () => {
    const c = makeContainer({ name: 'orders' });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'cdkd-local-svc-shared',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      networkAliases: ['orders', 'orders.cdkd-sc.local'],
    });
    const aliasValues: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--network-alias') aliasValues.push(args[i + 1]!);
    }
    // 'orders' appears once (the line 813 default), NOT twice.
    expect(aliasValues.filter((v) => v === 'orders').length).toBe(1);
    expect(aliasValues).toContain('orders.cdkd-sc.local');
  });

  it('emits no extra --network-alias when networkAliases is empty / undefined', () => {
    const c = makeContainer();
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx',
      network: 'cdkd-local-task-xx',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const aliasValues: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--network-alias') aliasValues.push(args[i + 1]!);
    }
    // Only the default container.name alias from line 813.
    expect(aliasValues).toEqual(['app']);
  });
});

describe('cleanupEcsRun', () => {
  it('is a no-op on a freshly-created empty state', async () => {
    const state = createEcsRunState();
    await expect(cleanupEcsRun(state, { keepRunning: false })).resolves.toBeUndefined();
    expect(state.startedContainers).toEqual([]);
    expect(state.dockerVolumeNames).toEqual([]);
    expect(state.logStreams).toEqual([]);
    expect(state.network).toBeUndefined();
  });

  it('is idempotent — second call after empty-state cleanup is also a no-op', async () => {
    const state = createEcsRunState();
    await cleanupEcsRun(state, { keepRunning: false });
    await expect(cleanupEcsRun(state, { keepRunning: false })).resolves.toBeUndefined();
  });

  it('stops (never drains) the log streams when keepRunning is true', async () => {
    const state = createEcsRunState();
    let stoppedCount = 0;
    let drainedCount = 0;
    state.logStreams.push({
      containerId: 'cid-a',
      stream: {
        stop: () => {
          stoppedCount += 1;
        },
        drain: async () => {
          drainedCount += 1;
          return true;
        },
      },
    });
    await cleanupEcsRun(state, { keepRunning: true });
    // The containers stay up, so a drain would wait out its whole timeout.
    expect(stoppedCount).toBe(1);
    expect(drainedCount).toBe(0);
    expect(state.logStreams).toEqual([]);
  });

  it('swallows log-stream throws so cleanup completes regardless', async () => {
    const state = createEcsRunState();
    state.logStreams.push({
      containerId: 'cid-a',
      stream: {
        stop: () => {
          throw new Error('stop failed');
        },
        drain: async () => {
          throw new Error('drain failed');
        },
      },
    });
    await expect(cleanupEcsRun(state, { keepRunning: false })).resolves.toBeUndefined();
    expect(state.logStreams).toEqual([]);
    state.logStreams.push({
      containerId: 'cid-a',
      stream: {
        stop: () => {
          throw new Error('stop failed');
        },
        drain: async () => true,
      },
    });
    await expect(cleanupEcsRun(state, { keepRunning: true })).resolves.toBeUndefined();
    expect(state.logStreams).toEqual([]);
  });
});

describe('topoSort (G3)', () => {
  it('preserves template order for two independent containers', () => {
    const a = makeContainer({ name: 'a' });
    const b = makeContainer({ name: 'b' });
    const g = buildDependencyGraph([a, b]);
    expect(topoSort(g, [a, b])).toEqual(['a', 'b']);
    // Reversed input still respects template order in the input array
    // — the tiebreak key is the array index of `containers`, not name.
    const g2 = buildDependencyGraph([b, a]);
    expect(topoSort(g2, [b, a])).toEqual(['b', 'a']);
  });

  it('diamond: D depends on B+C, both depend on A → A first, B/C in template order, D last', () => {
    const A = makeContainer({ name: 'A' });
    const B = makeContainer({
      name: 'B',
      dependsOn: [{ containerName: 'A', condition: 'START' }],
    });
    const C = makeContainer({
      name: 'C',
      dependsOn: [{ containerName: 'A', condition: 'START' }],
    });
    const D = makeContainer({
      name: 'D',
      dependsOn: [
        { containerName: 'B', condition: 'START' },
        { containerName: 'C', condition: 'START' },
      ],
    });
    const containers = [A, B, C, D];
    const g = buildDependencyGraph(containers);
    const order = topoSort(g, containers);
    // A must be before B / C; B / C must be before D.
    expect(order.indexOf('A')).toBeLessThan(order.indexOf('B'));
    expect(order.indexOf('A')).toBeLessThan(order.indexOf('C'));
    expect(order.indexOf('B')).toBeLessThan(order.indexOf('D'));
    expect(order.indexOf('C')).toBeLessThan(order.indexOf('D'));
    expect(order.indexOf('A')).toBe(0);
    expect(order.indexOf('D')).toBe(3);
    // Template-order tiebreak: B (index 1) comes before C (index 2).
    expect(order.indexOf('B')).toBeLessThan(order.indexOf('C'));
  });

  it('multiple independent roots come out in template order', () => {
    const r1 = makeContainer({ name: 'r1' });
    const r2 = makeContainer({ name: 'r2' });
    const r3 = makeContainer({ name: 'r3' });
    const containers = [r1, r2, r3];
    const g = buildDependencyGraph(containers);
    expect(topoSort(g, containers)).toEqual(['r1', 'r2', 'r3']);
  });

  it('chain A->B->C in template order keeps deps before dependents', () => {
    const A = makeContainer({ name: 'A' });
    const B = makeContainer({
      name: 'B',
      dependsOn: [{ containerName: 'A', condition: 'START' }],
    });
    const C = makeContainer({
      name: 'C',
      dependsOn: [{ containerName: 'B', condition: 'START' }],
    });
    const containers = [A, B, C];
    const g = buildDependencyGraph(containers);
    const order = topoSort(g, containers);
    expect(order.indexOf('A')).toBeLessThan(order.indexOf('B'));
    expect(order.indexOf('B')).toBeLessThan(order.indexOf('C'));
  });

  it('cyclic graph rejection lives in buildDependencyGraph (not topoSort)', () => {
    // Sanity check: cycle rejection happens BEFORE topoSort is ever
    // called, so cyclic graphs never reach this function. This documents
    // the contract — a defensive test inside topoSort would never fire.
    const a = makeContainer({
      name: 'a',
      dependsOn: [{ containerName: 'b', condition: 'START' }],
    });
    const b = makeContainer({
      name: 'b',
      dependsOn: [{ containerName: 'a', condition: 'START' }],
    });
    expect(() => buildDependencyGraph([a, b])).toThrow(EcsTaskRunnerError);
  });

  it('adversarial template order [C, B, A] with C->B->A still yields a valid topo order', () => {
    // Template lists dependent BEFORE its dependency. CDK-synthesized
    // output never does this, but hand-written CFn or future CDK
    // customizations could. The pre-fix double-sort re-ranked globally
    // by template index and produced [C, B, A] — violating the
    // dependsOn contract (C would start before A had even launched).
    const A = makeContainer({ name: 'A' });
    const B = makeContainer({
      name: 'B',
      dependsOn: [{ containerName: 'A', condition: 'START' }],
    });
    const C = makeContainer({
      name: 'C',
      dependsOn: [{ containerName: 'B', condition: 'START' }],
    });
    const containers = [C, B, A];
    const g = buildDependencyGraph(containers);
    const order = topoSort(g, containers);
    expect(order).toEqual(['A', 'B', 'C']);
  });
});

describe('buildDockerRunArgs profile credentials file (ECS analogue of PR #670)', () => {
  it('emits read-only bind-mount + AWS_SHARED_CREDENTIALS_FILE + AWS_PROFILE when profileCredentialsFile is set', () => {
    const c = makeContainer({ name: 'app' });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx:alpine',
      network: 'cdkd-local-svc-shared',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      profileCredentialsFile: {
        hostPath: '/tmp/cdkd-profile-creds-abc/credentials',
        containerPath: '/cdkd-aws/credentials',
        profileName: 'dev-sso',
      },
    });
    // Read-only bind-mount: the `:ro` flag is load-bearing — a
    // compromised handler must not tamper with the host-side
    // creds file.
    const mountIdx = args.findIndex(
      (a) => a === '/tmp/cdkd-profile-creds-abc/credentials:/cdkd-aws/credentials:ro'
    );
    expect(mountIdx).toBeGreaterThan(-1);
    expect(args[mountIdx - 1]).toBe('-v');
    // SDK env-vars: container path (NOT host path) for the file,
    // and the original `--profile <name>` for the section header.
    const joined = args.join(' ');
    expect(joined).toContain('AWS_SHARED_CREDENTIALS_FILE=/cdkd-aws/credentials');
    expect(joined).toContain('AWS_PROFILE=dev-sso');
  });

  it('omits the mount and env vars when profileCredentialsFile is undefined (no --profile)', () => {
    const c = makeContainer({ name: 'app' });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx:alpine',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
    });
    const joined = args.join(' ');
    expect(joined).not.toContain('/cdkd-aws/credentials');
    expect(joined).not.toContain('AWS_SHARED_CREDENTIALS_FILE');
    expect(joined).not.toContain('AWS_PROFILE');
  });

  it('user template AWS_PROFILE override beats the profile-file injection', () => {
    // Env precedence (per the build comment): template literal env
    // sits ABOVE the profile-file env vars, so a user template that
    // explicitly sets `AWS_PROFILE` to a different value (e.g. for
    // an alternative in-container chain) still wins. This documents
    // the deliberate ordering — file vars are a default, not a
    // forced override.
    const c = makeContainer({ name: 'app', environment: { AWS_PROFILE: 'in-container' } });
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c] }),
      container: c,
      image: 'nginx:alpine',
      network: 'n',
      volumeByName: new Map(),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      profileCredentialsFile: {
        hostPath: '/tmp/cdkd-profile-creds-abc/credentials',
        containerPath: '/cdkd-aws/credentials',
        profileName: 'dev-sso',
      },
    });
    const joined = args.join(' ');
    expect(joined).toContain('AWS_PROFILE=in-container');
    expect(joined).not.toContain('AWS_PROFILE=dev-sso');
    // The credentials-file env var stays at the file-defaulted path
    // (the user template did not override it).
    expect(joined).toContain('AWS_SHARED_CREDENTIALS_FILE=/cdkd-aws/credentials');
  });

  it('profile-file mount precedes user MountPoints so user mount cannot shadow /cdkd-aws/credentials', () => {
    const c = makeContainer({
      name: 'app',
      mountPoints: [{ sourceVolume: 'data', containerPath: '/d', readOnly: false }],
    });
    const dockerVol: ResolvedEcsVolume & { dockerVolumeName?: string } = {
      name: 'data',
      kind: 'docker',
      dockerVolumeConfig: { scope: 'task' },
      dockerVolumeName: 'cdkd-local-data-xxxx',
    };
    const { args } = buildDockerRunArgs({
      task: makeTask({ containers: [c], volumes: [dockerVol] }),
      container: c,
      image: 'nginx:alpine',
      network: 'n',
      volumeByName: new Map([['data', dockerVol]]),
      secrets: [],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: undefined,
      profileCredentialsFile: {
        hostPath: '/tmp/cdkd-profile-creds-abc/credentials',
        containerPath: '/cdkd-aws/credentials',
        profileName: 'dev-sso',
      },
    });
    const credsIdx = args.indexOf('/tmp/cdkd-profile-creds-abc/credentials:/cdkd-aws/credentials:ro');
    const userVolIdx = args.indexOf('cdkd-local-data-xxxx:/d');
    expect(credsIdx).toBeGreaterThan(-1);
    expect(userVolIdx).toBeGreaterThan(-1);
    expect(credsIdx).toBeLessThan(userVolIdx);
  });
});

describe('buildDockerRunArgs namespace-owning forwarder (go-to-k/cdkd#6142)', () => {
  const full = (): Parameters<typeof buildDockerRunArgs>[0] => {
    const c = makeContainer({
      environment: { AWS_ENDPOINT_URL: 'https://127.0.0.1:9297', FOO: 'bar' },
      portMappings: [
        { containerPort: 80, hostPort: 8080, protocol: 'tcp' },
        { containerPort: 53, protocol: 'udp' },
      ],
      links: ['db:database'],
      mountPoints: [{ sourceVolume: 'data', containerPath: '/data', readOnly: true }],
      user: '1000',
      workingDirectory: '/srv',
      ulimits: [{ name: 'nofile', softLimit: 1024, hardLimit: 2048 }],
      healthCheck: { command: ['CMD-SHELL', 'true'], interval: 5 },
      entryPoint: ['sh', '-c'],
      command: ['aws s3 ls'],
    });
    return {
      task: makeTask({ containers: [c], runtimePlatform: { cpuArchitecture: 'ARM64', operatingSystemFamily: 'LINUX' } }),
      container: c,
      image: 'app:latest',
      network: 'cdkd-local-task-xx',
      volumeByName: new Map([['data', { name: 'data', kind: 'host', hostPath: '/tmp/d' }]]),
      secrets: [{ name: 'TOKEN', value: 's3cret' }],
      envOverrides: undefined,
      containerHost: '127.0.0.1',
      roleArn: undefined,
      platformOverride: undefined,
      region: 'us-east-1',
      addHostFlags: ['--add-host', 'svc.ns:169.254.170.5', '--add-host', 'host.docker.internal:192.168.65.254'],
      networkAliases: ['app', 'app.svc', 'app.svc.local'],
    };
  };

  async function withWiring<T>(fn: () => T): Promise<T> {
    const { setActiveWorkloadAwsWiring } = await import('cdk-local/internal');
    setActiveWorkloadAwsWiring({
      mode: 'forward',
      env: {},
      scrubEnvKeys: [],
      mounts: [],
      loopbackPorts: [9297],
      probeHealth: false,
      dispose: () => {},
    });
    try {
      return fn();
    } finally {
      setActiveWorkloadAwsWiring(undefined);
    }
  }

  it('moves exactly the flags Docker refuses on a joiner to the forwarder', async () => {
    const built = await withWiring(() => buildDockerRunArgs(full()));
    expect(built.loopbackPorts).toEqual([9297]);
    const fwd = built.forwarder!;
    expect(fwd.name).toBe(`${built.dockerName}-awsfwd`);
    expect(fwd.namespace).toEqual({
      network: 'cdkd-local-task-xx',
      networkAliases: ['app', 'app.svc', 'app.svc.local'],
      publish: ['127.0.0.1:8080:80/tcp', '127.0.0.1:53:53/udp'],
      addHosts: ['svc.ns:169.254.170.5', 'host.docker.internal:192.168.65.254'],
      links: ['db:database'],
    });
    // The joined argv is the own-network argv minus every network-scoped
    // flag pair, with `--network <net>` replaced by the forwarder's namespace:
    // no other flag may be dropped or added.
    const owned = new Set(['--network', '--network-alias', '-p', '--add-host', '--link']);
    const stripped: string[] = [];
    for (let i = 0; i < built.args.length; i++) {
      if (owned.has(built.args[i]!)) {
        if (built.args[i] === '--network') stripped.push('--network', `container:${fwd.name}`);
        i++;
        continue;
      }
      stripped.push(built.args[i]!);
    }
    expect(fwd.args).toEqual(stripped);
    for (const flag of ['--network-alias', '-p', '--add-host', '--link', '--hostname', '--dns', '--expose']) {
      expect(fwd.args).not.toContain(flag);
    }
    // The secret stays off both argvs.
    expect(fwd.args.join(' ')).not.toContain('s3cret');
    expect(fwd.args).toContain('TOKEN');
  });

  it('builds no forwarder when the env points at no loopback endpoint', async () => {
    const opts = full();
    opts.container = { ...opts.container, environment: { FOO: 'bar' } };
    const built = await withWiring(() => buildDockerRunArgs(opts));
    expect(built.loopbackPorts).toEqual([]);
    expect(built.forwarder).toBeUndefined();
  });

  it('builds no forwarder with no wiring active', () => {
    const built = buildDockerRunArgs(full());
    expect(built.forwarder).toBeUndefined();
    expect(built.args[built.args.indexOf('--network') + 1]).toBe('cdkd-local-task-xx');
  });
});

describe('loopbackPortClash (go-to-k/cdkd#6142)', () => {
  const c = makeContainer({
    portMappings: [
      { containerPort: 53, protocol: 'udp' },
      { containerPort: 4566, protocol: 'tcp' },
    ],
  });
  it('names a TCP container port that is also a loopback endpoint port', () => {
    expect(loopbackPortClash(c, [4566], true)).toBe(4566);
  });
  it('ignores a container that joined no forwarder, a UDP port, and other ports', () => {
    expect(loopbackPortClash(c, [4566], false)).toBeUndefined();
    expect(loopbackPortClash(c, [53], true)).toBeUndefined();
    expect(loopbackPortClash(c, [9297], true)).toBeUndefined();
  });
});

describe('describeDetachedForwarders (go-to-k/cdkd#6142)', () => {
  it('names only joined containers and their forwarders', () => {
    const state = createEcsRunState();
    state.forwarders.push(
      { name: 'c1-awsfwd', id: 'f1', container: 'c1', joined: true },
      { name: 'c2-awsfwd', id: 'f2', container: 'c2', joined: false }
    );
    const notice = describeDetachedForwarders(state)!;
    expect(notice).toContain('c1');
    expect(notice).toContain('c1-awsfwd');
    expect(notice).not.toContain('c2');
  });
  it('is undefined when nothing joined a forwarder', () => {
    expect(describeDetachedForwarders(createEcsRunState())).toBeUndefined();
  });
});
