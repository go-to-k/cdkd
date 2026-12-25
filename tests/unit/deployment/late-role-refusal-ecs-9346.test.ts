/**
 * go-to-k/cdkd#9346: ECS accepts a service, then fails its deployment because
 * it could not assume a role. The real `DeployEngine`, retry loop and
 * `ECSProvider` run against a fake ECS on a fake clock, over the product of
 * the role's kind, where its write came from, and create / update.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CreateServiceCommand,
  DeleteServiceCommand,
  DescribeServicesCommand,
  UpdateServiceCommand,
  type Deployment,
  type Service,
} from '@aws-sdk/client-ecs';

const hoisted = vi.hoisted(() => ({
  send: undefined as unknown as (command: unknown) => Promise<unknown>,
  log: vi.fn(),
  /** Runs in each back-off of the engine's retry loop. */
  onBackOff: async (): Promise<void> => {},
}));

vi.mock('@aws-sdk/client-ecs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ecs')>();
  return {
    ...actual,
    ECSClient: vi.fn(() => ({
      send: (command: unknown) => hoisted.send(command),
      config: { region: () => Promise.resolve('us-east-1') },
    })),
    waitUntilServicesStable: async (
      { client }: { client: { send(command: unknown): Promise<unknown> } },
      input: { cluster?: string; services: string[] }
    ) => {
      await client.send(new actual.DescribeServicesCommand(input));
      return { state: 'SUCCESS' };
    },
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: hoisted.log,
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: { send: vi.fn(() => Promise.reject(new Error('no DescribeType'))) },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const passTime = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms);
};

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return {
    ...actual,
    withRetry: (
      operation: () => Promise<unknown>,
      logicalId: string,
      opts: Record<string, unknown> = {}
    ) =>
      actual.withRetry(operation, logicalId, {
        ...opts,
        sleep: async (ms: number) => {
          passTime(ms);
          await hoisted.onBackOff();
        },
      }),
  };
});

import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { withRetry } from '../../../src/deployment/retry.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import {
  LATE_ROLE_REFUSAL_MAX_RETRIES,
  markLateRoleRefusal,
  mayTrust,
} from '../../../src/deployment/retryable-errors/late-role-refusal.js';
import { FRESH_PRINCIPAL_OPAQUE_WINDOW_MS } from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { resetInterruptWatchLatch } from '../../../src/provisioning/interrupt-watch.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import {
  serviceInactiveWait,
  settleRolloutDelays,
} from '../../../src/provisioning/providers/ecs/shared.js';
import { unassumedRolesIn, unassumedRolesText } from '../../../src/provisioning/providers/ecs/unassumed-roles.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';

const REGION = 'us-east-1';
const STACK = 'late-9346';
const T0 = Date.parse('2026-01-01T00:00:00Z');
const roleArn = (name: string): string => `arn:aws:iam::123456789012:role/${name}`;
const trust = (service: string) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: service }, Action: 'sts:AssumeRole' }],
});

/** One rollout takes this long to be judged. */
const VERDICT_MS = 20_000;

/** ECS, whose deployments fail until `assumableAt` with `refusal` as the event. */
class FakeEcs {
  assumableAt = Infinity;
  refusal = '';
  /** Events reach DescribeServices this long after the FAILED deployment does. */
  eventLagMs = 0;
  /** Measured for a lifecycle hook role: the service returns to its old deployment, same id. */
  rollsBack = true;
  drainMs = 8_000;
  /** ECS releases the name right after a DescribeServices still saw it held. */
  releasesAfterRead = false;
  service: (Service & { drainedAt?: number }) | undefined;
  calls: string[] = [];
  private ids = 0;
  private judged: Array<{ deployment: Deployment; at: number }> = [];

