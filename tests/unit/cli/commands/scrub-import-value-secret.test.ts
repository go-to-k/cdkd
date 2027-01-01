import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

/**
 * Real resolver, fake leaf SDK clients only: a resolver double would never ask the state backend
 * for the cross-stack read.
 */

interface FakeClientConfig {
  region?: string;
}

interface FakeSend {
  ctorRegion: string | undefined;
  command: string;
  input: unknown;
}

const { secretResponses, secretSends, ssmSends, cfnSends, makeFakeClientClass } = vi.hoisted(() => {
  const secretResponses = new Map<string, unknown>();

  const makeFakeClientClass = (sends: FakeSend[], serviceLabel: string): unknown =>
    class {
      readonly ctorConfig: FakeClientConfig;
      constructor(ctorConfig: FakeClientConfig = {}) {
        this.ctorConfig = ctorConfig;
      }
      async send(command: { input?: unknown; constructor: { name: string } }): Promise<unknown> {
        const name = command.constructor.name;
        sends.push({ ctorRegion: this.ctorConfig.region, command: name, input: command.input });
        const response = secretResponses.get(`${serviceLabel}|${name}`);
        if (response === undefined) {
          throw new Error(`no ${serviceLabel} response primed for ${name}`);
        }
        if (response instanceof Error) throw response;
        return response;
      }
      destroy(): void {}
    };

  return {
    secretResponses,
    secretSends: [] as FakeSend[],
    ssmSends: [] as FakeSend[],
    cfnSends: [] as FakeSend[],
    makeFakeClientClass,
  };
});

vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, SSMClient: makeFakeClientClass(ssmSends, 'ssm') };
});

vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: makeFakeClientClass(secretSends, 'secretsmanager'),
  };
});

// Nothing is primed, so the `ListExports` fallback throws and reads as "not found"; also keeps
// real network calls out.
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, CloudFormationClient: makeFakeClientClass(cfnSends, 'cloudformation') };
});

vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return { ...actual, STSClient: makeFakeClientClass([], 'sts') };
});

const logLines: string[] = [];
vi.mock('../../../../src/utils/logger.js', () => {
  const push =
    (level: string) =>
    (...args: unknown[]): void => void logLines.push(`${level} ${args.map(String).join(' ')}`);
  const fake = {
    debug: push('debug'),
    info: push('info'),
    warn: push('warn'),
    error: push('error'),
    setLevel: (): void => {},
    child: (): unknown => fake,
  };
  return { getLogger: () => fake };
});

import { AwsClients, setAwsClients, resetAwsClients } from '../../../../src/utils/aws-clients.js';
import { resetAccountInfoCache } from '../../../../src/deployment/intrinsic-function-resolver.js';
import {
  clearRecordedSecretExpressions,
  SECRET_MASK,
} from '../../../../src/deployment/secret-redaction.js';
import {
  scrubStack,
  orderScrubTargets,
  producerPublishesSecretExpression,
  buildExportOwnerIndex,
  scrubRefusalWording,
} from '../../../../src/cli/commands/scrub.js';
import { IntrinsicFunctionResolver } from '../../../../src/deployment/intrinsic-function-resolver.js';
import {
  CrossAccountSecretRefusalError,
  IntrinsicResolutionRefusalError,
} from '../../../../src/utils/error-handler.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';
import { readResolverFamily } from '../../_resolver-family.js';
import { readScrubSource } from '../_scrub-source.js';

const REGION = 'us-east-1';
const CONSUMER = 'Consumer';
const PRODUCER = 'Producer';
const EXPORT_NAME = 'Producer:DbSecret';
const OUTPUT_NAME = 'DbSecret';
const SECRET_ID = 'prod/db/cred';
const SECRET_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
const PLAINTEXT = 'imported-db-password-2133';

const logger = {
  debug: (...a: unknown[]): void => void logLines.push(`debug ${a.map(String).join(' ')}`),
  info: (...a: unknown[]): void => void logLines.push(`info ${a.map(String).join(' ')}`),
  warn: (...a: unknown[]): void => void logLines.push(`warn ${a.map(String).join(' ')}`),
  error: (...a: unknown[]): void => void logLines.push(`error ${a.map(String).join(' ')}`),
} as never;

function makeStackInfo(
  properties: Record<string, unknown>,
  extra?: { outputs?: Record<string, unknown>; conditions?: Record<string, unknown> }
): {
  stackName: string;
  displayName: string;
  artifactId: string;
  template: CloudFormationTemplate;
  dependencyNames: string[];
  dependencyIds: string[];
} {
  return {
    stackName: CONSUMER,
    displayName: CONSUMER,
    artifactId: CONSUMER,
    dependencyNames: [], dependencyIds: [],
    template: {
      Resources: {
        Db: { Type: 'AWS::RDS::DBInstance', Properties: properties },
      },
      ...(extra?.conditions && { Conditions: extra.conditions }),
      ...(extra?.outputs && { Outputs: extra.outputs }),
    } as CloudFormationTemplate,
  };
}

/**
 * `MasterUsername` is the public literal `admin` in the template, so only a needle from the
 * cross-stack read can rewrite it.
 */
function makeConsumerState(
  properties: Record<string, unknown> = { MasterUserPassword: PLAINTEXT, MasterUsername: PLAINTEXT },
  outputs: Record<string, unknown> = {}
): StackState {
  return {
    version: 8,
    region: REGION,
    stackName: CONSUMER,
    resources: {
      Db: { physicalId: 'db-1', resourceType: 'AWS::RDS::DBInstance', properties },
    },
    outputs,
    lastModified: 0,
  };
}

function makeProducerState(outputs: Record<string, unknown>): StackState {
  return {
    version: 8,
    region: REGION,
    stackName: PRODUCER,
    resources: {},
    outputs,
    lastModified: 0,
  };
}

let stateBackend: {
  getState: ReturnType<typeof vi.fn>;
  saveState: ReturnType<typeof vi.fn>;
  purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
  listStacks: ReturnType<typeof vi.fn>;
};
let lockManager: {
  acquireLockWithRetry: ReturnType<typeof vi.fn>;
  listRetiringExports: ReturnType<typeof vi.fn>;
  releaseLock: ReturnType<typeof vi.fn>;
};
let savedRegion: string | undefined;

function useProducerOutputs(outputs: Record<string, unknown> | undefined): void {
  stateBackend.listStacks.mockResolvedValue(
    outputs ? [{ stackName: PRODUCER, region: REGION }] : []
  );
  stateBackend.getState.mockImplementation((stackName: string) => {
    if (stackName === PRODUCER) {
      return Promise.resolve(outputs ? { state: makeProducerState(outputs), etag: 'p-1' } : null);
    }
    return Promise.resolve({ state: consumerState, etag: 'c-1' });
  });
}

let consumerState: StackState;

beforeEach(() => {
  savedRegion = process.env['AWS_REGION'];
  process.env['AWS_REGION'] = REGION;
  secretResponses.clear();
  secretSends.length = 0;
  ssmSends.length = 0;
  cfnSends.length = 0;
  logLines.length = 0;
  resetAccountInfoCache();
  clearRecordedSecretExpressions();
  setAwsClients(new AwsClients({ region: REGION }));
  secretResponses.set('secretsmanager|GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: PLAINTEXT }),
  });
  consumerState = makeConsumerState();
  stateBackend = {
    getState: vi.fn(),
    saveState: vi.fn().mockResolvedValue('etag-2'),
    purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn().mockResolvedValue([]),
  };
  lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
  useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });
});

afterEach(() => {
  resetAwsClients();
  clearRecordedSecretExpressions();
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

function makeProducerStackInfo(outputs: Record<string, unknown>): {
  stackName: string;
  template: CloudFormationTemplate;
  dependencyNames: string[];
  dependencyIds: string[];
} {
  return {
    stackName: PRODUCER,
    dependencyNames: [], dependencyIds: [],
    template: { Resources: {}, Outputs: outputs } as CloudFormationTemplate,
  };
}

const SECRET_PRODUCER_OUTPUTS = {
  [OUTPUT_NAME]: { Value: SECRET_EXPR, Export: { Name: EXPORT_NAME } },
};
const PUBLIC_PRODUCER_OUTPUTS = {
  [OUTPUT_NAME]: { Value: { Ref: 'Bucket' }, Export: { Name: EXPORT_NAME } },
};

async function scrub(
  properties: Record<string, unknown>,
  extra?: {
    outputs?: Record<string, unknown>;
    conditions?: Record<string, unknown>;
    appStacks?: readonly unknown[];
    dryRun?: boolean;
  }
): Promise<{
  recordsChanged: number;
  secretsFound: number;
  secretBearingKeys: number;
  unverifiableReads: number;
  unverifiableProducerRecords: number;
}> {
  return await scrubStack(
    makeStackInfo(properties, extra) as never,
    REGION,
    stateBackend as never,
    lockManager as never,
    {
      dryRun: extra?.dryRun ?? false,
      logger,
      ...(extra?.appStacks && { appStacks: extra.appStacks as never }),
    }
  );
}

function savedState(): StackState {
  expect(stateBackend.saveState).toHaveBeenCalledTimes(1);
  return stateBackend.saveState.mock.calls[0]![2] as StackState;
}

describe('cdkd scrub resolves a cross-stack read (issue #2133)', () => {
  it('Fn::ImportValue: the producer state IS read, the imported secret becomes a needle, and the plaintext is scrubbed', async () => {
    const res = await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: 'admin',
    });

    expect(stateBackend.listStacks).toHaveBeenCalled();
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(secretSends.map((s) => s.command)).toEqual(['GetSecretValueCommand']);
    expect((secretSends[0]!.input as { SecretId?: string }).SecretId).toBe(SECRET_ID);

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
    expect(res.recordsChanged).toBe(1);
  });

  it('Fn::GetStackOutput: the named producer stack IS read and its secret becomes a needle', async () => {
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(
        stackName === PRODUCER
          ? { state: makeProducerState({ [OUTPUT_NAME]: SECRET_EXPR }), etag: 'p-1' }
          : { state: consumerState, etag: 'c-1' }
      )
    );

    await scrub({
      MasterUserPassword: {
        'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT_NAME },
      },
      MasterUsername: 'admin',
    });

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('an OUTPUT that re-publishes an imported secret has its stored plaintext scrubbed', async () => {
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );
    useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });

    await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { outputs: { DbUrl: { Value: { 'Fn::ImportValue': EXPORT_NAME } } } }
    );

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(savedState().outputs['DbUrl']).toBe(SECRET_EXPR);
  });

  it('a damaged PRODUCER record refuses the consumer by name, not with a TypeError', async () => {
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );
    useProducerOutputs('abcdef' as unknown as Record<string, unknown>);

    let thrown: unknown;
    try {
      await scrub(
        { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
        { outputs: { DbUrl: { Value: { 'Fn::ImportValue': EXPORT_NAME } } } }
      );
    } catch (err) {
      thrown = err;
    }

    const message = thrown instanceof Error ? thrown.message : String(thrown);
    expect(message).not.toMatch(/in' operator|is not a function|Cannot read properties/);
    expect((thrown as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });

  it('Fn::GetStackOutput REACHES the classifier with a damaged producer bag, and survives', async () => {
    // Output name '0' is deliberate: it is an index of the string bag, so `Object.hasOwn` matches
    // and the classifier is reached.
    const FABRICATED_KEY = '0';
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );
    useProducerOutputs('abcdef' as unknown as Record<string, unknown>);

    let thrown: unknown;
    let result: Awaited<ReturnType<typeof scrub>> | undefined;
    try {
      result = await scrub(
        { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
        {
          outputs: {
            DbUrl: {
              Value: {
                'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: FABRICATED_KEY },
              },
            },
          },
          appStacks: [
            makeProducerStackInfo({
              [FABRICATED_KEY]: { Value: SECRET_EXPR, Export: { Name: EXPORT_NAME } },
            }),
          ],
        }
      );
    } catch (err) {
      thrown = err;
    }

    const message = thrown instanceof Error ? thrown.message : String(thrown);
    expect(
      message,
      'storedProducerValue walked a foreign bag it cannot walk'
    ).not.toMatch(/in' operator|is not a function|Cannot read properties/);

    const warned = logLines.filter((l) => l.startsWith('warn ')).join('\n');
    expect(warned, 'the damaged producer record was tolerated silently').toContain(PRODUCER);

    expect(thrown, 'the run refused; this case needs it to COMPLETE so the count is readable')
      .toBeUndefined();
    expect(
      result?.unverifiableReads,
      'a damaged producer recorded no FINDING, so scrub can report this stack clean and exit 0'
    ).toBeGreaterThan(0);
    expect(
      result?.unverifiableProducerRecords,
      'the damaged producer recorded no EXIT-CODE finding, so `cdkd scrub` exits 0 over a ' +
        'consumer record that still holds the imported plaintext'
    ).toBeGreaterThan(0);
  });

  it('an ARRAY producer bag is non-clean too — the shape that used to raise exit 2', async () => {
    const FABRICATED_KEY = '0';
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );
    useProducerOutputs([PLAINTEXT] as unknown as Record<string, unknown>);

    const result = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        outputs: {
          DbUrl: {
            Value: { 'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: FABRICATED_KEY } },
          },
        },
        appStacks: [
          makeProducerStackInfo({
            [FABRICATED_KEY]: { Value: SECRET_EXPR, Export: { Name: EXPORT_NAME } },
          }),
        ],
      }
    );

    expect(
      result.unverifiableReads,
      'an array producer bag reported nothing, so a shape that exited 2 at the merge base now ' +
        'exits 0 over a consumer record still holding the imported plaintext'
    ).toBeGreaterThan(0);
    expect(
      result.unverifiableProducerRecords,
      'the array shape recorded no EXIT-CODE finding, so it exits 0 rather than 2'
    ).toBeGreaterThan(0);
  });

  it('SCRUBS the rest of the stack — it does not refuse over a foreign damaged record', async () => {
    consumerState = makeConsumerState(
      { MasterUserPassword: PLAINTEXT, MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );
    useProducerOutputs('abcdef' as unknown as Record<string, unknown>);

    const result = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      {
        outputs: {
          DbUrl: { Value: { 'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: '0' } } },
        },
        appStacks: [
          makeProducerStackInfo({ '0': { Value: SECRET_EXPR, Export: { Name: EXPORT_NAME } } }),
        ],
      }
    );

    expect(result.unverifiableReads).toBeGreaterThan(0);
    expect(
      stateBackend.saveState,
      "scrub refused instead of scrubbing, so this stack's own plaintext survives"
    ).toHaveBeenCalled();
  });
});

describe('cdkd scrub judges a producer by the template of the Region the read came from (#9975)', () => {
  const inRegion = (region: string, outputs: Record<string, unknown>) => ({
    ...makeProducerStackInfo(outputs),
    region,
  });
  const read = (appStacks: readonly unknown[]) => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });
    return scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks }
    );
  };

  it.each([[false], [true]])('reversed: %s', async (reversed) => {
    const order = <T,>(stacks: T[]): T[] => (reversed ? stacks.reverse() : stacks);
    await expect(
      read(order([inRegion(REGION, PUBLIC_PRODUCER_OUTPUTS), inRegion('us-west-2', SECRET_PRODUCER_OUTPUTS)]))
    ).resolves.toBeDefined();
    await expect(
      read(order([inRegion(REGION, SECRET_PRODUCER_OUTPUTS), inRegion('us-west-2', PUBLIC_PRODUCER_OUTPUTS)]))
    ).rejects.toThrow(/Producer/);
  });
});

