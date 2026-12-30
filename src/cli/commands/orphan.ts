import { Command } from 'commander';
import {
  appOptions,
  commonOptions,
  contextOptions,
  regionOption,
  destroyOptions,
  parseContextOptions,
  stateOptions,
  parseStackRegion,
} from '../options.js';
import { getLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { confirmOrRefuse } from './confirm-prompt.js';
import { withErrorHandling } from '../../utils/error-handler.js';
import { Synthesizer, synthesisStatusMessage } from '../../synthesis/synthesizer.js';
import { refuseFailedLookups } from '../../synthesis/failed-lookups.js';
import { S3StateBackend } from '../../state/s3-state-backend.js';
import { LockManager } from '../../state/lock-manager.js';
import { buildLockContentionMessage } from '../../state/lock-contention-message.js';
import type { LockRecoveryContext } from '../../state/lock-contention-message.js';
import { setAwsClients, AwsClients, runWithStackAwsClients } from '../../utils/aws-clients.js';
import { applyRoleArnIfSet } from '../../utils/role-arn.js';
import {
  exportInferredRegionForSdk,
  foldRegionOption,
  legacyStateBucketFallbackRegion,
  regionShown,
  resolveEffectiveRegion,
} from '../region-options.js';
import { resolveApp, resolveStateBucketWithDefault } from '../config-loader.js';
import { ProviderRegistry } from '../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../provisioning/register-providers.js';
import {
  buildCdkPathIndex,
  resolveCdkPathToLogicalIds,
  stackForConstructPath,
} from '../cdk-path.js';
import {
  rewriteResourceReferences,
  type OrphanRewrite,
  type UnresolvableReference,
} from '../../analyzer/orphan-rewriter.js';
import type { StackInfo } from '../../synthesis/assembly-reader.js';
import {
  refuseMalformedOrphansForOrphan,
  refuseMalformedOutputs,
  refuseMalformedResourceAttributesForOrphan,
  refuseMalformedResourceEntriesForOrphan,
  refuseMalformedResourcePropertiesForOrphan,
  refuseMalformedState,
} from '../../state/malformed-resources-bag.js';
import {
  displayAwsMessage,
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../../utils/display-safe.js';
import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  proseQuoted,
} from '../../utils/pasteable-command.js';
import type { StackState, SupersededResourceRecord } from '../../types/state.js';
import { orphanableIds, supersededResourcesOf } from '../../deployment/superseded-resources.js';
import { disownNestedCreates } from '../../deployment/unfinished-nested-creates.js';
import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import type { RecordedSecretValues } from '../../deployment/secret-redaction.js';
import { secretNamedRecordNeedles } from '../../deployment/secret-name-needles.js';
import { withPrintingSecrets } from '../../deployment/resource-secrets-scope.js';

function displaySafeList(values: readonly string[]): string {
  return values.map((value) => displaySafe(value)).join(', ');
}

// Use `displayIdent` for identity lists: `displaySafe` trims, so a planted name can look genuine.
function displayIdentList(values: readonly string[], separator: string): string {
  return values
    .map((value) => displayIdent(value, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }))
    .join(separator);
}

function displayRegionList(refs: readonly { region?: string | undefined }[]): string {
  return refs
    .map((ref) => (ref.region === undefined ? '(legacy)' : displayIdent(ref.region)))
    .join(', ');
}

interface OrphanOptions {
  app?: string;
  output?: string;
  stateBucket?: string;
  statePrefix: string;
  stackRegion?: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  yes: boolean;
  force: boolean;
  dryRun: boolean;
  verbose: boolean;
  context?: string[];
  lookups?: boolean;
}

