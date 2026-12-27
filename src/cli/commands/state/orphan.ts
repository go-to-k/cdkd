import {
  cdkdRemedy,
  pasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { Command, InvalidArgumentError } from 'commander';
import { commonOptions, regionOption, stateOptions } from '../../options.js';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { confirmOrRefuse } from '../confirm-prompt.js';
import { withErrorHandling } from '../../../utils/error-handler.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  displayAwsMessage,
  displayIdent,
  displayStackName,
  isPasteableIdent,
  safeMsg,
  displaySafe,
} from '../../../utils/display-safe.js';
import { buildForceUnlockCommand } from '../../../state/lock-contention-message.js';
import {
  buildLockContentionMessage,
  type LockRecoveryContext,
  UNREPRODUCIBLE_LOCK_CLAUSE,
} from '../../../state/lock-contention-message.js';
import {
  accountArgs,
  refuseMalformedOrphansForOrphan,
  refuseMalformedOutputs,
  refuseMalformedResourceAttributesForOrphan,
  refuseMalformedResourceEntriesForOrphan,
  refuseMalformedResourcePropertiesForOrphan,
  refuseMalformedState,
  withheldAccountClause,
} from '../../../state/malformed-resources-bag.js';
import { removeStackRecord } from '../../../state/stack-record-removal.js';
import { AwsClients, runWithStackAwsClients } from '../../../utils/aws-clients.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../provisioning/register-providers.js';
import { withPrintingSecrets } from '../../../deployment/resource-secrets-scope.js';
import {
  orphanPrintingBag,
  printKeptOldKeys,
  printReleasedOldCopies,
  printRewriteSummary,
  printUnresolvable,
} from '../orphan.js';
import { orphanableIds } from '../../../deployment/superseded-resources.js';
import { rewriteResourceReferences } from '../../../analyzer/orphan-rewriter.js';
import { releaseRegistryMarkerQuietly } from '../registry-release.js';
import { markNestedRowsForNextDeploy } from '../nested-child-record-mark.js';
import {
  describedStackRef,
  legacyRecordRefusal,
  stateListPointer,
  refIsDescribed,
  capitalize,
  describedStackSubject,
  noStateInRegionError,
  resolveSingleRegion,
} from './refs.js';
import type { StateSetup } from './setup.js';
import { setupStateBackend, stackRegionOption, warnOnLiveForeignLock } from './setup.js';
import { writeStdout } from '../../../utils/terminal-write.js';

interface StateOrphanOptions {
  force: boolean;
  yes: boolean;
  resource?: string[];
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  stackRegion?: string;
  profile?: string;
  roleArn?: string;
  verbose: boolean;
}

async function clearRetainedQuietly(
  backend: Pick<S3StateBackend, 'saveRetainedResources'>,
  stackName: string,
  region: string,
  logger: { warn(message: string): void }
): Promise<boolean> {
  try {
    // Whole-stack `state orphan` forgets the stack's kept resources, its kept keys included.
    await backend.saveRetainedResources(stackName, region, [], { forgetKeptKeys: true });
    return true;
  } catch (error) {
    logger.warn(
      safeMsg`Could not empty the kept-resource record of ${displayStackName(stackName)} ` +
        safeMsg`(${describeAwsFailure(error).summary}): a later deploy here may still take a kept ` +
        safeMsg`resource back. Re-run ${proseQuoted(cdkdRemedy('cdkd state orphan'))} once it can write.`
    );
    return false;
  }
}

/**
 * Empty retained.json is a tombstone; leftover event history alone would license taking a kept
 * resource back by name.
 */
