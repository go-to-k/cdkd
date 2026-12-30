/**
 * go-to-k/cdkd#9344: an error a provider marks created-before-failure says its create already
 * returned. Replaying the whole create() sends that create again: a non-idempotent one collides
 * with the resource it made (or makes a second one), and the replay's error replaces the real
 * cause. The retry loop replays such an error only for a create its provider declares
 * idempotent. Generated over every retryable error the default classifier knows, at every place
 * a provider puts the mark, so a new retryable class or a new provider site is covered.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({ getAwsClients: () => ({}) }));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/resource-deadline.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/deployment/resource-deadline.js')>()),
  withResourceDeadline: vi.fn(async (operation: () => Promise<unknown>) => operation()),
}));

import { withRetry, type WithRetryOptions } from '../../../src/deployment/retry.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { provisionResource } from '../../../src/deployment/deploy-engine/provision.js';
import { createWithRollbackRetry } from '../../../src/deployment/rollback-executor/replay-retry.js';
import {
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  RETRYABLE_HTTP_STATUS_CODES,
} from '../../../src/deployment/retryable-errors/patterns.js';
import { THROTTLING_ERROR_NAMES } from '../../../src/deployment/retryable-errors/marks.js';
import {
  createdBeforeFailure,
  markAuxiliaryFailure,
  markCreatedBeforeFailure,
} from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

const ID = 'Res';
const TYPE = 'AWS::Test::Thing';
const PHYSICAL = 'made-by-attempt-1';
const noSleep = async (): Promise<void> => {};
const quiet = { debug: () => {}, warn: () => {} };

type Shape = { label: string; make: () => Error; opts?: WithRetryOptions };

function awsError(name: string, message: string, httpStatusCode = 400): Error {
  return Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });
}

const SHAPES: Shape[] = [
  ...[...THROTTLING_ERROR_NAMES].map((name) => ({
    label: `throttle ${name}`,
    make: () => awsError(name, 'Rate exceeded'),
  })),
  ...RETRYABLE_ERROR_MESSAGE_PATTERNS.map((pattern) => ({
    label: `pattern ${JSON.stringify(pattern)}`,
    make: () => awsError('ValidationException', `refused: ${pattern}`),
  })),
  ...[...RETRYABLE_HTTP_STATUS_CODES, 500, 502, 504].map((status) => ({
    label: `HTTP ${status}`,
    make: () => awsError('ServiceError', 'service failure', status),
  })),
  {
    label: 'socket reset on a replayable create',
    make: () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
    opts: { replayAmbiguousSocketError: true },
  },
  {
    label: 'custom classifier',
    make: () => new Error('anything'),
    opts: { isRetryable: () => true, maxRetries: 3 },
  },
];

/** Where providers put the mark: on the thrown wrapper, beneath it, beside an auxiliary mark. */
const PLACEMENTS: Array<{ label: string; mark: (raw: Error) => Error }> = [
  {
    label: 'on the AWS error',
    mark: (raw) => markCreatedBeforeFailure(raw, ID, TYPE, PHYSICAL),
  },
  {
    label: 'on the provider wrapper',
    mark: (raw) =>
      markCreatedBeforeFailure(
        new ProvisioningError(`Failed to create ${ID}: ${raw.message}`, TYPE, ID, PHYSICAL, raw),
        ID,
        TYPE,
        PHYSICAL
      ),
  },
  {
    label: 'with the auxiliary mark',
    mark: (raw) => {
      markAuxiliaryFailure(raw, ID);
      return markCreatedBeforeFailure(
        new ProvisioningError(`Failed to create ${ID}: ${raw.message}`, TYPE, ID, PHYSICAL, raw),
        ID,
        TYPE,
        PHYSICAL
      );
    },
  },
];

async function attempts(
  make: () => Error,
  opts: WithRetryOptions
): Promise<{ count: number; error: unknown }> {
  let count = 0;
  const error = await withRetry(
    () => {
      count++;
      return count === 1 ? Promise.reject(make()) : Promise.resolve('ok');
    },
    ID,
    { sleep: noSleep, logger: quiet, ...opts }
  ).then(
    () => undefined,
    (e: unknown) => e
  );
  return { count, error };
}

