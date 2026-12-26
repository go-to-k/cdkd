import { readdirSync, readFileSync } from 'node:fs';
import { resolvedStackNameFrom } from '../../../src/state/nested-stack-name.js';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// `--from-state` under AWS Emulator (go-to-k/cdkd#6150, go-to-k/cdkd#8374).
// cdkd's factory is side-aware: cdk-local asks it for one copy of the stack at
// a time ('real' / 'emulator'), detects the emulator copy among cdkd's state
// and AWS Emulator's CloudFormation, and merges the two per service. The state
// loader is doubled, each call recording which side it read (the endpoint
// override in force INSIDE it); cdk-local's CloudFormation reads are doubled
// on the provider class, told apart by label.

const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/logger.js')>();
  const leaf = { info: vi.fn(), debug: vi.fn(), warn, error: vi.fn(), child: () => leaf };
  return { ...actual, getLogger: () => leaf };
});

const loader = vi.hoisted(() => ({ load: vi.fn(), inFlight: 0, maxInFlight: 0 }));
const resolverBuild = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock('../../../src/cli/commands/local-state-loader.js', () => ({
  loadStateForStack: loader.load,
  buildCrossStackResolver: resolverBuild,
}));

// cdkd's own emulator CloudFormation probe (a nested stack after a miss).
const emuCfn = vi.hoisted(() => ({ holds: false as boolean | 'denied', asked: [] as { stack: string; endpoint: unknown }[] }));
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  class CloudFormationClient {
    readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
    }
    async send(cmd: { input: { StackName?: string } }): Promise<unknown> {
      emuCfn.asked.push({ stack: String(cmd.input.StackName), endpoint: this.config['endpoint'] });
      if (emuCfn.holds === true) return { Stacks: [{ StackName: cmd.input.StackName }] };
      if (emuCfn.holds === 'denied') throw new Error('AccessDenied');
      throw new Error(`Stack with id ${cmd.input.StackName} does not exist`);
    }
    destroy(): void {}
  }
  return { ...actual, CloudFormationClient };
});
const ssm = vi.hoisted(() => ({ configs: [] as Record<string, any>[] }));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ssm')>();
  class SSMClient {
    readonly config: Record<string, unknown>;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      ssm.configs.push(config);
    }
    async send(): Promise<unknown> {
      return { Parameters: [{ Name: '/cdkd-8374/p', Type: 'String', Value: 'ssm-value' }], InvalidParameters: [] };
    }
    destroy(): void {}
  }
  return { ...actual, SSMClient };
});

import {
  AmbiguousEmulatorStateError,
  CfnLocalStateProvider,
  createLocalStateProvider as createCdkLocalStateProvider,
  resetEmbedConfig,
  setEmbedConfig,
} from 'cdk-local';
import {
  groupWorkloadsRoutedApart,
  setActiveWorkloadAwsWiring,
  setAwsEmulatorServiceRouting,
  UNNAMED_WORKLOAD,
} from 'cdk-local/internal';
import {
  cdkdExtraStateProviders,
  createLocalStateProvider,
  withDeployedStackName,
} from '../../../src/cli/commands/local-state-source.js';
import { mixedModeEmulatorOverride } from '../../../src/local/local-aws-wiring.js';
import {
  EMULATOR_FROM_STATE_LABEL,
  REAL_FROM_STATE_LABEL,
  stateMissReason,
} from '../../../src/local/mixed-mode-state.js';
import { StateError } from '../../../src/utils/error-handler/base-errors.js';
import { S3LocalStateProvider } from '../../../src/local/s3-local-state-provider.js';
import {
  awsEndpointOverrideUrl,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';
import { AwsClients, getAwsClients } from '../../../src/utils/aws-clients.js';
import { setPasteableRunFlags, setPasteableVerbFlags } from '../../../src/utils/pasteable-run-context.js';

const EMULATOR_URL = 'https://127.0.0.1:9381';
const OVERRIDE = {
  endpoint: EMULATOR_URL,
  credentials: { accessKeyId: 'EMULATORKEY', secretAccessKey: 'emulator-secret' },
};

/**
 * AWS Emulator as `cdkd local` installs it: cdk-local's routing with the
 * parsed `--env-vars`, its wiring, and cdkd's process default (the emulator).
 */
function mixed(envOverrides: Record<string, unknown>, realServices: string[]): void {
  setActiveWorkloadAwsWiring({
    mode: 'forward',
    mixed: { realServices, emulatorClientOverride: OVERRIDE },
    dispose: () => {},
  } as never);
  setAwsEmulatorServiceRouting({ realServices, override: OVERRIDE, envOverrides });
  setAwsEndpointOverrideSource(mixedModeEmulatorOverride);
}
/** DynamoDB excepted for every workload. */
const DDB_REAL = () => mixed({ Parameters: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } }, ['DYNAMODB']);
/** Secrets Manager excepted for every workload: the go-to-k/cdkd#8374 setup. */
const SECRET_REAL = () =>
  mixed({ Parameters: { AWS_ENDPOINT_URL_SECRETS_MANAGER: 'real-aws' } }, ['SECRETS_MANAGER']);