async function clearRetainedWithoutRecord(
  backend: S3StateBackend,
  stackName: string,
  stackRegion: string | undefined,
  logger: { warn(message: string): void; debug(message: string): void }
): Promise<{ cleared: string[]; attempted: number }> {
  if (stackName.includes('/')) return { cleared: [], attempted: 0 };
  const base = `${backend.prefix}/${stackName}/`;
  let regions: string[];
  try {
    const keys = (await backend.listRawKeys(base))
      .map((key) => key.slice(base.length).split('/'))
      .filter((parts) => parts.length >= 2 && parts[0] !== '');
    // Sweep only regions with no record here; others keep their kept list and marker.
    const recorded = new Set(
      keys
        .filter((parts) => parts.length === 2 && parts[1] === 'state.json')
        .map((parts) => parts[0]!)
    );
    regions = [
      ...new Set(
        keys
          .map((parts) => parts[0]!)
          .filter((region) => stackRegion === undefined || region === stackRegion)
          .filter((region) => !recorded.has(region))
      ),
    ];
  } catch (error) {
    logger.warn(
      safeMsg`Could not look for a kept-resource record of ${displayStackName(stackName)} ` +
        safeMsg`(${describeAwsFailure(error).summary}).`
    );
    return { cleared: [], attempted: 0 };
  }
  const cleared: string[] = [];
  for (const region of regions) {
    if (await clearRetainedQuietly(backend, stackName, region, logger)) cleared.push(region);
    await releaseRegistryMarkerQuietly(backend, stackName, region, logger);
  }
  return { cleared, attempted: regions.length };
}

/** Drops what an older cdkd, or a killed run, left in the exports index of a stack with no record. */
async function clearExportsWithoutRecord(
  exportIndex: Pick<StateSetup['exportIndexStore'], 'removeStack'>,
  stackName: string,
  stackRegion: string | undefined,
  childWithoutRecord: (producerStack: string, producerRegion: string) => boolean,
  logger: { info(message: string): void }
): Promise<boolean> {
  const { removed } = await exportIndex.removeStack(stackName, stackRegion, {
    recordIs: 'deleted',
    childWithoutRecord,
  });
  if (removed.length === 0) return false;
  logger.info(
    safeMsg`Removed ${removed.length} leftover export(s) of ${plainOrDescribed(stackName, 'stack name')} ` +
      `from the exports index: an Fn::ImportValue in another stack no longer reads their old values.`
  );
  return true;
}

