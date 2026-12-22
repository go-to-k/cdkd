import type { Command, Option } from 'commander';
import { canonicalizeRegion } from '../utils/aws-partition.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { regionOption } from './options.js';
import { displayIdent, safeMsg } from '../utils/display-safe.js';
import { injectAwsRegion, injectedAwsRegionValue } from '../utils/injected-aws-region.js';
import { plainOrDescribed } from '../utils/pasteable-command.js';

/** Call before the first reader of `options.region`; capture the raw spelling first if needed. */
export function foldRegionOption(options: { region?: string | undefined }): void {
  if (options.region !== undefined) {
    options.region = canonicalizeRegion(options.region);
  }
  // The SDK reads AWS_REGION directly and is case-sensitive; AWS_DEFAULT_REGION is folded for
  // cdkd's own readers only.
  for (const key of ['AWS_REGION', 'AWS_DEFAULT_REGION'] as const) {
    const value = process.env[key];
    if (value) process.env[key] = canonicalizeRegion(value);
  }
}

/**
 * `undefined` means no region was named: never substitute a literal, which would override the
 * profile region.
 */
export function namedCliRegion(optionRegion?: string): string | undefined {
  return canonicalizeRegion(optionRegion || process.env['AWS_REGION']) || undefined;
}

export function rawCliRegion(optionRegion?: string): string | undefined {
  return optionRegion || process.env['AWS_REGION'] || undefined;
}

export type RegionSource = 'flag' | 'env' | 'default-env' | 'profile' | 'default';

export interface EffectiveRegion {
  region: string;
  source: RegionSource;
}

export async function resolveEffectiveRegion(options: {
  region?: string | undefined;
  profile?: string | undefined;
}): Promise<EffectiveRegion> {
  const flag = canonicalizeRegion(options.region);
  if (flag) return { region: flag, source: 'flag' };

  const awsRegion = canonicalizeRegion(process.env['AWS_REGION']);
  // A value cdkd copied into AWS_REGION itself is still an inference.
  if (awsRegion && awsRegion === injectedAwsRegionValue()) {
    return { region: awsRegion, source: 'default-env' };
  }
  if (awsRegion) return { region: awsRegion, source: 'env' };

  const defaultRegionEnv = canonicalizeRegion(process.env['AWS_DEFAULT_REGION']);
  if (defaultRegionEnv) return { region: defaultRegionEnv, source: 'default-env' };

  const fromProfile = canonicalizeRegion(await resolveSdkDefaultRegion(options.profile));
  if (fromProfile) return { region: fromProfile, source: 'profile' };

  return { region: LEGACY_DEFAULT_REGION, source: 'default' };
}

/**
 * The JS SDK ignores AWS_DEFAULT_REGION; without this copy, region-less clients can act in the
 * profile's region instead.
 */
export function exportInferredRegionForSdk(effective: EffectiveRegion): void {
  if (effective.source !== 'default-env') return;
  injectAwsRegion(effective.region);
}

export const LEGACY_DEFAULT_REGION = 'us-east-1';

export async function resolveSdkDefaultRegion(profile?: string): Promise<string | undefined> {
  const { STSClient } = await import('@aws-sdk/client-sts');
  let client: InstanceType<typeof STSClient> | undefined;
  try {
    client = new STSClient({ ...awsClientDefaults({ profile }), ...(profile && { profile }) });
    return (await client.config.region()) || undefined;
  } catch {
    return undefined;
  } finally {
    client?.destroy?.();
  }
}

export interface RegionReconcileProbe {
  stateExists(stackName: string, region: string): Promise<boolean>;
}

/**
 * Must give a region-less legacy record to `regionlessOwner` only, or the profile region claims a
 * us-east-1 stack.
 */
export interface StackStateProbe {
  stateExistsOwnedBy(stackName: string, region: string, regionlessOwner: string): Promise<boolean>;
}

function ownedByLegacyDefault(probe: StackStateProbe): RegionReconcileProbe {
  return {
    stateExists: (stackName, region) =>
      probe.stateExistsOwnedBy(stackName, region, LEGACY_DEFAULT_REGION),
  };
}

