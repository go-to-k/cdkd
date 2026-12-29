import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { describeLocalAwsFailureForWarn, redactedAwsCause } from '../../utils/local-aws-failure.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import { CdkdError, StateError } from '../../utils/error-handler.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { emulatorDefaultRegion, namedEnvAwsRegion } from '../../utils/emulator-default-region.js';
import { AwsClients, resetAwsClients, setAwsClients } from '../../utils/aws-clients.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import { ExportIndexStore } from '../../state/export-index-store.js';
import { lookupExportForRegion } from '../../state/export-index-region.js';
import { resolveStateBucketWithDefault } from '../config-loader.js';
import {
  getBootstrapMarkerKey,
  parseBootstrapMarker,
  readBootstrapMarkerBody,
} from '../../assets/asset-storage.js';
import { outputTrimsOf } from '../../deployment/reference-provenance-record.js';
import { importableOutputKeys, type StackState } from '../../types/state.js';
import {
  hasReadableOutputs,
  malformedLocalOutputsWarning,
  producerRecordKey,
} from '../../state/malformed-resources-bag.js';
import type { CrossStackResolver } from '../../local/state-resolver.js';
import {
  type JudgedValue,
  type ProducerSecretCheck,
  ProducerSecretReader,
  servedOutputValue,
  withSourceDetail,
} from '../../local/cross-stack-secrets.js';
import { quotedOrDescribed } from '../../utils/pasteable-command.js';
import { regionShown } from '../region-options.js';
import { markUnjudgedNestedCredentialOutputs } from '../../provisioning/nested-output-credentials.js';

export interface LoadStateForStackOptions {
  stackRegion?: string;
  /**
   * Unfolded `--stack-region`, for exact record matching and the raw marker-key probe; never for
   * SDK clients.
   */
  rawStackRegion?: string;
  rawEnvRegion?: string;
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  logPrefix?: string;
  warn?: (message: string) => void;
  /**
   * Set inside `runWithStackAwsClients`: the clients are then not published as the process-global
   * `AwsClients`.
   */
  scopedClients?: boolean;
}

export async function loadStateForStack(
  stackName: string,
  synthRegion: string | undefined,
  opts: LoadStateForStackOptions
): Promise<
  | {
      state: StackState;
      region: string;
      stateBucket: string;
    }
  | undefined