async function stateOrphanCommand(stackArgs: string[], options: StateOrphanOptions): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  if (stackArgs.length === 0) {
    throw new Error(
      `Stack name is required. Usage: ${pasteableCommand('cdkd state orphan', [{ hole: 'stacks...' }]).command}`
    );
  }

  if (options.resource !== undefined && options.resource.length > 0) {
    if (stackArgs.length !== 1) {
      throw new Error(
        `--resource names resources of ONE stack, but ${stackArgs.length} stacks were given. ` +
          `Run ${proseQuoted(cdkdRemedy('cdkd state orphan'))} once per stack.`
      );
    }
    await stateOrphanResources(stackArgs[0]!, options.resource, options);
    return;
  }

  const setup = await setupStateBackend(options);
  try {
    const refs = await setup.stateBackend.listStacks();
    const childWithoutRecord = (producerStack: string, producerRegion: string): boolean =>
      !refs.some(
        (r) =>
          r.stackName === producerStack && (r.region === undefined || r.region === producerRegion)
      );

    for (const stackName of stackArgs) {
      const stackRefs = refs.filter((r) => r.stackName === stackName);
      if (stackRefs.length === 0) {
        const clearedExports = await clearExportsWithoutRecord(
          setup.exportIndexStore,
          stackName,
          options.stackRegion,
          childWithoutRecord,
          logger
        );
        const { cleared, attempted } = await clearRetainedWithoutRecord(
          setup.stateBackend,
          stackName,
          options.stackRegion,
          logger
        );
        if (attempted > 0 && cleared.length === 0) continue;
        if (cleared.length > 0) {
          logger.info(
            safeMsg`Cleared the kept-resource record of ${plainOrDescribed(stackName, 'stack name')} ` +
              safeMsg`(${cleared.map((r) => displaySafe(r, { asciiOnly: true })).join(', ')}): ` +
              `a later deploy here no longer takes a kept resource back.`
          );
          continue;
        }
        if (clearedExports) continue;
        logger.info(
          safeMsg`No state found for stack: ${plainOrDescribed(stackName, 'stack name')}, skipping` +
            (isPasteableIdent(stackName) ? '' : safeMsg`. ${stateListPointer()}`)
        );
        continue;
      }

      // Test presence, not truthiness: an empty `--stack-region` must not widen removal to every
      // region.
      const targets =
        options.stackRegion !== undefined
          ? stackRefs.filter((r) => r.region === options.stackRegion)
          : stackRefs;

      if (targets.length === 0) {
        if (
          await clearExportsWithoutRecord(
            setup.exportIndexStore,
            stackName,
            options.stackRegion,
            childWithoutRecord,
            logger
          )
        ) {
          continue;
        }
        throw noStateInRegionError(stackName, options.stackRegion ?? '', stackRefs, {
          described: true,
        });
      }

      if (!options.force) {
        for (const target of targets) {
          const locked = await setup.lockManager.isLocked(stackName, target.region);
          if (locked) {
            const where = target.region ? plainOrDescribed(target.region, 'region') : 'legacy';
            const recoveryCommand = buildForceUnlockCommand(stackName, target.region, {
              profile: options.profile,
              stateBucket: setup.bucket,
              statePrefix: options.statePrefix,
            });
            // No hand or displayIdent quoting here: risks shell injection or a wrapped fake `Run:`
            // row. Describe non-plain names.
            throw new Error(
              `${capitalize(describedStackSubject(stackName))} (${where}) is locked. ` +
                (recoveryCommand
                  ? `Run: ${recoveryCommand} first, or pass --force to remove anyway.`
                  : `${UNREPRODUCIBLE_LOCK_CLAUSE} Or pass --force to remove anyway.`)
            );
          }
        }
      }

      if (!options.yes && !options.force) {
        // Show values only if plain: a planted region can wrap into a fake `Destroy with:` row
        // above the `y` prompt.
        const targetList = targets.map((t) => describedStackRef(t)).join(', ');
        const bannerAccount = {
          profile: options.profile,
          stateBucket: setup.bucket,
          statePrefix: options.statePrefix,
        };
        const destroyCmd = pasteableCommand('cdkd destroy', [
          { value: stackName, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
          ...accountArgs(bannerAccount),
        ]);
        const bannerAccountClause = withheldAccountClause(
          bannerAccount,
          'the command below prints'
        ).trimEnd();
        writeStdout(
          `\nWARNING: This removes cdkd's state record for [${targetList}] only. ` +
            `AWS resources will NOT be deleted.` +
            (targets.some(refIsDescribed) ? ` ${stateListPointer()}` : '') +
            `\n` +
            `Delete the actual resources instead with the command below.` +
            withheldTargetClause(destroyCmd, 'stack', 'cdkd destroy') +
            (bannerAccountClause === '' ? '' : ` ${bannerAccountClause}`) +
            `\nDestroy with: ${destroyCmd.command}\n\n`
        );
        const ok = await confirmStateOrphanRemoval(
          `Remove state for ${targetList} from s3://${setup.bucket}/${setup.prefix}/?`
        );
        if (!ok) {
          logger.info(
            safeMsg`Cancelled removal of state for stack: ${plainOrDescribed(stackName, 'stack name')}`
          );
          continue;
        }
      }

      for (const target of targets) {
        if (target.region) {
          // Deliberately releases even a live lock, so a stuck lock cannot make a record
          // unremovable; warn first.
          await warnOnLiveForeignLock(setup.lockManager, stackName, target.region, logger);
          await noteOrphanedSignalReceiver(setup.stateBackend, stackName, target.region, logger);
          const { indexSettled } = await removeStackRecord(
            setup.stateBackend,
            setup.exportIndexStore,
            { stackName, region: target.region, mayPublish: true, childWithoutRecord },
            { forgetKeptKeys: true }
          );
          await indexSettled;
          await setup.lockManager.forceReleaseLock(stackName, target.region);
          // Order: delete record, write tombstone, then release the registry marker.
          await clearRetainedQuietly(setup.stateBackend, stackName, target.region, logger);
          await releaseRegistryMarkerQuietly(setup.stateBackend, stackName, target.region, logger);
        } else {
          await warnOnLiveForeignLock(setup.lockManager, stackName, undefined, logger);
          const { indexSettled } = await removeStackRecord(
            setup.stateBackend,
            setup.exportIndexStore,
            { stackName, region: undefined, mayPublish: true, childWithoutRecord }
          );
          await indexSettled;
          await setup.lockManager.forceReleaseLock(stackName, undefined);
          await clearRetainedWithoutRecord(setup.stateBackend, stackName, undefined, logger);
        }
        logger.info(
          safeMsg`✓ Removed state for stack: ${describedStackRef(target)}` +
            ((options.yes || options.force) && refIsDescribed(target)
              ? safeMsg`. ${stateListPointer()}`
              : '')
        );
      }
    }
  } finally {
    setup.dispose();
  }
}