  private start(service: Service, taskDefinition: string | undefined): void {
    const deployment: Deployment = {
      id: `ecs-svc/${++this.ids}`,
      status: 'PRIMARY',
      taskDefinition,
      rolloutState: 'IN_PROGRESS',
      createdAt: new Date(),
    };
    const previous = (service.deployments ?? []).filter((d) => d.rolloutState === 'COMPLETED');
    service.deployments = [deployment, ...previous.map((d) => ({ ...d, status: 'ACTIVE' }))];
    service.taskDefinition = taskDefinition;
    this.judged.push({ deployment, at: Date.now() + VERDICT_MS });
  }

  /** What `DescribeServices` waits out: every pending verdict. */
  private judge(): void {
    for (const { deployment, at } of this.judged.splice(0)) {
      const usedAt = deployment.createdAt!.getTime() + 5_000;
      if (Date.now() < at) vi.setSystemTime(at);
      if (usedAt >= this.assumableAt) {
        deployment.rolloutState = 'COMPLETED';
        this.service!.deployments = [deployment];
        continue;
      }
      deployment.rolloutState = 'FAILED';
      this.service!.events = [
        { createdAt: new Date(Date.now() + this.eventLagMs), message: this.refusal },
        ...(this.service!.events ?? []),
      ];
      const old = this.service!.deployments!.find((d) => d !== deployment);
      if (this.rollsBack && old !== undefined) {
        old.status = 'PRIMARY';
        this.service!.taskDefinition = old.taskDefinition;
        this.service!.deployments = [old];
      }
    }
  }

  async send(command: unknown): Promise<unknown> {
    const at = (Date.now() - T0) / 1000;
    if (command instanceof CreateServiceCommand) {
      if (this.service?.status === 'DRAINING') {
        this.calls.push(`refused ${at}`);
        throw Object.assign(new Error('Unable to Start a service that is still draining.'), {
          name: 'InvalidParameterException',
          $metadata: { httpStatusCode: 400 },
        });
      }
      this.calls.push('create');
      if (this.service?.status !== 'ACTIVE') {
        this.service = {
          serviceArn: `arn:aws:ecs:us-east-1:123456789012:service/c/${command.input.serviceName}`,
          serviceName: command.input.serviceName,
          status: 'ACTIVE',
          deployments: [],
          events: [],
        };
        this.start(this.service, command.input.taskDefinition);
      }
      return { service: structuredClone(this.service) };
    }
    if (command instanceof UpdateServiceCommand) {
      this.calls.push(command.input.forceNewDeployment === true ? 'update forced' : 'update');
      const service = this.service!;
      if (
        command.input.forceNewDeployment === true ||
        command.input.taskDefinition !== service.taskDefinition
      ) {
        this.start(service, command.input.taskDefinition);
      }
      return { service: structuredClone(service) };
    }
    if (command instanceof DeleteServiceCommand) {
      this.calls.push('delete');
      this.service = { ...this.service!, status: 'DRAINING', drainedAt: Date.now() + this.drainMs };
      return {};
    }
    if (command instanceof DescribeServicesCommand) {
      this.calls.push('describe');
      const service = this.service;
      if (service === undefined) return { services: [], failures: [{ reason: 'MISSING' }] };
      if (service.status === 'DRAINING' && Date.now() >= service.drainedAt!) {
        service.status = 'INACTIVE';
      }
      this.judge();
      const shown = structuredClone(service);
      if (service.status === 'DRAINING' && this.releasesAfterRead) service.status = 'INACTIVE';
      return {
        services: [
          {
            ...shown,
            events: (service.events ?? []).filter((e) => e.createdAt!.getTime() <= Date.now()),
          },
        ],
      };
    }
    throw new Error(`fake ECS: ${String((command as object).constructor.name)}`);
  }

  count(what: string): number {
    return this.calls.filter((c) => c.split(' ')[0] === what).length;
  }
}

let ecs: FakeEcs;

/**
 * Every role ECS assumes for a service once the request was accepted. Only the lifecycle hook text
 * was measured; the volume and task texts are from the AWS docs, and the others are assumed.
 */