> {
  const logger = getLogger();
  const prefix = opts.logPrefix ?? '--from-state';
  const warn = opts.warn ?? ((message: string): void => logger.warn(message));

  const region = canonicalizeRegion(
    opts.region ??
      namedEnvAwsRegion() ??
      process.env['AWS_DEFAULT_REGION'] ??
      synthRegion ??
      emulatorDefaultRegion() ??
      'us-east-1'
  );
  // Blank or absent stays `undefined`, so the SDK chain resolves the profile's region.
  const clientRegion = canonicalizeRegion(opts.region) || undefined;

  let stateBucket: string;
  try {
    stateBucket = await resolveStateBucketWithDefault(opts.stateBucket, region);
  } catch (err) {
    // cdkd-raw-beside-safe: `prefix` is a caller literal (`opts.logPrefix`,
    // whose only callers pass '--from-state', or that default).
    warn(
      `${prefix}: could not resolve state bucket: ${describeLocalAwsFailureForWarn(err, 'state bucket resolution')}. Falling back.`
    );
    return undefined;
  }

  // cdkd-local-role-identity: this bag reads CDKD's OWN state record, in the
  // account the role deploys into, so a `--role-arn` correctly answers it.
  // Nothing it resolves becomes an identity the emulated workload holds.
  const awsClients = new AwsClients({
    ...(clientRegion !== undefined && { region: clientRegion }),
    ...(opts.profile !== undefined && { profile: opts.profile }),
  });
  if (!opts.scopedClients) setAwsClients(awsClients);

  try {
    const stateConfig = { bucket: stateBucket, prefix: opts.statePrefix };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(clientRegion !== undefined && { region: clientRegion }),
      ...(opts.profile !== undefined && { profile: opts.profile }),
    });
    try {
      await stateBackend.verifyBucketExists();
    } catch (err) {
      // cdkd-raw-beside-safe: `prefix` is a caller literal (`opts.logPrefix`,
      // whose only callers pass '--from-state', or that default).
      throw new StateError(
        `${prefix}: could not access state bucket ${displayIdent(stateBucket)}: ${describeStateBucketAccessFailure(err)}.`,
        redactedAwsCause(err, 'S3 HeadBucket (state bucket) failed')
      );
    }

    const refs = (await stateBackend.listStacks()).filter((r) => r.stackName === stackName);
    if (refs.length === 0) {
      warn(
        `${prefix}: no cdkd state found for stack '${stackName}' in bucket '${stateBucket}'. ` +
          `Was it deployed via 'cdkd deploy'? Falling back.`
      );
      return undefined;
    }

    /**
     * Exact region match before case-folded: spellings differing only in case can be distinct
     * state records.
     */
    const findByRegion = (candidate: string, source: string): (typeof refs)[number] | undefined => {
      const exact = refs.find((r) => r.region === candidate);
      const folded = refs.filter(
        (r) => canonicalizeRegion(r.region) === canonicalizeRegion(candidate)
      );
      const chosen = exact ?? folded[0];
      if (folded.length > 1 && chosen) {
        const how = exact
          ? `matches ${source} '${candidate}' exactly`
          : `no record spells ${source} '${candidate}' exactly, so this is a case-insensitive recovery`;
        warn(
          `${prefix}: stack '${stackName}' has state under ${folded.length} case-variant spellings of ${source} '${candidate}' ` +
            `(${folded.map((r) => r.region ?? '(legacy)').join(', ')}). ` +
            `Reading '${chosen.region ?? '(legacy)'}' — ${how}.`
        );
      }
      return chosen;
    };
    let synthMatch: (typeof refs)[number] | undefined;
    if (!opts.stackRegion && synthRegion) {
      synthMatch = findByRegion(synthRegion, 'the synth-derived stack region');
    }

    let targetRegion: string;
    if (opts.stackRegion) {
      // Take the key's region from the record, not the flag: `cdkd deploy --region` is not
      // case-folded.
      const requestedRegion = opts.rawStackRegion ?? opts.stackRegion;
      const found = findByRegion(requestedRegion, '--stack-region');
      if (!found) {
        const seen = refs.map((r) => r.region ?? '(legacy)').join(', ');
        warn(
          `${prefix}: stack '${stackName}' has no state in region '${requestedRegion}' (available: ${seen}). Falling back.`
        );
        return undefined;
      }
      targetRegion = found.region ?? requestedRegion;
    } else if (synthRegion && synthMatch) {
      targetRegion = synthMatch.region ?? synthRegion;
    } else if (refs.length === 1) {
      targetRegion = refs[0]!.region ?? synthRegion ?? region;
    } else {
      const seen = refs
        .map((r) => (r.region === undefined ? '(legacy)' : regionShown(r.region)))
        .join(', ');
      warn(
        // cdkd-raw-beside-safe: `prefix` is the caller's flag label (a literal), and `seen` is already built from `regionShown` per region above.
        `${prefix}: stack ${quotedOrDescribed(stackName, 'stack name')} has state in multiple regions (${seen}). ` +
          `Re-run with --stack-region '<region>'. Falling back.`
      );
      return undefined;
    }

    const stateData = await stateBackend.getState(stackName, targetRegion, { readOnly: true });
    if (!stateData) {
      warn(
        `${prefix}: state record for '${stackName}' (${targetRegion}) returned empty. Falling back.`
      );
      return undefined;
    }
    logger.debug(`${prefix}: loaded state for ${stackName} (${targetRegion})`);
    await markUnjudgedNestedCredentialOutputs(
      stateData.state,
      stackName,
      targetRegion,
      (childStackName, childRegion) =>
        stateBackend.getState(childStackName, childRegion, { readOnly: true }),
      (childStackName) =>
        warn(
          // cdkd-raw-beside-safe: `prefix` is the caller's flag label (a literal).
          `${prefix}: could not read nested child ${quotedOrDescribed(childStackName, 'stack name')} (${regionShown(targetRegion)}); an output of it holding a credential is not refused.`
        )
    );
    return { state: stateData.state, region: targetRegion, stateBucket };
  } finally {
    // Published clients need `resetAwsClients()`: it also clears the global reference, which a
    // bare `destroy()` leaves pointing at a destroyed client.
    if (opts.scopedClients) awsClients.destroy();
    else resetAwsClients();
  }
}

/**
 * Best-effort: must never fail the run. The marker is per deploy region, so synth region outranks
 * env region.
 */