type StackPlacement = 'resolved' | 'legacy' | 'both' | 'none';

async function placeStack(
  effective: EffectiveRegion,
  stackName: string,
  probe: RegionReconcileProbe
): Promise<StackPlacement> {
  const [inResolved, inLegacy] = await Promise.all([
    probe.stateExists(stackName, effective.region),
    probe.stateExists(stackName, LEGACY_DEFAULT_REGION),
  ]);
  if (inResolved && inLegacy) return 'both';
  if (inResolved) return 'resolved';
  return inLegacy ? 'legacy' : 'none';
}

function bothRegionsMessage(effective: EffectiveRegion, stackName: string): string {
  return (
    `Stack ${quoteStackName(stackName)} has state in both ${LEGACY_DEFAULT_REGION} and ` +
    `${displayIdent(effective.region)} (which ${inferredFrom(effective)} resolves). ` +
    `Continuing to use ${LEGACY_DEFAULT_REGION}, as a command with no region named did ` +
    `before. Set AWS_REGION=${displayIdent(effective.region)} to work on the ` +
    `${displayIdent(effective.region)} one, or AWS_REGION=${LEGACY_DEFAULT_REGION} to silence ` +
    `this message.`
  );
}

function inferredFrom(effective: EffectiveRegion): string {
  return effective.source === 'default-env' ? 'AWS_DEFAULT_REGION' : 'your AWS profile';
}

function holdMessage(effective: EffectiveRegion, stackName: string): string {
  return (
    `Stack ${quoteStackName(stackName)} has existing state in ${LEGACY_DEFAULT_REGION}, but ` +
    `${inferredFrom(effective)} resolves ${displayIdent(effective.region)}. Continuing to use ` +
    `${LEGACY_DEFAULT_REGION} so the existing stack is not duplicated. Set ` +
    `AWS_REGION=${LEGACY_DEFAULT_REGION} to silence this message, or ` +
    `AWS_REGION=${displayIdent(effective.region)} to work in ` +
    `${displayIdent(effective.region)} instead (where this stack has no state).`
  );
}

function quoteStackName(stackName: string): string {
  return displayIdent(stackName) === stackName
    ? `'${stackName}'`
    : 'a stack whose name is not a plain identifier';
}

/**
 * Inferred region only: hold an env-agnostic stack on us-east-1 if its state is there and not in
 * the inferred region, or a deploy duplicates live resources.
 */
export function stackRegionResolver(input: {
  effective: EffectiveRegion;
  probe: StackStateProbe;
  logger: { info: (message: string) => void; debug: (message: string) => void };
  siblings?: readonly string[] | undefined;
}): (stackName: string, pinned?: string) => Promise<string> {
  const { effective, logger } = input;
  const probe = ownedByLegacyDefault(input.probe);
  const placements = new Map<string, Promise<StackPlacement>>();
  const place = (stackName: string): Promise<StackPlacement> => {
    let placement = placements.get(stackName);
    if (placement === undefined) {
      placement = placeStack(effective, stackName, probe);
      placement.catch(() => placements.delete(stackName));
      placements.set(stackName, placement);
    }
    return placement;
  };
  const answers = new Map<string, Promise<string>>();
  const answer = async (stackName: string): Promise<string> => {
    const placement = await place(stackName);
    if (placement === 'legacy' || placement === 'both') {
      logger.info(
        placement === 'both'
          ? bothRegionsMessage(effective, stackName)
          : holdMessage(effective, stackName)
      );
      return LEGACY_DEFAULT_REGION;
    }
    if (placement === 'resolved') return effective.region;
    const others = (input.siblings ?? []).filter((name) => name !== stackName);
    const siblingPlacements = await Promise.all(others.map(place));
    const heldSibling = siblingPlacements.some((p) => p === 'legacy' || p === 'both');
    if (heldSibling && !siblingPlacements.includes('resolved')) {
      logger.info(
        `Stack ${quoteStackName(stackName)} has no state yet, and the other stacks of this app ` +
          `that have state all stay in ${LEGACY_DEFAULT_REGION}, while ` +
          `${inferredFrom(effective)} resolves ${displayIdent(effective.region)}. Using ` +
          `${LEGACY_DEFAULT_REGION} for it too, so the app stays in one region. Set ` +
          `AWS_REGION=${LEGACY_DEFAULT_REGION} to silence this message.`
      );
      return LEGACY_DEFAULT_REGION;
    }
    return effective.region;
  };
  return (stackName, pinned) => {
    if (pinned) return Promise.resolve(pinned);
    if (!regionNeedsReconciliation(effective)) return Promise.resolve(effective.region);
    let result = answers.get(stackName);
    if (result === undefined) {
      result = answer(stackName);
      result.catch(() => answers.delete(stackName));
      answers.set(stackName, result);
    }
    return result;
  };
}