const OPTIONS = { fromState: true, statePrefix: 'cdkd', profile: 'prod', region: 'us-east-1' };
/** The same run with `--from-cfn-stack` (bare) instead of `--from-state`. */
const CFN_OPTIONS = { fromState: false, fromCfnStack: true, statePrefix: 'cdkd', profile: 'prod', region: 'us-east-1' };

function record(prefix: string) {
  return {
    state: {
      version: 2,
      stackName: 'S',
      resources: {
        Table: { physicalId: `${prefix}-Table`, resourceType: 'AWS::DynamoDB::Table', properties: {} },
        Secret: {
          physicalId: `arn:aws:secretsmanager:us-east-1:111111111111:secret:${prefix}-Secret`,
          resourceType: 'AWS::SecretsManager::Secret',
          properties: {},
        },
        Fn: { physicalId: `${prefix}-Fn`, resourceType: 'AWS::Lambda::Function', properties: {} },
      },
      outputs: { TableName: `${prefix}-Table` },
    },
    region: 'us-east-1',
    stateBucket: 'b',
  };
}
/** A CloudFormation copy's record, as cdk-local's provider returns it. */
function cfnRecord(prefix: string) {
  const r = record(prefix);
  return { resources: r.state.resources, outputs: r.state.outputs, region: 'us-east-1' };
}

/** Each loader call: which side it read (by the override in force INSIDE it). */
const calls: { side: 'emulator' | 'real'; opts: Record<string, unknown>; region?: string }[] = [];
const sideNow = (): 'emulator' | 'real' => (awsEndpointOverrideUrl() === EMULATOR_URL ? 'emulator' : 'real');

/** What cdk-local's CloudFormation reads return, per copy (undefined: no such stack). */
const cfn = { real: undefined as unknown, emulator: undefined as unknown, calls: [] as string[] };
const EMULATOR_CFN_LABEL = '--from-cfn-stack (AWS Emulator)';

