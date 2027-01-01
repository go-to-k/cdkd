import { neverReadPathsOf } from '../../../provisioning/never-read-paths.js';
import type { RecordedProvenanceFields } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { isDeepStrictEqual } from 'node:util';
import { withoutRedactedSiblingMembers } from '../../../provisioning/sibling-owned-members/redacted-siblings.js';
import { withoutReplacedDefaultEgress } from '../../../provisioning/sg-egress-holders.js';
import { acceptRawReadValue } from '../../../provisioning/providers/ec2/instance-drift-ebs.js';
import {
  listAcceptedDeclaredRemovals,
  listAcceptedRemovals,
} from '../../../provisioning/cc-unset-at-capture.js';
import {
  recordWithoutRedactedSiblingMembers,
  stateWithoutRedactedSiblingMembers,
  resourcesWithoutRedactedSiblingMembers,
} from '../../../deployment/sibling-redacted-baselines.js';
import { withClusterDecidedValues } from '../../../provisioning/db-cluster-member-baseline.js';
import { buildReadCurrentStateContext } from '../../../deployment/read-current-state-context.js';
import {
  filledPropertiesNote,
  keptPropertiesNote,
} from '../../../deployment/secret-redaction/moved-secret.js';
import { withOffTemplateEchoesMasked } from '../../../deployment/secret-redaction.js';
import { provenPublicValue } from '../../../deployment/secret-redaction/mask-only.js';
import {
  withDefinitionsMasked,
  withDocumentsParsed,
  provenDefinitionOf,
} from '../../../deployment/secret-redaction/off-template-echo.js';
import { getLogger } from '../../../utils/logger.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  type LockRecoveryContext,
  buildLockContentionMessage,
} from '../../../state/lock-contention-message.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { ProviderRegistry } from '../../../provisioning/provider-registry.js';
import type { PropertyDrift } from '../../../analyzer/drift-calculator.js';
import { hasOwnKey, ownValue, defineOwnKey } from '../../../utils/own-keys.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { withPhysicalNameCopies, redactForState } from '../../../deployment/secret-redaction.js';
import {
  type ResourceState,
  type StackState,
  stackInstanceIdCarriedFrom,
} from '../../../types/state.js';
import { type StackDriftReport, matchOutcome, type DriftedOutcome } from './outcome.js';
import {
  acceptRefusalReason,
  maskMarkedNoEchoBaseline,
  recordedLiteralsAt,
  restoreRecordedLiterals,
} from './redaction.js';
import { otherPhysicalIds, recordMirrorSources } from './baseline-keys.js';
import { deepEqualUnordered } from './revert-payload.js';
import { humanTextSink, printAcceptPlan, confirmPrompt, revertCommandLine } from './plan.js';
import { settleUnsettled } from './report-json.js';
import { withoutAcceptedNotes } from './accept-notes.js';
import { readersThatKeep, withAcceptedAttributes } from './accept-attributes.js';
import { ReplacementRulesRegistry } from '../../../analyzer/replacement-rules.js';
import { withheldAcceptRefusal } from './withheld-members.js';
import { stampAcceptedLateReadPaths } from '../../../provisioning/late-read-paths.js';
import { declaredKeysHeldByTemplate } from '../../../provisioning/uncaptured-keys.js';
import { settleUnreadKeysAtCapture } from '../../../provisioning/unread-keys.js';
import { displayDriftPath } from './report.js';

function segmentsOf(path: string | readonly string[]): readonly string[] {
  return typeof path === 'string' ? path.split('.') : path;
}

export function changeAddress(change: PropertyDrift): string | readonly string[] {
  return change.keys ?? change.path;
}

/**
 * Own keys only: state can hold an own `__proto__` key, and a bare read of a missing one returns
 * Object.prototype.
 */
