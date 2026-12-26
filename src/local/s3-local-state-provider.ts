import {
  buildCrossStackResolver as buildCrossStackResolverImpl,
  loadStateForStack,
  type BuildCrossStackResolverOptions,
  type LoadStateForStackOptions,
} from '../cli/commands/local-state-loader.js';
import {
  malformedLocalOutputsWarning,
  malformedLocalResourceEntriesWarning,
  malformedLocalResourcesWarning,
  repairMalformedOutputsForReadOnly,
  repairMalformedResourceEntriesForReadOnly,
  repairMalformedResourcesForReadOnly,
} from '../state/malformed-resources-bag.js';
import type { LockRecoveryContext } from '../state/lock-contention-message.js';
import { isNestedRecordName, resolvedStackNameOf } from '../state/nested-stack-name.js';
import type { ResourceState } from '../types/state.js';
import {
  cfnRefValueFromPhysicalId,
  refStateLookupFromResource,
} from '../deployment/intrinsic-resolver/ref-values.js';
import { carriesSecretMask } from '../deployment/secret-redaction/mask-only.js';
import { getLogger } from '../utils/logger.js';
import type { CrossStackResolver } from './state-resolver.js';
import type { LocalStateProvider, LocalStateRecord } from './local-state-provider.js';
import type { AwsEmulatorWorkload } from 'cdk-local/internal';
import type { ResolvedSsmParameters } from 'cdk-local';
import { resolveStateTemplateSsmParameters } from './state-ssm-parameters.js';

export interface S3LocalStateProviderOptions {
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  stackRegion?: string;
  /** The unfolded `--stack-region` spelling; only the state-record match may use it. */
  rawStackRegion?: string;
  logPrefix?: string;
  warn?: (message: string) => void;
  scopedClients?: boolean;
  workload?: AwsEmulatorWorkload;
}

const deployedStackNames = new Map<string, string>();

/** The `AWS::StackName` of a nested stack this process loaded from cdkd state, if any. */
export function deployedNestedStackNameOf(stackName: string): string | undefined {
  return deployedStackNames.get(stackName);
}

/**
 * cdk-local takes `physicalId` as the `Ref` value, but cdkd's id differs for some types. Never
 * mutate the record.
 */
function withCfnRefPhysicalIds(
  resources: Record<string, ResourceState>
): Record<string, ResourceState> {
  const out: Record<string, ResourceState> = {};
  let changed = false;
  for (const [logicalId, resource] of Object.entries(resources)) {
    if (typeof resource.physicalId !== 'string') {
      out[logicalId] = resource;
      continue;
    }
    const ref = cfnRefValueFromPhysicalId(
      resource.resourceType,
      resource.physicalId,
      refStateLookupFromResource(resource)
    );
    if (ref === resource.physicalId || carriesSecretMask(ref)) {
      out[logicalId] = resource;
    } else {
      out[logicalId] = { ...resource, physicalId: ref };
      changed = true;
    }
  }
  return changed ? out : resources;
}

export class S3LocalStateProvider implements LocalStateProvider {
  public readonly label: string;
  private readonly opts: S3LocalStateProviderOptions;
  private readonly disposers: Array<() => void> = [];

  private readonly warnedMalformedProducers = new Set<string>();

  private loadedRegion: string | undefined;

  constructor(opts: S3LocalStateProviderOptions) {
    this.opts = opts;
    this.label = opts.logPrefix ?? '--from-state';
  }