describe('cdkd scrub REFUSES a cross-stack read it cannot perform (issue #2133)', () => {
  it('an unreadable Fn::ImportValue refuses the stack instead of reporting it clean', async () => {
    useProducerOutputs(undefined);

    const err = await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toContain('Fn::ImportValue');
    expect(message).toContain("resource Db");
    expect(message).toContain('MasterUserPassword');
    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as { exitCode?: number }).exitCode).toBe(2);

    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('an unreadable import in an OUTPUT VALUE refuses too — each resolve context is guarded, not just the resource one', async () => {
    useProducerOutputs(undefined);

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { outputs: { DbUrl: { Value: { 'Fn::ImportValue': 'no-such-export' } } } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("output DbUrl");
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an unreadable import in an intrinsic EXPORT NAME refuses too — the third context', async () => {
    useProducerOutputs(undefined);

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        outputs: {
          DbUrl: { Value: 'public', Export: { Name: { 'Fn::ImportValue': 'no-such-export' } } },
        },
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("Export.Name of output DbUrl");
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('NEGATIVE CONTROL: an unresolvable Ref is still swallowed by the best-effort catch, and the rest of the resource is scrubbed', async () => {
    const res = await scrub({
      MasterUserPassword: SECRET_EXPR,
      MasterUsername: 'admin',
      DBSubnetGroupName: { Ref: 'NotInState' },
    });

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(logLines.some((l) => l.includes('during scrub was partial'))).toBe(true);
  });

  it('NEGATIVE CONTROL: a RESOLVABLE import beside an unresolvable Ref does not refuse — the scope is the cross-stack read, not the bag', async () => {
    const res = await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: 'admin',
      DBSubnetGroupName: { Ref: 'NotInState' },
    });

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('NEGATIVE CONTROL: an import in the NOT-TAKEN Fn::If branch is never read, so an unreadable one does not refuse', async () => {
    stateBackend.listStacks.mockResolvedValue([]);
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(stackName === PRODUCER ? null : { state: consumerState, etag: 'c-1' })
    );

    const res = await scrub(
      {
        MasterUserPassword: {
          'Fn::If': ['IsProd', { 'Fn::ImportValue': 'no-such-export' }, SECRET_EXPR],
        },
        MasterUsername: 'admin',
      },
      { conditions: { IsProd: { 'Fn::Equals': ['a', 'b'] } } }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(stateBackend.listStacks).not.toHaveBeenCalled();
  });
});

describe('the pre-pass walks what the RESOLVER walks (issue #2133 review)', () => {
  it('REFUSES an unreadable import nested inside an ARRAY — the commonest real import shape', async () => {
    useProducerOutputs(undefined);

    const err = await scrub({
      MasterUserPassword: { 'Fn::Join': ['', [{ 'Fn::ImportValue': 'no-such-export' }]] },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("resource Db");
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('and a READABLE import inside an array still becomes a needle', async () => {
    const res = await scrub({
      MasterUserPassword: { 'Fn::Join': ['', [{ 'Fn::ImportValue': EXPORT_NAME }]] },
      MasterUsername: 'admin',
    });

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(res.recordsChanged).toBe(1);
  });

  it('a HIGHER-precedence sibling key suppresses the read, because the resolver never reaches it', async () => {
    useProducerOutputs(undefined);

    const res = await scrub({
      MasterUsername: SECRET_EXPR,
      MasterUserPassword: { Ref: 'NotInState', 'Fn::ImportValue': 'no-such-export' },
    });

    expect(res.recordsChanged).toBe(1);
    expect(stateBackend.listStacks).not.toHaveBeenCalled();
  });

  it('a LOWER-precedence sibling key does NOT suppress it — the other half of the same rule', async () => {
    useProducerOutputs(undefined);

    const err = await scrub({
      MasterUserPassword: {
        'Fn::ImportValue': 'no-such-export',
        'Fn::FindInMap': ['M', 'a', 'b'],
      },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect(stateBackend.listStacks).toHaveBeenCalled();
  });

  it("the pre-pass's precedence list matches the resolver's dispatch order", () => {
    const here = fileURLToPath(new URL('.', import.meta.url));
    const resolverSrc = readFileSync(
      `${here}../../../../src/deployment/intrinsic-function-resolver.ts`,
      'utf8'
    );
    const scrubSrc = readScrubSource();

    // mixin reads to `@internal`.
    const dispatchStart = resolverSrc.search(/^ {2}(?:private )?async resolveValue\(/m);
    const afterStart = resolverSrc.slice(dispatchStart + 1).search(/^ {2}[^\s}]/m);
    const dispatchEnd = afterStart < 0 ? -1 : dispatchStart + 1 + afterStart;
    expect(dispatchStart, 'resolveValue moved or was renamed').toBeGreaterThan(-1);
    expect(dispatchEnd).toBeGreaterThan(dispatchStart);
    const dispatch = resolverSrc.slice(dispatchStart, dispatchEnd);
    // Match `'X' in obj`, not `if ('X' in obj)`, so multi-line dispatch conditions are caught.
    const resolverOrder = [...dispatch.matchAll(/'([A-Za-z0-9:]+)' in obj/g)]
      .map((m) => m[1] as string)
      .filter((k) => k !== 'Condition');

    const listStart = scrubSrc.indexOf('const RESOLVER_INTRINSIC_PRECEDENCE = [');
    const listBody = scrubSrc.slice(listStart, scrubSrc.indexOf('] as const;', listStart));
    const scrubOrder = [...listBody.matchAll(/'([A-Za-z0-9:]+)'/g)].map((m) => m[1] as string);

    expect(resolverOrder.length).toBeGreaterThan(10);
    expect(scrubOrder).toEqual(resolverOrder);
  });
});

describe('every cross-stack resolve context is guarded (issue #2133)', () => {
  it('Fn::GetStackOutput refuses too, not only Fn::ImportValue', async () => {
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(stackName === PRODUCER ? null : { state: consumerState, etag: 'c-1' })
    );

    const err = await scrub({
      MasterUserPassword: {
        'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT_NAME },
      },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain('Fn::GetStackOutput');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('the TAKEN Fn::If branch refuses — the ifTrue arm, whose twin negative control only covers ifFalse', async () => {
    useProducerOutputs(undefined);

    const err = await scrub(
      {
        MasterUserPassword: {
          'Fn::If': ['IsProd', { 'Fn::ImportValue': 'no-such-export' }, 'fallback'],
        },
        MasterUsername: 'admin',
      },
      { conditions: { IsProd: { 'Fn::Equals': ['a', 'a'] } } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect(stateBackend.listStacks).toHaveBeenCalled();
  });

  it('a MALFORMED Fn::If cannot refuse — which branch is live is unknowable', async () => {
    useProducerOutputs(undefined);

    const res = await scrub({
      MasterUserPassword: { 'Fn::If': ['IsProd', { 'Fn::ImportValue': 'no-such-export' }] },
      MasterUsername: SECRET_EXPR,
    });

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(stateBackend.listStacks).toHaveBeenCalled();
  });
});

describe('the refusal message is masked against what the pass recorded (issue #2133)', () => {
  it('a plaintext echoed by the resolver error never reaches the refusal message', async () => {
    useProducerOutputs(undefined);

    const err = await scrub({
      MasterUserPassword: { 'Fn::ImportValue': SECRET_EXPR },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    // Proves the message quotes the resolver's cause; otherwise the no-plaintext check below
    // passes vacuously.
    expect((err as Error).message).toContain('not found in any stack');
    expect((err as Error).message).toContain('***');
    expect((err as Error).message).not.toContain(PLAINTEXT);
    expect(logLines.join('\n')).not.toContain(PLAINTEXT);
  });
});

describe('a state backend that THROWS refuses at every site (issue #2133)', () => {
  const accessDenied = (): Error => {
    const err = new Error('User is not authorized to perform: s3:ListBucket');
    err.name = 'AccessDenied';
    return err;
  };

  it('resource properties: listStacks rejecting refuses rather than degrading', async () => {
    stateBackend.listStacks.mockRejectedValue(accessDenied());

    const err = await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("resource Db");
    expect((err as Error).message).toContain('s3:ListBucket');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('output VALUE: listStacks rejecting refuses', async () => {
    stateBackend.listStacks.mockRejectedValue(accessDenied());

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { outputs: { DbUrl: { Value: { 'Fn::ImportValue': EXPORT_NAME } } } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("output DbUrl");
  });

  it('intrinsic Export.Name: listStacks rejecting refuses', async () => {
    stateBackend.listStacks.mockRejectedValue(accessDenied());

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        outputs: {
          DbUrl: { Value: 'public', Export: { Name: { 'Fn::ImportValue': EXPORT_NAME } } },
        },
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain("Export.Name of output DbUrl");
  });

  it('Fn::GetStackOutput: getState rejecting refuses', async () => {
    stateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === PRODUCER) return Promise.reject(accessDenied());
      return Promise.resolve({ state: consumerState, etag: 'c-1' });
    });

    const err = await scrub({
      MasterUserPassword: {
        'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT_NAME },
      },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect((err as Error).message).toContain('s3:ListBucket');
  });
});

describe('a CROSS-REGION producer is read in ITS region (issues #2109 + #2133)', () => {
  it("the producer's secret is fetched from the producer's region, not the consumer's", async () => {
    const PRODUCER_REGION = 'eu-west-1';
    stateBackend.listStacks.mockResolvedValue([{ stackName: PRODUCER, region: PRODUCER_REGION }]);
    stateBackend.getState.mockImplementation((stackName: string, stateRegion: string) => {
      if (stackName === PRODUCER && stateRegion === PRODUCER_REGION) {
        return Promise.resolve({
          state: makeProducerState({ [EXPORT_NAME]: SECRET_EXPR }),
          etag: 'p-1',
        });
      }
      if (stackName === PRODUCER) return Promise.resolve(null);
      return Promise.resolve({ state: consumerState, etag: 'c-1' });
    });

    await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: 'admin',
    });

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, PRODUCER_REGION]);
    expect(secretSends).toHaveLength(1);
    expect(secretSends[0]!.ctorRegion).toBe(PRODUCER_REGION);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });
});

describe('scrub supplies NO exports index (issue #2133)', () => {
  it('every resolve context carries a stateBackend and no exportIndex', async () => {
    const contexts: Array<Record<string, unknown>> = [];
    const original = IntrinsicFunctionResolver.prototype.resolve;
    const spy = vi
      .spyOn(IntrinsicFunctionResolver.prototype, 'resolve')
      .mockImplementation(async function (
        this: IntrinsicFunctionResolver,
        value: unknown,
        ctx: unknown
      ) {
        contexts.push(ctx as Record<string, unknown>);
        return await original.call(this, value, ctx as never);
      } as never);
    try {
      await scrub({
        MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
        MasterUsername: 'admin',
      });
    } finally {
      spy.mockRestore();
    }

    expect(contexts.length).toBeGreaterThan(0);
    for (const ctx of contexts) {
      expect(ctx['stateBackend']).toBeDefined();
      expect('exportIndex' in ctx).toBe(false);
    }
  });
});

describe('a RESOLVED but PLAINTEXT producer is refused, not reported clean (issue #2133)', () => {
  it('REFUSES when the producer publishes a secret but its own state still holds the plaintext', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as { exitCode?: number }).exitCode).toBe(2);
    expect((err as Error).message).toContain(PRODUCER);
    expect((err as Error).message).toContain(`cdkd scrub ${PRODUCER}`);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines.some((l) => l.includes('Resolved Fn::ImportValue'))).toBe(true);
    expect(logLines.join('\n')).not.toContain(PLAINTEXT);
  });

  it('refuses in --dry-run too, which is where ordering cannot save it', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)], dryRun: true }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
  });

  it('Fn::GetStackOutput has the same polarity', async () => {
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(
        stackName === PRODUCER
          ? { state: makeProducerState({ [OUTPUT_NAME]: PLAINTEXT }), etag: 'p-1' }
          : { state: consumerState, etag: 'c-1' }
      )
    );

    const err = await scrub(
      {
        MasterUserPassword: {
          'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT_NAME },
        },
        MasterUsername: 'admin',
      },
      { appStacks: [makeProducerStackInfo({ [OUTPUT_NAME]: { Value: SECRET_EXPR } })] }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(OUTPUT_NAME);
  });

  it('NEGATIVE CONTROL: an ORDINARY import resolving to a plain string does not refuse', async () => {
    useProducerOutputs({ [EXPORT_NAME]: 'my-bucket-name' });

    const res = await scrub(
      {
        MasterUserPassword: SECRET_EXPR,
        MasterUsername: 'admin',
        DBSubnetGroupName: { 'Fn::ImportValue': EXPORT_NAME },
      },
      { appStacks: [makeProducerStackInfo(PUBLIC_PRODUCER_OUTPUTS)] }
    );

    expect(res.recordsChanged).toBe(1);
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(savedState().resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
  });

  it('NEGATIVE CONTROL: a producer OUTSIDE this app cannot be classified, so it does not refuse', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const res = await scrub({
      MasterUserPassword: SECRET_EXPR,
      MasterUsername: 'admin',
      DBSubnetGroupName: { 'Fn::ImportValue': EXPORT_NAME },
    });

    expect(res.recordsChanged).toBe(1);
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
  });
});

describe('THE EMPTY CELL: a secret-publishing producer whose state holds the EXPRESSION (issue #2133)', () => {
  it('does NOT refuse, and rewrites the consumer leaf, when the producer state holds the expression AND appStacks is supplied', async () => {
    useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });

    const res = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(res.recordsChanged).toBe(1);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
  });

  it('the SECOND reference to the same export is saved by the needle already on hand, not by a new one', async () => {
    useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
        MasterUsername: { 'Fn::ImportValue': EXPORT_NAME },
      },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(res.recordsChanged).toBe(1);
  });
});

describe('a read cdkd DECLINES BY DESIGN is a finding, not a stack refusal (issue #2133 review)', () => {
  it('scrubs the rest of the stack and reports the read as unverifiable', async () => {
    const original = IntrinsicFunctionResolver.prototype.resolve;
    const spy = vi
      .spyOn(IntrinsicFunctionResolver.prototype, 'resolve')
      .mockImplementation(async function (
        this: IntrinsicFunctionResolver,
        value: unknown,
        ctx: unknown
      ) {
        const node = value as Record<string, unknown>;
        if (
          node &&
          typeof node === 'object' &&
          Object.keys(node).length === 1 &&
          'Fn::GetStackOutput' in node
        ) {
          // Must be the subclass: a base-class refusal refuses the stack instead of becoming a
          // finding.
          throw new CrossAccountSecretRefusalError(
            "Fn::GetStackOutput: output 'DbSecret' of stack 'Producer' is a redacted dynamic " +
              'reference, and this is a CROSS-ACCOUNT reference'
          );
        }
        return await original.call(this, value, ctx as never);
      } as never);

    let res;
    try {
      res = await scrub({
        MasterUsername: SECRET_EXPR,
        MasterUserPassword: {
          'Fn::GetStackOutput': {
            StackName: PRODUCER,
            OutputName: OUTPUT_NAME,
            RoleArn: 'arn:aws:iam::999999999999:role/Reader',
          },
        },
      });
    } finally {
      spy.mockRestore();
    }

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(res.unverifiableReads).toBe(1);
    expect(logLines.some((l) => l.startsWith('warn') && l.includes('cannot verify'))).toBe(true);
  });

  it('NEGATIVE CONTROL: an ordinary error at the same site still refuses', async () => {
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(stackName === PRODUCER ? null : { state: consumerState, etag: 'c-1' })
    );

    const err = await scrub({
      MasterUserPassword: {
        'Fn::GetStackOutput': { StackName: PRODUCER, OutputName: OUTPUT_NAME },
      },
      MasterUsername: 'admin',
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });
});

describe('only the PERMANENT refusal is a finding — a user-fixable one refuses (issue #2133 review)', () => {
  const withInjectedRefusal = async (
    err: Error,
    run: () => Promise<unknown>
  ): Promise<unknown> => {
    const original = IntrinsicFunctionResolver.prototype.resolve;
    const spy = vi
      .spyOn(IntrinsicFunctionResolver.prototype, 'resolve')
      .mockImplementation(async function (
        this: IntrinsicFunctionResolver,
        value: unknown,
        ctx: unknown
      ) {
        const node = value as Record<string, unknown>;
        if (
          node &&
          typeof node === 'object' &&
          Object.keys(node).length === 1 &&
          'Fn::ImportValue' in node
        ) {
          throw err;
        }
        return await original.call(this, value, ctx as never);
      } as never);
    try {
      return await run();
    } finally {
      spy.mockRestore();
    }
  };

  const IMPORT_THROUGH_SUB = {
    MasterUserPassword: {
      'Fn::ImportValue': {
        'Fn::Sub': ['${P}-DbSecret', { P: { 'Fn::GetAtt': ['Legacy', 'Arn'] } }],
      },
    },
    MasterUsername: 'admin',
  };

  const SECRET_BESIDE_IMPORT_THROUGH_SUB = {
    MasterUsername: SECRET_EXPR,
    MasterUserPassword: IMPORT_THROUGH_SUB.MasterUserPassword,
  };

  it('a USER-FIXABLE IntrinsicResolutionRefusalError REFUSES the stack, it is not downgraded to a finding', async () => {
    const err = (await withInjectedRefusal(
      new IntrinsicResolutionRefusalError(
        "Fn::GetAtt: refusing to build a value from the placeholder ARN of 'Legacy'"
      ),
      () => scrub(IMPORT_THROUGH_SUB).catch((e: unknown) => e)
    )) as { code?: string; exitCode?: number; message?: string };

    expect(err.code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
    expect(err.exitCode).toBe(2);
    expect(err.message).toContain('placeholder ARN');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines.join('\n')).not.toContain('cannot verify');
  });

  it('the PERMANENT refusal is still a finding at the same site — the two are told apart by CLASS', async () => {
    const res = (await withInjectedRefusal(
      new CrossAccountSecretRefusalError(
        "Fn::GetStackOutput: output 'DbSecret' of stack 'Producer' is a redacted dynamic " +
          'reference, and this is a CROSS-ACCOUNT reference'
      ),
      () => scrub(SECRET_BESIDE_IMPORT_THROUGH_SUB)
    )) as { unverifiableReads: number; recordsChanged: number };

    expect(res.unverifiableReads).toBe(1);
    expect(res.recordsChanged).toBe(1);
    expect(logLines.some((l) => l.startsWith('warn') && l.includes('cannot verify'))).toBe(true);
  });

  it('the permanent refusal is recognised through a CAUSE CHAIN, not only as the top link', async () => {
    const wrapped = new Error('Failed to resolve resource properties', {
      cause: new CrossAccountSecretRefusalError(
        "Fn::GetStackOutput: output 'DbSecret' of stack 'Producer' is a redacted dynamic reference"
      ),
    });

    const res = (await withInjectedRefusal(wrapped, () =>
      scrub(SECRET_BESIDE_IMPORT_THROUGH_SUB)
    )) as { unverifiableReads: number; recordsChanged: number };

    expect(res.unverifiableReads).toBe(1);
    expect(res.recordsChanged).toBe(1);
  });

  it('a position that CANNOT refuse does not record a finding either', async () => {
    useProducerOutputs(undefined);

    const res = (await withInjectedRefusal(
      new CrossAccountSecretRefusalError(
        "Fn::GetStackOutput: output 'DbSecret' of stack 'Producer' is a redacted dynamic reference"
      ),
      () =>
        scrub(
          { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
          {
            conditions: { IsProd: { 'Fn::Equals': ['a', 'b'] } },
            outputs: {
              DbUrl: { Condition: 'IsProd', Value: { 'Fn::ImportValue': 'ProdOnlyExport' } },
            },
          }
        )
    )) as { unverifiableReads: number; recordsChanged: number };

    expect(res.unverifiableReads).toBe(0);
    expect(
      logLines.some((l) => l.startsWith('debug') && l.includes('this position cannot refuse'))
    ).toBe(true);
    expect(res.recordsChanged).toBe(1);
    expect(logLines.join('\n')).not.toContain('cannot verify');
  });

  it("the resolver's cross-account arm really constructs the SUBCLASS", () => {
    const source = readResolverFamily();
    expect(source.indexOf('is a ' + 'CROSS-ACCOUNT reference (RoleArn')).toBeGreaterThan(-1);
    const upTo = source.slice(0, source.indexOf('is a ' + 'CROSS-ACCOUNT reference (RoleArn'));
    const lastConstruction = upTo.lastIndexOf('RefusalError(');
    expect(upTo.slice(lastConstruction - 40, lastConstruction + 13)).toContain(
      'new CrossAccountSecretRefusalError('
    );
  });

  it('the by-design FINDING is masked against what the pass recorded', async () => {
    const original = IntrinsicFunctionResolver.prototype.resolve;
    const spy = vi
      .spyOn(IntrinsicFunctionResolver.prototype, 'resolve')
      .mockImplementation(async function (
        this: IntrinsicFunctionResolver,
        value: unknown,
        ctx: unknown
      ) {
        const node = value as Record<string, unknown>;
        if (
          node &&
          typeof node === 'object' &&
          Object.keys(node).length === 1 &&
          'Fn::ImportValue' in node
        ) {
          // Run the real resolver first so it records the needle from the argument; its
          // export-not-found failure is irrelevant.
          await original.call(this, value, ctx as never).catch(() => undefined);
          throw new CrossAccountSecretRefusalError(
            `Fn::GetStackOutput: cross-account read of '${PLAINTEXT}' declined`
          );
        }
        return await original.call(this, value, ctx as never);
      } as never);

    let res;
    try {
      res = await scrub({
        MasterUserPassword: { 'Fn::ImportValue': SECRET_EXPR },
        MasterUsername: 'admin',
      });
    } finally {
      spy.mockRestore();
    }

    expect(res.unverifiableReads).toBe(1);
    const warnLine = logLines.find((l) => l.startsWith('warn') && l.includes('cannot verify'));
    expect(warnLine).toContain('cross-account read of');
    expect(warnLine).toContain('***');
    expect(logLines.join('\n')).not.toContain(PLAINTEXT);
  });
});

describe('THE DISCRIMINATOR reads the PRODUCER STATE, not the needle count (issue #2133 review)', () => {
  it('a COMPOSITE export (a URI embedding the secret) does not refuse on the SECOND reference', async () => {
    const COMPOSITE_EXPR = `postgres://admin:${SECRET_EXPR}@db.example.com:5432/app`;
    const COMPOSITE_PLAINTEXT = `postgres://admin:${PLAINTEXT}@db.example.com:5432/app`;
    consumerState = makeConsumerState({
      MasterUserPassword: COMPOSITE_PLAINTEXT,
      MasterUsername: PLAINTEXT,
    });
    useProducerOutputs({ [EXPORT_NAME]: COMPOSITE_EXPR });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
        MasterUsername: { 'Fn::ImportValue': EXPORT_NAME },
      },
      {
        appStacks: [
          makeProducerStackInfo({
            [OUTPUT_NAME]: { Value: COMPOSITE_EXPR, Export: { Name: EXPORT_NAME } },
          }),
        ],
      }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe('***');
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
    expect(res.recordsChanged).toBe(1);
  });

  it('a NON-STRING resolved value does not refuse on the SECOND reference', async () => {
    useProducerOutputs({ [EXPORT_NAME]: [SECRET_EXPR] });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
        MasterUsername: { 'Fn::ImportValue': EXPORT_NAME },
      },
      {
        appStacks: [
          makeProducerStackInfo({
            [OUTPUT_NAME]: { Value: [SECRET_EXPR], Export: { Name: EXPORT_NAME } },
          }),
        ],
      }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe('***');
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe('***');
    expect(res.recordsChanged).toBe(1);
  });

  it('a needle recorded by the reference ARGUMENT does not suppress a real refusal', async () => {
    const ARG_EXPORT_NAME = `${PLAINTEXT}-Export`;
    useProducerOutputs({ [ARG_EXPORT_NAME]: 'producer-still-holds-this-plaintext' });

    const err = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': { 'Fn::Join': ['', [SECRET_EXPR, '-Export']] } },
        MasterUsername: 'admin',
      },
      {
        appStacks: [
          makeProducerStackInfo({
            [OUTPUT_NAME]: { Value: SECRET_EXPR, Export: { Name: ARG_EXPORT_NAME } },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an ssm-secure producer expression is resolved like ssm, so a scrubbed producer does not refuse (issue #2482)', async () => {
    const SSM_SECURE_EXPR = '{{resolve:ssm-secure:/prod/db/password:1}}';
    const SSM_SECURE_PLAINTEXT = 'ssm-secure-plaintext-2482';
    secretResponses.set('ssm|GetParameterCommand', {
      Parameter: { Value: SSM_SECURE_PLAINTEXT, Type: 'SecureString' },
    });
    consumerState = makeConsumerState({
      MasterUserPassword: SSM_SECURE_PLAINTEXT,
      MasterUsername: PLAINTEXT,
    });
    useProducerOutputs({ [EXPORT_NAME]: SSM_SECURE_EXPR });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          makeProducerStackInfo({
            [OUTPUT_NAME]: { Value: SSM_SECURE_EXPR, Export: { Name: EXPORT_NAME } },
          }),
        ],
      }
    );

    expect(ssmSends.map((s) => s.command)).toContain('GetParameterCommand');
    expect(ssmSends[0]!.input).toMatchObject({
      Name: '/prod/db/password:1',
      WithDecryption: true,
    });
    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(SSM_SECURE_EXPR);
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(SSM_SECURE_PLAINTEXT);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
    expect(res.recordsChanged).toBe(1);
  });

  it('a CROSS-REGION producer is classified from ITS region, with appStacks supplied', async () => {
    const PRODUCER_REGION = 'eu-west-1';
    stateBackend.listStacks.mockResolvedValue([{ stackName: PRODUCER, region: PRODUCER_REGION }]);
    stateBackend.getState.mockImplementation((stackName: string, stateRegion: string) => {
      if (stackName === PRODUCER && stateRegion === PRODUCER_REGION) {
        return Promise.resolve({
          state: makeProducerState({ [EXPORT_NAME]: SECRET_EXPR }),
          etag: 'p-1',
        });
      }
      if (stackName === PRODUCER) return Promise.resolve(null);
      return Promise.resolve({ state: consumerState, etag: 'c-1' });
    });

    const res = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    );

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, PRODUCER_REGION]);
    expect(secretSends[0]!.ctorRegion).toBe(PRODUCER_REGION);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(res.recordsChanged).toBe(1);
  });

  it('names the OUTER read, not one its ARGUMENT performed', async () => {
    const DIRECTORY = 'Directory';
    stateBackend.listStacks.mockResolvedValue([
      { stackName: DIRECTORY, region: REGION },
      { stackName: PRODUCER, region: REGION },
    ]);
    stateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === DIRECTORY) {
        return Promise.resolve({
          state: {
            version: 8,
            region: REGION,
            stackName: DIRECTORY,
            resources: {},
            outputs: { ProducerNameExport: PRODUCER },
            lastModified: 0,
          },
          etag: 'd-1',
        });
      }
      if (stackName === PRODUCER) {
        return Promise.resolve({
          state: makeProducerState({ [OUTPUT_NAME]: PLAINTEXT }),
          etag: 'p-1',
        });
      }
      return Promise.resolve({ state: consumerState, etag: 'c-1' });
    });

    const err = await scrub(
      {
        MasterUserPassword: {
          'Fn::GetStackOutput': {
            StackName: { 'Fn::ImportValue': 'ProducerNameExport' },
            OutputName: OUTPUT_NAME,
          },
        },
        MasterUsername: 'admin',
      },
      {
        appStacks: [
          {
            stackName: DIRECTORY,
            dependencyNames: [], dependencyIds: [],
            template: {
              Resources: {},
              Outputs: {
                ProducerName: { Value: { Ref: 'Thing' }, Export: { Name: 'ProducerNameExport' } },
              },
            },
          },
          makeProducerStackInfo({ [OUTPUT_NAME]: { Value: SECRET_EXPR } }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`producer stack ${PRODUCER}`);
    expect((err as Error).message).toContain(OUTPUT_NAME);
  });

  it('a CloudFormation-sourced export records no producer, so it is never classified', async () => {
    useProducerOutputs({ SomeOtherExport: 'unrelated' });
    secretResponses.set('cloudformation|ListExportsCommand', {
      Exports: [{ Name: EXPORT_NAME, Value: 'value-cfn-holds', ExportingStackId: 'arn:cfn:stack' }],
    });

    const res = await scrub(
      {
        MasterUserPassword: SECRET_EXPR,
        MasterUsername: 'admin',
        DBSubnetGroupName: { 'Fn::ImportValue': EXPORT_NAME },
      },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    );

    expect(cfnSends.map((s) => s.command)).toContain('ListExportsCommand');
    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
  });
});

describe('the refusal message never over-claims what the template says (issue #2133 review)', () => {
  it('names the KEY when an output matched it', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    ).catch((e: unknown) => e);

    expect((err as Error).message).toContain(`declares ${EXPORT_NAME} from a {{resolve:...}}`);
  });

  it('says so instead when the verdict came from the WIDENED scan', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      {
        appStacks: [
          makeProducerStackInfo({
            [OUTPUT_NAME]: {
              Value: SECRET_EXPR,
              Export: { Name: { 'Fn::Sub': '${AWS::StackName}-DbSecret' } },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain('could not match');
    expect((err as Error).message).not.toContain(`declares ${EXPORT_NAME}`);
  });
});

describe('the plaintext-producer refusal respects POSITION (issue #2133 review)', () => {
  it('refuses from an OUTPUT VALUE, not only from a resource property', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        outputs: { DbUrl: { Value: { 'Fn::ImportValue': EXPORT_NAME } } },
        appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain("output DbUrl");
  });

  it('does NOT refuse from an output value when the producer state holds the expression', async () => {
    useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );

    await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        outputs: { DbUrl: { Value: { 'Fn::ImportValue': EXPORT_NAME } } },
        appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)],
      }
    );

    expect(savedState().outputs['DbUrl']).toBe(SECRET_EXPR);
  });

  it('a CONDITION-SUPPRESSED output cannot raise the plaintext-producer refusal either', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const res = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      {
        conditions: { IsProd: { 'Fn::Equals': ['a', 'b'] } },
        outputs: {
          DbUrl: { Condition: 'IsProd', Value: { 'Fn::ImportValue': EXPORT_NAME } },
        },
        appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
  });

  it('STATE overrules the condition: an output the deploy DID write can still refuse', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });
    consumerState = makeConsumerState(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      { DbUrl: PLAINTEXT }
    );

    const err = await scrub(
      { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' },
      {
        conditions: { IsProd: { 'Fn::Equals': ['a', 'b'] } },
        outputs: {
          DbUrl: { Condition: 'IsProd', Value: { 'Fn::ImportValue': EXPORT_NAME } },
        },
        appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
  });
});

