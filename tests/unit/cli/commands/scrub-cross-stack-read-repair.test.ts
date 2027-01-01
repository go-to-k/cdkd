import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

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
import { clearRecordedSecretExpressions } from '../../../../src/deployment/secret-redaction.js';
import { scrubStack } from '../../../../src/cli/commands/scrub.js';
import { producerNameIsUnresolved } from '../../../../src/cli/commands/recreate-downstream-consumers.js';
import {
  SECRET_MASK,
} from '../../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../../src/deployment/secret-redaction/redact-state.js';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

const REGION = 'us-east-1';
const STACK = 'Consumer';
const SECRET_ID = 'prod/db';
const SECRET_EXPR = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
const PLAINTEXT = 'live-db-password-3337';
const ROTATED_AWAY = 'old-db-password-3337';
/** ARN names its region, so scrub does not refuse a stack whose recorded producer region differs. */
const ARN_SECRET_EXPR =
  '{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/db:SecretString:password}}';

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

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
let state: StackState;

function makeState(extra: Partial<StackState>): StackState {
  return {
    version: 10,
    region: REGION,
    stackName: STACK,
    resources: {
      Db: {
        physicalId: 'db-1',
        resourceType: 'AWS::RDS::DBInstance',
        properties: { MasterUserPassword: SECRET_EXPR },
      },
    },
    outputs: {},
    lastModified: 0,
    ...extra,
  };
}

function makeStackInfo(
  properties?: Record<string, unknown>,
  outputs?: Record<string, unknown>
): unknown {
  return {
    stackName: STACK,
    dependencyNames: [], dependencyIds: [],
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: properties ?? { MasterUserPassword: SECRET_EXPR },
        },
      },
      ...(outputs && { Outputs: outputs }),
    } as CloudFormationTemplate,
  };
}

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
  // Must be JSON with a `password` key; a bare string records no needle and every case passes
  // vacuously.
  secretResponses.set('secretsmanager|GetSecretValueCommand', {
    SecretString: JSON.stringify({ password: PLAINTEXT }),
  });
  stateBackend = {
    getState: vi.fn().mockImplementation(() => Promise.resolve({ state, etag: 'c-1' })),
    saveState: vi.fn().mockResolvedValue('etag-2'),
    purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
    listStacks: vi.fn().mockResolvedValue([]),
  };
  lockManager = {
    acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn().mockResolvedValue(undefined),
  };
});

afterEach(() => {
  resetAwsClients();
  clearRecordedSecretExpressions();
  if (savedRegion === undefined) delete process.env['AWS_REGION'];
  else process.env['AWS_REGION'] = savedRegion;
});

async function scrub(
  opts?: { dryRun?: boolean },
  templateProperties?: Record<string, unknown>,
  templateOutputs?: Record<string, unknown>
): Promise<{ recordsChanged: number }> {
  return (await scrubStack(makeStackInfo(templateProperties, templateOutputs) as never, REGION, stateBackend as never, lockManager as never, {
    dryRun: opts?.dryRun ?? false,
    logger: logger as never,
  })) as { recordsChanged: number };
}

function savedState(): StackState {
  expect(stateBackend.saveState).toHaveBeenCalledTimes(1);
  return stateBackend.saveState.mock.calls[0]![2] as StackState;
}