describe('withRetry never replays a create that returned unless declared idempotent (go-to-k/cdkd#9344)', () => {
  it('covers every retryable class the classifier knows', async () => {
    let retryable = 0;
    for (const shape of SHAPES) {
      const control = await attempts(shape.make, shape.opts ?? {});
      if (control.count > 1) retryable++;
    }
    // Floor: the input space really is retryable, or the cases below prove nothing.
    expect(retryable).toBeGreaterThanOrEqual(
      THROTTLING_ERROR_NAMES.size + RETRYABLE_ERROR_MESSAGE_PATTERNS.length
    );
  });

  for (const shape of SHAPES) {
    for (const placement of PLACEMENTS) {
      it(`${shape.label}, mark ${placement.label}`, async () => {
        const control = await attempts(shape.make, shape.opts ?? {});
        if (control.count === 1) return;

        const stopped = await attempts(() => placement.mark(shape.make()), shape.opts ?? {});
        expect(stopped.count).toBe(1);
        expect(createdBeforeFailure(stopped.error, ID, TYPE)).toBe(PHYSICAL);

        const replayed = await attempts(() => placement.mark(shape.make()), {
          ...shape.opts,
          replayCreatedResource: true,
        });
        expect(replayed.count).toBe(2);
        expect(replayed.error).toBeUndefined();
      });
    }
  }
});

const throttleAfterCreate = (): Error =>
  markCreatedBeforeFailure(
    new ProvisioningError(
      `Failed to create ${ID}: LimitExceededException`,
      TYPE,
      ID,
      PHYSICAL,
      awsError('LimitExceededException', 'Rate exceeded')
    ),
    ID,
    TYPE,
    PHYSICAL
  );

type Declared = 'none' | 'resuming' | 'idempotent';

function declaration(declared: Declared): Partial<ResourceProvider> {
  if (declared === 'resuming') return { resumingCreateTypes: new Set([TYPE]) };
  if (declared === 'idempotent') return { idempotentCreateTypes: new Set([TYPE]) };
  return {};
}

describe('the deploy engine CREATE wires the declaration (go-to-k/cdkd#9344)', () => {
  function engineWith(provider: ResourceProvider): InstanceType<typeof DeployEngine> {
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    return new DeployEngine(
      {
        getState: vi.fn(),
        saveState: vi.fn().mockResolvedValue('etag'),
        loadRollbackJournal: vi.fn().mockResolvedValue(undefined),
      } as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      registry as unknown as never,
      {},
      'us-east-1'
    );
  }

  const provider = (declared: Declared): ResourceProvider => ({
    create: vi
      .fn()
      .mockRejectedValueOnce(throttleAfterCreate())
      .mockResolvedValue({ physicalId: PHYSICAL, attributes: {} }),
    update: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    ...declaration(declared),
  });
  const change = { logicalId: ID, changeType: 'CREATE', resourceType: TYPE, desiredProperties: {} };
  const template = {
    Resources: { [ID]: { Type: TYPE, Properties: {} } },
  } as unknown as CloudFormationTemplate;

  it('an undeclared type is not replayed', async () => {
    const p = provider('none');
    await expect(
      provisionResource(
        engineWith(p),
        ID,
        change as unknown as ResourceChange,
        {},
        'MyStack',
        template
      )
    ).rejects.toThrow('Failed to create resource Res');
    expect(p.create).toHaveBeenCalledTimes(1);
  });

  it.each(['resuming', 'idempotent'] as const)('a %s type is replayed and converges', async (declared) => {
    const p = provider(declared);
    await provisionResource(
      engineWith(p),
      ID,
      change as unknown as ResourceChange,
      {},
      'MyStack',
      template
    );
    expect(p.create).toHaveBeenCalledTimes(2);
  }, 20_000);
});