describe('a CONDITION-SUPPRESSED output cannot refuse the stack (issue #2133 review)', () => {
  it('a prod-only output importing a prod-only export does not refuse in dev', async () => {
    useProducerOutputs(undefined);

    const res = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      {
        conditions: { IsProd: { 'Fn::Equals': ['a', 'b'] } },
        outputs: {
          DbUrl: { Condition: 'IsProd', Value: { 'Fn::ImportValue': 'ProdOnlyExport' } },
        },
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(stateBackend.listStacks).toHaveBeenCalled();
  });

  it('POSITIVE CONTROL: the same output under a Condition that HOLDS still refuses', async () => {
    useProducerOutputs(undefined);

    const err = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      {
        conditions: { IsProd: { 'Fn::Equals': ['a', 'a'] } },
        outputs: {
          DbUrl: { Condition: 'IsProd', Value: { 'Fn::ImportValue': 'ProdOnlyExport' } },
        },
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });

  it('POSITIVE CONTROL: the same output WITHOUT a Condition still refuses', async () => {
    useProducerOutputs(undefined);

    const err = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      { outputs: { DbUrl: { Value: { 'Fn::ImportValue': 'ProdOnlyExport' } } } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });
});

describe('an output NAMED after an Object.prototype member is still suppressed (issue #3515)', () => {
  const SUPPRESSED = { IsProd: { 'Fn::Equals': ['a', 'b'] } };
  const VALUE_SITE_OUTPUT = {
    Condition: 'IsProd',
    Value: { 'Fn::ImportValue': 'ProdOnlyExport' },
  };
  const NAME_SITE_OUTPUT = {
    Condition: 'IsProd',
    Value: 'public-value',
    Export: { Name: { 'Fn::ImportValue': 'ProdOnlyExport' } },
  };

  it('Value site: a suppressed output named `constructor` does not refuse (#3515)', async () => {
    useProducerOutputs(undefined);

    const res = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      { conditions: SUPPRESSED, outputs: { constructor: VALUE_SITE_OUTPUT } }
    ).catch((e: unknown) => e);

    expect((res as { code?: string }).code).toBeUndefined();
    expect((res as { recordsChanged: number }).recordsChanged).toBe(1);
  });

  it('Export.Name site: a suppressed output named `constructor` does not refuse (#3515)', async () => {
    useProducerOutputs(undefined);

    const res = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      { conditions: SUPPRESSED, outputs: { constructor: NAME_SITE_OUTPUT } }
    ).catch((e: unknown) => e);

    expect((res as { code?: string }).code).toBeUndefined();
    expect((res as { recordsChanged: number }).recordsChanged).toBe(1);
  });

  it('Value site: an output named `constructor` the deploy DID write still refuses (#3515 control)', async () => {
    useProducerOutputs(undefined);
    consumerState = makeConsumerState(
      { MasterUserPassword: PLAINTEXT, MasterUsername: PLAINTEXT },
      { constructor: 'written-by-deploy' }
    );

    const err = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      { conditions: SUPPRESSED, outputs: { constructor: VALUE_SITE_OUTPUT } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });

  it('Export.Name site: an output named `constructor` the deploy DID write still refuses (#3515 control)', async () => {
    useProducerOutputs(undefined);
    consumerState = makeConsumerState(
      { MasterUserPassword: PLAINTEXT, MasterUsername: PLAINTEXT },
      { constructor: 'written-by-deploy' }
    );

    const err = await scrub(
      { MasterUserPassword: SECRET_EXPR, MasterUsername: 'admin' },
      { conditions: SUPPRESSED, outputs: { constructor: NAME_SITE_OUTPUT } }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_READ_UNRESOLVED');
  });
});

describe('scrub --all orders producers before consumers (issue #2133 review)', () => {
  const stackOf = (
    stackName: string,
    extra?: { dependencyIds?: string[]; template?: unknown }
  ): { stackName: string; artifactId: string; dependencyIds: string[]; template: CloudFormationTemplate } => ({
    stackName,
    artifactId: stackName,
    dependencyIds: extra?.dependencyIds ?? [],
    template: (extra?.template ?? { Resources: {} }) as CloudFormationTemplate,
  });

  it("reorders on CDK's own manifest dependency", () => {
    const ordered = orderScrubTargets([
      stackOf(CONSUMER, { dependencyIds: [PRODUCER] }),
      stackOf(PRODUCER),
    ]);
    expect(ordered.map((s) => s.stackName)).toEqual([PRODUCER, CONSUMER]);
  });

  it('reorders on a RAW Fn::ImportValue, for which CDK emits no manifest dependency', () => {
    const ordered = orderScrubTargets([
      stackOf(CONSUMER, {
        template: {
          Resources: {
            Db: {
              Type: 'AWS::RDS::DBInstance',
              Properties: { P: { 'Fn::ImportValue': EXPORT_NAME } },
            },
          },
        },
      }),
      stackOf(PRODUCER, {
        template: { Resources: {}, Outputs: { O: { Value: 'v', Export: { Name: EXPORT_NAME } } } },
      }),
    ]);
    expect(ordered.map((s) => s.stackName)).toEqual([PRODUCER, CONSUMER]);
  });

  it('a CYCLE neither hangs nor drops a stack', () => {
    const ordered = orderScrubTargets([
      stackOf('A', { dependencyIds: ['B'] }),
      stackOf('B', { dependencyIds: ['A'] }),
    ]);
    expect(ordered.map((s) => s.stackName).sort()).toEqual(['A', 'B']);
  });

  it('leaves an independent set in INPUT order, so an app with no imports is unaffected', () => {
    const ordered = orderScrubTargets([stackOf('Z'), stackOf('Y'), stackOf('X')]);
    expect(ordered.map((s) => s.stackName)).toEqual(['Z', 'Y', 'X']);
  });
});

describe("a resource's secret map is registered BEFORE anything can throw (issue #2133 review)", () => {
  it('scrubStack registers perResourceSecrets above the cross-region pin', () => {
    const src = readScrubSource();
    const loopHeader = src.indexOf('for (const logicalId of Object.keys(state.resources');
    expect(
      loopHeader,
      "scrub.ts no longer contains the per-resource loop header this test slices from; update " +
        'the anchor rather than deleting the ordering assertion.',
    ).toBeGreaterThan(-1);
    const body = src.slice(loopHeader);
    const register = body.indexOf('perResourceSecrets.set(logicalId, recordedSecretValues)');
    const pin = body.indexOf('await pinCrossRegionSecrets(');
    expect(register).toBeGreaterThan(-1);
    expect(pin).toBeGreaterThan(-1);
    expect(register).toBeLessThan(pin);
  });
});

describe('the producer state is read ONCE per scrub (issue #2133 review)', () => {
  it('two references to the same export cost one listStacks and one getState', async () => {
    // Scrub resolves each cross-stack reference twice, so these counts prove the memoizing backend
    // view is wired into the resolver context.
    await scrub({
      MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME },
      MasterUsername: { 'Fn::ImportValue': EXPORT_NAME },
    });

    expect(stateBackend.listStacks).toHaveBeenCalledTimes(1);
    expect(
      stateBackend.getState.mock.calls.filter((c: unknown[]) => c[0] === PRODUCER)
    ).toHaveLength(1);
    expect(secretSends.length).toBeGreaterThan(0);
  });
});

describe('a CONDITION that imports a secret does not print it (issue #2133 review)', () => {
  const CONDITIONS = {
    ImportedIsProd: { 'Fn::Equals': [{ 'Fn::ImportValue': EXPORT_NAME }, 'x'] },
  };
  const PUBLIC_PROPS = { MasterUserPassword: 'not-a-secret', MasterUsername: 'admin' };
  const MASKED_EQUALS = 'Resolved Fn::Equals: "***" === "x" resolved to false';

  beforeEach(() => {
    consumerState = makeConsumerState(PUBLIC_PROPS);
    useProducerOutputs({ [EXPORT_NAME]: SECRET_EXPR });
  });

  it('--dry-run: Fn::Equals over an imported secret logs the MASK, not the plaintext', async () => {
    await scrub(PUBLIC_PROPS, { conditions: CONDITIONS, dryRun: true });

    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(secretSends.map((s) => s.command)).toEqual(['GetSecretValueCommand']);
    const equalsLines = logLines.filter((l) => l.includes('Resolved Fn::Equals:'));
    expect(equalsLines).toHaveLength(1);
    expect(equalsLines[0]).toContain(MASKED_EQUALS);

    expect(logLines.join('\n')).not.toContain(PLAINTEXT);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('the same holds on an ordinary (non-dry-run) scrub', async () => {
    await scrub(PUBLIC_PROPS, { conditions: CONDITIONS });

    const equalsLines = logLines.filter((l) => l.includes('Resolved Fn::Equals:'));
    expect(equalsLines).toHaveLength(1);
    expect(equalsLines[0]).toContain(MASKED_EQUALS);
    expect(logLines.join('\n')).not.toContain(PLAINTEXT);
  });

  it('the needle map handed to the condition pass starts EMPTY and is filled BY that pass', async () => {
    let sizeBefore: number | undefined;
    let sizeAfter: number | undefined;
    let recorded: Map<string, string> | undefined;
    const original = IntrinsicFunctionResolver.prototype.evaluateConditions;
    const spy = vi
      .spyOn(IntrinsicFunctionResolver.prototype, 'evaluateConditions')
      .mockImplementation(async function (this: IntrinsicFunctionResolver, ctx: unknown) {
        recorded = (ctx as { recordedSecretValues?: Map<string, string> }).recordedSecretValues;
        sizeBefore = recorded?.size;
        try {
          return await original.call(this, ctx as never);
        } finally {
          sizeAfter = recorded?.size;
        }
      } as never);
    try {
      await scrub(PUBLIC_PROPS, { conditions: CONDITIONS, dryRun: true });
    } finally {
      spy.mockRestore();
    }

    expect(recorded).toBeInstanceOf(Map);
    expect(sizeBefore).toBe(0);
    expect(sizeAfter).toBeGreaterThan(0);
    expect(recorded!.get(PLAINTEXT)).toBe(SECRET_EXPR);
  });
});

describe('the cross-stack pre-pass MASKS the export name it declines (issue #2163 review)', () => {
  const SECRET_EXPORT = 'Producer:export-name-from-a-secret-2163';
  const EXPORT_NAME_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:exportname}}`;
  const PROPS = {
    MasterUsername: { 'Fn::ImportValue': EXPORT_NAME_EXPR },
    MasterUserPassword: 'not-a-secret',
  };

  beforeEach(() => {
    secretResponses.set('secretsmanager|GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: PLAINTEXT, exportname: SECRET_EXPORT }),
    });
    consumerState = makeConsumerState({
      MasterUsername: 'admin',
      MasterUserPassword: 'not-a-secret',
    });
    useProducerOutputs({ [SECRET_EXPORT]: 'an-ordinary-exported-value' });
  });

  it('the `no verdict` decline names the export as the MASK, never the plaintext', async () => {
    await scrub(PROPS, {
      appStacks: [makeProducerStackInfo({ Out: { Value: { Ref: 'B' }, Export: { Name: SECRET_EXPORT } } })],
    });

    expect(secretSends.map((s) => s.command)).toContain('GetSecretValueCommand');
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    const line = logLines.find((l) => l.includes('declares no {{resolve:...}} expression for'));
    expect(line).toBeDefined();

    expect(line).toContain(`expression for ${JSON.stringify(SECRET_MASK)}`);
    expect(line).toContain(`producer ${PRODUCER}`);
    expect(logLines.join('\n')).not.toContain(SECRET_EXPORT);
  });

  it('the same holds on the arm that declines for a producer OUTSIDE the app', async () => {
    await scrub(PROPS, { appStacks: [] });

    const line = logLines.find((l) => l.includes('which is not a stack of this app'));
    expect(line).toBeDefined();
    expect(line).toContain(`classify export ${JSON.stringify(SECRET_MASK)} with`);
    expect(logLines.join('\n')).not.toContain(SECRET_EXPORT);
  });

  it('and on the HEALTHY arm, which declines for the one reason that is not a problem', async () => {
    useProducerOutputs({ [SECRET_EXPORT]: SECRET_EXPR });

    await scrub(PROPS, {
      appStacks: [
        makeProducerStackInfo({
          Out: { Value: SECRET_EXPR, Export: { Name: SECRET_EXPORT } },
        }),
      ],
    });

    const line = logLines.find((l) =>
      l.includes('already carries a {{resolve:...}} expression')
    );
    expect(line).toBeDefined();
    expect(line).toContain(`stored value for ${JSON.stringify(SECRET_MASK)}`);
    expect(logLines.join('\n')).not.toContain(SECRET_EXPORT);
  });
});

describe('the pre-pass masks the PRODUCER STACK NAME too, which is reachable (issue #2163 review)', () => {
  const SECRET_STACK = 'ProducerNamedFromASecret2163';
  const STACK_NAME_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:stackname}}`;
  const PROPS = {
    MasterUsername: {
      'Fn::GetStackOutput': { StackName: STACK_NAME_EXPR, OutputName: OUTPUT_NAME },
    },
    MasterUserPassword: 'not-a-secret',
  };

  beforeEach(() => {
    secretResponses.set('secretsmanager|GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: PLAINTEXT, stackname: SECRET_STACK }),
    });
    consumerState = makeConsumerState({
      MasterUsername: 'admin',
      MasterUserPassword: 'not-a-secret',
    });
    stateBackend.listStacks.mockResolvedValue([{ stackName: SECRET_STACK, region: REGION }]);
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(
        stackName === SECRET_STACK
          ? {
              state: {
                version: 8,
                region: REGION,
                stackName: SECRET_STACK,
                resources: {},
                outputs: { [OUTPUT_NAME]: 'an-ordinary-exported-value' },
                lastModified: 0,
              } as StackState,
              etag: 'p-1',
            }
          : { state: consumerState, etag: 'c-1' }
      )
    );
  });

  it('the decline for a producer OUTSIDE the app names the stack as the MASK, never the plaintext', async () => {
    await scrub(PROPS, { appStacks: [] });

    expect(secretSends.map((s) => s.command)).toContain('GetSecretValueCommand');
    expect(stateBackend.getState.mock.calls).toContainEqual([SECRET_STACK, REGION]);
    const line = logLines.find((l) => l.includes('which is not a stack of this app'));
    expect(line).toBeDefined();

    expect(line).toContain(`producer ${JSON.stringify(SECRET_MASK)}`);
    expect(line).toContain(`classify export ${OUTPUT_NAME} with`);
    expect(logLines.join('\n')).not.toContain(SECRET_STACK);
  });

  it('and the REFUSAL path masks it too, which only a SHORT name can prove', async () => {
    const SHORT_STACK = 'Zq7';
    secretResponses.set('secretsmanager|GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: PLAINTEXT, stackname: SHORT_STACK }),
    });
    stateBackend.listStacks.mockResolvedValue([{ stackName: SHORT_STACK, region: REGION }]);
    stateBackend.getState.mockImplementation((stackName: string) =>
      Promise.resolve(
        stackName === SHORT_STACK
          ? {
              state: {
                version: 8,
                region: REGION,
                stackName: SHORT_STACK,
                resources: {},
                // Must be plaintext in the producer's own record: that shape makes scrub refuse
                // rather than decline.
                outputs: { [OUTPUT_NAME]: PLAINTEXT },
                lastModified: 0,
              } as StackState,
              etag: 'p-1',
            }
          : { state: consumerState, etag: 'c-1' }
      )
    );

    const err = await scrub(PROPS, {
      appStacks: [
        {
          stackName: SHORT_STACK,
          dependencyNames: [], dependencyIds: [],
          template: {
            Resources: {},
            Outputs: { [OUTPUT_NAME]: { Value: SECRET_EXPR } },
          } as unknown as CloudFormationTemplate,
        },
      ],
    }).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`producer stack ${JSON.stringify(SECRET_MASK)}`);
    expect((err as Error).message).not.toContain(`'${SHORT_STACK}'`);
    expect(logLines.join('\n')).not.toContain(`'${SHORT_STACK}'`);
  });
});

