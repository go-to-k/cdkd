import {
  findNestedTemplateTreeDefect,
  renderNestedTemplateTreeDefect,
} from '../../../utils/nested-template-cycle.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import type { getLogger } from '../../../utils/logger.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { LockManager } from '../../../state/lock-manager.js';
import type { LockRecoveryContext } from '../../../state/lock-contention-message.js';
import { ExportIndexStore } from '../../../state/export-index-store.js';
import type { AwsClients } from '../../../utils/aws-clients.js';
import { stackRegionResolver } from '../../region-options.js';
import type { EffectiveRegion } from '../../region-options.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { producerRecordKey } from '../../../state/malformed-resources-bag.js';
import {
  ScrubIndexInvariantError,
  renderStateKeyForLine,
  ScrubRefusalError,
  describeFailure,
} from './errors.js';
import type { ScrubOptions } from './command.js';
import { repairExportIndexForStack } from './export-index.js';
import { SCRUB_CLEAN_SCOPE_NOTE } from './save-state.js';
import {
  type NestedChildScrubTarget,
  type ScrubWorkItem,
  nestedChildWorkItem,
  repairParentOutputAttributes,
  unreachedNestedRecords,
} from './nested.js';
import { reportScrubOutcome } from './command-report.js';
import { type ConsumerRecord, readConsumerRecords } from './outputs.js';
import { scrubStack } from './stack.js';
import {
  handedOnCutParameters,
  withCutParameters,
} from '../../../deployment/secret-redaction/cut-parameter-scope.js';

interface ScrubTargetsInput {
  options: ScrubOptions;
  logger: ReturnType<typeof getLogger>;
  effectiveRegion: EffectiveRegion;
  region: string;
  stateBucket: string;
  allStacks: StackInfo[];
  targetStacks: StackInfo[];
  refusalRecovery: LockRecoveryContext;
  stateS3: AwsClients;
  stateBackend: S3StateBackend;
  lockManager: LockManager;
}

