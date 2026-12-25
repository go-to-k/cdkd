import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { InvalidArgumentError } from 'commander';
import { createLocalRunTaskCommand } from '../../../src/cli/commands/local-run-task.js';
import { parseHostPortOption } from '../../../src/cli/commands/local-run-task/host-port.js';
import {
  applyHostPortOverrides,
  logPublishedHostPorts,
} from '../../../src/local/ecs-task-runner/host-ports.js';
import { getLogger } from '../../../src/utils/logger.js';
import { buildDockerRunArgs } from '../../../src/local/ecs-task-runner/docker-run-args.js';
import { publishedPort } from '../../../src/local/detached-health.js';
import type {
  ResolvedEcsContainer,
  ResolvedEcsTask,
} from '../../../src/local/ecs-task-resolver.js';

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

function makeTask(containers: ResolvedEcsContainer[]): ResolvedEcsTask {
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
    containers,
    volumes: [],
    warnings: [],
  };
}

function publishArgs(task: ResolvedEcsTask, container: ResolvedEcsContainer): string[] {
  const { args } = buildDockerRunArgs({
    task,
    container,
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
  return args.flatMap((a, i) => (a === '-p' ? [args[i + 1]!] : []));
}

describe('parseHostPortOption', () => {
  it('collects one mapping per flag, the last one winning for a repeated container port', () => {
    let acc = parseHostPortOption('80=8080', undefined);
    acc = parseHostPortOption(' 443=8443 ', acc);
    acc = parseHostPortOption('80=9090', acc);
    expect(acc).toEqual({ 80: 9090, 443: 8443 });
  });

  it.each(['80', '80:8080', '80=', '=8080', 'http=8080', '80=8080=1', '80=-1'])(
    'refuses %s',
    (value) => {
      expect(() => parseHostPortOption(value, undefined)).toThrow(InvalidArgumentError);
    }
  );

  it.each([
    ['0=8080', /container port/],
    ['65536=8080', /container port/],
    ['80=0', /host port/],
    ['80=65536', /host port/],
  ])('refuses the out-of-range port in %s', (value, message) => {
    expect(() => parseHostPortOption(value, undefined)).toThrow(message);
  });
});

describe('run-task --host-port', () => {
  it('is a repeatable option that leaves the target positional alone', () => {
    const cmd = createLocalRunTaskCommand();
    cmd.exitOverride().action(() => undefined);
    cmd.parse(['--host-port', '80=8080', '--host-port', '443=8443', 'MyStack/TaskDef'], {
      from: 'user',
    });
    expect(cmd.opts()['hostPort']).toEqual({ 80: 8080, 443: 8443 });
    expect(cmd.args).toEqual(['MyStack/TaskDef']);
  });

  it('is undefined when the flag is not given', () => {
    const cmd = createLocalRunTaskCommand();
    cmd.exitOverride().action(() => undefined);
    cmd.parse(['MyStack/TaskDef'], { from: 'user' });
    expect(cmd.opts()['hostPort']).toBeUndefined();
  });
});

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
  info = vi.spyOn(getLogger(), 'info').mockImplementation(() => undefined);
});