export async function loadBootstrapContainerRepo(
  synthRegion: string | undefined,
  opts: LoadStateForStackOptions
): Promise<string | undefined> {
  const logger = getLogger();
  const prefix = opts.logPrefix ?? '--from-state';

  // `cdkd bootstrap` does not case-fold its region, so the marker may be keyed by the raw
  // spelling.
  const explicitRegion = opts.region ?? opts.rawStackRegion ?? opts.stackRegion;
  const synthSpelling =
    synthRegion !== undefined &&
    opts.rawEnvRegion !== undefined &&
    opts.rawEnvRegion !== synthRegion &&
    canonicalizeRegion(opts.rawEnvRegion) === canonicalizeRegion(synthRegion)
      ? opts.rawEnvRegion
      : synthRegion;
  const rawRegion =
    explicitRegion ??
    synthSpelling ??
    opts.rawEnvRegion ??
    process.env['AWS_REGION'] ??
    process.env['AWS_DEFAULT_REGION'] ??
    'us-east-1';
  const region = canonicalizeRegion(rawRegion);

  let stateBucket: string;
  try {
    stateBucket = await resolveStateBucketWithDefault(opts.stateBucket, region);
  } catch (err) {
    logger.debug(
      `${prefix}: could not resolve state bucket for the bootstrap-marker read: ${describeAwsFailure(err).detail}. Falling back to conventional asset-repo names.`
    );
    return undefined;
  }

  const clientRegion = canonicalizeRegion(opts.region) || undefined;

  // cdkd-local-role-identity: the bootstrap marker is cdkd's own bookkeeping
  // object in cdkd's own state bucket, so a `--role-arn` correctly answers this
  // read. It yields asset bucket / ECR repo NAMES, never an identity.
  const awsClients = new AwsClients({
    ...(clientRegion !== undefined && { region: clientRegion }),
    ...(opts.profile !== undefined && { profile: opts.profile }),
  });
  setAwsClients(awsClients);

  try {
    const stateConfig = { bucket: stateBucket, prefix: opts.statePrefix };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(clientRegion !== undefined && { region: clientRegion }),
      ...(opts.profile !== undefined && { profile: opts.profile }),
    });
    const { body, resolvedKey } = await readBootstrapMarkerBody(stateBackend, rawRegion, {
      logPrefix: prefix,
    });
    if (body === null) {
      const rawKey = getBootstrapMarkerKey(rawRegion);
      logger.debug(
        `${prefix}: no bootstrap marker at '${resolvedKey}'${rawKey !== resolvedKey ? ` (nor '${rawKey}')` : ''} in bucket '${stateBucket}' — assuming conventional asset-repo names.`
      );
      return undefined;
    }
    const marker = parseBootstrapMarker(body, resolvedKey);
    logger.debug(
      `${prefix}: bootstrap marker for ${region} names container repo '${marker.containerRepo}'.`
    );
    return marker.containerRepo;
  } catch (err) {
    logger.debug(
      `${prefix}: bootstrap-marker read failed: ${describeAwsFailure(err).detail}. Falling back to conventional asset-repo names.`
    );
    return undefined;
  } finally {
    resetAwsClients();
  }
}

export interface BuildCrossStackResolverOptions {
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  logPrefix?: string;
  warnedMalformedProducers?: Set<string>;
}