export async function runScrubTargets({
  options,
  logger,
  effectiveRegion,
  region,
  stateBucket,
  allStacks,
  targetStacks,
  refusalRecovery,
  stateS3,
  stateBackend,
  lockManager,
}: ScrubTargetsInput): Promise<void> {
  let totalStacksScrubbed = 0;
  // Keyed by name and region (`producerRecordKey`): a parent can be rewritten again after its
  // child's scrub.
  const rewrittenStacks = new Set<string>();
  let totalParentAttributesUnmatched = 0;
  let totalStacksWithUnscrubbableKeys = 0;
  let totalStacksWithUnverifiableReads = 0;
  let totalStacksWithUnverifiableLeaves = 0;
  let totalStacksWithUnrepairedReadNames = 0;
  let totalStacksWithUnverifiableNoEchoRecords = 0;
  let totalOutputKeysDropped = 0;
  let totalStacksWithReadOutputKeys = 0;
  const droppedReadersUnverifiedStacks: string[] = [];
  const malformedRecords: string[] = [];
  const malformedOutputRecords: string[] = [];
  const malformedOrphanRecords: string[] = [];
  const damagedProducerStacks: string[] = [];
  // A per-stack failure must not abort later stacks; the run still has to exit non-zero.
  const failures: Array<{ stackName: string }> = [];
  // A prebuilt assembly may name a top-level stack `A~B`: it is an app stack, not an unreached
  // nested record of `A`. A failed state listing is not memoized.
  const appStackNames = new Set(allStacks.map((s) => s.stackName));
  let stateRefs: Promise<Array<{ stackName: string; region?: string }>> | undefined;
  const listStateRefs = (): Promise<Array<{ stackName: string; region?: string }>> => {
    stateRefs ??= stateBackend.listStacks().catch((err: unknown) => {
      stateRefs = undefined;
      throw err;
    });
    return stateRefs;
  };

  // A failed load is deliberately memoized too: the run already exits 2, and each retry re-reads
  // the whole bucket.
  let consumerRecords: Promise<ConsumerRecord[]> | undefined;
  const loadConsumerRecords = (): Promise<ConsumerRecord[]> => {
    consumerRecords ??= readConsumerRecords(stateBackend, region);
    return consumerRecords;
  };

  const exportIndexStores = new Map<string, ExportIndexStore>();
  const exportIndexFor = (indexRegion: string): ExportIndexStore => {
    const existing = exportIndexStores.get(indexRegion);
    if (existing) return existing;
    const store = new ExportIndexStore(
      stateS3.s3,
      stateBucket,
      options.statePrefix,
      indexRegion,
      stateBackend,
      { profile: options.profile }
    );
    exportIndexStores.set(indexRegion, store);
    return store;
  };
  const examinedIndexNames = new Map<string, Set<string>>();
  let totalIndexEntriesConverged = 0;
  const historyPurgedStacks = new Set<string>();
  let totalIndexEntriesAbsent = 0;
  let totalIndexEntriesAbsentWithSecret = 0;
  // `shown` is already masked: the owning stack's secrets are out of scope when the failure
  // message is built.
  const indexUnwritten: Array<{ region: string; shown: string }> = [];
  const indexUnreadable: Array<{ region: string; reason: string }> = [];
  const indexRegionsWritten = new Set<string>();

  const regionForStack = stackRegionResolver({
    effective: effectiveRegion,
    probe: stateBackend,
    logger,
    siblings: allStacks.filter((s) => !s.region).map((s) => s.stackName),
  });
  const stackRegions = new Map(
    await Promise.all(
      targetStacks.map(
        async (stack) => [stack, await regionForStack(stack.stackName, stack.region)] as const
      )
    )
  );
  const work: ScrubWorkItem[] = targetStacks.map((stack) => ({
    stackName: stack.stackName,
    region: stackRegions.get(stack) ?? region,
    load: () => {
      const defect = stack.nestedTemplates
        ? findNestedTemplateTreeDefect(stack.nestedTemplates)
        : undefined;
      if (defect) {
        throw new ScrubRefusalError(
          renderNestedTemplateTreeDefect(
            defect,
            stack.stackName,
            'scrub it or any stack nested under it; no state was written'
          ),
          'SCRUB_NESTED_TEMPLATE_TREE_MALFORMED'
        );
      }
      return { stack };
    },
  }));
  for (let workIndex = 0; workIndex < work.length; workIndex++) {
    const item = work[workIndex]!;
    const stackName = item.stackName;
    const shownStack = displayStackName(stackName);
    const stackRegion = item.region;
    let scrubbed: Awaited<ReturnType<typeof scrubStack>>;
    let scrubbedStack: StackInfo;
    try {
      const { stack, nestedChild } = item.load();
      scrubbedStack = stack;
      scrubbed = await withCutParameters(
        handedOnCutParameters(nestedChild?.input?.inheritedSecrets),
        () =>
          scrubStack(stack, stackRegion, stateBackend, lockManager, {
            dryRun: options.dryRun ?? false,
            purgeHistory: options.purgeHistory ?? false,
            maskUnpositioned: options.maskUnpositioned ?? false,
            roleArn: options.roleArn,
            logger,
            appStacks: allStacks,
            ...(nestedChild && { nestedChild }),
            readConsumerRecords: loadConsumerRecords,
            refusalRecovery,
          })
      );
    } catch (err) {
      // Printing the cause chain is safe only because `scrubStack` masks every escaping error;
      // this loop cannot mask.
      failures.push({ stackName });
      logger.error(`Scrub of ${shownStack} failed: ${describeFailure(err)}`);
      if (err instanceof Error && err.stack) logger.debug('Stack trace:', err.stack);
      try {
        work.splice(
          workIndex + 1,
          0,
          ...unreachedNestedRecords(
            (await listStateRefs()).filter((ref) => !appStackNames.has(ref.stackName)),
            stackName,
            stackRegion,
            [],
            `the scrub of ${shownStack}, which deploys it, failed, so its inputs are unknown`,
            `Fix the failure reported for ${shownStack} and re-run ${cdkdRemedy('cdkd scrub')}.`
          ).map((child) =>
            nestedChildWorkItem(
              {
                stackName,
                displayName: stackName,
                artifactId: stackName,
                template: {} as CloudFormationTemplate,
                dependencyNames: [],
              },
              stackRegion,
              child
            )
          )
        );
      } catch {
        // Already non-zero; the listing failure itself is reported on the arm that needs it.
      }
      continue;
    }
    let unreached: NestedChildScrubTarget[];
    try {
      unreached = unreachedNestedRecords(
        (await listStateRefs()).filter((ref) => !appStackNames.has(ref.stackName)),
        stackName,
        stackRegion,
        scrubbed.nestedChildren,
        scrubbed.noRecord
          ? `${shownStack} has no state record, so no row records the parameters it was ` +
              `deployed with`
          : `no nested-stack row in ${shownStack}'s template or state record reaches it, so ` +
              `scrub has no template to learn its secrets from`,
        `Inspect it with ${cdkdRemedy('cdkd state show')}; if it is left over, remove it with ` +
          `${cdkdRemedy('cdkd state destroy')} (resources) or ${cdkdRemedy('cdkd state orphan')} (record only).`
      );
    } catch (err) {
      failures.push({ stackName: `${stackName}~*` });
      logger.error(
        safeMsg`Scrub of the nested stacks under ${shownStack} failed: their state records could not be listed, so any record no template row reaches was not examined: ${describeFailure(err)}`
      );
      unreached = [];
    }
    work.splice(
      workIndex + 1,
      0,
      ...[...scrubbed.nestedChildren, ...unreached].map((child) =>
        nestedChildWorkItem(scrubbedStack, stackRegion, child)
      )
    );
    // Index step runs only after `scrubStack` returns, and even with no records changed: a re-run
    // must repair a failed index write.
    let indexConverged = 0;
    let indexAbsentWithSecret = 0;
    try {
      const store = exportIndexFor(stackRegion);
      const repair = await repairExportIndexForStack(
        store,
        stackName,
        stackRegion,
        scrubbed.outputs,
        {
          dryRun: options.dryRun ?? false,
          onWriteAttempt: () => indexRegionsWritten.add(stackRegion),
          holdsCredential: scrubbed.holdsCredential,
        }
      );
      const seen = examinedIndexNames.get(stackRegion) ?? new Set<string>();
      for (const name of repair.examined) seen.add(name);
      examinedIndexNames.set(stackRegion, seen);
      // Export names may hold secrets and reach CI logs: mask each; withhold an absent entry's
      // non-alphanumeric name on every run.
      const absentNamed = (exportName: string, entryValue: unknown): string =>
        /[^A-Za-z0-9]/.test(exportName)
          ? '(name withheld: an export name, which may carry a secret)'
          : named(exportName, entryValue);
      const named = (exportName: string, alsoMask?: unknown): string =>
        renderStateKeyForLine(
          scrubbed.exportNameDisplay(exportName, alsoMask),
          'it may carry a secret'
        );
      const unwrittenNames = new Set(repair.unwritten);
      // A converge entry's name may embed its stored value, so mask that value in every line
      // naming it.
      const entryValueOf = new Map(
        repair.findings.map((finding) => [finding.exportName, finding.entryValue] as const)
      );
      for (const exportName of repair.unwritten) {
        indexUnwritten.push({
          region: stackRegion,
          shown: named(exportName, entryValueOf.get(exportName)),
        });
      }
      for (const finding of repair.findings) {
        if (finding.kind === 'converge') {
          indexConverged++;
          if (!options.dryRun && unwrittenNames.has(finding.exportName)) {
            logger.warn(
              `Exports index entry ${named(finding.exportName, finding.entryValue)} (${displayIdent(stackRegion)}) differs from ` +
                `${shownStack}'s state.outputs and could NOT be written — it keeps the ` +
                `value it holds.`
            );
          } else {
            // Count only writes that landed: the summary claims a PutObject happened. Dry run
            // counts every converge finding.
            totalIndexEntriesConverged++;
            logger.info(
              `${options.dryRun ? 'Would converge' : 'Converged'} exports index entry ` +
                `${named(finding.exportName, finding.entryValue)} (${displayIdent(stackRegion)}) to ${shownStack}'s ` +
                `state.outputs value.`
            );
          }
        } else {
          totalIndexEntriesAbsent++;
          if (scrubbed.holdsRecordedPlaintext(finding.entryValue)) {
            indexAbsentWithSecret++;
            totalIndexEntriesAbsentWithSecret++;
            logger.warn(
              safeMsg`Exports index entry ${absentNamed(finding.exportName, finding.entryValue)} (${displayIdent(stackRegion)}) ` +
                `still holds a secret this run recorded, in plaintext, and scrub cannot rewrite ` +
                safeMsg`it: ${shownStack}'s state.outputs has no key of that name to converge it to. ` +
                safeMsg`Redeploy ${shownStack} to rewrite the index, and ROTATE the secret.`
            );
            continue;
          }
          logger.warn(
            `Exports index entry ${absentNamed(finding.exportName, finding.entryValue)} (${displayIdent(stackRegion)}) is ` +
              `published by ${shownStack}, whose state.outputs ${options.dryRun ? '(as a real run would leave it) ' : ''}` +
              `has no key of that name — nothing ${options.dryRun ? 'would be' : 'was'} written for it and ` +
              `it keeps the value it holds. Redeploy ` +
              `${shownStack} to rewrite the index from its own outputs.`
          );
        }
      }
    } catch (err) {
      if (err instanceof ScrubIndexInvariantError) throw err;
      // Record each region once: `loadPersisted` does not memoize failures, so every stack in a
      // region fails again.
      if (!indexUnreadable.some((u) => u.region === stackRegion)) {
        const reason = displaySafe(describeAwsFailure(err).detail);
        indexUnreadable.push({ region: stackRegion, reason });
        logger.error(
          `Exports index for ${displayIdent(stackRegion)} could not be read (first seen while scrubbing ${shownStack}): ${reason}`
        );
      }
    }
    if (item.parentRow) {
      try {
        const repaired = await repairParentOutputAttributes(
          item.parentRow,
          stackRegion,
          stateBackend,
          lockManager,
          scrubbed,
          options.dryRun ?? false,
          logger
        );
        const parentName = item.parentRow.stackName;
        const row = `${displayStackName(parentName)} (row ${displayIdent(item.parentRow.logicalId)})`;
        if (repaired.changed > 0) {
          const parentKey = producerRecordKey(parentName, stackRegion);
          if (!rewrittenStacks.has(parentKey)) totalStacksScrubbed++;
          rewrittenStacks.add(parentKey);
          logger.info(
            safeMsg`${options.dryRun ? 'Would scrub' : 'Scrubbed'} ${repaired.changed} nested-stack output attribute(s) in ${row}, from ${shownStack}'s outputs`
          );
        }
        if (repaired.unmatched.length > 0) {
          totalParentAttributesUnmatched += repaired.unmatched.length;
          logger.warn(
            safeMsg`${repaired.unmatched.length} nested-stack output attribute(s) in ${row} (${repaired.unmatched.map((n) => displayIdent(n)).join(', ')}) hold a plaintext this run recorded but are not exactly any of ${shownStack}'s outputs, so scrub did NOT rewrite them. Deploying ${shownStack} rewrites them from its outputs.`
          );
        }
      } catch (err) {
        const label = `${item.parentRow.stackName} (nested-stack output attributes)`;
        if (!failures.some((f) => f.stackName === label)) failures.push({ stackName: label });
        logger.error(
          safeMsg`Scrub of ${displayStackName(item.parentRow.stackName)}'s nested-stack output attributes for ${shownStack} failed: ${describeFailure(err)}`
        );
      }
    }
    const recordKey = producerRecordKey(stackName, stackRegion);
    if (scrubbed.historyPurged) historyPurgedStacks.add(recordKey);
    if (scrubbed.recordsChanged > 0) {
      if (!rewrittenStacks.has(recordKey)) totalStacksScrubbed++;
      rewrittenStacks.add(recordKey);
      logger.info(
        // Integ fixtures grep this exact "resource record(s)" wording and no unit test does;
        // rename them together.
        `${options.dryRun ? 'Would scrub' : 'Scrubbed'} ${scrubbed.recordsChanged} resource record(s) ` +
          `in ${shownStack}`
      );
    } else if (
      scrubbed.secretBearingKeys === 0 &&
      scrubbed.unverifiableReads === 0 &&
      scrubbed.unverifiableLeaves === 0 &&
      scrubbed.unrepairedReadNames === 0 &&
      (scrubbed.unverifiableNoEchoRecords ?? 0) === 0 &&
      (scrubbed.keptReadOutputKeys ?? 0) === 0 &&
      (scrubbed.keptAliasOutputKeys ?? 0) === 0 &&
      !scrubbed.droppedOutputReadersUnverified &&
      indexAbsentWithSecret === 0 &&
      indexConverged === 0
    ) {
      logger.info(
        scrubbed.nestedChildren.some((child) => Boolean(child.input))
          ? `No plaintext secrets found in ${shownStack}'s own records${SCRUB_CLEAN_SCOPE_NOTE}; its nested-stack ` +
              `output attributes are checked after each nested stack`
          : `No plaintext secrets found in ${shownStack}${SCRUB_CLEAN_SCOPE_NOTE}`
      );
    }
    if (scrubbed.malformedResources || scrubbed.malformedResourceRows) {
      malformedRecords.push(stackName);
    }
    if (scrubbed.malformedOutputs) {
      malformedOutputRecords.push(stackName);
    }
    if (scrubbed.malformedOrphans || scrubbed.malformedOrphanRows) {
      malformedOrphanRecords.push(stackName);
    }
    if (scrubbed.unverifiableLeaves > 0) {
      totalStacksWithUnverifiableLeaves++;
      logger.warn(
        `${scrubbed.unverifiableLeaves} scan(s) in ${shownStack} were ` +
          `ABANDONED mid-value because a {{resolve:...}} reference could not be resolved (see the ` +
          `warnings above). The resolver stops at the first failing token, so a real secret ` +
          `after it in the same value recorded no needle — this stack is not reported clean. ` +
          `The count is per abandoned SCAN, not per secret: one record can contribute more ` +
          `than once (an output whose Export.Name and Value both abandon), and one ` +
          `abandoned scan can hide several unexamined leaves.`
      );
    }
    if (scrubbed.unverifiableProducerRecords > 0) {
      damagedProducerStacks.push(stackName);
    }
    if (scrubbed.unverifiableReads > 0) {
      totalStacksWithUnverifiableReads++;
      logger.warn(
        `${scrubbed.unverifiableReads} cross-stack read(s) in ${shownStack} could NOT be ` +
          `verified (see the warnings above for which, and why) — so this stack is not ` +
          `reported clean.`
      );
    }
    if (scrubbed.unrepairedReadNames > 0) {
      totalStacksWithUnrepairedReadNames++;
      logger.warn(
        safeMsg`${scrubbed.unrepairedReadNames} cross-stack read name(s) in ${shownStack} hold a ` +
          `plaintext scrub could NOT repair (see the warnings above) — so this stack is not ` +
          `reported clean.`
      );
    }
    if ((scrubbed.unverifiableNoEchoRecords ?? 0) > 0) {
      totalStacksWithUnverifiableNoEchoRecords++;
      logger.warn(
        safeMsg`${scrubbed.unverifiableNoEchoRecords} orphan or superseded record(s) in ${shownStack} ` +
          `name no NoEcho positions scrub can verify (see the warnings above) — so this stack is ` +
          `not reported clean.`
      );
    }
    totalOutputKeysDropped += scrubbed.droppedOutputKeys ?? 0;
    if ((scrubbed.keptReadOutputKeys ?? 0) > 0 || (scrubbed.keptAliasOutputKeys ?? 0) > 0) {
      totalStacksWithReadOutputKeys++;
    }
    if (scrubbed.droppedOutputReadersUnverified) droppedReadersUnverifiedStacks.push(stackName);
    if (scrubbed.secretBearingKeys > 0) {
      totalStacksWithUnscrubbableKeys++;
      logger.warn(
        `${scrubbed.secretBearingKeys} output KEY(s) in ${shownStack} hold plaintext and CANNOT be scrubbed — ` +
          `rename the Export.Name and redeploy (see the warning above).`
      );
    }
  }

  await reportScrubOutcome({
    options,
    logger,
    stateBackend,
    totalStacksScrubbed,
    rewrittenStacks,
    totalParentAttributesUnmatched,
    totalStacksWithUnscrubbableKeys,
    totalStacksWithUnverifiableReads,
    totalStacksWithUnverifiableLeaves,
    totalStacksWithUnrepairedReadNames,
    totalStacksWithUnverifiableNoEchoRecords,
    totalOutputKeysDropped,
    totalStacksWithReadOutputKeys,
    droppedReadersUnverifiedStacks,
    malformedRecords,
    malformedOutputRecords,
    malformedOrphanRecords,
    damagedProducerStacks,
    failures,
    exportIndexStores,
    examinedIndexNames,
    totalIndexEntriesConverged,
    historyPurgedStacks,
    totalIndexEntriesAbsent,
    totalIndexEntriesAbsentWithSecret,
    indexUnwritten,
    indexUnreadable,
    indexRegionsWritten,
    work,
  });
}