describe('an update that re-creates is replayed only for a declared type (go-to-k/cdkd#9344)', () => {
  // A provider's update() runs its own create() for a changed immutable name (IAM RoleName).
  const engine = (): InstanceType<typeof DeployEngine> =>
    new DeployEngine(
      {} as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      {} as unknown as never,
      {},
      'us-east-1'
    );

  it.each([
    ['none', 1],
    ['resuming', 2],
  ] as const)('a %s type: %i update attempt(s)', async (declared, calls) => {
    const update = vi
      .fn()
      .mockRejectedValueOnce(throttleAfterCreate())
      .mockResolvedValue({ physicalId: PHYSICAL });
    const p = { ...declaration(declared), update } as unknown as ResourceProvider;
    await engine()
      .withRetry(update, ID, undefined, undefined, p, undefined, undefined, TYPE)
      .catch(() => undefined);
    expect(update).toHaveBeenCalledTimes(calls);
  }, 20_000);
});

describe('the rollback re-create wires the declaration on both loops (go-to-k/cdkd#9344)', () => {
  // `inner`: a throttle only the inner default loop retries; `outer`: a refusal only the outer
  // classifier retries. Each proves its own loop forwards the declaration.
  const run = (declared: Declared, loop: 'inner' | 'outer') => {
    const failure =
      loop === 'inner'
        ? throttleAfterCreate()
        : markCreatedBeforeFailure(new Error('refused'), ID, TYPE, PHYSICAL);
    const create = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ physicalId: PHYSICAL, attributes: {} });
    const p = declaration(declared) as unknown as ResourceProvider;
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const promise = createWithRollbackRetry(p, create, ID, logger as never, undefined, (t) => t, {
      isRetryable: () => loop === 'outer',
      interruptedMessage: 'interrupted',
      resourceType: TYPE,
    });
    return { create, promise };
  };

  it.each(['inner', 'outer'] as const)('undeclared: the %s loop does not replay', async (loop) => {
    const { create, promise } = run('none', loop);
    await expect(promise).rejects.toThrow(loop === 'inner' ? 'LimitExceededException' : 'refused');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['resuming', 'inner'],
    ['resuming', 'outer'],
    ['idempotent', 'inner'],
    ['idempotent', 'outer'],
  ] as const)('a %s type: the %s loop replays', async (declared, loop) => {
    const { create, promise } = run(declared, loop);
    await expect(promise).resolves.toEqual({ physicalId: PHYSICAL, attributes: {} });
    expect(create).toHaveBeenCalledTimes(2);
  }, 20_000);
});

/**
 * Every file marking created-before-failure, classified. A type listed here resumes on a replay
 * (its provider declares it in `resumingCreateTypes` or `idempotentCreateTypes`); STOPS means a
 * replay would send the create again over what it made, so the retry loop throws instead. A new
 * site fails until it is classified.
 */