describe('applyHostPortOverrides', () => {
  it('moves the published port docker run and the health wait both read', () => {
    const app = makeContainer({
      portMappings: [
        { containerPort: 80, protocol: 'tcp' },
        { containerPort: 9000, hostPort: 9001, protocol: 'tcp' },
      ],
    });
    const task = makeTask([app]);
    applyHostPortOverrides(task, { 80: 8080 });
    expect(publishArgs(task, app)).toEqual(['127.0.0.1:8080:80/tcp', '127.0.0.1:9001:9000/tcp']);
    expect(publishedPort(app, 80)).toBe(8080);
    expect(publishedPort(app, 9000)).toBe(9001);
  });

  it("replaces a HostPort the task definition declares, and covers every container's mapping", () => {
    const web = makeContainer({
      name: 'web',
      portMappings: [{ containerPort: 80, hostPort: 80, protocol: 'tcp' }],
    });
    const dns = makeContainer({
      name: 'dns',
      portMappings: [{ containerPort: 53, protocol: 'udp' }],
    });
    const task = makeTask([web, dns]);
    applyHostPortOverrides(task, { 80: 8080, 53: 5353 });
    expect(publishArgs(task, web)).toEqual(['127.0.0.1:8080:80/tcp']);
    expect(publishArgs(task, dns)).toEqual(['127.0.0.1:5353:53/udp']);
  });

  it('leaves the task alone without overrides', () => {
    const app = makeContainer({ portMappings: [{ containerPort: 80, protocol: 'tcp' }] });
    const task = makeTask([app]);
    applyHostPortOverrides(task, undefined);
    expect(app.portMappings).toEqual([{ containerPort: 80, protocol: 'tcp' }]);
  });

  it('warns about a container port no container publishes, naming the declared ones, and applies the rest', () => {
    const app = makeContainer({
      portMappings: [
        { containerPort: 8080, protocol: 'tcp' },
        { containerPort: 80, protocol: 'tcp' },
      ],
    });
    applyHostPortOverrides(makeTask([app]), { 80: 8000, 3000: 3001, 22: 2222 });
    expect(publishedPort(app, 80)).toBe(8000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(
      /container port 22, 3000, which no container.*ignoring it\. Its PortMappings declare: 80, 8080\./
    );
  });

  it('says so when the task definition declares no PortMappings', () => {
    applyHostPortOverrides(makeTask([makeContainer()]), { 80: 8080 });
    expect(warn.mock.calls[0]![0]).toMatch(/declares no PortMappings/);
  });

  it('is silent when every named port is published', () => {
    const app = makeContainer({ portMappings: [{ containerPort: 80, protocol: 'tcp' }] });
    applyHostPortOverrides(makeTask([app]), { 80: 8080 });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('applyHostPortOverrides collisions', () => {
  it('refuses a flag that lands two containers on one host port', () => {
    const task = makeTask([
      makeContainer({
        name: 'web',
        portMappings: [{ containerPort: 80, hostPort: 8080, protocol: 'tcp' }],
      }),
      makeContainer({
        name: 'admin',
        portMappings: [{ containerPort: 80, hostPort: 8081, protocol: 'tcp' }],
      }),
    ]);
    expect(() => applyHostPortOverrides(task, { 80: 9000 })).toThrow(
      /--host-port 80=9000 would publish host port 9000\/tcp from more than one port mapping \(containers web, admin\).* drop --host-port 80=9000 and give each mapping its own HostPort/
    );
  });

  it('names a container once when it maps the shared container port twice', () => {
    const task = makeTask([
      makeContainer({
        name: 'app',
        portMappings: [
          { containerPort: 80, hostPort: 8080, protocol: 'tcp' },
          { containerPort: 80, hostPort: 8081, protocol: 'tcp' },
        ],
      }),
    ]);
    expect(() => applyHostPortOverrides(task, { 80: 9000 })).toThrow(/\(containers app\)/);
  });

  it('refuses a flag that lands on a host port another mapping already publishes', () => {
    const task = makeTask([
      makeContainer({
        portMappings: [
          { containerPort: 80, protocol: 'tcp' },
          { containerPort: 8080, protocol: 'tcp' },
        ],
      }),
    ]);
    expect(() => applyHostPortOverrides(task, { 80: 8080 })).toThrow(
      /--host-port 80=8080 would.* publishes a host port once\. Give each container port its own host port\.$/
    );
  });

  it('accepts the same host port on tcp and udp, and a clash the flag did not cause', () => {
    const dns = makeContainer({
      portMappings: [
        { containerPort: 53, protocol: 'tcp' },
        { containerPort: 53, protocol: 'udp' },
      ],
    });
    expect(() => applyHostPortOverrides(makeTask([dns]), { 53: 5353 })).not.toThrow();
    const clash = makeTask([
      makeContainer({
        name: 'a',
        portMappings: [
          { containerPort: 80, hostPort: 8080, protocol: 'tcp' },
          { containerPort: 3000, protocol: 'tcp' },
        ],
      }),
      makeContainer({
        name: 'b',
        portMappings: [{ containerPort: 81, hostPort: 8080, protocol: 'tcp' }],
      }),
    ]);
    expect(() => applyHostPortOverrides(clash, { 3000: 3001 })).not.toThrow();
  });
});

describe('logPublishedHostPorts', () => {
  it('reports where each port answers, marking the ones the flag set', () => {
    const app = makeContainer({
      portMappings: [
        { containerPort: 80, protocol: 'tcp' },
        { containerPort: 3000, protocol: 'tcp' },
        { containerPort: 53, hostPort: 0, protocol: 'udp' },
      ],
    });
    const other = makeContainer({
      name: 'other',
      portMappings: [{ containerPort: 443, hostPort: 8443, protocol: 'tcp' }],
    });
    const task = makeTask([app, other]);
    applyHostPortOverrides(task, { 80: 8080 });
    logPublishedHostPorts(task, { overrides: { 80: 8080 }, containerHost: '::1' });
    expect(info.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'Container app container port 80/tcp is published on [::1]:8080 (--host-port).',
      'Container app container port 3000/tcp is published on [::1]:3000.',
      'Container app container port 53/udp is published on a host port Docker assigns.',
      'Container other container port 443/tcp is published on [::1]:8443.',
    ]);
  });

  it('logs nothing for a task without port mappings', () => {
    logPublishedHostPorts(makeTask([makeContainer()]), {
      overrides: undefined,
      containerHost: '127.0.0.1',
    });
    expect(info).not.toHaveBeenCalled();
  });
});