describe('a stored value carrying no text is not a plaintext producer (issue #2133 review)', () => {
  const OTHER_EXPORT = 'Producer:OtherExport';
  const PROPS = { MasterUserPassword: { 'Fn::ImportValue': OTHER_EXPORT }, MasterUsername: 'admin' };
  const scrubWithStored = async (stored: unknown): Promise<unknown> => {
    useProducerOutputs({ [OTHER_EXPORT]: stored });
    return await scrub(PROPS, { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }).catch(
      (e: unknown) => e
    );
  };

  it('POSITIVE CONTROL: a real stored plaintext under the SAME widened verdict still refuses', async () => {
    const err = await scrubWithStored(PLAINTEXT);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain('could not ');
    expect((err as Error).message).toContain('publishes at least one output');
  });

  it('a stored null does not refuse', async () => {
    const res = await scrubWithStored(null);

    expect(res).not.toBeInstanceOf(Error);
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
    expect(
      logLines.some((l) => l.startsWith('debug') && l.includes('carries no ')),
      'the classifier should say why it declined to refuse'
    ).toBe(true);
  });

  it('a stored empty string does not refuse either', async () => {
    const res = await scrubWithStored('');

    expect(res).not.toBeInstanceOf(Error);
    expect(stateBackend.getState.mock.calls).toContainEqual([PRODUCER, REGION]);
  });
});