const STOPS: readonly string[] = [];
const MARK_SITES: Readonly<Record<string, readonly string[]>> = {
  'provisioning/cloud-control/copied-nested-tags.ts': STOPS,
  'provisioning/cloud-control/sg-default-egress.ts': STOPS,
  'provisioning/providers/acm-certificate/create.ts': ['AWS::CertificateManager::Certificate'],
  'provisioning/providers/agentcore-runtime-provider.ts': STOPS,
  'provisioning/providers/apigateway/method.ts': ['AWS::ApiGateway::Method'],
  'provisioning/providers/apigateway/stage.ts': STOPS,
  'provisioning/providers/appsync/graphql-api.ts': STOPS,
  'provisioning/providers/asg/create.ts': STOPS,
  'provisioning/providers/cloudtrail/core.ts': STOPS,
  'provisioning/providers/codebuild/create.ts': STOPS,
  'provisioning/providers/codecommit-repository/create.ts': STOPS,
  'provisioning/providers/cognito/create.ts': STOPS,
  'provisioning/providers/connect-instance-provider.ts': ['AWS::Connect::Instance'],
  'provisioning/providers/custom-resource/create-update.ts': STOPS,
  'provisioning/providers/docdb/cluster-create.ts': STOPS,
  'provisioning/providers/docdb/instance.ts': STOPS,
  'provisioning/providers/dynamodb-globaltable/create-commit.ts': STOPS,
  'provisioning/providers/dynamodb-table/create.ts': STOPS,
  'provisioning/providers/ec2-transit-gateway-metering-policy-provider.ts': STOPS,
  'provisioning/providers/ec2-vpc-endpoint-provider.ts': ['AWS::EC2::VPCEndpoint'],
  'provisioning/providers/ec2-vpn-gateway-route-propagation-provider.ts': STOPS,
  'provisioning/providers/ec2/gateway-attachment.ts': STOPS,
  'provisioning/providers/ec2/igw-eip.ts': STOPS,
  'provisioning/providers/ec2/instance-create.ts': ['AWS::EC2::Instance'],
  'provisioning/providers/ec2/nat-gateway.ts': ['AWS::EC2::NatGateway'],
  'provisioning/providers/ec2/security-group.ts': STOPS,
  'provisioning/providers/ec2/subnet.ts': STOPS,
  'provisioning/providers/ec2/vpc.ts': STOPS,
  'provisioning/providers/ecr-provider.ts': STOPS,
  'provisioning/providers/ecs/cluster-task-definition.ts': STOPS,
  'provisioning/providers/ecs/service-create.ts': STOPS,
  'provisioning/providers/efs/access-point.ts': ['AWS::EFS::AccessPoint'],
  'provisioning/providers/efs/file-system-create.ts': ['AWS::EFS::FileSystem'],
  'provisioning/providers/efs/mount-target.ts': STOPS,
  'provisioning/providers/elasticache/cache-cluster.ts': STOPS,
  'provisioning/providers/elbv2-listener-certificate-provider.ts': STOPS,
  'provisioning/providers/elbv2/listener.ts': STOPS,
  'provisioning/providers/elbv2/load-balancer.ts': ['AWS::ElasticLoadBalancingV2::LoadBalancer'],
  'provisioning/providers/elbv2/target-group.ts': ['AWS::ElasticLoadBalancingV2::TargetGroup'],
  'provisioning/providers/emr-cluster/create.ts': STOPS,
  'provisioning/providers/emr-instance-fleet-config/create.ts': STOPS,
  'provisioning/providers/emr-instance-group-config-provider.ts': STOPS,
  'provisioning/providers/eventbridge-archive-provider.ts': STOPS,
  'provisioning/providers/eventbridge-bus-provider.ts': STOPS,
  'provisioning/providers/eventbridge-rule/create.ts': ['AWS::Events::Rule'],
  'provisioning/providers/firehose/create.ts': STOPS,
  'provisioning/providers/frauddetector-detector-provider.ts': STOPS,
  'provisioning/providers/fsx-filesystem/create.ts': ['AWS::FSx::FileSystem'],
  'provisioning/providers/gamelift-game-server-group-provider.ts': STOPS,
  'provisioning/providers/iam-access-key-provider.ts': STOPS,
  'provisioning/providers/iam-instance-profile-provider.ts': ['AWS::IAM::InstanceProfile'],
  'provisioning/providers/iam-managed-policy/create.ts': ['AWS::IAM::ManagedPolicy'],
  'provisioning/providers/iam-role/create.ts': ['AWS::IAM::Role'],
  'provisioning/providers/iam-user-group/group.ts': ['AWS::IAM::Group'],
  'provisioning/providers/iam-user-group/user-create.ts': ['AWS::IAM::User'],
  'provisioning/providers/kinesis-streamconsumer-provider.ts': STOPS,
  'provisioning/providers/kinesis/create.ts': STOPS,
  'provisioning/providers/kms/key-create.ts': ['AWS::KMS::Key'],
  'provisioning/providers/lambda-alias-provider.ts': STOPS,
  'provisioning/providers/lambda-eventsource/create.ts': STOPS,
  'provisioning/providers/lambda-function/create.ts': STOPS,
  'provisioning/providers/lambda-microvm-image-provider.ts': STOPS,
  'provisioning/providers/lambda-network-connector-provider.ts': ['AWS::Lambda::NetworkConnector'],
  'provisioning/providers/lambda-web-function-endpoint-provider.ts': STOPS,
  'provisioning/providers/lambda-web-function-revision-provider.ts': STOPS,
  'provisioning/providers/logs-delivery-destination-provider.ts': ['AWS::Logs::DeliveryDestination'],
  'provisioning/providers/logs-delivery-provider.ts': STOPS,
  'provisioning/providers/logs-delivery-source-provider.ts': STOPS,
  'provisioning/providers/logs-loggroup/create.ts': ['AWS::Logs::LogGroup'],
  'provisioning/providers/neptune/cluster-create.ts': STOPS,
  'provisioning/providers/neptune/instance.ts': STOPS,
  'provisioning/providers/nested-stack/create-update.ts': STOPS,
  'provisioning/providers/pipes/create.ts': STOPS,
  'provisioning/providers/rds-dbproxy-endpoint-provider.ts': STOPS,
  'provisioning/providers/rds-dbproxy-targetgroup-provider.ts': STOPS,
  'provisioning/providers/rds-dbproxy/create.ts': STOPS,
  'provisioning/providers/rds-parameter-group-provider.ts': STOPS,
  'provisioning/providers/rds/cluster-create.ts': STOPS,
  'provisioning/providers/rds/instance-create.ts': STOPS,
  'provisioning/providers/route53/hosted-zone.ts': ['AWS::Route53::HostedZone'],
  'provisioning/providers/route53/record-set-group.ts': STOPS,
  'provisioning/providers/route53/record-set.ts': STOPS,
  'provisioning/providers/s3-bucket/create.ts': ['AWS::S3::Bucket'],
  'provisioning/providers/s3-directory-bucket/create.ts': STOPS,
  'provisioning/providers/s3-tables/table-bucket.ts': STOPS,
  'provisioning/providers/s3-tables/table.ts': STOPS,
  'provisioning/providers/s3-vectors-provider.ts': STOPS,
  'provisioning/providers/servicediscovery/namespace.ts': STOPS,
  'provisioning/providers/servicediscovery/service.ts': STOPS,
  'provisioning/providers/sns-topic-policy-provider.ts': ['AWS::SNS::TopicPolicy'],
  'provisioning/providers/sns-topic/create.ts': ['AWS::SNS::Topic'],
  'provisioning/providers/sqs-queue-policy-provider.ts': ['AWS::SQS::QueuePolicy'],
  'provisioning/providers/ssm-document-provider.ts': STOPS,
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function declaredTypes(property: 'resumingCreateTypes' | 'idempotentCreateTypes'): string[] {
  const declared: string[] = [];
  for (const file of tsFiles('src/provisioning')) {
    const source = readFileSync(file, 'utf8');
    const uses = source.split(property).length - 1;
    if (uses === 0) continue;
    const literal = [
      ...source.matchAll(
        new RegExp(`readonly ${property}: ReadonlySet<string> = new Set\\(\\[([^\\]]*)\\]\\);`, 'g')
      ),
    ];
    // Any other spelling (a computed set, a mutation) fails closed.
    expect({ file, uses }).toEqual({ file, uses: literal.length });
    for (const m of literal) declared.push(...[...m[1]!.matchAll(/'([^']+)'/g)].map((t) => t[1]!));
  }
  return declared;
}

describe('every created-before-failure site is classified (go-to-k/cdkd#9344)', () => {
  it('the population is every file that marks, and only those', () => {
    const sites = tsFiles('src')
      .filter((file) => file !== join('src', 'provisioning', 'auxiliary-failure.ts'))
      .filter((file) => readFileSync(file, 'utf8').includes('markCreatedBeforeFailure('))
      .map((file) => file.slice('src/'.length))
      .sort();
    expect(sites.length).toBeGreaterThanOrEqual(92);
    expect(sites).toEqual(Object.keys(MARK_SITES).sort());
  });

  it('a resuming site is declared by its provider, and nothing else is', () => {
    const resuming = Object.values(MARK_SITES).flat().sort();
    const declared = [...declaredTypes('resumingCreateTypes'), ...declaredTypes('idempotentCreateTypes')];
    for (const type of resuming) expect(declared).toContain(type);
    // A declared type that marks nowhere must still be a real resume: these two put a whole
    // document keyed by the parent and never mark.
    const unmarked = declared.filter((type) => !resuming.includes(type)).sort();
    expect(unmarked).toEqual(['AWS::Lambda::EventInvokeConfig', 'AWS::S3::BucketPolicy']);
  });
});

function callText(source: string, openParen: number): string {
  let depth = 0;
  for (let i = openParen; i < source.length; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')') {
      depth--;
      if (depth === 0) return source.slice(openParen, i + 1);
    }
  }
  throw new Error('unbalanced call');
}

describe('every retry loop around a create forwards the declaration (go-to-k/cdkd#9344)', () => {
  const calls = (pattern: RegExp): Array<{ at: string; text: string }> =>
    tsFiles('src').flatMap((file) => {
      const source = readFileSync(file, 'utf8');
      return [...source.matchAll(pattern)].flatMap((m) => {
        const text = callText(source, m.index + m[0].length - 1);
        const wrapsCreate = /\.(create|update)\(|withRetry\(create\b|^\(create\b/.test(text);
        const at = `${file}:${source.slice(0, m.index).split('\n').length}`;
        return wrapsCreate ? [{ at, text }] : [];
      });
    });

  /** The call's text with every nested `withRetry(...)` cut out, so each loop answers for itself. */
  const ownText = (text: string): string => {
    let out = text.slice(1);
    for (let at = out.search(/withRetry\(/); at !== -1; at = out.search(/withRetry\(/)) {
      const open = at + 'withRetry'.length;
      out = out.slice(0, at) + out.slice(open + callText(out, open).length);
    }
    return out;
  };

  /** Top-level arguments of a call's text, `(a, b(c, d), e)` -> 3. */
  const argumentCount = (text: string): number => {
    let depth = 0;
    let count = 1;
    for (const ch of text.slice(1, -1)) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) count++;
    }
    return text.slice(1, -1).trim().endsWith(',') ? count - 1 : count;
  };

  it('a bare withRetry wrapping a create passes replayCreatedResource', () => {
    // `drift --revert` never replaces, so its update() re-creates nothing.
    const sites = calls(/(?<![.\w])withRetry\(/g).filter(
      (c) => !c.at.startsWith('src/deployment/retry.ts') && !c.at.startsWith('src/cli/commands/drift/')
    );
    // The rollback re-create (both loops) and revert (both loops), and the two delete-then-create
    // replacement loops.
    expect(sites.length).toBeGreaterThanOrEqual(6);
    for (const site of sites) {
      const forwards = /replayCreatedResource/.test(ownText(site.text));
      expect({ at: site.at, forwards }).toEqual({ at: site.at, forwards: true });
    }
  });

  it("the engine's withRetry around a create or an update is told the type", () => {
    const sites = calls(/(?<=\b(?:engine|deps))\.withRetry\(/g);
    expect(sites.length).toBeGreaterThanOrEqual(7);
    // A create passes the type as `createOfType` (7th), an update as `updateOfType` (8th): the
    // 7th also turns on the socket-reset replay, which an update must not get.
    for (const site of sites) {
      const slot = /\.create\(/.test(site.text) ? 7 : 8;
      const typed =
        /,\s*resourceType\s*,?\s*\)$/.test(site.text) && argumentCount(site.text) === slot;
      expect({ at: site.at, typed }).toEqual({ at: site.at, typed: true });
    }
  });
});