async function orphanCommand(pathArgs: string[], options: OrphanOptions): Promise<void> {
  // Await before any stack client scope or globals are set, so provider construction stays
  // synchronous.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  foldRegionOption(options);
  await applyRoleArnIfSet({ roleArn: options.roleArn, region: options.region });

  if (pathArgs.length === 0) {
    throw new Error(
      "'cdkd orphan' requires at least one construct path, e.g. 'cdkd orphan MyStack/MyTable'.\n" +
        "       To remove a stack's state record (the previous behavior), use:\n" +
        `         ${pasteableCommand('cdkd state orphan', [{ value: 'MyStack', hole: 'stack' }]).command}`
    );
  }

  for (const p of pathArgs) {
    if (!p.includes('/')) {
      throw new Error(
        `'cdkd orphan' now expects a construct path like 'MyStack/MyTable'.\n` +
          `       Got: '${p}'\n` +
          `       To remove a stack's state record (the previous behavior), use:\n` +
          `         ${pasteableCommand('cdkd state orphan', [{ value: p, hole: 'stack', opts: { patternMatched: true } }]).command}`
      );
    }
  }

  const effectiveRegion = await resolveEffectiveRegion(options);
  exportInferredRegionForSdk(effectiveRegion);
  const region = effectiveRegion.region;
  const stateBucket = await resolveStateBucketWithDefault(
    options.stateBucket,
    region,
    legacyStateBucketFallbackRegion(effectiveRegion)
  );

  if (options.region) {
    process.env['AWS_REGION'] = options.region;
    process.env['AWS_DEFAULT_REGION'] = options.region;
  }
  // Pass the region explicitly: the SDK chain never reads AWS_DEFAULT_REGION.
  const awsClients = new AwsClients({
    region: effectiveRegion.region,
    ...(options.profile && { profile: options.profile }),
  });
  setAwsClients(awsClients);
  let stackAwsClients: AwsClients | undefined;

  try {
    const stateConfig = { bucket: stateBucket, prefix: options.statePrefix };
    const stateBackend = new S3StateBackend(awsClients.s3, stateConfig, {
      ...(options.region && { region: options.region }),
      ...(options.profile && { profile: options.profile }),
    });
    await stateBackend.verifyBucketExists();
    const lockManager = new LockManager(awsClients.s3, stateConfig);

    const appCmd = options.app || resolveApp();
    if (!appCmd) {
      throw new Error(
        "'cdkd orphan' requires a CDK app: pass --app or set it in cdk.json. " +
          'The template is read to resolve construct paths to logical IDs.'
      );
    }

    logger.info(synthesisStatusMessage(appCmd, 'Synthesizing CDK app to read template...'));
    const synthesizer = new Synthesizer();
    const context = parseContextOptions(options.context);
    const result = await synthesizer.synthesize({
      app: appCmd,
      output: options.output || 'cdk.out',
      ...(Object.keys(context).length > 0 && { context }),
      ...(options.lookups !== undefined && { lookups: options.lookups }),
      stateBucket,
      ...(options.profile && { macroExpandS3ClientOpts: { profile: options.profile } }),
      failedLookupsCheckedByCaller: true,
    });

    const resolved = resolveConstructPaths(pathArgs, result.stacks);
    const stackInfo = resolved.stack;
    const orphanLogicalIds = resolved.logicalIds;
    refuseFailedLookups([stackInfo], result.stacks, result.failedLookups);

    const { region: targetRegion, recordRegion } = await pickStackRegion(
      stateBackend,
      stackInfo.stackName,
      stackInfo.region,
      options.stackRegion
    );

    logger.info(
      `Target: ${displayStackName(stackInfo.stackName)} (${displayIdent(targetRegion)}); ` +
        `orphaning ${orphanLogicalIds.length} resource(s): ${displaySafeList(orphanLogicalIds)}`
    );

    const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
    const recovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket,
      statePrefix: options.statePrefix,
    };
    if (!options.dryRun) {
      const acquired = await lockManager.acquireLock(
        stackInfo.stackName,
        targetRegion,
        owner,
        'orphan'
      );
      if (!acquired) {
        throw new Error(
          await buildLockContentionMessage({
            lockManager,
            stackName: stackInfo.stackName,
            region: targetRegion,
            recovery,
          })
        );
      }
    }

    try {
      const stateData = await stateBackend.getState(stackInfo.stackName, targetRegion);
      if (!stateData) {
        throw new Error(
          `No state found for stack ${displayStackName(stackInfo.stackName)} ` +
            `(${displaySafe(targetRegion, { asciiOnly: true })}). ` +
            `Nothing to orphan. (Did the stack get deployed?)`
        );
      }
      const { state, etag, migrationPending } = stateData;
      // Refusals take `recordRegion`, not `targetRegion`: their pasted commands select by the
      // listed region.
      refuseMalformedState(state, stackInfo.stackName, recordRegion, recovery);
      refuseMalformedOutputs(state, stackInfo.stackName, recordRegion, recovery);
      refuseMalformedResourceEntriesForOrphan(
        state,
        orphanLogicalIds,
        stackInfo.stackName,
        recordRegion,
        recovery
      );
      refuseMalformedResourcePropertiesForOrphan(
        state,
        orphanLogicalIds,
        stackInfo.stackName,
        recordRegion,
        recovery
      );
      refuseMalformedResourceAttributesForOrphan(
        state,
        orphanLogicalIds,
        stackInfo.stackName,
        recordRegion,
        recovery
      );
      refuseMalformedOrphansForOrphan(state, stackInfo.stackName, recordRegion, recovery);

      const orphanable = orphanableIds(state);
      const missing = orphanLogicalIds.filter((id) => !orphanable.has(id));
      if (missing.length > 0) {
        const have = displayIdentList([...orphanable], ', ');
        throw new Error(
          `Resource(s) not in state for stack ${displayStackName(stackInfo.stackName)} ` +
            `(${displaySafe(targetRegion, { asciiOnly: true })}): ` +
            `${displayIdentList(missing, ', ')}.\n` +
            `Available logical IDs: ${have}`
        );
      }

      // Providers read region from the ambient AWS scope, so use the stack's; state and lock keep
      // the bucket's clients.
      stackAwsClients =
        !targetRegion || targetRegion === awsClients.configuredRegion
          ? undefined
          : new AwsClients({
              region: targetRegion,
              ...(options.profile && { profile: options.profile }),
            });
      const scopeClients = stackAwsClients ?? awsClients;

      const rewriteResult = await withPrintingSecrets(orphanPrintingBag(state), async () => {
        const result = await runWithStackAwsClients(scopeClients, async () => {
          const providerRegistry = new ProviderRegistry();
          registerAllProviders(providerRegistry, providerClasses);
          return rewriteResourceReferences(state, orphanLogicalIds, providerRegistry, {
            force: options.force,
          });
        });

        printRewriteSummary(result.rewrites, orphanLogicalIds);

        if (result.unresolvable.length > 0 && !options.force) {
          printUnresolvable(result.unresolvable);
          throw new Error(
            `Orphan aborted: ${result.unresolvable.length} reference(s) could not be resolved.\n` +
              `Re-run with --force to fall back to cached attribute values from state, ` +
              `or fix the underlying provider/AWS issue and retry. A reference refused as secret-derived ` +
              `stays in place under --force too.`
          );
        }
        if (result.unresolvable.length > 0) {
          printUnresolvable(result.unresolvable);
          logger.warn(
            `--force: continuing despite ${result.unresolvable.length} unresolved reference(s); ` +
              `the original intrinsic was left in place where the cache also lacked the value.`
          );
        }
        printReleasedOldCopies(result.releasedOldCopies);
        printKeptOldKeys(result.state, orphanLogicalIds);
        return result;
      });

      if (options.dryRun) {
        logger.info('--dry-run: state will NOT be written. Re-run without --dry-run to apply.');
        return;
      }

      if (!options.yes && !options.force) {
        const ok = await confirmPrompt(
          `Orphan ${orphanLogicalIds.length} resource(s) from cdkd state for ` +
            `${displayStackName(stackInfo.stackName)} (${displayIdent(targetRegion)})? ` +
            `AWS resources will NOT be deleted.`
        );
        if (!ok) {
          logger.info('Orphan cancelled.');
          return;
        }
      }

      await stateBackend.keepLostKeysOfState(stackInfo.stackName, targetRegion, state);
      // Rotate create tokens BEFORE saving state, fail-closed, or the next create can get the
      // orphaned resources back.
      await stateBackend.rotateCreateTokenNonce(
        stackInfo.stackName,
        targetRegion,
        orphanLogicalIds
      );
      await disownNestedCreates(
        stateBackend,
        stackInfo.stackName,
        targetRegion,
        state,
        orphanLogicalIds
      );
      await stateBackend.saveState(stackInfo.stackName, targetRegion, rewriteResult.state, {
        expectedEtag: etag,
        ...(migrationPending && { migrateLegacy: true }),
      });

      logger.info(
        `Orphaned ${orphanLogicalIds.length} resource(s) from state: ` +
          `${displayStackName(stackInfo.stackName)} (${displayIdent(targetRegion)}). ` +
          `AWS resources are still in AWS; cdkd will no longer manage them.`
      );
    } finally {
      if (!options.dryRun) {
        await lockManager.releaseLock(stackInfo.stackName, targetRegion).catch((err) => {
          logger.warn(
            `Failed to release lock: ${displayAwsMessage(describeAwsFailure(err).detail)}`
          );
        });
      }
    }
  } finally {
    stackAwsClients?.destroy();
    awsClients.destroy();
  }
}