/** Callers must call the returned `dispose`, or the resolver's AWS clients leak. */
export async function buildCrossStackResolver(
  consumerRegion: string,
  opts: BuildCrossStackResolverOptions
): Promise<{ resolver: CrossStackResolver; dispose: () => void } | undefined> {
  const logger = getLogger();
  const prefix = opts.logPrefix ?? '--from-state';

  const warnedMalformedProducers = opts.warnedMalformedProducers ?? new Set<string>();

  let stateBucket: string;
  try {
    stateBucket = await resolveStateBucketWithDefault(
      opts.stateBucket,
      canonicalizeRegion(consumerRegion)
    );
  } catch (err) {
    // cdkd-raw-beside-safe: `prefix` is a caller literal (`opts.logPrefix`,
    // whose only callers pass '--from-state', or that default).
    logger.warn(
      `${prefix}: cross-stack resolver could not resolve state bucket: ${describeLocalAwsFailureForWarn(err, 'state bucket resolution')}. ` +
        `Fn::ImportValue / Fn::GetStackOutput env entries will warn-and-drop.`
    );
    return undefined;
  }

  const clientRegion = canonicalizeRegion(opts.region) || undefined;

  // cdkd-local-role-identity: the cross-stack resolver reads OTHER cdkd stacks'
  // state records — cdkd's own bookkeeping, in the account the role deploys
  // into — so a `--role-arn` correctly answers it. It yields resolved Output
  // VALUES, not an identity the container can act as.
  const awsClients = new AwsClients({
    ...(clientRegion !== undefined && { region: clientRegion }),
    ...(opts.profile !== undefined && { profile: opts.profile }),
  });

  const stateConfig = { bucket: stateBucket, prefix: opts.statePrefix };
  const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
    ...(clientRegion !== undefined && { region: clientRegion }),
    ...(opts.profile !== undefined && { profile: opts.profile }),
  });
  try {
    await stateBackend.verifyBucketExists();
  } catch (err) {
    awsClients.destroy();
    // cdkd-raw-beside-safe: `prefix` is a caller literal (`opts.logPrefix`,
    // whose only callers pass '--from-state', or that default).
    logger.warn(
      `${prefix}: cross-stack resolver could not access state bucket ${displayIdent(stateBucket)}: ${describeStateBucketAccessFailure(err)}. ` +
        `Fn::ImportValue / Fn::GetStackOutput env entries will warn-and-drop.`
    );
    return undefined;
  }

  // Pass the region as the state record spells it, unfolded: index rebuild matches records
  // exactly, so any other spelling PUTs an empty index.
  const exportIndex = new ExportIndexStore(
    awsClients.s3,
    stateBucket,
    opts.statePrefix,
    consumerRegion,
    stateBackend,
    { profile: opts.profile }
  );
  const refusalRecovery: LockRecoveryContext = {
    profile: opts.profile,
    stateBucket,
    statePrefix: opts.statePrefix,
  };

  const secrets = new ProducerSecretReader(
    (stackName, region) => stateBackend.getState(stackName, region, { readOnly: true }),
    (message) => logger.debug(`${prefix}: ${message}`),
    () => stateBackend.listStacks()
  );

  const judged: ProducerSecretCheck = {
    async resolveImportJudged(exportName: string): Promise<JudgedValue> {
      try {
        const entry = await lookupExportForRegion(
          exportIndex,
          stateBackend,
          exportName,
          consumerRegion,
          {
            onReadFailure: (err) =>
              logger.debug(
                safeMsg`${prefix}: the exports index region check could not read a state record: ${describeAwsFailure(err).detail}`
              ),
          }
        );
        if (entry) {
          const value = entry.value;
          const served = servedOutputValue(value);
          return {
            value: served,
            trims: await secrets.trimsIndexed(
              entry.producerStack,
              entry.producerRegion,
              exportName,
              value
            ),
            ...(await secrets.judgeIndexed(
              entry.producerStack,
              entry.producerRegion,
              exportName,
              served
            )),
          };
        }
      } catch (err) {
        logger.debug(
          `${prefix}: exports index lookup failed for '${exportName}': ${describeAwsFailure(err).detail}; falling back to per-stack state scan`
        );
      }

      let refs;
      try {
        refs = await stateBackend.listStacks();
      } catch (err) {
        logger.debug(
          `${prefix}: failed to list stacks during Fn::ImportValue fallback for '${exportName}': ${describeAwsFailure(err).detail}`
        );
        return { value: undefined };
      }
      const canonicalConsumerRegion = canonicalizeRegion(consumerRegion);
      // A record from before `exportNames` counts every output as an export, so a declared one wins.
      let undeclared: { stackName: string; region: string; state: StackState } | undefined;
      const judgedOf = async (stackName: string, region: string, state: StackState) => {
        const served = servedOutputValue(state.outputs[exportName]);
        return {
          value: served,
          trims: outputTrimsOf(state, exportName, state.outputs[exportName]),
          ...(await secrets.judge(stackName, region, state, served)),
        };
      };
      for (const ref of refs) {
        const region = ref.region ?? consumerRegion;
        if (canonicalizeRegion(region) !== canonicalConsumerRegion) continue;
        try {
          const got = await stateBackend.getState(ref.stackName, region, { readOnly: true });
          if (!got || !got.state.outputs) continue;
          // The outputs bag also holds non-exported Output names, so `in` would match stacks that
          // export nothing.
          if (importableOutputKeys(got.state).includes(exportName)) {
            if (got.state.exportNames === undefined) {
              undeclared ??= { stackName: ref.stackName, region, state: got.state };
              continue;
            }
            return await judgedOf(ref.stackName, region, got.state);
          }
        } catch (err) {
          logger.debug(
            `${prefix}: state read failed for ${ref.stackName} (${region}) during Fn::ImportValue fallback: ${describeAwsFailure(err).detail}`
          );
          continue;
        }
      }
      if (undeclared)
        return await judgedOf(undeclared.stackName, undeclared.region, undeclared.state);
      return { value: undefined };
    },
    async resolveGetStackOutputJudged(
      producerStack: string,
      producerRegion: string,
      outputName: string
    ): Promise<JudgedValue> {
      const readOutput = async (
        got: { state: StackState } | null | undefined,
        recordRegion: string
      ): Promise<JudgedValue> => {
        if (!got) return { value: undefined };
        if (!hasReadableOutputs(got.state)) {
          const recordKey = producerRecordKey(producerStack, recordRegion);
          if (!warnedMalformedProducers.has(recordKey)) {
            warnedMalformedProducers.add(recordKey);
            logger.warn(
              `${prefix}: ${malformedLocalOutputsWarning(producerStack, recordRegion, refusalRecovery)}`
            );
          }
          return { value: undefined };
        }
        const outputs = got.state.outputs;
        if (!outputs) return { value: undefined };
        // `Object.hasOwn`, not `in`: `outputName` is template-controlled and may be `toString`.
        if (!Object.hasOwn(outputs, outputName)) return { value: undefined };
        const served = servedOutputValue(outputs[outputName]);
        return {
          value: served,
          trims: outputTrimsOf(got.state, outputName, outputs[outputName]),
          ...(await secrets.judge(producerStack, recordRegion, got.state, served)),
        };
      };
      try {
        const got = await stateBackend.getState(producerStack, producerRegion, { readOnly: true });
        if (got) return await readOutput(got, producerRegion);
        const canonicalProducerRegion = canonicalizeRegion(producerRegion);
        const refs = await stateBackend.listStacks();
        for (const ref of refs) {
          if (ref.stackName !== producerStack) continue;
          const region = ref.region ?? producerRegion;
          if (region === producerRegion) continue;
          if (canonicalizeRegion(region) !== canonicalProducerRegion) continue;
          const recovered = await readOutput(
            await stateBackend.getState(producerStack, region, { readOnly: true }),
            region
          );
          if (recovered.value !== undefined) {
            logger.debug(
              `${prefix}: Fn::GetStackOutput '${producerStack}.${outputName}' resolved from the case-variant state record '${region}' (no record spells '${producerRegion}' exactly).`
            );
            return recovered;
          }
        }
        return { value: undefined };
      } catch (err) {
        logger.debug(
          `${prefix}: state read failed for Fn::GetStackOutput '${producerStack}.${outputName}' (${producerRegion}): ${describeAwsFailure(err).detail}`
        );
        return { value: undefined };
      }
    },
  };
  const resolver: CrossStackResolver & ProducerSecretCheck = {
    resolveImportJudged: async (exportName) =>
      withSourceDetail(await judged.resolveImportJudged(exportName)),
    resolveGetStackOutputJudged: async (stack, region, output) =>
      withSourceDetail(await judged.resolveGetStackOutputJudged(stack, region, output)),
    resolveImport: async (exportName) => (await judged.resolveImportJudged(exportName)).value,
    resolveGetStackOutput: async (stack, region, output) =>
      (await judged.resolveGetStackOutputJudged(stack, region, output)).value,
  };

  return {
    resolver,
    dispose: (): void => {
      awsClients.destroy();
    },
  };
}

/**
 * Never print the SDK cause raw: a credential failure can carry a `credential_process` command
 * line.
 */
export function describeStateBucketAccessFailure(err: unknown): string {
  const operation = 'S3 HeadBucket (state bucket)';
  if (!(err instanceof CdkdError) || err.cause === undefined) {
    return describeLocalAwsFailureForWarn(err, operation);
  }
  const cause = err.cause;
  if (cause.name === 'NotFound' || cause.name === 'NoSuchBucket') {
    return describeLocalAwsFailureForWarn(err, operation);
  }
  // Match the inner `Unknown` link, not the wrapper's shape: the non-Error wrapper looks alike but
  // carries thrown text.
  const inner = (cause as { cause?: unknown }).cause;
  const rewritten =
    !(cause instanceof CdkdError) &&
    inner instanceof Error &&
    (inner.name === 'Unknown' || inner.message === 'UnknownError');
  if (rewritten) {
    return describeLocalAwsFailureForWarn(new CdkdError(cause.message, 'STATE_ERROR'), operation);
  }
  return describeLocalAwsFailureForWarn(cause, operation);
}