/**
 * Legacy records need the resolved region, else deletes run in the base region, find nothing, and
 * drop state for live resources.
 */
export function stateWithRegion<T extends { region?: string | undefined }>(
  state: T,
  region: string
): T {
  return state.region ? state : { ...state, region };
}

export function legacyStateBucketFallbackRegion(effective: EffectiveRegion): string | undefined {
  return regionNeedsReconciliation(effective) ? LEGACY_DEFAULT_REGION : undefined;
}

export interface ExportIndexProbe {
  rawObjectExists(key: string): Promise<boolean>;
}

/**
 * One index file per command, never per stack, or consumers read stale entries. A failed probe
 * must not fail the command.
 */
export async function reconcileExportIndexRegion(input: {
  effective: EffectiveRegion;
  probe: ExportIndexProbe;
  statePrefix: string;
  logger: { debug: (message: string) => void; warn: (message: string) => void };
}): Promise<string> {
  const { effective, probe, statePrefix, logger } = input;
  if (!regionNeedsReconciliation(effective)) return effective.region;
  const indexKey = (region: string): string => `${statePrefix}/_index/${region}/exports.json`;
  try {
    if (!(await probe.rawObjectExists(indexKey(LEGACY_DEFAULT_REGION)))) return effective.region;
  } catch (error) {
    logger.warn(
      safeMsg`[region] could not probe the exports index (${(error as { name?: string }).name ?? 'error'}); using ${effective.region}.`
    );
    return effective.region;
  }
  logger.debug(
    safeMsg`[region] exports index exists in ${LEGACY_DEFAULT_REGION}; using it rather than ${effective.region} (inferred).`
  );
  return LEGACY_DEFAULT_REGION;
}

/** Never create the other index file: that would change which file later commands pick. */
export function withOtherIndexRemoval<
  T extends { removeStack(stackName: string, region: string): Promise<void> },