function resolveConstructPaths(
  paths: string[],
  stacks: StackInfo[]
): { stack: StackInfo; logicalIds: string[] } {
  let stack: StackInfo | undefined;
  const logicalIds: string[] = [];

  for (const p of paths) {
    const slash = p.indexOf('/');
    if (slash <= 0 || p.endsWith('/')) {
      throw new Error(`Invalid construct path '${p}'. Expected '<StackPath>/<Path/To/Resource>'.`);
    }
    // Check before the prefix lookup: a shorter stack path can prefix a nested Stack's display
    // path.
    if (stacks.some((s) => s.displayName === p)) {
      throw new Error(
        `Invalid construct path '${p}': it names a stack, not a resource inside one. ` +
          `Expected '<StackPath>/<Path/To/Resource>'.`
      );
    }
    const candidate = stackForConstructPath(p, stacks);
    if (!candidate) {
      const available = displayIdentList(
        stacks.map((s) => s.displayName ?? s.stackName),
        ', '
      );
      throw new Error(
        `Construct path '${p}' does not start with the path of any stack in the ` +
          `synthesized app. ` +
          (stacks.length > 0 ? `Available: ${available}` : 'The assembly has no stacks')
      );
    }
    if (stack === undefined) {
      stack = candidate;
    } else if (stack.stackName !== candidate.stackName) {
      throw new Error(
        `All construct paths must reference the same stack. ` +
          `Got ${displayStackName(stack.stackName)} and ${displayStackName(candidate.stackName)}. ` +
          `Run ${proseQuoted(cdkdRemedy('cdkd orphan'))} once per stack.`
      );
    }

    const index = buildCdkPathIndex(candidate.template);
    const matches = resolveCdkPathToLogicalIds(p, index);
    if (matches.length === 0) {
      const available = displayIdentList([...index.keys()].sort(), '\n  ');
      throw new Error(
        `Construct path '${p}' not found in template for stack ` +
          `${displayStackName(candidate.stackName)}.\n` +
          `Available paths:\n  ${available}`
      );
    }
    for (const { logicalId } of matches) {
      if (!logicalIds.includes(logicalId)) {
        logicalIds.push(logicalId);
      }
    }
  }

  if (!stack) {
    throw new Error('No construct paths supplied.');
  }
  return { stack, logicalIds };
}