describe('cdkd scrub repairs cross-stack read names (issue #3337)', () => {
  it('rewrites a plaintext imports[].exportName back to its expression', async () => {
    state = makeState({
      imports: [
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `prod-${PLAINTEXT}-export` },
      ],
    });

    const res = await scrub();

    expect(savedState().imports).toEqual([
      { sourceStack: 'Producer', sourceRegion: REGION, exportName: `prod-${SECRET_EXPR}-export` },
    ]);
    expect(res.recordsChanged).toBe(1);
  });

  it('rewrites both template-derived outputReads fields', async () => {
    state = makeState({
      outputReads: [
        {
          sourceStack: `stack-${PLAINTEXT}`,
          sourceRegion: REGION,
          outputName: `out-${PLAINTEXT}`,
        },
      ],
    });

    await scrub();

    expect(savedState().outputReads).toEqual([
      {
        sourceStack: `stack-${SECRET_EXPR}`,
        sourceRegion: REGION,
        outputName: `out-${SECRET_EXPR}`,
      },
    ]);
  });

  it('leaves sourceRegion and imports[].sourceStack verbatim even when they carry the plaintext', async () => {
    // Region carries the needle on purpose; ARN form avoids the cross-region refusal a
    // needle-bearing region triggers.
    const region = `${REGION}-${PLAINTEXT}`;
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: ARN_SECRET_EXPR },
        },
      },
      imports: [
        {
          sourceStack: `producer-${PLAINTEXT}`,
          sourceRegion: region,
          exportName: `e-${PLAINTEXT}`,
        },
      ],
    });

    await scrub(undefined, { MasterUserPassword: ARN_SECRET_EXPR });

    const [entry] = savedState().imports!;
    expect(entry!.sourceStack).toBe(`producer-${PLAINTEXT}`);
    expect(entry!.sourceRegion).toBe(region);
    expect(entry!.exportName).toBe(`e-${ARN_SECRET_EXPR}`);
  });

  it('does NOT repair a ROTATED record — its plaintext is a value this run never sees', async () => {
    // The repairable sibling forces a save; without it the case passes even if the walk never
    // runs.
    state = makeState({
      imports: [
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `e-${ROTATED_AWAY}-x` },
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `live-${PLAINTEXT}` },
      ],
    });

    await scrub();

    const entries = savedState().imports!;
    expect(entries[0]!.exportName).toBe(`e-${ROTATED_AWAY}-x`);
    expect(entries[1]!.exportName).toBe(`live-${SECRET_EXPR}`);
  });

  it('leaves a name that carries no secret alone', async () => {
    // The repairable leaf forces a save, so the names are asserted on a written record.
    const imports = [
      { sourceStack: 'Producer', sourceRegion: REGION, exportName: 'Producer:PublicBucketName' },
    ];
    const outputReads = [{ sourceStack: 'Other', sourceRegion: REGION, outputName: 'BucketArn' }];
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: PLAINTEXT },
        },
      },
      imports,
      outputReads,
    });
    const expectedImports = structuredClone(imports);
    const expectedOutputReads = structuredClone(outputReads);

    const res = await scrub();

    // Clone before the run, or an in-place mutation compares equal to itself.
    expect(savedState().imports).toEqual(expectedImports);
    expect(savedState().outputReads).toEqual(expectedOutputReads);
    expect(res.recordsChanged).toBe(1);
  });

  it('does not add imports / outputReads keys to a record that had none', async () => {
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: PLAINTEXT },
        },
      },
    });

    await scrub();

    const saved = savedState();
    expect('imports' in saved).toBe(false);
    expect('outputReads' in saved).toBe(false);
  });

  it('repairs an outputReads entry where only ONE field carries the secret', async () => {
    state = makeState({
      outputReads: [
        { sourceStack: `stack-${PLAINTEXT}`, sourceRegion: REGION, outputName: 'PlainOutput' },
      ],
    });

    const res = await scrub();

    expect(savedState().outputReads).toEqual([
      { sourceStack: `stack-${SECRET_EXPR}`, sourceRegion: REGION, outputName: 'PlainOutput' },
    ]);
    expect(res.recordsChanged).toBe(1);
  });

  it('counts a fully-changed outputReads entry once, not once per field', async () => {
    state = makeState({
      outputReads: [
        { sourceStack: `s-${PLAINTEXT}`, sourceRegion: REGION, outputName: `o-${PLAINTEXT}` },
      ],
    });

    const res = await scrub();

    expect(res.recordsChanged).toBe(1);
  });

  it('leaves an already-redacted name alone while repairing its sibling', async () => {
    state = makeState({
      imports: [
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `live-${SECRET_EXPR}` },
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `fix-${PLAINTEXT}` },
      ],
    });

    const res = await scrub();

    const entries = savedState().imports!;
    expect(entries[0]!.exportName).toBe(`live-${SECRET_EXPR}`);
    expect(entries[1]!.exportName).toBe(`fix-${SECRET_EXPR}`);
    expect(res.recordsChanged).toBe(1);
  });

  it('writes a sourceStack the downstream-consumer reporter recognises as unnameable', async () => {
    state = makeState({
      outputReads: [
        { sourceStack: `stack-${PLAINTEXT}`, sourceRegion: REGION, outputName: 'Out' },
      ],
    });

    await scrub();

    const [entry] = savedState().outputReads!;
    // Use the real predicate: a `{{resolve:` substring check would reject the mask-only `***`,
    // which it accepts.
    expect(producerNameIsUnresolved(entry!.sourceStack)).toBe(true);
    expect(producerNameIsUnresolved('OrdinaryProducer')).toBe(false);
  });

  it('a mask-only needle writes a name the reporter still recognises', () => {
    const masked = redactSecretsForState('stack-abc', new Map([['stack-abc', SECRET_MASK]]));
    expect(masked).toBe(SECRET_MASK);
    expect(producerNameIsUnresolved(masked as string)).toBe(true);
  });

  it('does not splice a needle that lies INSIDE an already-persisted expression', () => {
    const stored = `producer-${SECRET_EXPR}`;
    const spliced = redactSecretsForState(
      stored,
      new Map([[SECRET_ID, '{{resolve:ssm-secure:/other/param}}']])
    );
    expect(spliced).toBe(stored);
  });

  /**
   * The secret is only in Outputs, so only `outputSecrets` holds it; this keeps the union of
   * secret maps tested.
   */
  it('repairs a name whose secret is recorded only by an OUTPUT, not by any resource', async () => {
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { Engine: 'postgres' },
        },
      },
      outputs: { DbSecret: PLAINTEXT },
      imports: [
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `e-${PLAINTEXT}` },
      ],
    });

    await scrub(undefined, { Engine: 'postgres' }, { DbSecret: { Value: SECRET_EXPR } });

    const [entry] = savedState().imports!;
    expect(entry!.exportName).toBe(`e-${SECRET_EXPR}`);
  });

  it('leaves outputReads[].sourceRegion verbatim even when it carries the plaintext', async () => {
    const region = `${REGION}-${PLAINTEXT}`;
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: ARN_SECRET_EXPR },
        },
      },
      outputReads: [
        { sourceStack: `s-${PLAINTEXT}`, sourceRegion: region, outputName: 'Out' },
      ],
    });

    await scrub(undefined, { MasterUserPassword: ARN_SECRET_EXPR });

    const [entry] = savedState().outputReads!;
    expect(entry!.sourceRegion).toBe(region);
    expect(entry!.sourceStack).toBe(`s-${ARN_SECRET_EXPR}`);
  });

  it('round-trips an EMPTY imports / outputReads list as [] rather than dropping it', async () => {
    state = makeState({
      resources: {
        Db: {
          physicalId: 'db-1',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: PLAINTEXT },
        },
      },
      imports: [],
      outputReads: [],
    });

    await scrub();

    const saved = savedState();
    expect(saved.imports).toEqual([]);
    expect(saved.outputReads).toEqual([]);
  });

  it('writes nothing under --dry-run', async () => {
    state = makeState({
      imports: [
        { sourceStack: 'Producer', sourceRegion: REGION, exportName: `e-${PLAINTEXT}` },
      ],
    });

    const res = await scrub({ dryRun: true });

    expect(stateBackend.saveState).not.toHaveBeenCalled();
    expect(res.recordsChanged).toBe(1);
  });
});