>(
  runStore: T,
  input: {
    effective: EffectiveRegion;
    runIndexRegion: string;
    statePrefix: string;
    probe: ExportIndexProbe;
    createStore: (indexRegion: string) => {
      removeStackIfPresent(stackName: string, region: string): Promise<void>;
    };
    logger: { warn: (message: string) => void };
  }
): T {
  const { effective, runIndexRegion, statePrefix, probe, createStore, logger } = input;
  const other = runIndexRegion === LEGACY_DEFAULT_REGION ? effective.region : LEGACY_DEFAULT_REGION;
  if (!regionNeedsReconciliation(effective) || other === runIndexRegion) return runStore;
  let otherStore: Promise<ReturnType<typeof createStore> | undefined> | undefined;
  const removeFromOther = async (stackName: string, region: string): Promise<void> => {
    try {
      otherStore ??= probe
        .rawObjectExists(`${statePrefix}/_index/${other}/exports.json`)
        .then((exists) => (exists ? createStore(other) : undefined));
      await (await otherStore)?.removeStackIfPresent(stackName, region);
    } catch (error) {
      otherStore = undefined;
      logger.warn(
        safeMsg`Could not remove ${stackName}'s entries from the ${other} exports index (${(error as { name?: string }).name ?? 'error'}); a later Fn::ImportValue may read a stale value from it.`
      );
    }
  };
  return new Proxy(runStore, {
    get(target, prop, receiver) {
      if (prop === 'removeStack') {
        return async (stackName: string, region: string): Promise<void> => {
          await target.removeStack(stackName, region);
          await removeFromOther(stackName, region);
        };
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

export interface MarkerReconcileProbe {
  getRawObject(key: string): Promise<string | null>;
}

/**
 * `bootstrap`, `gc` and `bootstrap --destroy` must all resolve the marker region here, or reads
 * miss what was written.
 */
export async function reconcileMarkerRegionWithLegacyDefault(input: {
  effective: EffectiveRegion;
  probe: MarkerReconcileProbe;
  markerKeyFor: (region: string) => string;
  logger: { info: (message: string) => void; debug: (message: string) => void };
}): Promise<string> {
  const { effective, probe, markerKeyFor, logger } = input;
  if (!regionNeedsReconciliation(effective)) return effective.region;

  const markerExists = async (region: string): Promise<boolean> => {
    try {
      return (await probe.getRawObject(markerKeyFor(region))) !== null;
    } catch (error) {
      // Only NoSuchBucket means no marker: swallowing a 403 or throttle could hold us-east-1 and
      // let `gc` delete there.
      if ((error as { name?: string }).name !== 'NoSuchBucket') throw error;
      logger.debug(
        `[region] no state bucket yet, so no bootstrap marker for ${region} ` + `(first bootstrap).`
      );
      return false;
    }
  };

  if (await markerExists(effective.region)) {
    logger.debug(
      `[region] asset storage exists in ${effective.region} (from your AWS profile); using it.`
    );
    return effective.region;
  }
  if (!(await markerExists(LEGACY_DEFAULT_REGION))) {
    return effective.region;
  }

  logger.info(
    `cdkd asset storage exists in ${LEGACY_DEFAULT_REGION}, but your AWS profile resolves ` +
      `${effective.region}. Continuing to use ${LEGACY_DEFAULT_REGION} so the existing storage ` +
      `is not orphaned. Pass '--region ${effective.region}' to target your profile's region, ` +
      `or '--region ${LEGACY_DEFAULT_REGION}' to silence this message.`
  );
  return LEGACY_DEFAULT_REGION;
}

/**
 * `default-env` counts as inferred: cdkd did not read AWS_DEFAULT_REGION before, so existing
 * us-east-1 state must win.
 */
export function regionNeedsReconciliation(effective: EffectiveRegion): boolean {
  if (effective.source === 'flag' || effective.source === 'env') return false;
  return effective.region !== LEGACY_DEFAULT_REGION;
}

/**
 * Capture `rawStackRegion` before folding `--stack-region`: `--from-state` needs the exact
 * spelling to match state records.
 */
export function adoptRegionFlag(cmd: Command): Command {
  // commander has no `removeOption`; splicing must also clear the option's listeners and any
  // seeded default.
  const registered = cmd.options as Option[];
  const inherited = registered.findIndex((option) => option.long === '--region');
  if (inherited !== -1) {
    registered.splice(inherited, 1);
    const emitter = cmd as unknown as {
      removeAllListeners(event: string): unknown;
    };
    emitter.removeAllListeners('option:region');
    emitter.removeAllListeners('optionEnv:region');
    if (cmd.getOptionValueSource('region') === 'default') {
      // Delete the keys: setting `undefined` leaves an own `region` property in the bag cdk-local
      // receives.
      const internals = cmd as unknown as {
        _optionValues: Record<string, unknown>;
        _optionValueSources: Record<string, unknown>;
      };
      delete internals._optionValues['region'];
      delete internals._optionValueSources['region'];
    }
  }
  cmd.addOption(regionOption);

  cmd.hook('preAction', (_thisCommand, actionCommand) => {
    const options = actionCommand.opts<{
      region?: string;
      stackRegion?: string;
      rawStackRegion?: string;
    }>();
    if (options.stackRegion !== undefined) {
      options.rawStackRegion = options.stackRegion;
      options.stackRegion = canonicalizeRegion(options.stackRegion);
    }
    foldRegionOption(options);
  });

  return cmd;
}

/**
 * The length cap matters: a region from a planted S3 key is unbounded, and `isPasteableIdent`
 * allows far longer values.
 */
export function regionShown(region: string): string {
  return displayIdent(region) === region
    ? plainOrDescribed(region, 'region')
    : 'a region that is not a plain identifier';
}