interface PickedStackRegion {
  region: string;
  recordRegion: string | undefined;
}

async function pickStackRegion(
  stateBackend: S3StateBackend,
  stackName: string,
  synthRegion: string | undefined,
  flag: string | undefined
): Promise<PickedStackRegion> {
  const refs = (await stateBackend.listStacks()).filter((r) => r.stackName === stackName);
  if (refs.length === 0) {
    if (flag) return { region: flag, recordRegion: flag };
    if (synthRegion) return { region: synthRegion, recordRegion: synthRegion };
    throw new Error(
      `No state found for stack ${displayStackName(stackName)}. ` +
        `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }
  if (flag) {
    const found = refs.find((r) => r.region === flag);
    if (!found) {
      const seen = displayRegionList(refs);
      throw new Error(
        `No state found for stack ${displayStackName(stackName)} in region ${displayIdent(flag)}. ` +
          `Available regions: ${seen}.`
      );
    }
    return { region: flag, recordRegion: flag };
  }
  if (synthRegion) {
    const found = refs.find((r) => r.region === synthRegion);
    if (found) return { region: synthRegion, recordRegion: synthRegion };
    // A sole record in another region is another deployment's, never the pinned stack's.
    if (refs.length === 1 && refs[0]!.region !== undefined) {
      throw new Error(
        `No state found for stack ${displayStackName(stackName)} in region ${displayIdent(synthRegion)} ` +
          `(the app's env.region). Its name has state in ${displayRegionList(refs)}, another ` +
          `deployment; pass --stack-region to select it.`
      );
    }
  }
  if (refs.length === 1) {
    const recordRegion = refs[0]!.region;
    return { region: recordRegion ?? synthRegion ?? '', recordRegion };
  }
  const regions = refs
    .map((ref) => (ref.region === undefined ? '(legacy)' : regionShown(ref.region)))
    .join(', ');
  throw new Error(
    `Stack ${plainOrDescribed(stackName, 'stack name')} has state in multiple regions: ${regions}. ` +
      `Re-run with --stack-region '<region>' to disambiguate.`
  );
}

export function orphanPrintingBag(
  state: Pick<StackState, 'resources' | 'supersededResources'>
): RecordedSecretValues {
  const bag = secretNamedRecordNeedles(state.resources, undefined);
  for (const { logicalId, state: oldCopy } of supersededResourcesOf(state)) {
    secretNamedRecordNeedles({ [logicalId]: oldCopy }, undefined, bag);
  }
  return bag;
}