export function getAtPath(source: unknown, path: string | readonly string[]): unknown {
  if (path.length === 0) return source;
  let cursor: unknown = source;
  for (const segment of segmentsOf(path)) {
    if (cursor === null || typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
    if (!hasOwnKey(cursor, segment)) return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

/**
 * defineProperty and null-prototype nodes: assigning a `__proto__` key sets the prototype and
 * drops the value.
 */
export function setAtPath(
  target: Record<string, unknown>,
  path: string | readonly string[],
  value: unknown
): void {
  if (path.length === 0) {
    return;
  }
  const segments = segmentsOf(path);
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i]!;
    const next = ownValue(cursor, key);
    if (next === undefined || next === null || typeof next !== 'object' || Array.isArray(next)) {
      const fresh: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      defineOwnKey(cursor, key, fresh);
      cursor = fresh;
    } else {
      cursor = next as Record<string, unknown>;
    }
  }
  defineOwnKey(cursor, segments[segments.length - 1]!, value);
}

export async function stillReportedAfterAccept(
  provider: {
    canonicalizeDriftProperties?(
      resourceType: string,
      properties: Record<string, unknown>
    ): Record<string, unknown>;
    canonicalizeDriftPair?(
      resourceType: string,
      baseline: Record<string, unknown>,
      aws: Record<string, unknown>,
      properties?: Record<string, unknown>,
      provenance?: RecordedProvenanceFields
    ): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }>;
  },
  resourceType: string,
  newBaseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  properties: Record<string, unknown>,
  acceptedPaths: readonly string[],
  provenance?: RecordedProvenanceFields
): Promise<string[]> {
  if (!provider.canonicalizeDriftPair || acceptedPaths.length === 0) return [];
  const side = (bag: Record<string, unknown>): Record<string, unknown> =>
    provider.canonicalizeDriftProperties
      ? provider.canonicalizeDriftProperties(resourceType, bag)
      : bag;
  try {
    const baseline = side(newBaseline);
    const pair = await provider.canonicalizeDriftPair(
      resourceType,
      baseline,
      side(aws),
      properties,
      provenance
    );
    if (pair.baseline === baseline) return [];
    return acceptedPaths.filter((path) => {
      const rewritten = getAtPath(pair.baseline, path);
      return (
        !deepEqualUnordered(rewritten, getAtPath(baseline, path)) &&
        !deepEqualUnordered(rewritten, getAtPath(pair.aws, path))
      );
    });
  } catch {
    return [];
  }
}

/** As the state file would hold them. */
const sameRecord = (a: unknown, b: unknown): boolean => {
  const [left, right] = [a, b].map((v) => JSON.parse(JSON.stringify(v)) as unknown);
  return isDeepStrictEqual(left, right);
};