const ROLE_KINDS = {
  'lifecycle hook': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) =>
      `Service deployment rolled back because PRE_SCALE_UP lifecycle hook(s) failed. ECS was unable to assume role ${arn}.`,
    service: (role: unknown) => ({
      DeploymentConfiguration: {
        LifecycleHooks: [
          { HookTargetArn: 'arn:aws:lambda:us-east-1:123456789012:function:h', RoleArn: role, LifecycleStages: ['PRE_SCALE_UP'] },
        ],
      },
    }),
  },
  'blue/green load balancer': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) => `(service s) failed to update the listener rule. ECS was unable to assume role ${arn}.`,
    service: (role: unknown) => ({
      LoadBalancers: [
        { ContainerName: 'c', ContainerPort: 80, TargetGroupArn: 'tg', AdvancedConfiguration: { RoleArn: role, AlternateTargetGroupArn: 'tg2', ProductionListenerRule: 'r' } },
      ],
    }),
  },
  'volume infrastructure': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) =>
      `(service s) failed to launch a task with (error ECS was unable to assume the configured ECS Infrastructure Role '${arn}'. Please verify that the role being passed has the proper trust relationship with Amazon ECS).`,
    service: (role: unknown) => ({
      VolumeConfigurations: [{ Name: 'v', ManagedEBSVolume: { RoleArn: role, SizeInGiB: 1 } }],
    }),
  },
  'Service Connect TLS': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) => `(service s) could not set up TLS: ECS was unable to assume role ${arn}.`,
    service: (role: unknown) => ({
      ServiceConnectConfiguration: {
        Enabled: true,
        Services: [{ PortName: 'p', Tls: { IssuerCertificateAuthority: { AwsPcaAuthorityArn: 'ca' }, RoleArn: role } }],
      },
    }),
  },
  'VPC Lattice': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) => `(service s) could not register targets: ECS was unable to assume role ${arn}.`,
    service: (role: unknown) => ({
      VpcLatticeConfigurations: [{ PortName: 'p', RoleArn: role, TargetGroupArn: 'tg' }],
    }),
  },
  'classic service': {
    principal: 'ecs.amazonaws.com',
    refusal: (arn: string) => `(service s) failed to register targets: ECS was unable to assume role ${arn}.`,
    service: (role: unknown) => ({
      Role: role,
      LoadBalancers: [{ ContainerName: 'c', ContainerPort: 80, TargetGroupArn: 'tg' }],
    }),
  },
  'task execution': {
    principal: 'ecs-tasks.amazonaws.com',
    refusal: (arn: string) =>
      `(service s) failed to launch a task with (error ECS was unable to assume the role '${arn}' that was provided for this task. Please verify that the role being passed has the proper trust relationship and permissions and that your IAM user has permissions to pass this role.).`,
    // Named by the task definition, not by the service.
    service: () => ({}),
  },
} as const;
type RoleKind = keyof typeof ROLE_KINDS;

/** Where the role's last write came from, and whether waiting can help. */
const ROLE_ORIGINS = {
  created: true,
  'trust policy updated': true,
  'policy attached': true,
  'not written in this run': false,
  'created, but trusting another service': false,
  'old, beside another new role': false,
} as const;
type RoleOrigin = keyof typeof ROLE_ORIGINS;

const DONE = { physicalId: 'x', attributes: {} };