export function printReleasedOldCopies(
  released: readonly SupersededResourceRecord[],
  sharerTypeOf?: (entry: SupersededResourceRecord) => string | undefined
): void {
  for (const entry of released) {
    const { logicalId, state } = entry;
    const sharer = sharerTypeOf?.(entry);
    const id = String(displayPhysicalId(state.resourceType, state.physicalId));
    getLogger().info(
      safeMsg`  An earlier deploy replaced ${logicalId}: its old copy ${id} (${state.resourceType}) ` +
        safeMsg`stays in AWS, and cdkd will not delete it.` +
        (sharer === undefined
          ? ''
          : safeMsg` A current ${sharer} of this stack has the same physical id: deleting the old copy may remove it too.`)
    );
  }
}

/** An orphan leaves these entries: each protects a key a resource may still use. */
export function printKeptOldKeys(state: StackState, logicalIds: readonly string[]): void {
  for (const { logicalId, state: key } of supersededResourcesOf(state)) {
    if (!logicalIds.includes(logicalId)) continue;
    const id = String(displayPhysicalId(key.resourceType, key.physicalId));
    getLogger().info(
      safeMsg`  An earlier deploy replaced ${logicalId}: its old copy ${id} (${key.resourceType}) ` +
        safeMsg`stays recorded because a resource may still use it, and cdkd destroy deletes it.`
    );
  }
}

export function printRewriteSummary(rewrites: OrphanRewrite[], orphanLogicalIds: string[]): void {
  const logger = getLogger();
  logger.info('');
  logger.info(
    `Orphaning ${orphanLogicalIds.length} resource(s): ${displaySafeList(orphanLogicalIds)}`
  );
  if (rewrites.length === 0) {
    logger.info('  No sibling references — every reference was already to a non-orphan resource.');
    return;
  }
  logger.info(`Applied ${rewrites.length} rewrite(s):`);
  for (const r of rewrites) {
    const before = stringifyForAudit(r.before);
    const after = r.kind === 'dependency' ? '(dropped)' : stringifyForAudit(r.after);
    logger.info(
      `  [${r.kind}] ${displaySafe(r.logicalId)}.${displaySafe(r.path)}: ${before} → ${after}`
    );
  }
}

export function printUnresolvable(unresolvable: UnresolvableReference[]): void {
  const logger = getLogger();
  logger.error(`${unresolvable.length} reference(s) could not be resolved:`);
  for (const u of unresolvable) {
    logger.error(
      `  ${displaySafe(u.logicalId)}.${displaySafe(u.path)}: ` +
        `${displaySafe(u.orphanLogicalId)}.${displaySafe(u.attribute)} — ${displaySafe(u.reason)}`
    );
  }
}

/** `JSON.stringify` leaves DEL, C1, U+2028/9 and bidi overrides unescaped. */
function stringifyForAudit(value: unknown): string {
  return displaySafe(JSON.stringify(value) ?? String(value));
}

export async function confirmPrompt(prompt: string): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    refusal:
      'The cdkd orphan confirmation prompt cannot run in a non-interactive ' +
      'environment. Pass -y / --yes (or -f / --force) to confirm the orphan, or run ' +
      'the command from a real terminal.',
  });
}

export function createOrphanCommand(): Command {
  const cmd = new Command('orphan')
    .description(
      'Experimental. Remove one or more resources from cdkd state by construct path (does NOT ' +
        "delete AWS resources). Mirrors aws-cdk-cli's 'cdk orphan --unstable=orphan'. Synth-driven; for " +
        "the previous whole-stack-orphan behavior, use 'cdkd state orphan <stack>'."
    )
    .argument(
      '<paths...>',
      "Construct paths to orphan, e.g. 'MyStack/MyTable'. Multiple paths must reference the same stack."
    )
    .option(
      '--stack-region <region>',
      'Region of the stack record to operate on. Required when the same stack name has state in multiple regions.',
      parseStackRegion
    )
    .option(
      '--dry-run',
      'Compute and print the rewrite audit table without acquiring a lock or saving state.',
      false
    )
    .action(withErrorHandling(orphanCommand));

  [...commonOptions, ...appOptions, ...stateOptions, ...destroyOptions, ...contextOptions].forEach(
    (opt) => cmd.addOption(opt)
  );

  cmd.addOption(regionOption);

  return cmd;
}