beforeEach(() => {
  calls.length = 0;
  ssm.configs.length = 0;
  emuCfn.holds = false;
  emuCfn.asked = [];
  loader.inFlight = 0;
  loader.maxInFlight = 0;
  warn.mockReset();
  info.mockReset();
  resolverBuild.mockReset();
  resolverBuild.mockResolvedValue(undefined);
  cfn.real = undefined;
  cfn.emulator = undefined;
  cfn.calls = [];
  vi.spyOn(CfnLocalStateProvider.prototype, 'load').mockImplementation(async function (
    this: CfnLocalStateProvider
  ) {
    const copy = this.label === EMULATOR_CFN_LABEL ? 'emulator' : 'real';
    cfn.calls.push(copy);
    return cfn[copy] as never;
  });
  // cdk-local warns through the host's logger, as under cdkd's embed config.
  setEmbedConfig({
    logger: { debug: () => {}, info, warn, error: () => {}, setLevel: () => {}, getLevel: () => 'info' },
  });
  loader.load.mockImplementation(async (_stack: string, _synth: unknown, opts: Record<string, unknown>) => {
    loader.inFlight++;
    loader.maxInFlight = Math.max(loader.maxInFlight, loader.inFlight);
    const side = sideNow();
    calls.push({ side, opts, region: getAwsClients().configuredRegion });
    await new Promise((r) => setTimeout(r, 5));
    loader.inFlight--;
    return side === 'emulator' ? record('Emu') : record('Real');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setPasteableRunFlags({});
  setPasteableVerbFlags(undefined);
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
  setAwsEndpointOverrideSource(undefined);
  resetEmbedConfig();
});

/** A loader double answering per side: a record, a miss (with the loader's warning), or a throw. */
function loaderAnswers(answer: Record<'emulator' | 'real', 'hit' | 'miss' | Error>): void {
  loader.load.mockImplementation(async (stack: string, _synth: unknown, opts: Record<string, unknown>) => {
    const side = sideNow();
    calls.push({ side, opts });
    const a = answer[side];
    if (a instanceof Error) throw a;
    if (a === 'miss') {
      (opts['warn'] as (m: string) => void)(
        `${String(opts['logPrefix'])}: no cdkd state found for stack '${stack}' in bucket 'b'. Was it deployed via 'cdkd deploy'? Falling back.`
      );
      return undefined;
    }
    return record(side === 'emulator' ? 'Emu' : 'Real');
  });
}

const SSM_TEMPLATE = {
  Parameters: { P: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/cdkd-8374/p' } },
  Resources: {
    Fn: { Type: 'AWS::Lambda::Function', Properties: { Environment: { Variables: { V: { Ref: 'P' } } } } },
  },
};

/** The emulator copy in us-east-1, the real one in eu-west-1: each SSM read must use its own. */
function regionPerSide(): void {
  loader.load.mockImplementation(async (_s: string, _r: unknown, opts: Record<string, unknown>) => {
    const side = sideNow();
    calls.push({ side, opts });
    const r = record(side === 'emulator' ? 'Emu' : 'Real');
    return side === 'emulator' ? r : { ...r, region: 'eu-west-1' };
  });
}

/** The name cdkd resolves for a child record holding no stack instance id. */
const legacyName = (record: string): string => resolvedStackNameFrom(record, () => undefined);

describe('the side-aware --from-state factory', () => {
  it('outside AWS Emulator (no side) is the plain S3 provider (the flag decides where it reads)', async () => {
    const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, {});
    expect(provider).toBeInstanceOf(S3LocalStateProvider);
    await provider.load('S', 'us-east-1');
    expect(calls).toHaveLength(1);
  });

  it('without AWS Emulator, through the dispatcher, reads one copy on real AWS and asks no CloudFormation', async () => {
    const provider = createLocalStateProvider(OPTIONS as never, 'S', 'us-east-1')!;
    const rec = await provider.load('S', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Real-Table');
    expect(calls.map((c) => c.side)).toEqual(['real']);
    expect(cfn.calls).toEqual([]);
  });

  it("side 'real' reads real AWS, with --profile, its own label and scoped clients", async () => {
    mixed({}, []);
    const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side: 'real' });
    expect(provider.label).toBe(REAL_FROM_STATE_LABEL);
    const rec = await provider.load('S', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Real-Table');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.side).toBe('real');
    expect(calls[0]!.opts['profile']).toBe('prod');
    expect(calls[0]!.opts['scopedClients']).toBe(true);
    expect(calls[0]!.region).toBe('us-east-1');
    // The real scope ends with the read: everything else stays on the emulator.
    expect(sideNow()).toBe('emulator');
    // Cross-stack exports come from the emulator copy; the real side builds none.
    expect(await provider.buildCrossStackResolver('us-east-1')).toBeUndefined();
    expect(resolverBuild).not.toHaveBeenCalled();
  });

  it("side 'emulator' reads the emulator, with its own label, and publishes clients as the loader does", async () => {
    mixed({}, []);
    const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side: 'emulator' });
    expect(provider.label).toBe(EMULATOR_FROM_STATE_LABEL);
    const rec = await provider.load('S', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    expect(calls.map((c) => [c.side, c.opts['logPrefix'], c.opts['scopedClients']])).toEqual([
      ['emulator', EMULATOR_FROM_STATE_LABEL, undefined],
    ]);
    await provider.buildCrossStackResolver('us-east-1');
    expect(resolverBuild).toHaveBeenCalledTimes(1);
  });

  it('the real side reads the --stack-region before --region', async () => {
    mixed({}, []);
    const provider = cdkdExtraStateProviders['fromState']!({ ...OPTIONS, stackRegion: 'eu-west-1' } as never, {
      side: 'real',
    });
    await provider.load('S', 'us-east-1');
    expect(calls[0]?.region).toBe('eu-west-1');
  });

  for (const side of ['real', 'emulator'] as const) {
    it(`a ${side} miss is quiet: the loader's warning becomes getLastLoadError, the cause alone`, async () => {
      mixed({}, []);
      loaderAnswers({ emulator: 'miss', real: 'miss' });
      const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side });
      expect(await provider.load('S', 'us-east-1')).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
      expect(provider.getLastLoadError?.()).toBe("no cdkd state found for stack 'S' in bucket 'b'");
    });

    it(`a ${side} read that throws is a miss: cdkd's own error verbatim, any other text withheld`, async () => {
      mixed({}, []);
      const own = new StateError('could not access state bucket');
      loaderAnswers({ emulator: own, real: own });
      const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side });
      expect(await provider.load('S', 'us-east-1')).toBeUndefined();
      expect(provider.getLastLoadError?.()).toBe('could not access state bucket');
      const raw = new Error('raw text naming secret-value-8374');
      loaderAnswers({ emulator: raw, real: raw });
      expect(await provider.load('S', 'us-east-1')).toBeUndefined();
      expect(provider.getLastLoadError?.()).not.toContain('secret-value-8374');
      // The next read starts clean.
      loaderAnswers({ emulator: 'hit', real: 'hit' });
      expect(await provider.load('S', 'us-east-1')).toBeDefined();
      expect(provider.getLastLoadError?.()).toBeUndefined();
    });

    it(`a ${side} read that FOUND the stack still prints its warnings`, async () => {
      mixed({}, []);
      loader.load.mockImplementation(async (_s: string, _r: unknown, opts: Record<string, unknown>) => {
        (opts['warn'] as (m: string) => void)('case-variant region pick');
        return record('X');
      });
      const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side });
      expect(await provider.load('S', 'us-east-1')).toBeDefined();
      expect(warn).toHaveBeenCalledWith('case-variant region pick');
    });

    it(`a ${side} miss reports its terminal warning, not an earlier informational one`, async () => {
      mixed({}, []);
      loader.load.mockImplementation(async (_s: string, _r: unknown, opts: Record<string, unknown>) => {
        const w = opts['warn'] as (m: string) => void;
        w(`${String(opts['logPrefix'])}: stack 'S' has state under 2 case-variant spellings. Reading 'us-east-1'.`);
        w(`${String(opts['logPrefix'])}: state record for 'S' (us-east-1) returned empty. Falling back.`);
        return undefined;
      });
      const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side });
      expect(await provider.load('S', 'us-east-1')).toBeUndefined();
      expect(provider.getLastLoadError?.()).toBe("state record for 'S' (us-east-1) returned empty");
    });
  }

  it("each side reads SSM-typed parameters in its own copy's region", async () => {
    mixed({}, []);
    regionPerSide();
    for (const side of ['real', 'emulator'] as const) {
      const provider = cdkdExtraStateProviders['fromState']!(OPTIONS as never, { side });
      await provider.load('S', 'us-east-1');
      await provider.resolveTemplateSsmParameters!(SSM_TEMPLATE);
    }
    expect(ssm.configs.map((c) => c.region)).toEqual(['eu-west-1', 'us-east-1']);
  });
});