function engineFor(resources: StackState['resources'], options: object = {}): DeployEngine {
  const ecsProvider = new ECSProvider();
  const fake = {
    create: vi.fn(async (id: string, type: string) =>
      type === 'AWS::IAM::Role'
        ? { physicalId: id, attributes: { Arn: roleArn(id) } }
        : { physicalId: type === 'AWS::ECS::TaskDefinition' ? 'td:2' : id, attributes: {} }
    ),
    update: vi.fn(async (_id: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
    delete: vi.fn(async () => undefined),
    getAttribute: vi.fn(async (id: string) => roleArn(id)),
    readCurrentState: vi.fn(async () => undefined),
  };
  const providerOf = (type: string) => (type === 'AWS::ECS::Service' ? ecsProvider : fake);
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources,
  };
  return new DeployEngine(
    {
      getState: vi.fn().mockResolvedValue({ state, etag: 'e' }),
      saveState: vi.fn().mockResolvedValue('e2'),
    } as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: providerOf,
      getProviderFor: ({ resourceType }: { resourceType: string }) => ({
        provider: providerOf(resourceType),
        provisionedBy: 'sdk',
      }),
      getRegisteredTypes: () => [],
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, noRollback: true, ...options },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
}

const recordOf = (resourceType: string, physicalId: string, properties: Record<string, unknown>, attributes = {}) => ({
  physicalId,
  resourceType,
  properties,
  observedProperties: properties,
  attributes,
  dependencies: [],
  provisionedBy: 'sdk' as const,
});

function scenario(kind: RoleKind, origin: RoleOrigin, op: 'create' | 'update') {
  const { principal, service, refusal } = ROLE_KINDS[kind];
  const role = { 'Fn::GetAtt': ['Role', 'Arn'] };
  const trusted = origin === 'created, but trusting another service' ? 'lambda.amazonaws.com' : principal;
  const roleProps = { AssumeRolePolicyDocument: trust(trusted) };
  const resources: StackState['resources'] = {};
  if (!origin.startsWith('created')) {
    resources['Role'] = recordOf(
      'AWS::IAM::Role',
      'Role',
      origin === 'trust policy updated' ? { AssumeRolePolicyDocument: trust('ec2.amazonaws.com') } : roleProps,
      { Arn: roleArn('Role') }
    );
  }
  const base = { Cluster: 'c', ServiceName: 's', DesiredCount: 0 };
  const taskProps = kind === 'task execution' ? { Family: 'f', ExecutionRoleArn: role } : { Family: 'f' };
  if (op === 'update') {
    resources['Service'] = recordOf(
      'AWS::ECS::Service',
      'arn:aws:ecs:us-east-1:123456789012:service/c/s',
      // A changed `Role` replaces the service.
      { ...base, TaskDefinition: 'td:1', ...(kind === 'classic service' && { Role: roleArn('Role') }) }
    );
    ecs.service = {
      serviceArn: 'arn:aws:ecs:us-east-1:123456789012:service/c/s',
      serviceName: 's',
      status: 'ACTIVE',
      taskDefinition: 'td:1',
      deployments: [
        { id: 'ecs-svc/old', status: 'PRIMARY', taskDefinition: 'td:1', rolloutState: 'COMPLETED', createdAt: new Date(T0 - 1e6) },
      ],
      events: [{ createdAt: new Date(T0 - 1e6), message: refusal(roleArn('Role')) }],
    };
  }
  const template: CloudFormationTemplate = {
    Resources: {
      Role: { Type: 'AWS::IAM::Role', Properties: roleProps },
      ...(origin === 'policy attached' && {
        Policy: {
          Type: 'AWS::IAM::Policy',
          Properties: { PolicyName: 'p', PolicyDocument: {}, Roles: [{ Ref: 'Role' }] },
        },
      }),
      ...(origin === 'old, beside another new role' && {
        Other: { Type: 'AWS::IAM::Role', Properties: { AssumeRolePolicyDocument: trust(principal) } },
      }),
      Task: { Type: 'AWS::ECS::TaskDefinition', Properties: taskProps },
      Service: {
        Type: 'AWS::ECS::Service',
        Properties: { ...base, TaskDefinition: { Ref: 'Task' }, ...service(role) },
        ...(origin === 'policy attached' && { DependsOn: ['Policy'] }),
        ...(origin === 'old, beside another new role' && { DependsOn: ['Other'] }),
      },
    },
  };
  ecs.refusal = refusal(roleArn('Role'));
  return { run: (options = {}) => engineFor(resources, options).deploy(STACK, template) };
}

const messageOf = async (run: Promise<unknown>): Promise<string> => {
  const error = await run.then(
    () => undefined,
    (e: unknown) => e
  );
  if (error === undefined) throw new Error('the deploy succeeded');
  const texts: string[] = [];
  for (let e: unknown = error; e instanceof Error; e = e.cause) texts.push(e.message);
  return texts.join('\n');
};

const saved = { ...settleRolloutDelays };
const savedInactive = { ...serviceInactiveWait };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  hoisted.log.mockClear();
  hoisted.onBackOff = async () => {};
  ecs = new FakeEcs();
  hoisted.send = (command) => ecs.send(command);
  settleRolloutDelays.sleep = async (ms) => passTime(ms);
  serviceInactiveWait.sleep = async (ms) => passTime(ms);
});

