import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

const logSinks = vi.hoisted(() => ({
  current: undefined as undefined | { stdout(c: Buffer): void; stderr(c: Buffer): void },
}));

vi.mock('../../../src/local/docker-runner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/local/docker-runner.js')>();
  return {
    ...actual,
    followContainerLogs: (_id: string, sinks: { stdout(c: Buffer): void; stderr(c: Buffer): void }) => {
      logSinks.current = sinks;
      return { stop: () => undefined, drain: async () => true };
    },
  };
});

import {
  assertEcsTaskImagesResolvable,
  resolveEcsTaskTarget,
} from '../../../src/local/ecs-task-resolver.js';
import { pullImage, runDetached } from '../../../src/local/docker-runner.js';
import { buildDockerRunArgs } from '../../../src/local/ecs-task-runner/docker-run-args.js';
import { streamContainerLogs } from '../../../src/local/ecs-task-runner/containers.js';
import { DockerImageReferenceError } from '../../../src/utils/docker-cmd.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';

function stackWithImage(image: unknown, name = 'cli'): StackInfo {
  return {
    stackName: 'S1',
    displayName: 'S1',
    artifactId: 'S1',
    template: {
      Resources: {
        TD: {
          Type: 'AWS::ECS::TaskDefinition',
          Properties: {
            Family: 'fam',
            NetworkMode: 'bridge',
            ContainerDefinitions: [{ Name: name, Image: image }],
          },
        },
      },
    },
    dependencyNames: [],
  };
}

const OPTION_SHAPED: ReadonlyArray<readonly [string, unknown]> = [
  ['a long option', '--privileged'],
  ['a bind-mount option', '-v=/:/host'],
  ['a whitespace-led value', ' nginx'],
  ['a control character', 'nginx\u001b[2J'],
  ['an Fn::Sub body', { 'Fn::Sub': '--privileged' }],
  ['an ECR URI with whitespace in its tag', '123456789012.dkr.ecr.us-east-1.amazonaws.com/repo:bad tag'],
];

describe('ECS container Image that docker would read as an option', () => {
  it.each(OPTION_SHAPED)('the resolver refuses %s, naming the container and the next step', (_, image) => {
    const task = resolveEcsTaskTarget('TD', [stackWithImage(image)]);
    expect(task.containers[0]!.image.kind).toBe('unresolved');
    expect(() => assertEcsTaskImagesResolvable(task)).toThrow(
      /^Container cli in task TD has the Image .*not a valid image reference.*--image-override/s
    );
  });

  it('an --image-override covering the container lifts the refusal', () => {
    const task = resolveEcsTaskTarget('TD', [stackWithImage('--privileged')]);
    expect(() => assertEcsTaskImagesResolvable(task)).toThrow(/not a valid image reference/);
    expect(() => assertEcsTaskImagesResolvable(task, new Set(['cli']))).not.toThrow();
  });

  it.each(['nginx:latest', 'public.ecr.aws/docker/library/busybox:1.36'])(
    'keeps a valid image %s public',
    (image) => {
      const task = resolveEcsTaskTarget('TD', [stackWithImage(image)]);
      expect(task.containers[0]!.image).toEqual({ kind: 'public', uri: image });
    }
  );

  it('buildDockerRunArgs refuses an option-shaped image instead of placing it on argv', () => {
    const task = resolveEcsTaskTarget('TD', [stackWithImage('nginx')]);
    const build = (image: string) =>
      buildDockerRunArgs({
        task,
        container: task.containers[0]!,
        image,
        network: 'net',
        volumeByName: new Map(),
        secrets: [],
        envOverrides: undefined,
        containerHost: '127.0.0.1',
        roleArn: undefined,
        platformOverride: undefined,
        region: 'us-east-1',
      });
    expect(build('nginx').args.at(-1)).toBe('nginx');
    expect(() => build('--privileged')).toThrow(DockerImageReferenceError);
    expect(() => build('--privileged')).toThrow(/^Container cli has the image reference/);
  });
});

describe('the shared docker runner refuses an option-shaped image before spawning', () => {
  it('pullImage', async () => {
    await expect(pullImage('--privileged', false)).rejects.toBeInstanceOf(DockerImageReferenceError);
  });

  it('runDetached (the Lambda / AgentCore / custom-resource path)', async () => {
    await expect(
      runDetached({ image: '-v=/:/host', mounts: [], env: {}, cmd: [], hostPort: 9000 })
    ).rejects.toBeInstanceOf(DockerImageReferenceError);
  });
});

describe('run-task log prefix', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    logSinks.current = undefined;
  });

  it('prints the container name display-safe', () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    const stream = streamContainerLogs('web\u001b]0;pwned\u0007', 'cid');
    logSinks.current!.stdout(Buffer.from('hello\n'));
    stream.stop();
    expect(written).toHaveLength(1);
    expect(written[0]).not.toMatch(/[\u0000-\u001f\u007f](?!$)/);
    expect(written[0]!.endsWith('hello\n')).toBe(true);
  });

  it('keeps an ordinary container name as-is', () => {
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    const stream = streamContainerLogs('web-app_1', 'cid');
    logSinks.current!.stdout(Buffer.from('hello\n'));
    stream.stop();
    expect(written).toEqual(['[web-app_1] hello\n']);
  });
});