describe('mixed mode through cdk-local (the go-to-k/cdkd#8374 combinations)', () => {
  it('cdkd / cdkd, --from-state: the excepted service from the real cdkd state, the rest from the emulator cdkd state', async () => {
    DDB_REAL();
    const provider = createLocalStateProvider(OPTIONS as never, 'S1', 'us-east-1')!;
    const rec = await provider.load('S1', 'us-east-1');
    provider.dispose();
    expect(rec?.resources['Table']?.physicalId).toBe('Real-Table');
    expect(rec?.resources['Fn']?.physicalId).toBe('Emu-Fn');
    // An output naming the emulator's table takes the real name.
    expect(rec?.outputs['TableName']).toBe('Real-Table');
    // The emulator CloudFormation was asked too (detection), the real one never.
    expect(cfn.calls).toEqual(['emulator']);
  });

  it('cdk (real) / cdkd (emulator), --from-cfn-stack: SECRET from real CloudFormation, TABLE from the emulator cdkd state', async () => {
    SECRET_REAL();
    cfn.real = cfnRecord('Real');
    const provider = createLocalStateProvider(CFN_OPTIONS as never, 'S2', 'us-east-1')!;
    const rec = await provider.load('S2', 'us-east-1');
    expect(rec?.resources['Secret']?.physicalId).toContain('Real-Secret');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    // cdkd's state was read on the emulator only: real AWS holds no cdkd state here.
    expect(calls.map((c) => c.side)).toEqual(['emulator']);
    expect(cfn.calls.sort()).toEqual(['emulator', 'real']);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('AWS Emulator copy read as deployed by --from-state'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('cdk / cdk, --from-cfn-stack: both copies from CloudFormation (cdkd state asked on the emulator only)', async () => {
    SECRET_REAL();
    cfn.real = cfnRecord('Real');
    cfn.emulator = cfnRecord('EmuCfn');
    loaderAnswers({ emulator: 'miss', real: 'miss' });
    const provider = createLocalStateProvider(CFN_OPTIONS as never, 'S3', 'us-east-1')!;
    const rec = await provider.load('S3', 'us-east-1');
    expect(rec?.resources['Secret']?.physicalId).toContain('Real-Secret');
    expect(rec?.resources['Table']?.physicalId).toBe('EmuCfn-Table');
    expect(calls.map((c) => c.side)).toEqual(['emulator']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('cdkd (real) / cdk (emulator), --from-state: SECRET from the real cdkd state, TABLE from the emulator CloudFormation', async () => {
    SECRET_REAL();
    cfn.emulator = cfnRecord('EmuCfn');
    loaderAnswers({ emulator: 'miss', real: 'hit' });
    const provider = createLocalStateProvider(OPTIONS as never, 'S4', 'us-east-1')!;
    const rec = await provider.load('S4', 'us-east-1');
    expect(rec?.resources['Secret']?.physicalId).toContain('Real-Secret');
    expect(rec?.resources['Table']?.physicalId).toBe('EmuCfn-Table');
    expect(cfn.calls).toEqual(['emulator']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('both cdkd and CloudFormation copies in the emulator: refused, naming both removals with this run\'s flags', async () => {
    SECRET_REAL();
    // Recorded by `preAction` after the commands (and this map) were built.
    setPasteableVerbFlags(new Map([['cdkd destroy', new Set(['--state-bucket', '--aws-emulator'])]]));
    setPasteableRunFlags({ stateBucket: 'team-bucket', awsEmulator: EMULATOR_URL });
    cfn.real = cfnRecord('Real');
    cfn.emulator = cfnRecord('EmuCfn');
    for (const options of [OPTIONS, CFN_OPTIONS]) {
      const provider = createLocalStateProvider(options as never, 'S5', 'us-east-1')!;
      const err = await provider.load('S5', 'us-east-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AmbiguousEmulatorStateError);
      expect(String((err as Error).message)).toContain(
        `cdkd destroy '<stack>' --state-bucket team-bucket --aws-emulator=${EMULATOR_URL}`
      );
      expect(String((err as Error).message)).toContain('cdk destroy against AWS Emulator');
      provider.dispose();
    }
  });

  it('no emulator copy anywhere: ONE warning, naming each source', async () => {
    SECRET_REAL();
    loaderAnswers({ emulator: 'miss', real: 'hit' });
    const provider = createLocalStateProvider(OPTIONS as never, 'S6', 'us-east-1')!;
    await provider.load('S6', 'us-east-1');
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]![0]);
    expect(text).toContain("--from-state: no cdkd state found for stack 'S6'");
    expect(text).toContain('--from-cfn-stack: no record of the stack');
  });

  it('a stack missing from real AWS keeps the emulator names, with ONE warning carrying the reason', async () => {
    DDB_REAL();
    loaderAnswers({ emulator: 'hit', real: 'miss' });
    const provider = createLocalStateProvider(OPTIONS as never, 'S7', 'us-east-1')!;
    const rec = await provider.load('S7', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]![0]);
    expect(text).toContain("no cdkd state found for stack 'S7'");
    expect(text).not.toContain('Falling back. Falling back');
  });

  it('never runs two cdkd state reads at once (the loader publishes process-global clients)', async () => {
    DDB_REAL();
    const provider = createLocalStateProvider(OPTIONS as never, 'S8', 'us-east-1')!;
    await provider.load('S8', 'us-east-1');
    expect(calls).toHaveLength(2);
    expect(loader.maxInFlight).toBe(1);
  });

  it('serializes a cross-stack resolver build (the emulator side) with an in-flight read', async () => {
    DDB_REAL();
    const order: string[] = [];
    resolverBuild.mockImplementation(async () => {
      order.push(`resolver(inFlight=${loader.inFlight}, side=${sideNow()})`);
      return undefined;
    });
    const provider = createLocalStateProvider(OPTIONS as never, 'S9', 'us-east-1')!;
    await Promise.all([provider.load('S9', 'us-east-1'), provider.buildCrossStackResolver('us-east-1')]);
    expect(order).toEqual(['resolver(inFlight=0, side=emulator)']);
  });

  it('a workload with no exception reads every name from the emulator, and no real cdkd state', async () => {
    mixed({ FnA: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } }, ['DYNAMODB']);
    // UNNAMED_WORKLOAD: `Parameters` excepts nothing here.
    const shared = createLocalStateProvider(OPTIONS as never, 'S10', 'us-east-1', { workload: UNNAMED_WORKLOAD })!;
    const rec = await shared.load('S10', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    expect(calls.map((c) => c.side)).toEqual(['emulator']);
  });

  it("engine commands (cdk-local's dispatcher, grouped as start-service groups): B with no exception gets the emulator name, A the real one", async () => {
    mixed({ svcA: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } }, ['DYNAMODB']);
    const groups = groupWorkloadsRoutedApart([{ containerName: 'svcA' }, { containerName: 'svcB' }], (w) => w);
    expect(groups.map((g) => g.items)).toEqual([[{ containerName: 'svcA' }]]);
    const shared = createCdkLocalStateProvider(OPTIONS as never, 'S11', 'us-east-1', cdkdExtraStateProviders, {
      workload: UNNAMED_WORKLOAD,
    })!;
    const forA = createCdkLocalStateProvider(OPTIONS as never, 'S11', 'us-east-1', cdkdExtraStateProviders, {
      workload: groups[0]!.workload,
    })!;
    expect((await shared.load('S11', 'us-east-1'))?.resources['Table']?.physicalId).toBe('Emu-Table');
    expect((await forA.load('S11', 'us-east-1'))?.resources['Table']?.physicalId).toBe('Real-Table');
  });

  it('SSM-typed parameters: real AWS in the real copy\'s region when SSM is excepted, else the emulator in its region', async () => {
    regionPerSide();
    mixed({ Parameters: { AWS_ENDPOINT_URL_SSM: 'real-aws', AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } }, [
      'SSM',
      'DYNAMODB',
    ]);
    const ssmReal = createLocalStateProvider(OPTIONS as never, 'S12', 'us-east-1')!;
    await ssmReal.load('S12', 'us-east-1');
    const realValues = await ssmReal.resolveTemplateSsmParameters!(SSM_TEMPLATE);
    DDB_REAL();
    const ssmEmu = createLocalStateProvider(OPTIONS as never, 'S12', 'us-east-1')!;
    await ssmEmu.load('S12', 'us-east-1');
    await ssmEmu.resolveTemplateSsmParameters!(SSM_TEMPLATE);
    const [realCfg, emuCfg] = ssm.configs;
    // Real: no emulator endpoint or keys, in the real record's region.
    expect(realCfg?.region).toBe('eu-west-1');
    expect(realCfg?.endpoint).toBeUndefined();
    expect(JSON.stringify(realCfg?.credentials ?? null)).not.toContain('EMULATORKEY');
    // Emulator: its endpoint and keys, in the emulator record's region.
    expect(emuCfg?.region).toBe('us-east-1');
    expect(String(emuCfg?.endpoint)).toContain(EMULATOR_URL);
    expect(JSON.stringify(emuCfg?.credentials)).toContain('EMULATORKEY');
    expect(realValues.values['P']).toBe('ssm-value');
  });

  it("a nested stack's AWS::StackName follows the source its emulator copy was read from, not the flag", async () => {
    SECRET_REAL();
    const nested = 'App~Inner';
    // --from-state, emulator copy in CloudFormation: the generated name is unknown.
    loaderAnswers({ emulator: 'miss', real: 'hit' });
    cfn.emulator = cfnRecord('EmuCfn');
    const a = createLocalStateProvider(OPTIONS as never, nested, 'us-east-1')!;
    await a.load(nested, 'us-east-1');
    expect(withDeployedStackName({}, { fromCfnStack: undefined }, nested).stackName).toBeUndefined();
    // --from-cfn-stack (bare), emulator copy in cdkd's state: the name cdkd resolved (#9320).
    loaderAnswers({ emulator: 'hit', real: 'hit' });
    cfn.emulator = undefined;
    cfn.real = cfnRecord('Real');
    const b = createLocalStateProvider(CFN_OPTIONS as never, nested, 'us-east-1')!;
    await b.load(nested, 'us-east-1');
    expect(withDeployedStackName({}, { fromCfnStack: true }, nested).stackName).toBe(legacyName(nested));
    // An explicit name reads CloudFormation only: unresolved whatever was read before.
    expect(withDeployedStackName({}, { fromCfnStack: 'Other' }, nested).stackName).toBeUndefined();
  });

  it("a nested child with no emulator copy keeps the flag's naming, whether or not its parent has one", async () => {
    SECRET_REAL();
    const nested = 'App~Ecs';
    // The child's own read: no cdkd copy, no CloudFormation copy (cfn.emulator
    // stands for the child's CloudFormation read), only the real cdkd record.
    loaderAnswers({ emulator: 'miss', real: 'hit' });
    for (const parentInEmulatorCfn of [true, false]) {
      emuCfn.holds = parentInEmulatorCfn;
      const p = createLocalStateProvider(OPTIONS as never, nested, 'us-east-1')!;
      await p.load(nested, 'us-east-1');
      expect(withDeployedStackName({}, { fromCfnStack: undefined }, nested).stackName).toBe(
        legacyName(nested)
      );
    }
    // Decided from the record served, never by asking CloudFormation itself,
    // so no region (a differing --stack-region included) can point it wrong.
    const q = createLocalStateProvider({ ...OPTIONS, stackRegion: 'eu-west-2' } as never, nested, 'us-east-1')!;
    await q.load(nested, 'us-east-1');
    expect(emuCfn.asked).toEqual([]);
  });

  it('--aws-emulator alone: a nested child served from the emulator CloudFormation is unresolved, and so is a missing one', async () => {
    setActiveWorkloadAwsWiring({ mode: 'emulator', dispose: () => {} } as never);
    setAwsEndpointOverrideSource(() => OVERRIDE);
    loaderAnswers({ emulator: 'miss', real: 'miss' });
    cfn.real = cfnRecord('EmuCfn'); // without mixed mode the CloudFormation provider is the unlabelled one
    const a = createLocalStateProvider(OPTIONS as never, 'App~One', 'us-east-1')!;
    await a.load('App~One', 'us-east-1');
    expect(withDeployedStackName({}, { fromCfnStack: undefined }, 'App~One').stackName).toBeUndefined();
    cfn.real = undefined;
    const b = createLocalStateProvider(OPTIONS as never, 'App~Two', 'us-east-1')!;
    await b.load('App~Two', 'us-east-1');
    // Nothing was read, so no name is known: unresolved, never the record name (#9320).
    expect(withDeployedStackName({}, { fromCfnStack: undefined }, 'App~Two').stackName).toBeUndefined();
  });

  it('a CloudFormation child whose rows are all excepted, or none, is still a served copy: unresolved', async () => {
    // A Lambda-only nested child with LAMBDA excepted: every merged row is real.
    mixed({ Parameters: { AWS_ENDPOINT_URL_LAMBDA: 'real-aws' } }, ['LAMBDA']);
    loaderAnswers({ emulator: 'miss', real: 'hit' });
    cfn.emulator = { resources: { Fn: { physicalId: 'EmuCfn-Fn', resourceType: 'AWS::Lambda::Function', properties: {} } }, outputs: {}, region: 'us-east-1' };
    const a = createLocalStateProvider(OPTIONS as never, 'App~Fns', 'us-east-1')!;
    await a.load('App~Fns', 'us-east-1');
    expect(withDeployedStackName({}, { fromCfnStack: undefined }, 'App~Fns').stackName).toBeUndefined();
    // --aws-emulator alone: a CloudFormation read with no resources at all.
    setActiveWorkloadAwsWiring({ mode: 'emulator', dispose: () => {} } as never);
    setAwsEmulatorServiceRouting(undefined);
    setAwsEndpointOverrideSource(() => OVERRIDE);
    loaderAnswers({ emulator: 'miss', real: 'miss' });
    cfn.real = { resources: {}, outputs: {}, region: 'us-east-1' };
    const b = createLocalStateProvider(OPTIONS as never, 'App~Empty', 'us-east-1')!;
    await b.load('App~Empty', 'us-east-1');
    expect(withDeployedStackName({}, { fromCfnStack: undefined }, 'App~Empty').stackName).toBeUndefined();
  });

  it('a merged record names the logical IDs read from the real copy (realSideLogicalIds), excepted services only', async () => {
    // What a mixed-mode role lookup trusts (go-to-k/cdkd#8381): a role read
    // from state counts as real only when its logical ID is listed here.
    loader.load.mockImplementation(async (_s: string, _r: unknown, opts: Record<string, unknown>) => {
      const side = sideNow();
      calls.push({ side, opts });
      const r = record(side === 'emulator' ? 'Emu' : 'Real');
      r.state.resources = {
        ...r.state.resources,
        Role: { physicalId: `${side}-role`, resourceType: 'AWS::IAM::Role', properties: {} },
      } as typeof r.state.resources;
      return r;
    });
    mixed({ Parameters: { AWS_ENDPOINT_URL_IAM: 'real-aws', AWS_ENDPOINT_URL_LAMBDA: 'real-aws' } }, ['IAM', 'LAMBDA']);
    const excepting = createLocalStateProvider(OPTIONS as never, 'S16', 'us-east-1')!;
    const rec = await excepting.load('S16', 'us-east-1');
    expect(rec?.realSideLogicalIds).toBeDefined();
    expect([...rec!.realSideLogicalIds!].sort()).toEqual(['Fn', 'Role']);
    expect(rec?.resources['Role']?.physicalId).toBe('real-role');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    // A workload excepting nothing: every row is the emulator's, none listed.
    mixed({ FnA: { AWS_ENDPOINT_URL_IAM: 'real-aws' } }, ['IAM']);
    const none = createLocalStateProvider(OPTIONS as never, 'S17', 'us-east-1', { workload: UNNAMED_WORKLOAD })!;
    const emuOnly = await none.load('S17', 'us-east-1');
    // Defined and empty: `undefined` would read as unknown provenance.
    expect(emuOnly?.realSideLogicalIds).toEqual([]);
    expect(emuOnly?.resources['Role']?.physicalId).toBe('emulator-role');
  });

  it('--aws-emulator alone: the one emulator copy, detected the same way', async () => {
    setActiveWorkloadAwsWiring({ mode: 'emulator', dispose: () => {} } as never);
    setAwsEndpointOverrideSource(() => OVERRIDE);
    const provider = createLocalStateProvider(OPTIONS as never, 'S13', 'us-east-1')!;
    const rec = await provider.load('S13', 'us-east-1');
    expect(rec?.resources['Table']?.physicalId).toBe('Emu-Table');
    expect(calls.map((c) => [c.side, c.opts['logPrefix']])).toEqual([['emulator', EMULATOR_FROM_STATE_LABEL]]);
  });

  it('dispose reaches both sides, and the real read destroys its scoped clients', async () => {
    DDB_REAL();
    const dispose = vi.spyOn(S3LocalStateProvider.prototype, 'dispose');
    const destroy = vi.spyOn(AwsClients.prototype, 'destroy');
    const provider = createLocalStateProvider(OPTIONS as never, 'S14', 'us-east-1')!;
    await provider.load('S14', 'us-east-1');
    expect(destroy).toHaveBeenCalled();
    provider.dispose();
    expect(dispose).toHaveBeenCalledTimes(2);
  });
});

it('the quoted cause drops the label and the generic advice', () => {
  expect(new S3LocalStateProvider({ statePrefix: 'cdkd' }).label).toBe('--from-state');
  expect(
    stateMissReason(
      `${REAL_FROM_STATE_LABEL}: no cdkd state found for stack 'S' in bucket 'b'. Was it deployed via 'cdkd deploy'? Falling back.`,
      REAL_FROM_STATE_LABEL
    )
  ).toBe("no cdkd state found for stack 'S' in bucket 'b'");
});

describe('every cdkd consumer reaches the side-aware factory (go-to-k/cdkd#8374)', () => {
  // The class: a provider method answered by the wrong copy. cdk-local picks
  // the copy per method only for a factory marked side-aware, so every state
  // read in src/ must go through cdkd's shim or pass cdkd's map.
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts')) files.push(path);
    }
  };
  walk('src');
  const SHIM = 'src/cli/commands/local-state-source.ts';

  it('nothing outside the shim takes createLocalStateProvider from cdk-local (alias or namespace)', () => {
    for (const f of files.filter((f) => f !== SHIM)) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/import\s*\{[^}]*\bcreateLocalStateProvider\b[^}]*\}\s*from\s*'cdk-local(?:\/[^']*)?'/);
      expect(text, f).not.toMatch(/\.createLocalStateProvider\(/);
    }
  });

  it('each createLocalStateProvider call is the shim (cdkd map wired in)', () => {
    const callers = files.filter((f) => f !== SHIM && /\bcreateLocalStateProvider\(/.test(readFileSync(f, 'utf8')));
    expect(callers.length).toBeGreaterThanOrEqual(4); // invoke, start-api, run-task (2 calls), invoke-agentcore
    // Each call hands cdk-local a region the CloudFormation read can use, the
    // --profile's included, so the emulator copy's detection asks it too.
    const calls = callers.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/\bcreateLocalStateProvider\(([\s\S]*?)\n\s*\);?/g)].map((m) => [f, m[1]!])
    );
    expect(calls.length).toBeGreaterThanOrEqual(5);
    for (const [f, args] of calls) expect(args, f).toMatch(/^\s*[^,]+,\s*[^,]+,\s*(?:\/\/[^\n]*\n\s*)*await resolveCfnFallbackRegion\(/);
    for (const f of callers) {
      expect(readFileSync(f, 'utf8'), f).toMatch(
        /import \{[^}]*\bcreateLocalStateProvider\b[^}]*\} from '\.\.?\/(?:\.\.\/)?(?:commands\/)?local-state-source\.js'/
      );
    }
  });

  it('each extraStateProviders handed to cdk-local is cdkdExtraStateProviders', () => {
    const sites = files.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/\bextraStateProviders:\s*([A-Za-z_$][\w$]*)/g)].map((m) => [f, m[1]])
    );
    expect(sites.length).toBeGreaterThanOrEqual(4);
    for (const [f, value] of sites) expect(value, f).toBe('cdkdExtraStateProviders');
    // No inline map: a literal could hold an unmarked factory.
    const code = (f: string): string =>
      readFileSync(f, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
    for (const f of files) expect(code(f), f).not.toMatch(/\bextraStateProviders:\s*\{/);
    // The six engine commands hand it over: as the option, or as
    // runEcsServiceEmulator's 4th argument (targets, options, strategy, map).
    const engines = files.filter((f) => /src\/cli\/commands\/local-start-(?!api)[\w-]+\.ts$/.test(f));
    expect(engines.length).toBeGreaterThanOrEqual(6);
    const ecsArg = /runEcsServiceEmulator\(\s*[\w$]+,\s*[\w$]+,\s*[\w$]+\([^()]*\),\s*cdkdExtraStateProviders\s*,/;
    for (const f of engines) {
      const text = readFileSync(f, 'utf8');
      const passed = /\bextraStateProviders:\s*cdkdExtraStateProviders\b/.test(text) || ecsArg.test(text);
      expect(passed, f).toBe(true);
    }
  });

  it('the map hands cdk-local a side-aware factory each time it is read', async () => {
    DDB_REAL();
    const provider = createCdkLocalStateProvider(OPTIONS as never, 'S15', 'us-east-1', cdkdExtraStateProviders)!;
    await provider.load('S15', 'us-east-1');
    expect(calls.map((c) => c.opts['logPrefix']).sort()).toEqual([EMULATOR_FROM_STATE_LABEL, REAL_FROM_STATE_LABEL]);
  });
});