afterEach(() => {
  Object.assign(settleRolloutDelays, saved);
  Object.assign(serviceInactiveWait, savedInactive);
  vi.useRealTimers();
});

const rows = (Object.keys(ROLE_KINDS) as RoleKind[]).flatMap((kind) =>
  (Object.keys(ROLE_ORIGINS) as RoleOrigin[]).flatMap((origin) =>
    (['create', 'update'] as const)
      // A service whose `Role` is new is replaced, so its row is the create.
      .filter((op) => !(op === 'update' && kind === 'classic service' && origin.startsWith('created')))
      .map((op) => [op, kind, origin] as const)
  )
);

describe('a service deployment ECS fails because it could not assume a role (#9346)', () => {
  it('covers the whole table', () => expect(rows).toHaveLength(82));

  it.each(rows)('%s, %s role, %s', async (op, kind, origin) => {
    const { run } = scenario(kind, origin, op);
    ecs.assumableAt = T0 + 20_000;
    if (ROLE_ORIGINS[origin]) {
      await run();
      expect(ecs.count(op)).toBe(2);
      expect(ecs.count('delete')).toBe(op === 'create' ? 1 : 0);
      expect(ecs.service!.status).toBe('ACTIVE');
      expect(ecs.service!.deployments![0]!.rolloutState).toBe('COMPLETED');
    } else {
      expect(await messageOf(run())).toContain('The IAM role that ECS did not assume: Role.');
      expect(ecs.count(op)).toBe(1);
      expect(ecs.count('delete')).toBe(op === 'create' ? 1 : 0);
    }
  });

  it.each(['create', 'update'] as const)(
    '%s: a role that never works ends within the bound, with the error it has today',
    async (op) => {
      const { run } = scenario('lifecycle hook', 'created', op);
      const message = await messageOf(run());
      const tries = ecs.count(op);
      expect(tries).toBeGreaterThan(1);
      expect(tries).toBeLessThanOrEqual(LATE_ROLE_REFUSAL_MAX_RETRIES + 1);
      expect(ecs.count('delete')).toBe(op === 'create' ? tries : 0);
      expect(message).toMatch(/did not reach steady state: its deployment circuit breaker/);
      expect(message).toContain('The IAM role that ECS did not assume: Role.');
      expect(message).not.toContain('123456789012:role');
      expect(Date.now() - T0).toBeLessThan(FRESH_PRINCIPAL_OPAQUE_WINDOW_MS * 2);
    }
  );

  it('an update whose failed deployment stays on the service forces the next one', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'update');
    ecs.rollsBack = false;
    ecs.assumableAt = T0 + 20_000;
    await run();
    expect(ecs.calls.filter((c) => c.startsWith('update'))).toEqual(['update', 'update', 'update forced']);
  });

  it('an update ECS rolled back is sent again without a forced deployment', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'update');
    ecs.assumableAt = T0 + 20_000;
    await run();
    expect(ecs.calls.filter((c) => c.startsWith('update'))).toEqual(['update', 'update']);
    // The waiter's read, the verdict's, which already holds the event, and the one before the resend.
    expect(ecs.calls.lastIndexOf('update') - ecs.calls.indexOf('update') - 1).toBe(3);
  });

  it('reads the service again when the event comes after the verdict', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.eventLagMs = 2_000;
    ecs.assumableAt = T0 + 20_000;
    await run();
    expect(ecs.count('create')).toBe(2);
  });

  it('waits out a name ECS still holds, then creates once', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.drainMs = 40_000;
    ecs.assumableAt = T0 + 20_000;
    await run();
    expect(ecs.count('refused')).toBeGreaterThan(0);
    expect(ecs.count('create')).toBe(2);
  });

  it('still deletes its own service when the name was held at the probe but free at the create', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.drainMs = 1e9;
    ecs.releasesAfterRead = true;
    await messageOf(run());
    expect(ecs.count('create')).toBeGreaterThan(1);
    expect(ecs.count('delete')).toBe(ecs.count('create'));
  });

  it('a service that held the name before this deploy is neither deleted nor sent again', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    await ecs.send(new CreateServiceCommand({ cluster: 'c', serviceName: 's', taskDefinition: 'td:2' }));
    ecs.calls = [];
    expect(await messageOf(run())).toContain('The IAM role that ECS did not assume: Role.');
    expect(ecs.count('create')).toBe(1);
    expect(ecs.count('delete')).toBe(0);
  });

  const warned = (): string => hoisted.log.mock.calls.map((call) => String(call[0])).join('\n');
  /** The create after the first one creates or not, then its answer is lost. */
  const loseSecondAnswer = (status: number, reaches: boolean) => {
    const send = hoisted.send;
    let creates = 0;
    hoisted.send = async (command) => {
      if (!(command instanceof CreateServiceCommand) || ++creates !== 2) return send(command);
      if (reaches) await send(command);
      throw Object.assign(new Error('lost'), { $metadata: { httpStatusCode: status } });
    };
  };

  it('records a second service whose answer was lost, though the name was draining at the probe', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.drainMs = 1e9;
    ecs.releasesAfterRead = true;
    loseSecondAnswer(200, true);
    await messageOf(run());
    expect(warned()).toContain('It is recorded on the failed create');
  });

  it('does not take its own draining service for the one a lost answer made', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.drainMs = 40_000;
    loseSecondAnswer(500, false);
    await run().catch(() => undefined);
    expect(warned()).not.toContain('It is recorded on the failed create');
  });

  it('still deletes its next service when the name could not be read before it', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    const send = hoisted.send;
    let previous: unknown;
    hoisted.send = async (command) => {
      const afterDelete = previous instanceof DeleteServiceCommand;
      previous = command;
      if (afterDelete && command instanceof DescribeServicesCommand) {
        ecs.service!.status = 'INACTIVE';
        throw new Error('unreadable');
      }
      return send(command);
    };
    await messageOf(run());
    expect(ecs.count('create')).toBeGreaterThan(1);
    expect(ecs.count('delete')).toBe(ecs.count('create'));
  });

  it('leaves a service someone else made under the name it had just freed', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    const send = hoisted.send;
    hoisted.send = async (command) => {
      const answer = await send(command);
      if (command instanceof DeleteServiceCommand) {
        ecs.service!.status = 'INACTIVE';
        await ecs.send(new CreateServiceCommand({ cluster: 'c', serviceName: 's', taskDefinition: 'x' }));
      }
      return answer;
    };
    await messageOf(run());
    expect(ecs.count('delete')).toBe(1);
    expect(ecs.service!.status).toBe('ACTIVE');
  });

  it('names the role in each announced retry and when the name never becomes free', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.drainMs = 1e9;
    const message = await messageOf(run());
    expect(message).toContain('still draining');
    expect(message).toContain('The IAM role that ECS did not assume: Role.');
    expect(warned()).toContain('an IAM role this deploy had just written (Role); trying again in 10s');
    expect(ecs.count('create')).toBe(1);
  });

  it('Ctrl-C in the back-off ends the deploy with no second create', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    hoisted.onBackOff = async () => {
      process.emit('SIGINT');
    };
    try {
      await messageOf(run());
    } finally {
      resetInterruptWatchLatch();
    }
    expect(ecs.count('create')).toBe(1);
    expect(ecs.count('delete')).toBe(1);
  });

  it('--resource-timeout in the back-off ends the resource with no second create', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    hoisted.onBackOff = () => new Promise((resolve) => setTimeout(resolve, 1_500));
    const message = await messageOf(run({ resourceWarnAfterMs: 500, resourceTimeoutMs: 1_000 }));
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(message).toMatch(/timeout|timed out/i);
    expect(ecs.count('create')).toBe(1);
  });

  it.each(['rollback replay', 'drift revert'])(
    'a %s after a failed update forces nothing and reads nothing first',
    async (route) => {
      scenario('lifecycle hook', 'created', 'update');
      ecs.rollsBack = false;
      const provider = new ECSProvider();
      const before = { Cluster: 'c', ServiceName: 's', DesiredCount: 0, TaskDefinition: 'td:1' };
      const after = { ...before, TaskDefinition: 'td:2' };
      const arn = ecs.service!.serviceArn!;
      await expect(provider.update('Service', arn, 'AWS::ECS::Service', after, before)).rejects.toThrow('did not assume');
      ecs.calls = [];
      await provider.update('Service', arn, 'AWS::ECS::Service', after, before, {
        ...(route === 'rollback replay' ? { replayingState: true } : { desiredFromAwsReadback: true }),
      } as never);
      expect(ecs.calls[0]).toBe('update');
      expect(ecs.calls).not.toContain('update forced');
    }
  );

  it('an event older than the deployment does not explain its failure', async () => {
    const { run } = scenario('lifecycle hook', 'trust policy updated', 'update');
    ecs.refusal = '(service s) (deployment ecs-svc/1) deployment failed: tasks failed to start.';
    expect(await messageOf(run())).not.toContain('did not assume');
    expect(ecs.count('update')).toBe(1);
  });

  it('a service that settles costs no extra call', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    ecs.assumableAt = 0;
    await run();
    // The name probe, the waiter's read, the rollout check and the drift baseline's read.
    expect(ecs.calls).toEqual(['describe', 'create', 'describe', 'describe', 'describe']);
  });

  it('a service whose delete failed is never created again', async () => {
    const { run } = scenario('lifecycle hook', 'created', 'create');
    const send = hoisted.send;
    hoisted.send = async (command) => {
      if (command instanceof DeleteServiceCommand) throw new Error('delete refused');
      return send(command);
    };
    ecs.assumableAt = T0 + 20_000;
    expect(await messageOf(run())).toContain('The IAM role that ECS did not assume: Role.');
    expect(ecs.count('create')).toBe(1);
  });

  it('names the role in words no retry rule reads as a refused request', () => {
    const text = unassumedRolesText([{ roleArn: roleArn('Role'), principal: 'ecs' }]);
    expect(isRetryableTransientError(new Error(text), text)).toBe(false);
  });

  it('--no-wait starts the service once and reads no event', async () => {
    process.env['CDKD_NO_WAIT'] = 'true';
    try {
      const { run } = scenario('lifecycle hook', 'created', 'create');
      await run();
      // The one read is the drift baseline's.
      expect(ecs.calls).toEqual(['create', 'describe']);
    } finally {
      delete process.env['CDKD_NO_WAIT'];
    }
  });
});

