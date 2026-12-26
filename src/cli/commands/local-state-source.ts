import {
  createLocalStateProvider as createLocalStateProviderBase,
  type ExtraStateProviders,
  type LocalStateProvider,
  type LocalStateProviderBehavior,
  type LocalStateProviderFactory,
  type LocalStateSourceOptions as LocalStateSourceOptionsBase,
  type PseudoParameters,
  resolveCfnStackName,
  withSideAwareStateProvider,
} from 'cdk-local';
import {
  createSideFromStateProvider,
  emulatorCopySource,
  settleEmulatorCopySource,
} from '../../local/mixed-mode-state.js';
import {
  deployedNestedStackNameOf,
  S3LocalStateProvider,
  type S3LocalStateProviderOptions,
} from '../../local/s3-local-state-provider.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { isNestedRecordName } from '../../state/nested-stack-name.js';
import { cdkdRemedy, commandHole } from '../../utils/pasteable-command.js';

export {
  CfnLocalStateProvider,
  type CfnLocalStateProviderOptions,
  type ExtraStateProviders,
  isCfnFlagPresent,
  LocalStateSourceError,
  type LocalStateProvider,
  type LocalStateProviderFactory,
  type LocalStateRecord,
  rejectExplicitCfnStackWithMultipleStacks,
  resolveCfnFallbackRegion,
  resolveCfnRegion,
  resolveCfnStackName,
} from 'cdk-local';

export interface LocalStateSourceOptions {
  fromState: boolean;
  stateBucket?: string;
  statePrefix: string;
  fromCfnStack?: string | boolean;
  region?: string;
  profile?: string;
  stackRegion?: string;
  rawStackRegion?: string;
}

const fromStateFactory: LocalStateProviderFactory = (options, behavior) => {
  const providerOpts = {
    ...s3ProviderOptions(options),
    ...(behavior.workload !== undefined && { workload: behavior.workload }),
  };
  if (behavior.side === undefined) return new S3LocalStateProvider(providerOpts);
  return createSideFromStateProvider(providerOpts, behavior.side);
};

/**
 * Built lazily: the destroy hint needs run flags that are recorded only after the command is
 * parsed.
 */
function sideAwareFromStateFactory(): LocalStateProviderFactory {
  return withSideAwareStateProvider(fromStateFactory, {
    destroyHint: cdkdRemedy('cdkd destroy', commandHole('stack')),
  });
}

function s3ProviderOptions(
  options: Parameters<LocalStateProviderFactory>[0]
): S3LocalStateProviderOptions {
  const opts = options as unknown as LocalStateSourceOptions;
  const clientRegion = canonicalizeRegion(opts.region) || undefined;
  const stackRegion = canonicalizeRegion(opts.stackRegion) || undefined;
  const rawStackRegion = opts.rawStackRegion || opts.stackRegion || undefined;
  return {
    statePrefix: opts.statePrefix,
    ...(opts.stateBucket !== undefined && { stateBucket: opts.stateBucket }),
    ...(clientRegion !== undefined && { region: clientRegion }),
    ...(opts.profile !== undefined && { profile: opts.profile }),
    ...(stackRegion !== undefined && { stackRegion }),
    ...(rawStackRegion !== undefined && { rawStackRegion }),
  };
}

export const cdkdExtraStateProviders: ExtraStateProviders = Object.defineProperty({}, 'fromState', {
  enumerable: true,
  get: sideAwareFromStateFactory,
}) as ExtraStateProviders;

export function createLocalStateProvider(
  options: LocalStateSourceOptions,
  cdkdStackName: string,
  synthRegion: string | undefined,
  behavior: LocalStateProviderBehavior = {}
): LocalStateProvider | undefined {
  const provider = createLocalStateProviderBase(
    options as unknown as LocalStateSourceOptionsBase,
    cdkdStackName,
    synthRegion,
    cdkdExtraStateProviders,
    behavior
  );
  if (!provider) return provider;
  const load = provider.load.bind(provider);
  provider.load = async (stackName, region) => {
    const record = await load(stackName, region);
    settleEmulatorCopySource(stackName, record, provider.getLastLoadError?.());
    return record;
  };
  return provider;
}

export function withDeployedStackName(
  pseudo: PseudoParameters | undefined,
  options: { fromCfnStack?: string | boolean | undefined },
  stackName: string
): PseudoParameters {
  // A CDK nested stack's CloudFormation name is generated, so leave it unresolved when read from
  // CloudFormation; from cdkd state it is the name cdkd resolved, never the record name.
  const fromCfnStack = options.fromCfnStack;
  const source = emulatorCopySource(stackName);
  const readFromCfn =
    typeof fromCfnStack === 'string' ||
    (source === 'cdkd' || source === 'cloudformation'
      ? source === 'cloudformation'
      : fromCfnStack === true);
  if (isNestedRecordName(stackName)) {
    const deployed = readFromCfn ? undefined : deployedNestedStackNameOf(stackName);
    return deployed === undefined ? { ...pseudo } : { ...pseudo, stackName: deployed };
  }
  return {
    ...pseudo,
    stackName: resolveCfnStackName(options.fromCfnStack ?? false, stackName),
  };
}