  public async load(
    stackName: string,
    synthRegion: string | undefined
  ): Promise<LocalStateRecord | undefined> {
    const loadOpts: LoadStateForStackOptions = {
      statePrefix: this.opts.statePrefix,
      ...(this.opts.stackRegion !== undefined && { stackRegion: this.opts.stackRegion }),
      ...(this.opts.rawStackRegion !== undefined && {
        rawStackRegion: this.opts.rawStackRegion,
      }),
      ...(this.opts.stateBucket !== undefined && { stateBucket: this.opts.stateBucket }),
      ...(this.opts.region !== undefined && { region: this.opts.region }),
      ...(this.opts.profile !== undefined && { profile: this.opts.profile }),
      ...(this.opts.logPrefix !== undefined && { logPrefix: this.opts.logPrefix }),
      ...(this.opts.warn !== undefined && { warn: this.opts.warn }),
      ...(this.opts.scopedClients === true && { scopedClients: true }),
    };
    // Reset first: a failed load must not leave an earlier record's region behind.
    this.loadedRegion = undefined;
    const loaded = await loadStateForStack(stackName, synthRegion, loadOpts);
    if (!loaded) return undefined;
    this.loadedRegion = loaded.region;
    if (isNestedRecordName(stackName)) {
      const name = await resolvedStackNameOf(
        stackName,
        loaded.state,
        async (ancestor) => (await loadStateForStack(ancestor, synthRegion, loadOpts))?.state
      ).catch(() => undefined);
      if (name === undefined) deployedStackNames.delete(stackName);
      else deployedStackNames.set(stackName, name);
    }
    // Use the bucket the record was read from, not the raw flag, so a pasted `cdkd state show`
    // reads the same record.
    const refusalRecovery: LockRecoveryContext = {
      profile: this.opts.profile,
      stateBucket: loaded.stateBucket,
      statePrefix: this.opts.statePrefix,
    };
    // `outputs` is unvalidated: repair before the walk, or a string or list yields one output per
    // character or element.
    if (repairMalformedOutputsForReadOnly(loaded.state)) {
      getLogger().warn(malformedLocalOutputsWarning(stackName, loaded.region, refusalRecovery));
    }
    // Repair the `resources` bag before its rows: the row repair returns `[]` for an unreadable
    // bag.
    if (repairMalformedResourcesForReadOnly(loaded.state)) {
      getLogger().warn(malformedLocalResourcesWarning(stackName, loaded.region, refusalRecovery));
    }
    const droppedRows = repairMalformedResourceEntriesForReadOnly(loaded.state);
    if (droppedRows.length > 0) {
      getLogger().warn(
        malformedLocalResourceEntriesWarning(stackName, loaded.region, droppedRows, refusalRecovery)
      );
    }
    const outputs: Record<string, string> = {};
    for (const [k, v] of Object.entries(loaded.state.outputs ?? {})) {
      if (typeof v === 'string') outputs[k] = v;
      else if (typeof v === 'number' || typeof v === 'boolean') outputs[k] = String(v);
      else outputs[k] = JSON.stringify(v);
    }
    return {
      resources: withCfnRefPhysicalIds(loaded.state.resources),
      outputs,
      region: loaded.region,
    };
  }

  public async buildCrossStackResolver(
    consumerRegion: string
  ): Promise<CrossStackResolver | undefined> {
    const buildOpts: BuildCrossStackResolverOptions = {
      statePrefix: this.opts.statePrefix,
      ...(this.opts.stateBucket !== undefined && { stateBucket: this.opts.stateBucket }),
      ...(this.opts.region !== undefined && { region: this.opts.region }),
      ...(this.opts.profile !== undefined && { profile: this.opts.profile }),
      warnedMalformedProducers: this.warnedMalformedProducers,
    };
    const built = await buildCrossStackResolverImpl(consumerRegion, buildOpts);
    if (!built) return undefined;
    this.disposers.push(built.dispose);
    return built.resolver;
  }

  public resolveTemplateSsmParameters(
    template: NonNullable<Parameters<typeof resolveStateTemplateSsmParameters>[0]>
  ): Promise<ResolvedSsmParameters> {
    return resolveStateTemplateSsmParameters(template, {
      region:
        this.loadedRegion ??
        this.opts.stackRegion ??
        this.opts.region ??
        process.env['AWS_REGION'] ??
        process.env['AWS_DEFAULT_REGION'],
      profile: this.opts.profile,
      workload: this.opts.workload,
      label: this.label,
    });
  }

  public dispose(): void {
    while (this.disposers.length > 0) {
      const fn = this.disposers.pop();
      if (fn) {
        try {
          fn();
        } catch {
          // Disposal is best-effort; the underlying helper already swallows AWS client errors.
        }
      }
    }
  }
}