function collectResourceOption(value: string, previous: string[] | undefined): string[] {
  if (value.trim() === '') {
    throw new InvalidArgumentError('expected a logical id, got an empty value.');
  }
  return [...(previous ?? []), value];
}

/**
 * Unlike whole-stack orphan, `--force` must not bypass a held lock here: this is a
 * read-modify-write.
 */
async function stateOrphanResources(
  stackName: string,
  requested: string[],
  options: StateOrphanOptions
): Promise<void> {
  // Load before the stack client scope is set, so provider construction stays synchronous.
  const providerClasses = await loadProviderClasses();
  const logger = getLogger();
  const logicalIds = [...new Set(requested)];

  const setup = await setupStateBackend(options);
  let clients: AwsClients | undefined;
  try {
    const refs = await setup.stateBackend.listStacks();
    const ref = resolveSingleRegion(stackName, refs, options.stackRegion);
    if (!ref.region) {
      throw legacyRecordRefusal(stackName);
    }
    const region = ref.region;
    const recovery: LockRecoveryContext = {
      profile: options.profile,
      stateBucket: setup.bucket,
      statePrefix: options.statePrefix,
    };

    const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;
    const acquired = await setup.lockManager.acquireLock(stackName, region, owner, 'state-orphan');
    if (!acquired) {
      throw new Error(
        await buildLockContentionMessage({
          lockManager: setup.lockManager,
          stackName,
          region,
          recovery,
        })
      );
    }

    try {
      const stateData = await setup.stateBackend.getState(stackName, region);
      if (!stateData) {
        throw new Error(
          `No state found for ${describedStackRef(ref)} in s3://${setup.bucket}/${setup.prefix}/. ` +
            `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
        );
      }
      const { state, etag, migrationPending } = stateData;

      refuseMalformedState(state, stackName, region, recovery);
      refuseMalformedOutputs(state, stackName, region, recovery);
      refuseMalformedResourceEntriesForOrphan(state, logicalIds, stackName, region, recovery);
      refuseMalformedResourcePropertiesForOrphan(state, logicalIds, stackName, region, recovery);
      refuseMalformedResourceAttributesForOrphan(state, logicalIds, stackName, region, recovery);
      refuseMalformedOrphansForOrphan(state, stackName, region, recovery);

      const orphanable = orphanableIds(state);
      const missing = logicalIds.filter((id) => !orphanable.has(id));
      if (missing.length > 0) {
        throw new Error(
          `Resource(s) not in state for ${describedStackRef(ref)}: ` +
            `${missing.map((id) => displayIdent(id)).join(', ')}.\n` +
            `Available logical IDs: ${[...orphanable].map((id) => displayIdent(id)).join(', ')}`
        );
      }

      // Check every target whatever its type, in any region, again under the lock: an orphaned
      // child is never removed.
      const refsUnderLock = await setup.stateBackend.listStacks();
      for (const id of logicalIds) {
        const child = `${stackName}~${id}`;
        const childRefs = refsUnderLock.filter((r) => r.stackName === child);
        const childRef = childRefs.find((r) => r.region === region) ?? childRefs[0];
        if (childRef === undefined) continue;
        const otherRegions = childRefs.length - 1;
        const childCommand = pasteableCommand('cdkd state show', [
          { value: child, hole: 'stack', opts: { plainIdent: true } },
          ...(childRef.region !== undefined
            ? [
                {
                  flag: '--stack-region',
                  value: childRef.region,
                  hole: 'region',
                  opts: { plainIdent: true },
                },
              ]
            : []),
          // Pass this run's account flags: the child record to inspect is the one in the bucket
          // this run read.
          ...accountArgs(recovery),
        ]);
        const accountClause = withheldAccountClause(recovery, 'the command below prints').trimEnd();
        throw new Error(
          `${capitalize(plainOrDescribed(id, 'logical id'))} has a nested stack's state record ` +
            `of its own. The child's resources are recorded there, and removing this row would ` +
            `leave that record behind with nothing that removes it. Inspect the child's record ` +
            `with the command below first. If a destroy left it (it kept blocked resources there, ` +
            `printed as 'not deleted'), finish that destroy instead: re-run it, or drop single ` +
            `records in the child with ${proseQuoted(cdkdRemedy('cdkd state orphan'))} and --resource, since dropping the ` +
            `child's whole record leaves every resource it still lists in AWS untracked. Otherwise ` +
            `drop the child's record with ${proseQuoted(cdkdRemedy('cdkd state orphan'))} on the same name and region (it keeps ` +
            `the child's AWS resources; a child with nested stacks of its own has records under ` +
            `'<child>~<logicalId>' too), then re-run.` +
            withheldTargetClause(childCommand, 'stack', 'cdkd state show') +
            (otherRegions > 0
              ? ` The child also has records in ${otherRegions} other region(s); ` +
                `${proseQuoted(cdkdRemedy('cdkd state list'))} shows them, and each needs the same check.`
              : '') +
            (accountClause === '' ? '' : ` ${accountClause}`) +
            `\nInspect the child with: ${childCommand.command}`
        );
      }

      // Providers take clients at construction, so scope them to the record's region, not the
      // command's.
      clients = new AwsClients({
        region,
        ...(options.profile && { profile: options.profile }),
      });
      const scopedClients = clients;
      const registry = runWithStackAwsClients(scopedClients, () => {
        const scoped = new ProviderRegistry();
        registerAllProviders(scoped, providerClasses);
        return scoped;
      });
      const rewriteResult = await withPrintingSecrets(orphanPrintingBag(state), async () => {
        const result = await runWithStackAwsClients(scopedClients, () =>
          rewriteResourceReferences(state, logicalIds, registry, { force: options.force })
        );

        printRewriteSummary(result.rewrites, logicalIds);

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
            safeMsg`--force: continuing despite ${result.unresolvable.length} unresolved reference(s); ` +
              `the original intrinsic was left in place where the cache also lacked the value.`
          );
        }
        printReleasedOldCopies(result.releasedOldCopies);
        printKeptOldKeys(result.state, logicalIds);
        return result;
      });

      const idList = logicalIds.map((id) => displayIdent(id)).join(', ');
      if (!options.yes && !options.force) {
        writeStdout(
          `\nWARNING: This removes cdkd's state record of ${logicalIds.length} resource(s) ` +
            `[${idList}] from ${describedStackRef(ref)} only. AWS resources will NOT be deleted, ` +
            `and cdkd stops managing them. The stack's other records are kept.` +
            (refIsDescribed(ref) ? ` ${stateListPointer()}` : '') +
            `\n\n`
        );
        const ok = await confirmStateOrphanRemoval(
          `Remove the record(s) of ${idList} from state for ${describedStackRef(ref)}?`,
          { resource: true }
        );
        if (!ok) {
          logger.info(
            safeMsg`Cancelled removal of resource record(s) for stack: ${plainOrDescribed(stackName, 'stack name')}`
          );
          return;
        }
      }

      // Before any write: a held parent lock must leave everything as it was.
      const { lockedBy } = await markNestedRowsForNextDeploy(stackName, region, {
        stateBackend: setup.stateBackend,
        lockManager: setup.lockManager,
        owner,
        operation: 'state-orphan',
      });
      if (lockedBy !== undefined) {
        throw new Error(
          await buildLockContentionMessage({
            lockManager: setup.lockManager,
            stackName: lockedBy,
            region,
            recovery,
          })
        );
      }

      await setup.stateBackend.keepLostKeysOfState(stackName, region, state);
      // Rotate create tokens before the save (fail-closed): removed resources still hold the old
      // ones.
      await setup.stateBackend.rotateCreateTokenNonce(stackName, region, logicalIds);
      await setup.stateBackend.saveState(stackName, region, rewriteResult.state, {
        expectedEtag: etag,
        ...(migrationPending && { migrateLegacy: true }),
      });

      logger.info(
        safeMsg`✓ Removed ${logicalIds.length} resource record(s) from state: ${idList} ` +
          safeMsg`(${describedStackRef(ref)}). AWS resources are still in AWS; cdkd will no longer manage them.`
      );
    } finally {
      await setup.lockManager.releaseLock(stackName, region).catch((err: unknown) => {
        logger.warn(
          safeMsg`Failed to release lock: ${displayAwsMessage(describeAwsFailure(err).detail)}`
        );
      });
    }
  } finally {
    clients?.destroy();
    setup.dispose();
  }
}

