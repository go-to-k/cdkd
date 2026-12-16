import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } from 'cdk-local/internal';
import type { ResolvedEcsContainer, ResolvedEcsTask } from '../../../src/local/ecs-task-resolver.js';

/**
 * go-to-k/cdkd#8409: in AWS Emulator mixed mode, a cross-stack producer output
 * persisted as a `{{resolve:...}}` token is looked up the way the same
 * reference written in the container's own environment is — by THAT
 * container's `"real-aws"` exceptions, its own `--env-vars` section included.
 *
 * Generated over container x service x the container's exception, through the
 * real `applyCrossStackResolverToTask` and the real
 * `createCallerDynamicReferenceResolver`, wired as `local run-task` wires them
 * (`command.ts`: the hook forwards the workload it is handed). Reads the
 * endpoint of the client the lookup was SENT through.
 */

const h = vi.hoisted(() => ({
  sent: [] as { service: 'sm' | 'ssm'; endpoint: unknown; token: string }[],
}));

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: class {
    constructor(private readonly cfg: Record<string, unknown>) {}
    send = async (cmd: { input: { SecretId: string } }): Promise<unknown> => {
      h.sent.push({ service: 'sm', endpoint: this.cfg['endpoint'], token: cmd.input.SecretId });
      return { SecretString: JSON.stringify({ k: 'v' }) };
    };
    destroy(): void {}
  },
  GetSecretValueCommand: class {
    constructor(public input: unknown) {}
  },
}));
vi.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: class {
    constructor(private readonly cfg: Record<string, unknown>) {}
    send = async (cmd: { input: { Name: string } }): Promise<unknown> => {
      h.sent.push({ service: 'ssm', endpoint: this.cfg['endpoint'], token: cmd.input.Name });
      return { Parameter: { Type: 'String', Value: 'v' } };
    };
    destroy(): void {}
  },
  GetParameterCommand: class {
    constructor(public input: unknown) {}
  },
}));

import { applyCrossStackResolverToTask } from '../../../src/local/ecs-task-resolver.js';
import { createCallerDynamicReferenceResolver } from '../../../src/local/dynamic-reference.js';
import { mixedModeEmulatorOverride } from '../../../src/local/local-aws-wiring.js';
import {
  resetAwsClientDefaults,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';

const EMULATOR = {
  endpoint: 'https://127.0.0.1:9381',
  credentials: { accessKeyId: 'EMULATORKEY000000000', secretAccessKey: 'e' },
};
const SERVICE_ID = { sm: 'SECRETS_MANAGER', ssm: 'SSM' } as const;
const CONTAINERS = ['app', 'side'] as const;

function tokenFor(service: 'sm' | 'ssm', container: string): string {
  return service === 'sm'
    ? `{{resolve:secretsmanager:${container}-secret:SecretString:k}}`
    : `{{resolve:ssm:/${container}/param}}`;
}

function container(name: string): ResolvedEcsContainer {
  return {
    name,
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
  } as unknown as ResolvedEcsContainer;
}

function task(): ResolvedEcsTask {
  return {
    stack: { stackName: 'S1', displayName: 'S1', artifactId: 'S1', template: { Resources: {} }, dependencyNames: [], region: 'us-east-1' },
    taskDefinitionLogicalId: 'TD',
    resource: {
      Type: 'AWS::ECS::TaskDefinition',
      Properties: {
        ContainerDefinitions: CONTAINERS.map((n) => ({
          Name: n,
          Environment: [{ Name: 'IMPORTED', Value: { 'Fn::ImportValue': `${n}-export` } }],
        })),
      },
    },
    family: 'fam',
    networkMode: 'bridge',
    containers: CONTAINERS.map(container),
    volumes: [],
    warnings: [],
  } as unknown as ResolvedEcsTask;
}

/** Mixed mode with `service` excepted for `excepting` only (its own section). */
function installRouting(service: 'sm' | 'ssm', excepting: string | undefined): void {
  const svc = SERVICE_ID[service];
  setActiveWorkloadAwsWiring({
    mode: 'forward',
    mixed: { realServices: [svc], emulatorClientOverride: EMULATOR },
    dispose: () => {},
  } as never);
  setAwsEmulatorServiceRouting({
    realServices: [svc],
    override: EMULATOR,
    envOverrides: {
      Parameters: {},
      ...(excepting !== undefined && { [excepting]: { [`AWS_ENDPOINT_URL_${svc}`]: 'real-aws' } }),
    },
  });
  setAwsEndpointOverrideSource(mixedModeEmulatorOverride);
}

async function run(service: 'sm' | 'ssm'): Promise<void> {
  const resolver = createCallerDynamicReferenceResolver(undefined);
  try {
    await applyCrossStackResolverToTask(task(), {
      resources: {},
      consumerRegion: 'us-east-1',
      crossStackResolver: {
        resolveImport: async (name: string) => tokenFor(service, name.replace(/-export$/, '')),
        resolveGetStackOutput: async () => undefined,
      },
      // As `local run-task` wires it (src/cli/commands/local-run-task/command.ts).
      resolveDynamicReferences: (value, producerRegion, workload) =>
        resolver.resolveString(value, {
          region: producerRegion,
          consumer: 'test',
          workload,
          overridable: false,
        }),
    });
  } finally {
    resolver.dispose();
  }
}

beforeEach(() => {
  h.sent.length = 0;
  resetAwsClientDefaults();
});
afterEach(() => {
  setAwsEmulatorServiceRouting(undefined);
  setActiveWorkloadAwsWiring(undefined);
  setAwsEndpointOverrideSource(undefined);
  resetAwsClientDefaults();
});

const CASES = (['sm', 'ssm'] as const).flatMap((service) =>
  ([...CONTAINERS, undefined] as const).map((excepting) => [service, excepting ?? 'none'] as const)
);

describe('a cross-stack {{resolve:}} token follows its container exceptions (go-to-k/cdkd#8409)', () => {
  it('covers every service x excepting container (population floor)', () => {
    expect(CASES).toHaveLength(6);
    expect(new Set(CASES.map((c) => c.join('|'))).size).toBe(CASES.length);
  });

  it.each(CASES)('%s, excepted for %s', async (service, excepting) => {
    installRouting(service, excepting === 'none' ? undefined : excepting);
    await run(service);

    expect(h.sent).toHaveLength(CONTAINERS.length);
    for (const name of CONTAINERS) {
      const call = h.sent.find((s) => s.token.includes(name));
      expect(call, name).toBeDefined();
      // Real AWS (no endpoint) only for the container that excepts the service.
      expect(call!.endpoint, name).toBe(name === excepting ? undefined : EMULATOR.endpoint);
    }
  });
});