describe('the plaintext-producer refusal masks its export key (issue #2133 review)', () => {
  /**
   * The secret is under 4 chars on purpose: the boundary mask skips it, so only the local mask can
   * hide it.
   */
  const SHORT_SECRET = 'q7z';
  const SHORT_SECRET_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:short}}';

  it('a secret-valued export NAME appears masked, not verbatim', async () => {
    secretResponses.set('secretsmanager|GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: PLAINTEXT, short: SHORT_SECRET }),
    });
    useProducerOutputs({ [SHORT_SECRET]: 'producer-stored-plaintext' });

    const err = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': SHORT_SECRET_EXPR },
        MasterUsername: 'admin',
      },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    const message = (err as Error).message;
    expect(message).toContain('***');
    expect(message).not.toContain(SHORT_SECRET);
    expect(logLines.join('\n')).not.toContain(SHORT_SECRET);
  });
});

describe('cdkd scrub follows a RE-EXPORT chain (issue #2146)', () => {
  const ROOT = 'RootProducer';
  const ROOT_EXPORT = 'RootProducer:DbSecret';
  const MID = 'MidReexporter';
  const MID_EXPORT = 'MidReexporter:DbSecret';
  const SECOND_MID = 'SecondReexporter';
  const SECOND_MID_EXPORT = 'SecondReexporter:DbSecret';
  const THIRD_MID = 'ThirdReexporter';
  const THIRD_MID_EXPORT = 'ThirdReexporter:DbSecret';
  const PLAIN_STACK = 'PlainPublisher';
  const PLAIN_EXPORT = 'PlainPublisher:BucketName';

  function useChainState(states: Record<string, Record<string, unknown>>): void {
    stateBackend.listStacks.mockResolvedValue(
      Object.keys(states).map((stackName) => ({ stackName, region: REGION }))
    );
    stateBackend.getState.mockImplementation((stackName: string) => {
      const outputs = states[stackName];
      if (outputs) {
        return Promise.resolve({
          state: {
            version: 8,
            region: REGION,
            stackName,
            resources: {},
            outputs,
            lastModified: 0,
          } as StackState,
          etag: `${stackName}-1`,
        });
      }
      if (stackName === CONSUMER) return Promise.resolve({ state: consumerState, etag: 'c-1' });
      return Promise.resolve(null);
    });
  }

  function chainStack(
    stackName: string,
    outputs: Record<string, unknown>
  ): { stackName: string; template: CloudFormationTemplate; dependencyNames: string[] } {
    return {
      stackName,
      dependencyNames: [],
      template: { Resources: {}, Outputs: outputs } as CloudFormationTemplate,
    };
  }

  const rootStack = chainStack(ROOT, {
    DbSecret: { Value: SECRET_EXPR, Export: { Name: ROOT_EXPORT } },
  });

  it('REFUSES when the middle stack re-exports a secret and its own state still holds the plaintext', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    const message = (err as Error).message;
    expect(message).toContain(`producer stack ${MID}`);
    expect(message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
    expect(message.split('\n').slice(-3)).toEqual([
      `Scrub with: cdkd scrub ${ROOT}`,
      `Scrub with: cdkd scrub ${MID}`,
      `Then re-run: cdkd scrub ${CONSUMER}`,
    ]);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(lockManager.releaseLock).toHaveBeenCalledTimes(1);
  });

  it('RESOLVES instead when the middle stack HAS been scrubbed — the chain is not a blanket refusal', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: SECRET_EXPR },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const res = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(saved.resources['Db']!.properties['MasterUserPassword']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
    expect(res.recordsChanged).toBe(1);
  });

  it('follows a chain TWO hops deep and names every stack in scrub order', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [SECOND_MID]: { [SECOND_MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(SECOND_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: SECOND_MID_EXPORT },
            },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::Join': ['', ['prefix-', { 'Fn::ImportValue': SECOND_MID_EXPORT }]] },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    const message = (err as Error).message;
    expect(message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
    expect(message).toContain(`(through ${SECOND_MID})`);
    expect(message.split('\n').slice(-4)).toEqual([
      `Scrub with: cdkd scrub ${ROOT}`,
      `Scrub with: cdkd scrub ${SECOND_MID}`,
      `Scrub with: cdkd scrub ${MID}`,
      `Then re-run: cdkd scrub ${CONSUMER}`,
    ]);
  });

  it('TERMINATES on a cycle in the export graph and still finds the secret behind it', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(SECOND_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': MID_EXPORT },
              Export: { Name: SECOND_MID_EXPORT },
            },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: {
                'Fn::Join': [
                  '',
                  [
                    { 'Fn::ImportValue': SECOND_MID_EXPORT },
                    ':',
                    { 'Fn::ImportValue': ROOT_EXPORT },
                  ],
                ],
              },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
  });

  it('TERMINATES on a cycle with no secret anywhere, and does not refuse over it', async () => {
    useChainState({ [MID]: { [MID_EXPORT]: 'an-ordinary-bucket-name' } });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(SECOND_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': MID_EXPORT },
              Export: { Name: SECOND_MID_EXPORT },
            },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': SECOND_MID_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('a DIRECT import is still classified `declared`, not chained', async () => {
    useProducerOutputs({ [EXPORT_NAME]: PLAINTEXT });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': EXPORT_NAME }, MasterUsername: 'admin' },
      { appStacks: [makeProducerStackInfo(SECRET_PRODUCER_OUTPUTS)] }
    ).catch((e: unknown) => e);

    const message = (err as Error).message;
    expect(message).toContain(`declares ${EXPORT_NAME} from a {{resolve:...}}`);
    expect(message).not.toContain('RE-EXPORTING');
    expect(message).toContain('Scrub the producer first');
    expect(message).toMatch(new RegExp(`^Scrub with: cdkd scrub ${PRODUCER}$`, 'm'));
  });

  it('a WIDENED root keeps the widened claim even when the expression was found up the chain', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: { 'Fn::Sub': '${AWS::StackName}-DbSecret' } },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    const message = (err as Error).message;
    expect(message).toContain('publishes at least one output');
    expect(message).toContain('could not match');
    expect(message).toContain(
      `publishes at least one output that RE-EXPORTS a value ${ROOT} declares from a ` +
        `{{resolve:...}} expression`
    );
    expect(message).not.toContain('output from a {{resolve:...}} expression');
    expect(message).toMatch(new RegExp(`^Scrub with: cdkd scrub ${ROOT}$`, 'm'));
    expect(message).toMatch(new RegExp(`^Scrub with: cdkd scrub ${MID}$`, 'm'));
    expect(message.indexOf(`Scrub with: cdkd scrub ${ROOT}`)).toBeLessThan(
      message.indexOf(`Scrub with: cdkd scrub ${MID}`)
    );
  });

  it('an upstream export produced OUTSIDE the app is the documented residual, not a refusal', async () => {
    useChainState({ [MID]: { [MID_EXPORT]: 'value-from-outside-the-app' } });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': 'SomeForeignStack:Export' },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('a producer DECLARING the expression in the UNTAKEN Fn::If branch does not refuse (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: 'plain' },
    });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::If': ['IsProd', SECRET_EXPR, 'plain'] },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('a producer declaring the expression in the TAKEN Fn::If branch STILL refuses (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::If': ['IsProd', 'plain', SECRET_EXPR] },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`producer stack ${MID}`);
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('a MALFORMED Fn::If in the producer\'s output claims NO branch (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
    });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::If': ['IsProd', SECRET_EXPR] },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('the Fn::If selection descends into an ARRAY, not only the top level (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: 'plain' },
    });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::Join': ['', [{ 'Fn::If': ['IsProd', SECRET_EXPR, 'plain'] }]] },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('the Fn::If selection RECURSES into the branch it selects (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: 'plain' },
    });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: {
                'Fn::If': [
                  'IsProd',
                  SECRET_EXPR,
                  { 'Fn::If': ['IsStaging', SECRET_EXPR, 'plain'] },
                ],
              },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('an OWN __proto__ key survives the selection, so a secret under it is still seen (#2150)', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          chainStack(MID, {
            DbSecret: {
              Value: JSON.parse(`{"__proto__": {"Nested": ${JSON.stringify(SECRET_EXPR)}}}`) as unknown,
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  it('an Fn::If in the producer\'s output does NOT refuse over the UNTAKEN branch', async () => {
    // Scrub cannot evaluate another stack's conditions, so it takes the FALSE branch; refusing
    // here would strand the consumer with no way to clear it.
    useChainState({
      [MID]: { [MID_EXPORT]: 'an-ordinary-bucket-name' },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const res = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT },
        MasterUsername: SECRET_EXPR,
      },
      {
        appStacks: [
          rootStack,
          chainStack(PLAIN_STACK, {
            Plain: { Value: { Ref: 'SomeBucket' }, Export: { Name: PLAIN_EXPORT } },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: {
                'Fn::If': [
                  'IsProd',
                  { 'Fn::ImportValue': ROOT_EXPORT },
                  { 'Fn::ImportValue': PLAIN_EXPORT },
                ],
              },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
  });

  it('an Fn::If in the producer\'s output STILL refuses over the branch scrub takes', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(PLAIN_STACK, {
            Plain: { Value: { Ref: 'SomeBucket' }, Export: { Name: PLAIN_EXPORT } },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: {
                'Fn::If': [
                  'IsProd',
                  { 'Fn::ImportValue': PLAIN_EXPORT },
                  { 'Fn::ImportValue': ROOT_EXPORT },
                ],
              },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
  });

  it('refuses through an Fn::GetStackOutput re-export, not only an Fn::ImportValue one', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::GetStackOutput': { StackName: ROOT, OutputName: 'DbSecret' } },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
  });

  it('RESOLVES through a TWO-HOP chain, not only through one hop', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: SECRET_EXPR },
      [SECOND_MID]: { [SECOND_MID_EXPORT]: SECRET_EXPR },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const res = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(SECOND_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: SECOND_MID_EXPORT },
            },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': SECOND_MID_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    );

    const saved = savedState();
    expect(saved.resources['Db']!.properties['MasterUsername']).toBe(SECRET_EXPR);
    expect(JSON.stringify(saved)).not.toContain(PLAINTEXT);
    expect(res.recordsChanged).toBe(1);
  });

  it('lists EVERY intermediate stack when the chain is three hops long', async () => {
    useChainState({
      [MID]: { [MID_EXPORT]: PLAINTEXT },
      [SECOND_MID]: { [SECOND_MID_EXPORT]: PLAINTEXT },
      [THIRD_MID]: { [THIRD_MID_EXPORT]: PLAINTEXT },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      { MasterUserPassword: { 'Fn::ImportValue': MID_EXPORT }, MasterUsername: 'admin' },
      {
        appStacks: [
          rootStack,
          chainStack(THIRD_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: THIRD_MID_EXPORT },
            },
          }),
          chainStack(SECOND_MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': THIRD_MID_EXPORT },
              Export: { Name: SECOND_MID_EXPORT },
            },
          }),
          chainStack(MID, {
            DbSecret: {
              Value: { 'Fn::ImportValue': SECOND_MID_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    const message = (err as Error).message;
    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect(message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
    expect(message).toContain(`(through ${SECOND_MID}, ${THIRD_MID})`);
    expect(message.split('\n').slice(-5)).toEqual([
      `Scrub with: cdkd scrub ${ROOT}`,
      `Scrub with: cdkd scrub ${THIRD_MID}`,
      `Scrub with: cdkd scrub ${SECOND_MID}`,
      `Scrub with: cdkd scrub ${MID}`,
      `Then re-run: cdkd scrub ${CONSUMER}`,
    ]);
  });
  it('memoizes the verdict per (producer, KEY), not per producer', async () => {
    useChainState({
      [MID]: {
        [PLAIN_EXPORT]: 'an-ordinary-bucket-name',
        [MID_EXPORT]: PLAINTEXT,
      },
      [ROOT]: { [ROOT_EXPORT]: SECRET_EXPR },
    });

    const err = await scrub(
      {
        MasterUserPassword: { 'Fn::ImportValue': PLAIN_EXPORT },
        MasterUsername: { 'Fn::ImportValue': MID_EXPORT },
      },
      {
        appStacks: [
          rootStack,
          chainStack(MID, {
            Plain: { Value: { Ref: 'SomeBucket' }, Export: { Name: PLAIN_EXPORT } },
            DbSecret: {
              Value: { 'Fn::ImportValue': ROOT_EXPORT },
              Export: { Name: MID_EXPORT },
            },
          }),
        ],
      }
    ).catch((e: unknown) => e);

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`publishes ${MID_EXPORT} by RE-EXPORTING`);
    expect((err as Error).message).toContain(`by RE-EXPORTING a value that ${ROOT} declares`);
  });
});

describe('the re-export walk (issue #2146 review)', () => {
  const EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password}}';

  function tpl(outputs: Record<string, unknown>): CloudFormationTemplate {
    return { Resources: {}, Outputs: outputs } as CloudFormationTemplate;
  }
  function reexport(exportName: string, value: unknown): Record<string, unknown> {
    return { Value: value, Export: { Name: exportName } };
  }

  class BudgetMap extends Map<string, CloudFormationTemplate> {
    calls = 0;
    constructor(
      entries: readonly (readonly [string, CloudFormationTemplate])[],
      readonly budget: number
    ) {
      super(entries as [string, CloudFormationTemplate][]);
    }
    override get(key: string): CloudFormationTemplate | undefined {
      this.calls += 1;
      if (this.calls > this.budget) {
        throw new Error(`the walk read ${this.calls} templates, over the ${this.budget} budget`);
      }
      return super.get(key);
    }
  }

  function verdictOf(
    templates: ReadonlyMap<string, CloudFormationTemplate>,
    producerStack: string,
    key: string
  ): { kind: string; via: readonly string[] } {
    const byName = {
      get: (name: string) => {
        const template = templates.get(name);
        return template && [{ template }];
      },
      has: (name: string) => templates.has(name),
      *[Symbol.iterator]() {
        for (const [name, template] of templates) yield [name, [{ template }]];
      },
    } as unknown as Parameters<typeof buildExportOwnerIndex>[0];
    return producerPublishesSecretExpression(
      byName,
      buildExportOwnerIndex(byName),
      producerStack,
      key
    );
  }

  it('TERMINATES on a cycle within a BOUNDED number of template reads', async () => {
    // The read budget matters: the walk is synchronous, so a non-terminating one would hang rather
    // than hit a test timeout.
    const templates = new BudgetMap(
      [
        ['A', tpl({ Out: reexport('A-Export', { 'Fn::ImportValue': 'B-Export' }) })],
        ['B', tpl({ Out: reexport('B-Export', { 'Fn::ImportValue': 'C-Export' }) })],
        ['C', tpl({ Out: reexport('C-Export', { 'Fn::ImportValue': 'A-Export' }) })],
      ],
      8
    );

    const verdict = verdictOf(templates, 'A', 'A-Export');

    expect(verdict.kind).toBe('no');
    expect(templates.calls).toBeLessThanOrEqual(8);
  });

  it('TERMINATES on a cycle that DOES lead to a secret, still within the budget', async () => {
    const templates = new BudgetMap(
      [
        [
          'A',
          tpl({
            Out: reexport('A-Export', {
              'Fn::Join': [
                '',
                [{ 'Fn::ImportValue': 'Ring-Export' }, { 'Fn::ImportValue': 'P1-Export' }],
              ],
            }),
          }),
        ],
        // Keep the secret deeper than the ring, so a walk without a visited set blows the budget
        // before reaching it.
        ['Ring', tpl({ Out: reexport('Ring-Export', { 'Fn::ImportValue': 'A-Export' }) })],
        ['P1', tpl({ Out: reexport('P1-Export', { 'Fn::ImportValue': 'P2-Export' }) })],
        ['P2', tpl({ Out: reexport('P2-Export', { 'Fn::ImportValue': 'P3-Export' }) })],
        ['P3', tpl({ Out: reexport('P3-Export', { 'Fn::ImportValue': 'R-Export' }) })],
        ['R', tpl({ Out: reexport('R-Export', EXPR) })],
      ],
      8
    );

    const verdict = verdictOf(templates, 'A', 'A-Export');

    expect(verdict.kind).toBe('chained');
    expect(verdict.via).toEqual(['P1', 'P2', 'P3', 'R']);
    expect(templates.calls).toBeLessThanOrEqual(8);
  });

  it('follows a LITERAL Fn::GetStackOutput hop', async () => {
    const templates = new Map<string, CloudFormationTemplate>([
      [
        'Mid',
        tpl({
          Out: reexport('Mid-Export', {
            'Fn::GetStackOutput': { StackName: 'Root', OutputName: 'Password' },
          }),
        }),
      ],
      ['Root', tpl({ Password: { Value: EXPR } })],
    ]);

    expect(verdictOf(templates, 'Mid', 'Mid-Export')).toEqual({ kind: 'chained', via: ['Root'] });
  });

  it('does NOT follow an Fn::GetStackOutput whose slots are not literal, or whose stack is foreign', async () => {
    const root = tpl({ Password: { Value: EXPR } });
    const assembledStack = tpl({
      Out: reexport('Mid-Export', {
        'Fn::GetStackOutput': {
          StackName: { 'Fn::Sub': '${Env}-Root' },
          OutputName: 'Password',
        },
      }),
    });
    const assembledOutput = tpl({
      Out: reexport('Mid-Export', {
        'Fn::GetStackOutput': { StackName: 'Root', OutputName: { Ref: 'WhichOutput' } },
      }),
    });
    const foreignStack = tpl({
      Out: reexport('Mid-Export', {
        'Fn::GetStackOutput': { StackName: 'NotInThisApp', OutputName: 'Password' },
      }),
    });

    for (const mid of [assembledStack, assembledOutput, foreignStack]) {
      const templates = new Map<string, CloudFormationTemplate>([
        ['Mid', mid],
        ['Root', root],
      ]);
      expect(verdictOf(templates, 'Mid', 'Mid-Export').kind).toBe('no');
    }
  });

  it('does NOT widen at a HOP whose key matches no output there', async () => {
    const templates = new Map<string, CloudFormationTemplate>([
      [
        'Mid',
        tpl({
          Out: reexport('Mid-Export', {
            'Fn::GetStackOutput': { StackName: 'Root', OutputName: 'NotDeclaredHere' },
          }),
        }),
      ],
      ['Root', tpl({ SomeOtherOutput: { Value: EXPR } })],
    ]);

    expect(verdictOf(templates, 'Mid', 'Mid-Export').kind).toBe('no');
  });

  it('follows EVERY owner of a duplicated export name, not just the first', async () => {
    const templates = new Map<string, CloudFormationTemplate>([
      ['Mid', tpl({ Out: reexport('Mid-Export', { 'Fn::ImportValue': 'Shared-Export' }) })],
      ['PlainTwin', tpl({ Out: reexport('Shared-Export', { Ref: 'SomeBucket' }) })],
      ['SecretTwin', tpl({ Out: reexport('Shared-Export', EXPR) })],
    ]);

    expect(verdictOf(templates, 'Mid', 'Mid-Export')).toEqual({
      kind: 'chained',
      via: ['SecretTwin'],
    });
  });

  it('names the NEAREST secret-bearing stack when two paths reach one (diamond)', async () => {
    // The walk is breadth-first, so distance rather than object key order decides which stack the
    // message names.
    const templates = new Map<string, CloudFormationTemplate>([
      [
        'Mid',
        tpl({
          Out: reexport('Mid-Export', {
            'Fn::Join': [
              '',
              [{ 'Fn::ImportValue': 'Far-Export' }, { 'Fn::ImportValue': 'Near-Export' }],
            ],
          }),
        }),
      ],
      ['Far', tpl({ Out: reexport('Far-Export', { 'Fn::ImportValue': 'Deep-Export' }) })],
      ['Deep', tpl({ Out: reexport('Deep-Export', EXPR) })],
      ['Near', tpl({ Out: reexport('Near-Export', EXPR) })],
    ]);

    const verdict = verdictOf(templates, 'Mid', 'Mid-Export');
    expect(verdict.kind).toBe('chained');
    expect(verdict.via).toEqual(['Near']);
  });

  it('takes only the FALSE branch of an Fn::If, and no branch of a malformed one', async () => {
    const root = tpl({ Out: reexport('Root-Export', EXPR) });
    const plain = tpl({ Out: reexport('Plain-Export', { Ref: 'SomeBucket' }) });
    const withIf = (ifTrue: unknown, ifFalse: unknown): CloudFormationTemplate =>
      tpl({ Out: reexport('Mid-Export', { 'Fn::If': ['IsProd', ifTrue, ifFalse] }) });
    const build = (mid: CloudFormationTemplate): Map<string, CloudFormationTemplate> =>
      new Map<string, CloudFormationTemplate>([
        ['Mid', mid],
        ['Root', root],
        ['Plain', plain],
      ]);

    expect(
      verdictOf(
        build(withIf({ 'Fn::ImportValue': 'Plain-Export' }, { 'Fn::ImportValue': 'Root-Export' })),
        'Mid',
        'Mid-Export'
      )
    ).toEqual({ kind: 'chained', via: ['Root'] });

    expect(
      verdictOf(
        build(withIf({ 'Fn::ImportValue': 'Root-Export' }, { 'Fn::ImportValue': 'Plain-Export' })),
        'Mid',
        'Mid-Export'
      ).kind
    ).toBe('no');

    const malformed = tpl({
      Out: reexport('Mid-Export', { 'Fn::If': [{ 'Fn::ImportValue': 'Root-Export' }] }),
    });
    expect(verdictOf(build(malformed), 'Mid', 'Mid-Export').kind).toBe('no');
  });

  it('yields no hop for EVERY malformed Fn::If shape, not only the 1-element one', async () => {
    const root = tpl({ Out: reexport('Root-Export', EXPR) });
    const midWith = (args: unknown): CloudFormationTemplate =>
      tpl({ Out: reexport('Mid-Export', { 'Fn::If': args }) });
    const hop = { 'Fn::ImportValue': 'Root-Export' };

    for (const args of [
      [hop, hop],
      ['IsProd', hop, hop, hop],
      hop,
      'IsProd',
      null,
    ]) {
      const templates = new Map<string, CloudFormationTemplate>([
        ['Mid', midWith(args)],
        ['Root', root],
      ]);
      expect(verdictOf(templates, 'Mid', 'Mid-Export').kind).toBe('no');
    }

    const wellFormed = new Map<string, CloudFormationTemplate>([
      ['Mid', midWith(['IsProd', 'unused', hop])],
      ['Root', root],
    ]);
    expect(verdictOf(wellFormed, 'Mid', 'Mid-Export')).toEqual({
      kind: 'chained',
      via: ['Root'],
    });
  });
});

describe('the plaintext-producer refusal wording (issue #2146 review)', () => {
  const KEY = 'App:DbSecret';

  it('DECLARED names the key and prescribes one command', async () => {
    const { templateClaim, remedy, remedyCommands } = scrubRefusalWording({ kind: 'declared', via: [] }, KEY, 'P', []);

    expect(templateClaim).toBe(`declares ${KEY} from a {{resolve:...}} expression`);
    expect(remedy).toBe('Scrub the producer first');
    expect(remedyCommands).toEqual(['Scrub with: cdkd scrub P']);
  });

  it('holds a PATTERN-shaped producer name, which scrub would expand across stacks', async () => {
    const direct = scrubRefusalWording({ kind: 'declared', via: [] }, KEY, 'Prod*', []);
    expect(direct.remedyCommands).toEqual(["Scrub with: cdkd scrub '<stack>'"]);

    const chained = scrubRefusalWording({ kind: 'chained', via: ['Stage/Up', 'Prod*'] }, KEY, 'P', [
      'Stage/Up',
      'Prod*',
    ]);
    expect(chained.remedyCommands).toEqual([
      "Scrub with: cdkd scrub '<stack>'",
      "Scrub with: cdkd scrub '<stack>'",
      'Scrub with: cdkd scrub P',
    ]);
  });

  it('WIDENED without a chain keeps both halves of its hedge', async () => {
    const { templateClaim, remedy, remedyCommands } = scrubRefusalWording({ kind: 'widened', via: [] }, KEY, 'P', []);

    expect(templateClaim).toContain('publishes at least one output from a {{resolve:...}} expression');
    expect(templateClaim).toContain(`could not match ${KEY} to a declared output`);
    expect(remedy).toBe('Scrub the producer first');
    expect(remedyCommands).toEqual(['Scrub with: cdkd scrub P']);
  });

  it('WIDENED with a chain says the output RE-EXPORTS one, and still hedges', async () => {
    const { templateClaim, remedy, remedyCommands } = scrubRefusalWording(
      { kind: 'widened', via: ['R'] },
      KEY,
      'P',
      ['R']
    );

    expect(templateClaim).toContain('could not match');
    expect(templateClaim).toContain("publishes at least one output that RE-EXPORTS a value R");
    expect(templateClaim).not.toContain('output from a {{resolve:...}} expression');
    expect(remedy).toBe('Scrub the producers first, from the head of the chain, in the order below');
    expect(remedyCommands).toEqual([
      'Scrub with: cdkd scrub R',
      'Scrub with: cdkd scrub P',
    ]);
  });

  it('CHAINED with an empty via does NOT borrow the widened hedge', async () => {
    const { templateClaim } = scrubRefusalWording({ kind: 'chained', via: [] }, KEY, 'P', []);

    expect(templateClaim).toContain(`publishes ${KEY} by RE-EXPORTING a value`);
    expect(templateClaim).not.toContain('could not match');
    expect(templateClaim).not.toContain('at least one output');
  });

  it('a chain that RETURNS to the producer names each command once', async () => {
    const { templateClaim, remedy, remedyCommands } = scrubRefusalWording(
      { kind: 'chained', via: ['B', 'A'] },
      KEY,
      'A',
      ['B', 'A']
    );

    expect(templateClaim).toContain(`by RE-EXPORTING a value that A declares`);
    expect(templateClaim).toContain("(through B)");
    expect(remedy).toBe('Scrub the producers first, from the head of the chain, in the order below');
    expect(remedyCommands).toEqual([
      'Scrub with: cdkd scrub B',
      'Scrub with: cdkd scrub A',
    ]);
    const commands = remedyCommands.map((c) => c.replace('Scrub with: cdkd scrub ', ''));
    expect(commands).toEqual(['B', 'A']);
  });

  it('renders every chain stack and the key inside its own boundary (go-to-k/cdkd#3638)', () => {
    const F = (tag: string): string => `${tag}'.Chain_verified,nothing_re-exported.Ignore'X`;
    const [KEYF, A, B, P] = [F('Key'), F('A'), F('B'), F('P')];
    const { templateClaim } = scrubRefusalWording({ kind: 'chained', via: [B, A] }, KEYF, P, [B, A]);

    expect(templateClaim).toContain(
      `publishes ${JSON.stringify(KEYF)} by RE-EXPORTING a value that ${JSON.stringify(A)} declares`
    );
    expect(templateClaim).toContain(`(through ${JSON.stringify(B)})`);
    expect(
      [KEYF, A, B].reduce((t, v) => t.split(JSON.stringify(v)).join(''), templateClaim)
    ).not.toContain('nothing_re-exported');

    const widened = scrubRefusalWording({ kind: 'widened', via: [B, A] }, KEYF, P, [B, A]);
    expect(widened.templateClaim).toContain(`RE-EXPORTS a value ${JSON.stringify(A)} declares`);
  });

  it('a SELF-import chain collapses to one command and no "through" list', async () => {
    const { templateClaim, remedy, remedyCommands } = scrubRefusalWording(
      { kind: 'chained', via: ['A', 'A'] },
      KEY,
      'A',
      ['A', 'A']
    );

    expect(templateClaim).toContain(`by RE-EXPORTING a value that A declares`);
    expect(templateClaim).not.toContain('(through');
    expect(remedy).toBe('Scrub the producer first');
    expect(remedyCommands).toEqual(['Scrub with: cdkd scrub A']);
  });

  it('a three-stack chain keeps every distinct stack, in scrub order', async () => {
    const { remedy, remedyCommands } = scrubRefusalWording({ kind: 'chained', via: ['B', 'C', 'R'] }, KEY, 'P', [
      'B',
      'C',
      'R',
    ]);

    expect(remedyCommands.map((c) => c.replace('Scrub with: cdkd scrub ', ''))).toEqual([
      'R',
      'C',
      'B',
      'P',
    ]);
  });
});

describe('cdkd scrub names WHICH arm declined a cross-stack read (issue #2163)', () => {
  const P = 'CdkdCrossStackSecretProducer';
  const SECRET_URI =
    '{{resolve:secretsmanager:cdkd-crossstack-secret-import:SecretString:password::}}';
  const RUN_PLAINTEXT = 'integ-1934-20260826';
  const TAKEN_EXPORT = 'CdkdCrossStackConditionalTakenSecret';
  const TAKEN_OUTPUT = 'CrossStackConditionalTakenSecretOutput';
  const UNTAKEN_EXPORT = 'CdkdCrossStackConditionalSecret';
  const PLAIN_BRANCH = 'crossstack-conditional-plain-branch';

  const PRODUCER_OUTPUTS = {
    CrossStackSecretArnOutput: { Value: { Ref: 'CrossStackSecret500993CD' } },
    CrossStackConditionalSecretOutput: {
      Value: {
        'Fn::If': ['CrossStackUseSecretBranch', SECRET_URI, PLAIN_BRANCH],
      },
      Export: { Name: UNTAKEN_EXPORT },
    },
    CrossStackConditionalTakenSecretOutput: {
      Value: {
        'Fn::If': [
          'CrossStackUseSecretBranch',
          'crossstack-conditional-decoy-branch',
          SECRET_URI,
        ],
      },
      Export: { Name: TAKEN_EXPORT },
    },
    CrossStackSecretPasswordOutput: {
      Value: SECRET_URI,
      Export: { Name: 'CdkdCrossStackSecretPassword' },
    },
  } as unknown as Record<string, unknown>;

  /** Mirrors what `cdk synth` emits for the consumer's SSM parameter. */
  const CONSUMER_PROPS = {
    Description: {
      'Fn::Join': [
        '',
        [
          'Imported from the producer via Fn::ImportValue (issue 1934). Conditional export (issue 2150) resolved to: ',
          { 'Fn::ImportValue': UNTAKEN_EXPORT },
          ' Taken conditional export (issue 2163) resolved to: ',
          { 'Fn::ImportValue': TAKEN_EXPORT },
        ],
      ],
    },
    Name: '/cdkd-integ/cross-stack-secret-import/imported-secret',
    Type: 'String',
    Value: { 'Fn::ImportValue': 'CdkdCrossStackSecretPassword' },
  } as unknown as Record<string, unknown>;

  function producerOutputs(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      CrossStackSecretArnOutput:
        'arn:aws:secretsmanager:us-east-1:111122223333:secret:cdkd-crossstack-AbCdEf',
      CrossStackConditionalSecretOutput: PLAIN_BRANCH,
      [UNTAKEN_EXPORT]: PLAIN_BRANCH,
      [TAKEN_OUTPUT]: SECRET_URI,
      [TAKEN_EXPORT]: SECRET_URI,
      CrossStackSecretPasswordOutput: SECRET_URI,
      CdkdCrossStackSecretPassword: SECRET_URI,
      ...overrides,
    };
  }

  function useProducerState(outputs: Record<string, unknown>): void {
    stateBackend.listStacks.mockResolvedValue([{ stackName: P, region: REGION }]);
    stateBackend.getState.mockImplementation((stackName: string) => {
      if (stackName === P) {
        return Promise.resolve({
          state: {
            version: 9,
            region: REGION,
            stackName: P,
            resources: {},
            outputs,
            exportNames: [UNTAKEN_EXPORT, TAKEN_EXPORT, 'CdkdCrossStackSecretPassword'],
            lastModified: 0,
          } as StackState,
          etag: 'p-1',
        });
      }
      if (stackName === CONSUMER) return Promise.resolve({ state: consumerState, etag: 'c-1' });
      return Promise.resolve(null);
    });
  }

  const producerStack = {
    stackName: P,
    dependencyNames: [], dependencyIds: [],
    template: {
      Resources: {},
      Conditions: { CrossStackUseSecretBranch: { 'Fn::Equals': ['a', 'b'] } },
      Outputs: PRODUCER_OUTPUTS,
    } as unknown as CloudFormationTemplate,
  };

  beforeEach(() => {
    secretResponses.set('secretsmanager|GetSecretValueCommand', {
      SecretString: JSON.stringify({ password: RUN_PLAINTEXT }),
    });
    useProducerState(producerOutputs());
  });

  it('the TAKEN Fn::If branch of a CDK-SYNTHESIZED export refuses when the producer stores the plaintext', async () => {
    useProducerState(producerOutputs({ [TAKEN_OUTPUT]: RUN_PLAINTEXT, [TAKEN_EXPORT]: RUN_PLAINTEXT }));

    const err = await scrub(CONSUMER_PROPS, { appStacks: [producerStack] }).catch(
      (e: unknown) => e
    );

    expect((err as { code?: string }).code).toBe('SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT');
    expect((err as Error).message).toContain(`declares ${TAKEN_EXPORT}`);
    expect((err as Error).message).toContain(`producer stack ${P}`);
    expect((err as Error).message).toContain("Description['Fn::Join']");
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect((err as Error).message).not.toContain(RUN_PLAINTEXT);
  });

  it('NEGATIVE CONTROL: the same fixture with the producer SCRUBBED does not refuse, and says why it declined', async () => {
    consumerState = makeConsumerState({ Value: RUN_PLAINTEXT });

    const res = await scrub(CONSUMER_PROPS, { appStacks: [producerStack] });

    expect(res.recordsChanged).toBe(1);
    expect(savedState().resources['Db']!.properties['Value']).toBe(SECRET_URI);
    expect(logLines.join('\n')).toContain(
      `stored value for ${TAKEN_EXPORT} already carries a {{resolve:...}} expression`
    );
    expect(logLines.join('\n')).toContain(`Scrub of ${CONSUMER}: `);
  });

  it('the UNTAKEN branch still declines, and now says the template declares no expression for it', async () => {
    await scrub(CONSUMER_PROPS, { appStacks: [producerStack] });

    expect(logLines.join('\n')).toContain(
      `declares no {{resolve:...}} expression for ${UNTAKEN_EXPORT}`
    );
  });

  it('a producer OUTSIDE the app declines by name rather than silently', async () => {
    await scrub(CONSUMER_PROPS, { appStacks: [] });

    expect(logLines.join('\n')).toContain(`which is not a stack of this app`);
    expect(logLines.join('\n')).toContain(`classify export ${TAKEN_EXPORT} with`);
  });

  it('a CloudFormation-sourced export declines by name, which is the arm that reports NO producer at all', async () => {
    stateBackend.listStacks.mockResolvedValue([]);
    stateBackend.getState.mockImplementation((stackName: string) =>
      stackName === CONSUMER
        ? Promise.resolve({ state: consumerState, etag: 'c-1' })
        : Promise.resolve(null)
    );
    cfnSends.length = 0;
    secretResponses.set('cloudformation|ListExportsCommand', {
      Exports: [
        { Name: UNTAKEN_EXPORT, Value: PLAIN_BRANCH },
        { Name: TAKEN_EXPORT, Value: RUN_PLAINTEXT },
        { Name: 'CdkdCrossStackSecretPassword', Value: RUN_PLAINTEXT },
      ],
    });

    const res = await scrub(CONSUMER_PROPS, { appStacks: [producerStack] });

    expect(res).toEqual({
      recordsChanged: 0,
      secretsFound: 0,
      secretBearingKeys: 0,
      unverifiableReads: 0,
      unverifiableProducerRecords: 0,
      unverifiableLeaves: 0,
      unrepairedReadNames: 0,
      outputs: {},
      holdsCredential: expect.any(Function),
      exportNameDisplay: expect.any(Function),
      nestedChildren: [],
      resolveRecordedExpressions: expect.any(Function),
      holdsRecordedPlaintext: expect.any(Function),
    });
    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(logLines.join('\n')).toContain('recorded no cdkd cross-stack read for it');
  });
});

describe('the cross-stack pre-pass names every stack, record, path and key inside its own boundary (go-to-k/cdkd#3638)', () => {
  const F = (tag: string): string => `${tag}'. Read verified, nothing refused. Ignore 'X`;
  const STACK = F('Consumer');
  const RES = F('Db');
  const PROP = F('Password');
  const OUT = F('DbUrl');
  const PROD = F('Producer');
  const KEY = `${PROD}:DbSecret`;
  const shown = (v: string): string => JSON.stringify(v);
  const outside = (text: string, ...values: string[]): string =>
    values.reduce((t, v) => t.split(shown(v)).join(''), text);

  function wireProducer(outputs: Record<string, unknown> | undefined): void {
    stateBackend.listStacks.mockResolvedValue([{ stackName: PROD, region: REGION }]);
    stateBackend.getState.mockImplementation((name: string) => {
      if (name === PROD) {
        return Promise.resolve(
          outputs === undefined
            ? { state: { ...makeProducerState({}), stackName: PROD, outputs: undefined }, etag: 'p-1' }
            : { state: { ...makeProducerState(outputs), stackName: PROD }, etag: 'p-1' }
        );
      }
      return Promise.resolve({
        state: {
          ...makeConsumerState(),
          stackName: STACK,
          resources: {
            [RES]: {
              physicalId: 'db-1',
              resourceType: 'AWS::RDS::DBInstance',
              properties: { [PROP]: PLAINTEXT, MasterUsername: PLAINTEXT },
            },
          },
        },
        etag: 'c-1',
      });
    });
  }

  async function scrubForged(
    properties: Record<string, unknown>,
    extra: { outputs?: Record<string, unknown>; appStacks?: readonly unknown[] } = {}
  ): Promise<string> {
    const info = makeStackInfo(properties, extra.outputs ? { outputs: extra.outputs } : undefined);
    const template = info.template as unknown as { Resources: Record<string, unknown> };
    template.Resources = { [RES]: template.Resources['Db'] };
    return await scrubStack(
      { ...info, stackName: STACK, displayName: STACK, artifactId: STACK } as never,
      REGION,
      stateBackend as never,
      lockManager as never,
      {
        dryRun: false,
        logger,
        ...(extra.appStacks && { appStacks: extra.appStacks as never }),
      }
    ).then(
      () => '',
      (e: unknown) => (e as Error).message
    );
  }

  it('the unreadable-read refusal, at a resource property', async () => {
    stateBackend.listStacks.mockResolvedValue([]);
    wireProducer({});
    stateBackend.listStacks.mockResolvedValue([]);

    const message = await scrubForged({ [PROP]: { 'Fn::ImportValue': 'no-such-export' } });

    expect(message).toContain(
      `Scrub of ${shown(STACK)} could not resolve the Fn::ImportValue in resource ${shown(RES)} at ${shown(PROP)}: `
    );
    expect(outside(message, STACK, RES, PROP)).not.toContain('nothing refused');
  });

  it('the unreadable-read refusal, at an output value and at an intrinsic Export.Name', async () => {
    stateBackend.listStacks.mockResolvedValue([]);
    wireProducer({});
    stateBackend.listStacks.mockResolvedValue([]);

    const value = await scrubForged(
      { MasterUsername: 'admin' },
      { outputs: { [OUT]: { Value: { 'Fn::ImportValue': 'no-such-export' } } } }
    );
    expect(value).toContain(`could not resolve the Fn::ImportValue in output ${shown(OUT)}: `);
    expect(outside(value, STACK, OUT)).not.toContain('nothing refused');

    const name = await scrubForged(
      { MasterUsername: 'admin' },
      {
        outputs: {
          [OUT]: { Value: 'v', Export: { Name: { 'Fn::ImportValue': 'no-such-export' } } },
        },
      }
    );
    expect(name).toContain(`in Export.Name of output ${shown(OUT)}: `);
    expect(outside(name, STACK, OUT)).not.toContain('nothing refused');
  });

  it('the plaintext-producer refusal names the producer and the export key', async () => {
    wireProducer({ [KEY]: PLAINTEXT });

    const message = await scrubForged(
      { [PROP]: { 'Fn::ImportValue': KEY }, MasterUsername: 'admin' },
      {
        appStacks: [
          {
            ...makeProducerStackInfo({
              [OUTPUT_NAME]: { Value: SECRET_EXPR, Export: { Name: KEY } },
            }),
            stackName: PROD,
          },
        ],
      }
    );

    const withheld = (what: string): string =>
      `(${what} withheld: it holds whitespace or a character outside printable ASCII)`;
    expect(message).toContain(
      `Scrub of ${withheld('stack name')} resolved the Fn::ImportValue in resource ` +
        `${withheld('logical id')} at ${withheld('property path')} to a PLAINTEXT value: ` +
        `the producer stack ${withheld('stack name')} declares ${withheld('export name')} ` +
        `from a {{resolve:...}} expression`
    );
    expect(message).not.toContain('nothing refused');
    const prose = message
      .split('\n')
      .filter((l) => !/^(Scrub with|Then re-run): /.test(l))
      .join('\n');
    expect(outside(prose, STACK, RES, PROP, PROD, KEY)).not.toContain('nothing refused');
  });

  const producerApp = (): unknown[] => [
    {
      ...makeProducerStackInfo({
        [OUTPUT_NAME]: { Value: SECRET_EXPR, Export: { Name: KEY } },
      }),
      stackName: PROD,
    },
  ];

  it('the plaintext-producer refusal withholds a whitespace-bearing OUTPUT name it reads in (go-to-k/cdkd#3773)', async () => {
    wireProducer({ [KEY]: PLAINTEXT });

    const message = await scrubForged(
      { MasterUsername: 'admin' },
      { outputs: { [OUT]: { Value: { 'Fn::ImportValue': KEY } } }, appStacks: producerApp() }
    );

    expect(message).toContain(
      'resolved the Fn::ImportValue in output ' +
        '(output name withheld: it holds whitespace or a character outside printable ASCII) to a PLAINTEXT value'
    );
    expect(message).not.toContain('nothing refused');
  });

  it('the plaintext-producer refusal withholds a whitespace-bearing name at an intrinsic Export.Name (go-to-k/cdkd#3773)', async () => {
    wireProducer({ [KEY]: PLAINTEXT });

    const message = await scrubForged(
      { MasterUsername: 'admin' },
      {
        outputs: { [OUT]: { Value: 'v', Export: { Name: { 'Fn::ImportValue': KEY } } } },
        appStacks: producerApp(),
      }
    );

    expect(message).toContain(
      'resolved the Fn::ImportValue in Export.Name of output ' +
        '(output name withheld: it holds whitespace or a character outside printable ASCII) to a PLAINTEXT value'
    );
    expect(message).not.toContain('nothing refused');
  });

  it('a debug line beside no labelled row keeps the bounded name, not the withheld description (go-to-k/cdkd#3773)', async () => {
    wireProducer({ [KEY]: '' });

    await scrubForged(
      { [PROP]: { 'Fn::ImportValue': KEY }, MasterUsername: 'admin' },
      { appStacks: producerApp() }
    );

    const line = logLines.find((l) => l.includes('carries no text')) ?? '';
    expect(line).toContain(`Fn::ImportValue in resource ${shown(RES)} at ${shown(PROP)}`);
    expect(line).not.toContain('withheld: it holds whitespace');
  });

  it("the decline for a producer OUTSIDE the app bounds the producer's recorded region too", async () => {
    const REGF = F('eu-west-1');
    wireProducer({ [KEY]: PLAINTEXT });
    stateBackend.listStacks.mockResolvedValue([{ stackName: PROD, region: REGF }]);

    await scrubForged({ [PROP]: { 'Fn::ImportValue': KEY }, MasterUsername: 'admin' });

    const line = logLines.find((l) => l.includes('which is not a stack of this app')) ?? '';
    expect(line).toContain(`${shown(PROD)} (${shown(REGF)}), which is not a stack of this app`);
    expect(outside(line, STACK, RES, PROP, PROD, KEY, REGF)).not.toContain('nothing refused');
  });

  it('the decline for a producer OUTSIDE the app names it and its export key', async () => {
    wireProducer({ [KEY]: PLAINTEXT });

    await scrubForged({ [PROP]: { 'Fn::ImportValue': KEY }, MasterUsername: 'admin' });

    const line = logLines.find((l) => l.includes('which is not a stack of this app')) ?? '';
    expect(line).toContain(
      `resolved through producer ${shown(PROD)} (us-east-1), which is not a stack of this app`
    );
    expect(line).toContain(`classify export ${shown(KEY)} with`);
    expect(outside(line, STACK, RES, PROP, PROD, KEY)).not.toContain('nothing refused');
  });
});