describe('the retry of a late role refusal', () => {
  const failure = () =>
    markLateRoleRefusal(new Error('ECS was unable to assume role x. cannot be assumed'), {
      roles: [{ roleArn: roleArn('Role'), principal: 'ecs' }],
      acceptedAtMs: Date.now(),
      resendable: true,
    });

  it('stops on an interrupt', async () => {
    const op = vi.fn(async () => Promise.reject(failure()));
    await expect(
      withRetry(op, 'S', { freshRoleAtMs: () => T0, isInterrupted: () => true })
    ).rejects.toThrow('Interrupted');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('stops once --resource-timeout has passed', async () => {
    vi.useRealTimers();
    const op = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw failure();
    });
    await expect(
      withResourceDeadline(
        () =>
          withRetry(op, 'S', { freshRoleAtMs: () => Date.now(), stopAtResourceDeadline: true }),
        {
          warnAfterMs: 5,
          timeoutMs: 20,
          onTimeout: () => new Error('timed out'),
        }
      )
    ).rejects.toThrow('timed out');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('never falls back to the wording rules, which would repeat it 26 times', async () => {
    const op = vi.fn(async () => Promise.reject(failure()));
    expect(isRetryableTransientError(failure(), retryClassificationText(failure()))).toBe(true);
    await expect(withRetry(op, 'S', {})).rejects.toThrow();
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('counts the age of the role from when AWS accepted the request', async () => {
    const op = vi.fn(async () => {
      const error = failure();
      passTime(FRESH_PRINCIPAL_OPAQUE_WINDOW_MS);
      throw error;
    });
    await expect(withRetry(op, 'S', { freshRoleAtMs: () => T0 })).rejects.toThrow();
    // The second request was accepted past the window.
    expect(op).toHaveBeenCalledTimes(2);
  });
});

describe('what an ECS text says', () => {
  const task = ROLE_KINDS['task execution'].refusal(roleArn('Role'));

  it('a task that started after the refusal clears it', () => {
    expect(unassumedRolesIn([task])).toHaveLength(1);
    expect(unassumedRolesIn(['(service s) has started 1 tasks: (task a).', task])).toEqual([]);
    expect(unassumedRolesIn([task, '(service s) has started 1 tasks: (task a).'])).toHaveLength(1);
  });

  it('a task that started later clears a refused volume role too', () => {
    const volume = ROLE_KINDS['volume infrastructure'].refusal(roleArn('Role'));
    expect(unassumedRolesIn([volume])).toEqual([{ roleArn: roleArn('Role'), principal: 'ecs' }]);
    expect(unassumedRolesIn(['(service s) has started 1 tasks: (task a).', volume])).toEqual([]);
  });

  it('reads the ARN with its path and without the full stop', () => {
    expect(
      unassumedRolesIn(['ECS was unable to assume role arn:aws-us-gov:iam::123456789012:role/a/b.c-d.'])
    ).toEqual([{ roleArn: 'arn:aws-us-gov:iam::123456789012:role/a/b.c-d', principal: 'ecs' }]);
  });

  it.each([
    '(service s) deployment failed: tasks failed to start.',
    'ECS was unable to assume role',
    `(service s) registered 1 targets in ${roleArn('Role')}`,
  ])('names no role: %s', (text) => {
    expect(unassumedRolesIn([text])).toEqual([]);
  });

  it.each([
    [trust('ecs.amazonaws.com'), 'ecs', true],
    [trust('ecs-tasks.amazonaws.com'), 'ecs', false],
    [trust('ecs.amazonaws.com'), 'ecs-tasks', false],
    [JSON.stringify(trust('ecs.amazonaws.com')), 'ecs', true],
    [{ Statement: { Effect: 'Allow', Principal: { Service: ['a.b', 'ecs.amazonaws.com'] } } }, 'ecs', true],
    [{ Statement: [{ Effect: 'Deny', Principal: { Service: 'ecs.amazonaws.com' } }] }, 'ecs', false],
    [{ Statement: [{ Effect: 'Allow', Principal: '*' }] }, 'ecs', true],
    [{ Statement: [] }, 'ecs', false],
    ['not json', 'ecs', true],
    [undefined, 'ecs', true],
  ])('mayTrust(%j, %s) is %s', (document, principal, expected) => {
    expect(mayTrust(document, principal)).toBe(expected);
  });
});