export async function runAccept(
  reports: StackDriftReport[],
  regionScope: (region: string) => { clients: AwsClients; registry: ProviderRegistry },
  stateBackend: S3StateBackend,
  stateConfig: { bucket: string; prefix: string },
  awsClients: AwsClients,
  options: { yes?: boolean; dryRun?: boolean; json?: boolean; profile?: string | undefined }
): Promise<false | void> {
  const logger = getLogger();
  const out = humanTextSink(options.json);
  const lockRecovery: LockRecoveryContext = {
    profile: options.profile,
    stateBucket: stateConfig.bucket,
    statePrefix: stateConfig.prefix,
  };

  printAcceptPlan(reports, out);

  if (options.dryRun) {
    logger.info('--dry-run: state will NOT be written. Re-run without --dry-run to apply.');
    return;
  }

  if (!options.yes) {
    const ok = await confirmPrompt(
      `Update cdkd state with the AWS-current values shown above?`,
      out
    );
    if (!ok) {
      logger.info('Aborted.');
      return false;
    }
  }

  const lockManager = new LockManager(awsClients.s3, stateConfig);
  const owner = `${process.env['USER'] || 'unknown'}@${process.env['HOSTNAME'] || 'host'}:${process.pid}`;

  for (const report of reports) {
    const driftedOutcomes = report.outcomes.flatMap((o) =>
      matchOutcome<DriftedOutcome[]>(o, {
        drifted: (d) => [d],
        clean: () => [],
        notCompared: () => [],
        unsupported: () => [],
        skipped: () => [],
        deleted: () => [],
      })
    );
    if (driftedOutcomes.length === 0) {
      continue;
    }

    // acquireLock returns false, without throwing, for a live foreign lock.
    const acquired = await lockManager.acquireLock(
      report.stackName,
      report.region,
      owner,
      'drift-accept'
    );
    if (!acquired) {
      throw new Error(
        await buildLockContentionMessage({
          lockManager,
          stackName: report.stackName,
          region: report.region,
          recovery: lockRecovery,
        })
      );
    }
    try {
      // Write observedProperties, never properties: the next deploy diffs against properties and
      // could delete what was accepted.
      const resources: Record<string, ResourceState> = { ...report.state.resources };
      let acceptedResourceCount = 0;
      let onlySiblingMembers = false;
      for (const outcome of driftedOutcomes) {
        const existing = resources[outcome.logicalId];
        if (!existing) continue;
        // Refuse a marked record: with no template, accepting a readback can persist a decrypted
        // secret.
        if (existing.observedBaselineRefused === true) {
          logger.warn(
            `  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              `NOT accepted — a 'cdkd import' run refused to capture this resource's ` +
              `observed-properties baseline, because its recorded properties can no longer ` +
              `position the secret redaction. Accepting would write a baseline positioned against ` +
              `those properties, which can persist a resolved secret into state.json in ` +
              `plaintext. ` +
              safeMsg`${
                refusedBaselineRemedy(existing) ??
                'Deploy a change to this resource to restore a baseline first.'
              }`
          );
          continue;
        }
        // Seed a missing baseline from the live readback, never from properties: readers treat a
        // baseline as a full readback.
        const { siblings = {} } = buildReadCurrentStateContext(
          report.state,
          outcome.logicalId,
          report.crossStackWriters?.siblings
        );
        let newBaseline =
          existing.observedProperties === undefined
            ? structuredClone(outcome.awsProperties)
            : (JSON.parse(
                JSON.stringify(
                  // An accepted parameter group belongs to the engine version it was compared under.
                  withClusterDecidedValues(
                    outcome.resourceType,
                    existing.properties,
                    existing.observedProperties,
                    outcome.awsProperties,
                    siblings
                  )
                )
              ) as Record<string, unknown>);
        for (const [key, value] of outcome.recordedInstead ?? []) {
          if (value === undefined) delete newBaseline[key];
          else newBaseline[key] = structuredClone(value);
        }
        const isRefused = (change: PropertyDrift): boolean =>
          withheldAcceptRefusal(change, outcome.withheld) !== undefined ||
          acceptRefusalReason(change, outcome.maskedPaths) !== undefined;
        if (existing.observedProperties !== undefined) {
          const { provider } = regionScope(report.region).registry.getProviderFor({
            resourceType: outcome.resourceType,
            provisionedBy: existing.provisionedBy,
          });
          newBaseline =
            provider.completeOlderBaseline?.(
              outcome.resourceType,
              newBaseline,
              existing.properties ?? {}
            ) ?? newBaseline;
        }
        // A path below a key the baseline lacks would record that member alone.
        for (const key of declaredKeysHeldByTemplate(existing, outcome.awsProperties)) {
          const changes = outcome.changes.filter(
            (change) => segmentsOf(changeAddress(change))[0] === key
          );
          if (changes.every(isRefused)) continue;
          defineOwnKey(newBaseline, key, structuredClone(outcome.awsProperties[key]));
          for (const change of changes.filter(isRefused)) {
            const address = changeAddress(change);
            setAtPath(
              newBaseline,
              address,
              structuredClone(getAtPath(existing.properties, address))
            );
          }
        }
        const recorded = [existing.properties, existing.observedProperties];
        const rawValueAt = (path: string): ReturnType<typeof acceptRawReadValue> =>
          acceptRawReadValue(outcome.resourceType, path, outcome.awsProperties, recorded);
        const accepted: PropertyDrift[] = [];
        for (const change of outcome.changes) {
          const withheld = withheldAcceptRefusal(change, outcome.withheld);
          if (withheld !== undefined) {
            logger.warn(
              safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
                safeMsg`not accepting '${displayDriftPath(outcome, change.path)}' — ${withheld}.`
            );
            continue;
          }
          const refusal = acceptRefusalReason(change, outcome.maskedPaths);
          if (refusal !== undefined) {
            const revert = revertCommandLine(report.stackName, report.region);
            logger.warn(
              `  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
                `not accepting '${displayDriftPath(outcome, change.path)}' — ${refusal}, so cdkd will not write it to ` +
                (revert === undefined
                  ? `state. Run ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} for this stack to push the referenced ` +
                    `value back to AWS, or re-deploy if the reference changed.`
                  : `state. Push the referenced value back to AWS with the command below, or ` +
                    `re-deploy if the reference changed.` +
                    `\nRevert with: ${revert}`)
            );
            continue;
          }
          const raw = rawValueAt(change.path);
          setAtPath(
            newBaseline,
            changeAddress(change),
            raw === undefined ? change.awsValue : raw.value
          );
          accepted.push(change);
        }
        recordMirrorSources(
          outcome.resourceType,
          newBaseline,
          accepted.map(changeAddress),
          outcome.awsProperties,
          [existing.properties]
        );
        if (outcome.withheld?.startsBaseline) {
          onlySiblingMembers = true;
          continue;
        }
        // Redacts the whole bag, scrubbing plaintext already in the old baseline; the
        // physical-name copies apply to this write only.
        // Only what state holds already: a baseline that starts here is raw.
        const isUntouched = (key: string): boolean =>
          existing.observedProperties !== undefined &&
          !accepted.some((change) => segmentsOf(changeAddress(change))[0] === key);
        const redactedBaseline = withPhysicalNameCopies(
          outcome.secrets,
          otherPhysicalIds(report.state.resources, outcome.logicalId),
          () =>
            redactForState(newBaseline, {
              provenance: 'state-baseline',
              secrets: outcome.secrets,
              source: withDocumentsParsed(existing.properties ?? {}, newBaseline, isUntouched),
              resourceType: existing.resourceType,
            })
        );
        for (const [key, stored] of provenDefinitionOf(existing)) {
          if (isUntouched(key)) setAtPath(redactedBaseline, key, stored);
        }
        for (const change of accepted) {
          const kept = getAtPath(redactedBaseline, changeAddress(change));
          const restored = restoreRecordedLiterals(
            getAtPath(newBaseline, changeAddress(change)),
            kept,
            recordedLiteralsAt(existing.properties ?? {}, change.path)
          );
          if (restored !== kept) setAtPath(redactedBaseline, changeAddress(change), restored);
        }
        const storable = withoutRedactedSiblingMembers(
          existing.resourceType,
          existing.physicalId,
          redactedBaseline,
          existing.properties,
          siblings
        );
        const storesNothing = (change: PropertyDrift): boolean =>
          storable !== redactedBaseline &&
          existing.observedProperties !== undefined &&
          deepEqualUnordered(
            getAtPath(storable, changeAddress(change)),
            getAtPath(existing.observedProperties, changeAddress(change))
          );
        const recordedChanges: PropertyDrift[] = [];
        for (const change of accepted) {
          if (storesNothing(change)) {
            onlySiblingMembers = true;
            continue;
          }
          const written = rawValueAt(change.path) ?? ({ value: change.awsValue } as const);
          if (
            deepEqualUnordered(getAtPath(redactedBaseline, changeAddress(change)), written.value)
          ) {
            recordedChanges.push(change);
            continue;
          }
          logger.warn(
            `  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              `'${displayDriftPath(outcome, change.path)}' was NOT recorded — after redaction cdkd state holds a different ` +
              `value at that property. Usually an unresolved '{{resolve:...}}' reference sits ` +
              `there and wins over an accepted value (change the template if that reference ` +
              `is wrong); a readback value cdkd cannot compare is never called recorded.`
          );
        }
        const stillReported = await stillReportedAfterAccept(
          regionScope(report.region).registry.getProviderFor({
            resourceType: outcome.resourceType,
            provisionedBy: existing.provisionedBy,
          }).provider,
          outcome.resourceType,
          newBaseline,
          outcome.awsProperties,
          existing.properties ?? {},
          accepted.map((change) => change.path),
          existing
        );
        if (
          accepted.some((change) => change.path.startsWith('SecurityGroupEgress')) &&
          withoutReplacedDefaultEgress(
            outcome.resourceType,
            existing.physicalId,
            newBaseline,
            existing.properties,
            buildReadCurrentStateContext(
              report.state,
              outcome.logicalId,
              report.crossStackWriters?.siblings
            )
          ) !== newBaseline
        ) {
          stillReported.push('SecurityGroupEgress');
        }
        for (const path of new Set(stillReported)) {
          logger.warn(
            safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              safeMsg`'${displayDriftPath(outcome, path)}' was recorded, but cdkd drift will keep reporting it: ` +
              `this property is compared against what the template declares. Only ` +
              safeMsg`${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} or a template change clears the report.`
          );
        }
        // Mask only after the recorded check, which compares what the user accepted.
        const written = maskMarkedNoEchoBaseline(
          redactedBaseline,
          existing,
          true,
          outcome.awsProperties
        );
        const settled = await settleUnsettled(
          existing,
          outcome.logicalId,
          () =>
            regionScope(report.region).registry.getProviderFor({
              resourceType: outcome.resourceType,
              provisionedBy: existing.provisionedBy,
            }).provider
        );
        const kept = new Set((outcome.recordedInstead ?? []).map(([key]) => key));
        const acceptedRecord = withOffTemplateEchoesMasked(
          { ...settled, observedProperties: written },
          {
            readback: outcome.awsProperties,
            isEditable: existing.observedProperties === undefined,
            moved: {
              // It declines a list that holds a secret, so it saves no guess.
              isAccepted: existing.observedProperties !== undefined,
              snapshot: existing.observedProperties,
              resolved: outcome.resolvedRecord,
              provenPublic: (token) => provenPublicValue(outcome.secrets, token),
              neverRead: neverReadPathsOf(
                regionScope(report.region).registry.getProviderFor({
                  resourceType: outcome.resourceType,
                  provisionedBy: existing.provisionedBy,
                }).provider,
                outcome.resourceType,
                existing.properties
              ),
              maskedLeaves: existing.observedMaskedLeaves,
            },
            onKept: (keys, filled) => {
              keys.forEach((key) => kept.add(key));
              if (filled.length === 0) return;
              logger.warn(
                safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
                  safeMsg`${filledPropertiesNote(filled)}`
              );
            },
          },
          new Set([report.region, report.stackName])
        );
        if (kept.size > 0) {
          logger.warn(
            safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              safeMsg`${keptPropertiesNote([...kept])}`
          );
        }
        const isSaved = (change: PropertyDrift): boolean =>
          !kept.has(String(segmentsOf(changeAddress(change))[0]));
        if (recordedChanges.some(isSaved)) acceptedResourceCount++;
        listAcceptedRemovals(acceptedRecord, existing.observedProperties);
        listAcceptedDeclaredRemovals(
          acceptedRecord,
          existing.observedProperties ?? existing.properties,
          new Set(
            recordedChanges.filter(isSaved).map((c) => String(segmentsOf(changeAddress(c))[0]))
          )
        );
        stampAcceptedLateReadPaths(
          acceptedRecord,
          regionScope(report.region).registry.getProviderFor({
            resourceType: outcome.resourceType,
            provisionedBy: existing.provisionedBy,
          }).provider,
          existing.observedProperties === undefined,
          accepted.map((change) => change.path)
        );
        if (existing.observedProperties === undefined) {
          settleUnreadKeysAtCapture(acceptedRecord, new Set(outcome.unreadKeys));
        }
        withoutAcceptedNotes(acceptedRecord, outcome.changes, accepted.filter(isSaved));
        const withoutSiblings = recordWithoutRedactedSiblingMembers(acceptedRecord, siblings);
        const { record: stored, kept: keptAttributes } = withAcceptedAttributes(
          withoutSiblings,
          existing,
          recordedChanges.filter(isSaved).map((change) => segmentsOf(changeAddress(change))),
          readersThatKeep(report.state, outcome.logicalId, new ReplacementRulesRegistry())
        );
        if (keptAttributes.length > 0) {
          logger.warn(
            safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              safeMsg`what reads ${keptAttributes.join(', ')} keeps getting the old value: the ` +
              `accepted one could replace a resource that holds data or whose name stays taken, or change an output that ` +
              `another stack reads. To pass it on, write it into your CDK code and deploy.`
          );
        }
        if (withoutSiblings !== acceptedRecord) {
          logger.warn(
            safeMsg`  ! ${report.stackName}/${outcome.logicalId} (${outcome.resourceType}): ` +
              `a member that may be the value another record redacts was NOT recorded, ` +
              `so no secret reaches state. cdkd drift may keep reporting it, and a revert keeps it, ` +
              `until it is declared on this resource or removed.`
          );
        }
        if (accepted.length > 0 && accepted.every(storesNothing) && sameRecord(stored, existing)) {
          continue;
        }
        resources[outcome.logicalId] = stored;
      }

      // Drop skippedOutputs: a stale one makes `cdkd diff` preview a key as absent that the next
      // deploy publishes.
      const { skippedOutputs: _droppedByAccept, ...carriedState } = report.state;
      const newState: StackState = {
        ...carriedState,
        ...stackInstanceIdCarriedFrom(report.state),
        // The save itself checks this stack's records only.
        resources: resourcesWithoutRedactedSiblingMembers(
          withDefinitionsMasked(resources),
          report.crossStackWriters?.siblings ?? {}
        ),
        lastModified: Date.now(),
      };

      if (
        onlySiblingMembers &&
        acceptedResourceCount === 0 &&
        !report.migrationPending &&
        sameRecord(
          stateWithoutRedactedSiblingMembers(newState, report.crossStackWriters?.siblings)
            .resources,
          report.state.resources
        )
      ) {
        logger.info(
          safeMsg`${report.stackName} (${report.region}): 0 resource(s) accepted — state is unchanged and was not written.`
        );
        continue;
      }
      const saveOptions: { expectedEtag?: string; migrateLegacy?: boolean } = {
        expectedEtag: report.etag,
      };
      if (report.migrationPending) {
        saveOptions.migrateLegacy = true;
      }
      await stateBackend.saveState(report.stackName, report.region, newState, saveOptions);
      logger.info(
        `✓ State updated for ${report.stackName} (${report.region}): ` +
          (acceptedResourceCount === 0
            ? `0 resource(s) accepted — no drifted change was recorded, and this write carried ` +
              `only the positioned re-redaction.`
            : `accepted drift on ${acceptedResourceCount} resource(s).`)
      );
    } finally {
      await lockManager.releaseLock(report.stackName, report.region).catch((err) => {
        logger.warn(
          `Failed to release lock for ${report.stackName} (${report.region}): ` +
            describeAwsFailure(err).detail
        );
      });
    }
  }
}