export function createStateOrphanCommand(): Command {
  const cmd = new Command('orphan')
    .description(
      'Orphan one or more stacks from cdkd state (removes the state record; does NOT delete AWS resources)'
    )
    .argument('<stacks...>', 'Stack name(s) to orphan from state')
    .option(
      '-f, --force',
      'Skip confirmation and remove even if the stack is locked. With --resource it does NOT ' +
        'bypass a held lock, and it ALSO enables the cached-attribute fallback: a reference ' +
        'another record holds that cannot be resolved live takes the value cached in state, ' +
        "except a value cdkd recognises as a credential (by attribute name, a custom resource's " +
        'attribute, or a known secret-valued attribute), a redaction mask or a secret ' +
        'reference, which are left unresolved',
      false
    )
    .option(
      '--resource <logicalId>',
      "Remove only this resource's record from the stack's state, rewriting the references " +
        'other records hold to it (repeatable; requires exactly one stack). The stack stays deployed',
      collectResourceOption
    )
    .addOption(stackRegionOption())
    .action(withErrorHandling(stateOrphanCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}

export async function confirmStateOrphanRemoval(
  prompt: string,
  opts?: { readonly resource?: boolean }
): Promise<boolean> {
  return confirmOrRefuse(prompt, {
    suffix: ' (y/N): ',
    // With `--resource`, `--force` also changes the rewrite, so the refusal suggests only `-y`.
    refusal: opts?.resource
      ? 'The cdkd state orphan confirmation prompt cannot run in a non-interactive ' +
        'environment. Pass -y / --yes to confirm the removal, or run the command from ' +
        'a real terminal.'
      : 'The cdkd state orphan confirmation prompt cannot run in a non-interactive ' +
        'environment. Pass -y / --yes (or -f / --force) to confirm the removal, or ' +
        'run the command from a real terminal.',
  });
}

async function noteOrphanedSignalReceiver(
  stateBackend: { getState: S3StateBackend['getState'] },
  stackName: string,
  region: string,
  logger: { info(message: string): void }
): Promise<void> {
  try {
    const receiver = (await stateBackend.getState(stackName, region))?.state.signalReceiverStackId;
    if (typeof receiver !== 'string') return;
    logger.info(
      safeMsg`The stack's CloudFormation signal receiver stack is kept; delete it with: aws cloudformation delete-stack --region ${region} --stack-name '${receiver}'`
    );
  } catch {
    // Best-effort: an unreadable record must not block the orphan.
  }
}
