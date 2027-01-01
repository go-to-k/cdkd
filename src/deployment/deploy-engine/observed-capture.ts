import { withGuardReadRetry } from '../guard-read-retry.js';
import { withTakenWriteNotes } from '../../provisioning/taken-write-notes.js';
import { withEarlierBaselines } from '../../provisioning/last-good-baseline.js';
import { settleUnreadKeysAtCapture } from '../../provisioning/unread-keys.js';
import { buildReadCurrentStateContext } from '../read-current-state-context.js';
import {
  busStatementsStoppedWriting,
  withoutSiblingBusStatements,
  withoutStoppedBusStatements,
} from '../../provisioning/event-bus-statements.js';
import type { DeployEngineOptions } from './options.js';
import { stampRemovalShownKeys, stampSdkRemovalShownKeys } from './removal-shown-keys.js';
import { keysMissingFromIncompleteRead } from '../../provisioning/incomplete-cc-read.js';
import { withCarriedKeys } from '../../provisioning/drift-only-read-keys.js';
import {
  captureMissedOf,
  settleOwnWriteRead,
  type OwnWriteRead,
} from '../observed-capture-missed.js';
import type { RollbackJournalSegment } from '../../types/rollback-journal.js';
import type { BuildResolverContextFn } from './resolver-context.js';
import type { ProvenanceCapture } from './provenance-capture.js';
import { readModelOmittedKeys, type OwnWriteSent } from './own-write-omissions.js';
import { markUnappliedSentKeys, unshownWithoutRead } from './observed-capture-unapplied.js';
import { warnHeldRemovals } from './observed-capture-held-removals.js';
import { installExpectedBaseline } from './observed-capture-expected.js';
import { type JournaledBaseline, journaledBaselines } from './journaled-baseline.js';
import { versionedBaselines } from './versioned-baseline.js';
import { baselinesOnceDone, withKeysNotKnown } from './earlier-secrets.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { SECRET_MASK } from '../secret-redaction.js';
import { keptInAws, listedAsKept } from '../outside-members.js';
import {
  stampCcUnsetKeysAtCapture,
  stampProviderOf,
} from '../../provisioning/cc-unset-at-capture.js';
import {
  stampUndeclaredWrittenKeys,
  undeclaredWrittenKeysOf,
} from '../../provisioning/undeclared-unset-recapture.js';
export { ownWriteSentOf } from './own-write-omissions.js';
import type { ProviderRegistry } from '../../provisioning/provider-registry.js';
import type { Logger } from '../../types/config.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { resolveDynamicReferences } from '../intrinsic-resolver/dynamic-refs.js';
import {
  type ParameterNamingVerdict,
  resourcesNamingDeclaredParameter,
} from '../../analyzer/parameter-dependence.js';
import {
  RESOURCE_NOT_FOUND,
  type CloudFormationTemplate,
  type ResourceProvider,
} from '../../types/resource.js';
import {
  type ResourceState,
  type StackState,
  hasReasonlessBaselineRefusal,
} from '../../types/state.js';
import type { DroppedRecords, OtherStackMembers } from '../other-stack-members.js';
import { hasAddressablePhysicalId } from '../../state/malformed-resources-bag.js';
import { setSentUnshownKeys } from '../../state/sent-unshown-keys.js';
import { withChosenNoted } from '../mirrored-members.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../utils/display-safe.js';
import {
  dropHealedLeaves,
  isMaskedBaselineRecaptureCandidate,
  persistedTokenResolverContext,
  recaptureMaskedBaseline,
  resolveRecordSecrets,
  warnAdopted,
} from '../masked-baseline-recapture.js';
import { withCurrentResourceSecrets } from '../resource-secrets-scope.js';
import {
  managedPolicyAttachmentField,
  sameIamName,
  type TemplatePolicies,
  membersSiblingsStoppedWriting,
  withoutStoppedSiblingMembers,
} from '../../provisioning/iam-sibling-managed-policies.js';
import { producerRegionsFromState } from '../rollback-executor.js';
import { buildSgRuleCaptureSiblings } from './observed-capture-sg-siblings.js';
import {
  sgRulesSiblingsStoppedWriting,
  withoutStoppedSiblingSgRules,
} from '../../provisioning/sg-sibling-rules.js';
import {
  tableMembersSiblingsStoppedWriting,
  withoutStoppedTableMembers,
} from '../../provisioning/sibling-owned-members.js';
import {
  createUnionSecretMasker,
  leavesInOrderOf,
  carryRedactionMarks,
  markSameGenerationBag,
  maskObservedAtCoordinates,
  maskedLeafCoordinatesOf,
  noEchoLeavesOf,
  type NoEchoCoordinate,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import {
  droppedRedactedSiblings,
  goneRecords,
  resourcesWithoutRedactedSiblingMembers,
} from '../sibling-redacted-baselines.js';
import { tagsNotSentBy } from '../../provisioning/own-write-tags.js';
import {
  redactedSiblingsAmong,
  withoutRedactedSiblingMembers,
} from '../../provisioning/sibling-owned-members/redacted-siblings.js';

/**
 * `fingerprintNoEchoValues` and `provenanceCapture` are getters because deploy() reassigns both
 * values mid-run; call them at use, never capture the result.
 */
export interface ObservedCaptureDeps {
  logger: Pick<Logger, 'debug' | 'warn'>;
  options: Pick<DeployEngineOptions, 'captureObservedState' | 'dryRun'>;
  resolver: IntrinsicFunctionResolver;
  providerRegistry: ProviderRegistry;
  printingSecretsFor: (logicalId: string) => RecordedSecretValues | undefined;
  fingerprintNoEchoValues: () => RecordedSecretValues | undefined;
  provenanceCapture: () => ProvenanceCapture;
  /** Whether this deploy used any secret, asked once every resource is done. Unknown counts as yes. */
  usedSecret?: () => boolean;
  otherStacks?: OtherStackMembers | undefined;
}

export class ObservedCapture {
  /**
   * In-flight `provider.readCurrentState` promises, drained at the end of
   * `doDeploy` (success path only) into `observedProperties` before the
   * final save. Each resolves to the read or `undefined`; never rejects.
   * @internal
   */
  readonly observedCaptureTasks: Map<string, Promise<Record<string, unknown> | undefined>> =
    new Map();
  readonly refreshTasks = new Map<string, Promise<unknown>>();

  readonly ownWriteCaptures: Map<
    string,
    { own: OwnWriteSent; task: Promise<unknown>; tagsNotSent?: ReadonlySet<string> | undefined }
  > = new Map();

  readonly ownWriteReads = new Map<string, OwnWriteRead>();

  /**
   * The bags a masked-baseline re-capture produced (issue #3595). Each is the
   * PREVIOUS baseline with some masks replaced, already redacted, so
   * `drainObservedCaptures` installs it as it is rather than marking it as a
   * fresh readback. Keyed by the bag's identity, and mapped to the PREVIOUS
   * baseline it was built from: the drain installs it only while the record
   * still holds that very baseline, so a record this deploy rebuilt (an UPDATE
   * or a replacement whose provider takes no capture of its own) never
   * receives a bag describing the resource it replaced.
   *
   * @internal
   */
  readonly recapturedBaselines = new WeakMap<object, object>();

  private readonly deps: ObservedCaptureDeps;
  /** The records whose earlier baseline only the journal of an unfinished deploy holds. */
  private journaled: ReadonlyMap<string, JournaledBaseline> = new Map();
  /** Those that need an earlier version of the state, over `journaled`. Never rejects. */
  private versioned: Promise<ReadonlyMap<string, JournaledBaseline>> = Promise.resolve(new Map());
  /** Tells `versioned` which reads the drain got: a deploy's own can answer where a refresh missed. */
  private noteDrained: (read: ReadonlySet<string>) => void = () => undefined;

  private readonly rereads = new WeakMap<Promise<unknown>, Reread>();

  constructor(deps: ObservedCaptureDeps) {
    this.deps = deps;
  }

  kickOffObservedCapture(
    provider: ResourceProvider,
    logicalId: string,
    physicalId: string,
    resourceType: string,
    resolvedProps: Record<string, unknown>,
    context?: import('../../types/resource.js').ReadCurrentStateContext,
    secrets?: RecordedSecretValues,
    maskAt?: { properties: Record<string, unknown>; coordinates: readonly NoEchoCoordinate[] },
    ownWrite?: OwnWriteSent
  ): void {
    if (this.deps.options.captureObservedState !== true) return;
    // Delete before the `readCurrentState` check: a capture that cannot run still supersedes the
    // deploy-start refresh task for this id.
    this.observedCaptureTasks.delete(logicalId);
    this.ownWriteCaptures.delete(logicalId);
    this.ownWriteReads.delete(logicalId);
    if (!provider.readCurrentState) return;

    const readCurrentState = provider.readCurrentState.bind(provider);
    const missed = { value: false };
    let unread = new Set<string>();
    const notes = new Map<string, unknown>();
    const read = (): Promise<Record<string, unknown> | undefined> => {
      return withGuardReadRetry(
        () => {
          // A read a failed attempt left running still writes to that attempt's set.
          unread = new Set();
          const readContext = { ...context, unreadKeys: unread };
          return withTakenWriteNotes(notes, () =>
            readCurrentState(physicalId, logicalId, resourceType, resolvedProps, readContext)
          );
        },
        logicalId,
        { silent: true }
      ).then(
        (readback) => {
          if (readback === RESOURCE_NOT_FOUND) {
            missed.value = true;
            return undefined;
          }
          // Now, not only at the save, which cannot tell a rule moved to another port.
          const observed =
            readback &&
            withoutRedactedSiblingMembers(
              resourceType,
              physicalId,
              readback,
              resolvedProps,
              context?.siblings,
              { previous: context?.previousBaseline ?? context?.driftBaseline, context }
            );
          return maskAt === undefined || observed === undefined || maskAt.coordinates.length === 0
            ? observed
            : maskObservedAtCoordinates(
                observed,
                maskAt.properties,
                maskAt.coordinates,
                resourceType
              );
        },
        (err: unknown) => {
          missed.value = true;
          const mask = createUnionSecretMasker([
            secrets,
            this.deps.printingSecretsFor(logicalId),
            this.deps.fingerprintNoEchoValues(),
          ]);
          this.deps.logger.debug(
            safeMsg`observedProperties capture for ${mask(logicalId)} (${mask(resourceType)}) failed: ${asIsMessage(mask(describeAwsFailure(err).detail))} — drift will fall back to template properties for this resource until the next successful deploy.`
          );
          return undefined;
        }
      );
    };
    // The readback runs outside the create/update secret scope, so rebind it around the whole
    // chain, `catch` included.
    const tagsNotSent = tagsNotSentBy(resourceType, physicalId);
    const promise = secrets === undefined ? read() : withCurrentResourceSecrets(secrets, read);
    this.observedCaptureTasks.set(logicalId, promise);
    this.rereads.set(promise, {
      missed,
      unread: () => unread,
      read: () => (secrets === undefined ? read() : withCurrentResourceSecrets(secrets, read)),
    });
    if (context?.afterOwnWrite === true && ownWrite !== undefined) {
      this.ownWriteCaptures.set(logicalId, { own: ownWrite, task: promise, tagsNotSent });
    }
    if (context?.afterOwnWrite === true)
      this.ownWriteReads.set(logicalId, { task: promise, missed });
  }

  /** Holds the baseline of a record an unfinished deploy left without one. */
  journaledRecordOf(logicalId: string): ResourceState | undefined {
    return this.journaled.get(logicalId)?.record;
  }

  async drainObservedCaptures(
    stateResources: Record<string, ResourceState>,
    previous: Readonly<Record<string, ResourceState>>,
    dropped?: { before?: DroppedRecords; now?: DroppedRecords },
    replacementRun?: ReplacedOldCopies,
    template?: CloudFormationTemplate
  ): Promise<number> {
    const captured = await this.deps.provenanceCapture().drainProvenanceCaptures(stateResources);
    if (this.observedCaptureTasks.size === 0) return captured;
    const entries = Array.from(this.observedCaptureTasks.entries());
    this.observedCaptureTasks.clear();
    const ownWrites = new Map(this.ownWriteCaptures);
    this.ownWriteCaptures.clear();
    const ownReads = new Map(this.ownWriteReads);
    this.ownWriteReads.clear();
    const refreshes = new Map(this.refreshTasks);
    this.refreshTasks.clear();
    const resolved = await Promise.all(entries.map(([, p]) => p));
    // One the journal holds is read again below when this read missed.
    const answers = (id: string, task: Promise<unknown>, read: unknown): boolean =>
      read !== undefined ||
      (this.journaled.has(id) && this.rereads.get(task)?.missed.value === true);
    this.noteDrained(
      new Set(entries.flatMap(([id, task], i) => (answers(id, task, resolved[i]) ? [id] : [])))
    );
    // An import or a custom resource can bring one in that no record or template shows.
    const versioned = baselinesOnceDone(await this.versioned, this.deps.usedSecret);
    /** The record or journal entry whose baseline the read stored for `logicalId` is held to. */
    const earlierOf = (
      logicalId: string,
      task: Promise<unknown>
    ): { prior?: ResourceState | undefined; journaled?: JournaledBaseline | undefined } => {
      const own = ownWrites.get(logicalId);
      const prior =
        own?.task === task && own.own.inPlace === true ? previous[logicalId] : undefined;
      if (prior === undefined && refreshes.get(logicalId) !== task) return {};
      return { prior, journaled: versioned.get(logicalId) ?? this.journaled.get(logicalId) };
    };
    // After a success the earlier baseline is gone, and the next read would absorb what changed.
    await Promise.all(
      entries.map(async ([logicalId, task], i) => {
        const again = this.rereads.get(task);
        const { prior, journaled } = earlierOf(logicalId, task);
        // The read itself knew the baselines of the record and the journal. The walk over the
        // earlier versions waits for the reads, so only the drain knows what it found.
        const missIfIncomplete = async (): Promise<void> => {
          const read = resolved[i];
          const target = stateResources[logicalId];
          const older = versioned.get(logicalId)?.record;
          if (again === undefined || read === undefined || older === undefined) return;
          if (journaled === undefined || target?.provisionedBy !== 'cc-api') return;
          const missing = await withEarlierBaselines(
            () => older,
            () =>
              keysMissingFromIncompleteRead({ ...target, logicalId }, read, {
                baseline: prior?.observedProperties,
                baselineFromCloudControl: prior?.provisionedBy === 'cc-api',
                unreadKeys: again.unread(),
              })
          );
          if (missing.length === 0) return;
          again.missed.value = true;
          resolved[i] = undefined;
        };
        await missIfIncomplete();
        if (
          again?.missed.value !== true ||
          (prior?.observedProperties === undefined && journaled === undefined)
        ) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, REREAD_DELAY_MS));
        again.missed.value = false;
        resolved[i] = await again.read();
        await missIfIncomplete();
      })
    );
    let installed = 0;
    const kept = [
      ...keptInAws(previous, stateResources, ...survivalOf(replacementRun, template)),
      ...listedAsKept(dropped?.now),
    ];
    for (let i = 0; i < entries.length; i++) {
      const logicalId = entries[i]![0];
      const target = stateResources[logicalId];
      const observed = resolved[i];
      const recapturedFrom =
        observed === undefined ? undefined : this.recapturedBaselines.get(observed);
      if (recapturedFrom !== undefined && target?.observedProperties !== recapturedFrom) {
        if (target) delete target.observedCaptureMissed;
        continue;
      }
      const ownRead = ownReads.get(logicalId);
      if (target && ownRead?.task === entries[i]![1] && observed === undefined) {
        settleOwnWriteRead(this.deps.logger, logicalId, target, ownRead.missed.value);
        if (target.observedCaptureMissed === true) {
          const { prior } = earlierOf(logicalId, entries[i]![1]);
          setSentUnshownKeys(target, unshownWithoutRead(prior, target));
        }
      } else if (target && observed !== undefined) delete target.observedCaptureMissed;
      if (target && observed !== undefined) {
        installed++;
        // A provider can return `properties` itself. Mark only a copy, never a masked re-capture.
        const mark = ownWrites.get(logicalId);
        const sent = mark !== undefined && mark.task === entries[i]![1] ? mark.own : undefined;
        const { prior, journaled } = earlierOf(logicalId, entries[i]![1]);
        const older = prior?.observedProperties === undefined ? journaled : undefined;
        const since = older?.record ?? prior;
        const carried = withCarriedKeys(
          this.deps,
          target,
          observed,
          !recapturedFrom && since,
          older && [...older.later, withKeysNotKnown(older.later[0] ?? {}, older.mayRepeat)]
        );
        const refresh = refreshes.get(logicalId) === entries[i]![1];
        const before = { ...target };
        const { otherStacks } = this.deps;
        const settle =
          otherStacks &&
          ((baseline: Record<string, unknown>) =>
            otherStacks.withoutOthersSecretsAtDrain(
              logicalId,
              baseline,
              stateResources,
              previous,
              () =>
                createUnionSecretMasker([
                  this.deps.printingSecretsFor(logicalId),
                  this.deps.fingerprintNoEchoValues(),
                ]),
              dropped
            ));
        if ((refresh || prior !== undefined) && recapturedFrom === undefined) {
          await installExpectedBaseline(
            this.deps,
            logicalId,
            target,
            carried,
            stateResources,
            prior,
            settle,
            kept,
            journaled,
            sent?.tagSends,
            sent?.leftOut,
            sent?.fsxRouteAttempts
          );
        } else {
          const read = settle ? await settle(carried) : carried;
          target.observedProperties =
            recapturedFrom !== undefined
              ? read
              : markSameGenerationBag({
                  ...withoutSiblingBusStatements(target, read, () =>
                    buildReadCurrentStateContext({ resources: stateResources }, logicalId)
                  ),
                });
        }
        const leaves = leavesInOrderOf(target.observedProperties, before);
        if (leaves.length > 0) target.observedMaskedLeaves = leaves;
        if (recapturedFrom) {
          dropHealedLeaves(target);
          warnAdopted(this.deps.logger, logicalId, observed);
        }
        const route = stampProviderOf(this.deps.providerRegistry, target);
        if (sent !== undefined && recapturedFrom === undefined) {
          if (target.provisionedBy === 'cc-api') {
            target.ccReadModelOmittedKeys = readModelOmittedKeys(sent, observed, target.properties);
            stampRemovalShownKeys(target, prior, observed, route?.provider);
          } else stampSdkRemovalShownKeys(target, prior, observed, route?.provider);
        }
        if (recapturedFrom === undefined) {
          stampCcUnsetKeysAtCapture(target, route?.provider, route?.provisionedBy);
          stampUndeclaredWrittenKeys(
            target,
            undeclaredWrittenKeysOf(target.observedProperties!, target, since)
          );
          await markUnappliedSentKeys(
            this.deps.logger,
            route,
            logicalId,
            target,
            prior,
            observed,
            () => buildReadCurrentStateContext({ resources: stateResources }, logicalId),
            sent && { noted: mark?.tagsNotSent, sends: sent.tagSends, own: sent }
          );
          const later = older?.later ?? [];
          Object.assign(target, withChosenNoted(target, later, observed, since, prior));
          const mask = createUnionSecretMasker([
            this.deps.printingSecretsFor(logicalId),
            this.deps.fingerprintNoEchoValues(),
          ]);
          settleUnreadKeysAtCapture(
            target,
            this.rereads.get(entries[i]![1])?.unread() ?? new Set(),
            since
          );
          await warnHeldRemovals(this.deps.logger, route, logicalId, target, prior, observed, mask);
        }
      }
    }
    return installed + captured;
  }

  kickOffAutoRefreshObservedProperties(
    stateResources: Record<string, ResourceState>,
    recorded: Pick<
      StackState,
      'imports' | 'outputReads' | 'supersededJournalSegments' | 'stackInstanceId'
    > &
      Partial<Pick<StackState, 'lastModified'>>,
    journalSegments?: readonly RollbackJournalSegment[] | null,
    earlierVersions?: () => AsyncIterable<unknown>,
    template?: CloudFormationTemplate
  ): void {
    this.journaled = new Map();
    this.versioned = Promise.resolve(new Map());
    const state = { ...recorded, resources: stateResources };
    const journal = journaledBaselines(state, journalSegments);
    this.journaled = journal.found;
    if (this.deps.options.captureObservedState !== true) return;
    if (this.deps.options.dryRun === true) return;
    let toRefresh = 0;
    let unfinished = 0;
    let refused = 0;
    const candidates: Array<{
      logicalId: string;
      resource: ResourceState;
    }> = [];
    const masked: Array<{ logicalId: string; resource: ResourceState }> = [];
    for (const [logicalId, resource] of Object.entries(stateResources)) {
      if (!hasAddressablePhysicalId(resource)) continue;
      if (resource.observedProperties !== undefined) {
        if (isMaskedBaselineRecaptureCandidate(resource)) masked.push({ logicalId, resource });
        continue;
      }
      // Never refill a refused baseline: `properties` may hold a distrusted literal, which would
      // persist the decrypted secret.
      if (resource.observedBaselineRefused === true) {
        refused++;
        continue;
      }
      candidates.push({ logicalId, resource });
    }
    if (refused > 0) {
      this.deps.logger.debug(
        safeMsg`observed-properties auto-refresh SKIPPED for ${refused} resource(s) whose baseline a 'cdkd import' run refused: their recorded properties cannot position the redaction, so capturing an AWS readback against them could persist a resolved secret in plaintext. A deploy that actually CHANGES one of them restores its baseline, unless the refusal is an unverifiable-parameter one (only a replacement or a proving re-import discharges that); a NO_CHANGE deploy never does.`
      );
    }
    if (candidates.length === 0 && masked.length === 0) return;

    const allSiblings: Record<
      string,
      { resourceType: string; properties: Record<string, unknown> }
    > = {};
    for (const [lid, res] of Object.entries(stateResources)) {
      allSiblings[lid] = {
        resourceType: res.resourceType,
        properties: res.properties ?? {},
      };
    }

    for (const { logicalId, resource } of candidates) {
      let provider: ResourceProvider;
      try {
        provider = this.deps.providerRegistry.getProviderFor({
          resourceType: resource.resourceType,
          provisionedBy: resource.provisionedBy,
        }).provider;
      } catch {
        continue;
      }
      if (!provider.readCurrentState) continue;
      const siblings = { ...allSiblings };
      delete siblings[logicalId];
      // This read has no needle bag: mask every `***` and recorded NoEcho coordinate, or plaintext
      // gets persisted.
      const recordProperties = resource.properties ?? {};
      const maskCoordinates = [
        ...maskedLeafCoordinatesOf(recordProperties),
        ...(noEchoLeavesOf(resource) ?? []),
      ];
      this.kickOffObservedCapture(
        provider,
        logicalId,
        resource.physicalId,
        resource.resourceType,
        recordProperties,
        { siblings },
        undefined,
        maskCoordinates.length > 0
          ? { properties: recordProperties, coordinates: maskCoordinates }
          : undefined
      );
      const task = this.observedCaptureTasks.get(logicalId);
      if (task !== undefined) this.refreshTasks.set(logicalId, task);
      if (captureMissedOf(resource)) unfinished++;
      else toRefresh++;
    }

    if (unfinished > 0 && earlierVersions !== undefined) {
      const refreshes = new Map(this.refreshTasks);
      const drained = new Promise<ReadonlySet<string>>((resolve) => (this.noteDrained = resolve));
      this.versioned = versionedBaselines(
        state,
        journal,
        [
          journalSegments,
          template,
          Object.values(template?.Parameters ?? {}).some(declaresNoEcho) && SECRET_MASK,
        ],
        earlierVersions,
        // The drain does not wait for a refresh the deploy's own read replaced, so neither may this.
        (ids) =>
          new Promise((resolve) => {
            const ifRead = (read: unknown): void => {
              if (read !== undefined) resolve(true);
            };
            for (const id of ids) refreshes.get(id)?.then(ifRead, () => undefined);
            void drained.then((read) => resolve(ids.some((id) => read.has(id))));
          }),
        (error) =>
          this.deps.logger.debug(
            safeMsg`The earlier versions of the state could not all be read (${describeAwsFailure(error).summary}): a drift baseline only they hold is read from AWS instead.`
          )
      );
    }

    if (unfinished > 0) {
      this.deps.logger.debug(
        safeMsg`Reading the drift baseline of ${unfinished} resource(s) an earlier deploy left without one (runs in parallel with deploy)`
      );
    }
    if (toRefresh > 0) {
      this.deps.logger.warn(
        safeMsg`cdkd state schema upgrade detected — refreshing observed-properties baseline for ${toRefresh} resource(s) (one-time, runs in parallel with deploy)`
      );
    }

    let producerRegions: readonly string[] = [];
    if (masked.length > 0) {
      try {
        producerRegions = producerRegionsFromState(recorded);
      } catch {
        this.deps.logger.debug(
          safeMsg`Masked observed baseline re-capture skipped for ${masked.length} resource(s): the record's cross-stack reads could not be read.`
        );
        masked.length = 0;
      }
    }
    for (const { logicalId, resource } of masked) {
      let provider: ResourceProvider;
      try {
        provider = this.deps.providerRegistry.getProviderFor({
          resourceType: resource.resourceType,
          provisionedBy: resource.provisionedBy,
        }).provider;
      } catch {
        continue;
      }
      if (!provider.readCurrentState) continue;
      const siblings = { ...allSiblings };
      delete siblings[logicalId];
      this.kickOffMaskedBaselineRecapture(provider, logicalId, resource, producerRegions, {
        siblings,
      });
    }
  }

  /**
   * Resolve into a private map, never `perResourceSecrets`: that would take the persist walk off
   * its fail-closed rules.
   */
  kickOffMaskedBaselineRecapture(
    provider: ResourceProvider,
    logicalId: string,
    resource: ResourceState,
    producerRegions: readonly string[],
    context: import('../../types/resource.js').ReadCurrentStateContext
  ): void {
    const previous = resource.observedProperties;
    const readCurrentState = provider.readCurrentState?.bind(provider);
    if (previous === undefined || readCurrentState === undefined) return;
    const properties = resource.properties ?? {};
    const task = (async (): Promise<Record<string, unknown> | undefined> => {
      const secrets = await resolveRecordSecrets(properties, (token, own) =>
        resolveDynamicReferences(
          this.deps.resolver,
          token,
          persistedTokenResolverContext(own, producerRegions)
        )
      );
      if (secrets === undefined || secrets.size === 0) {
        this.deps.logger.debug(
          safeMsg`Masked observed baseline of ${logicalId} kept: its recorded references did not all resolve to distinct values.`
        );
        return undefined;
      }
      const readback = await withCurrentResourceSecrets(secrets, () =>
        readCurrentState(resource.physicalId, logicalId, resource.resourceType, properties, context)
      );
      if (readback === undefined || readback === RESOURCE_NOT_FOUND) return undefined;
      const recaptured = recaptureMaskedBaseline({
        previous,
        readback,
        properties,
        secrets,
        record: resource,
      });
      if (recaptured === undefined) {
        this.deps.logger.debug(
          safeMsg`Masked observed baseline of ${logicalId} kept: no masked position could be certified, or the resource no longer reads back as its baseline records.`
        );
        return undefined;
      }
      this.recapturedBaselines.set(recaptured, previous);
      this.deps.logger.debug(safeMsg`Re-captured the masked observed baseline of ${logicalId}.`);
      return recaptured;
    })().catch(() => {
      this.deps.logger.debug(
        safeMsg`Masked observed baseline of ${logicalId} kept: the re-capture failed.`
      );
      return undefined;
    });
    this.observedCaptureTasks.set(logicalId, task);
    this.ownWriteCaptures.delete(logicalId);
  }
}

const REREAD_DELAY_MS = 1000;

interface Reread {
  missed: { value: boolean };
  unread: () => ReadonlySet<string>;
  read: () => Promise<Record<string, unknown> | undefined>;
}

interface ReplacedOldCopies {
  retainedOldOnReplacement: ReadonlySet<string>;
  replacedOldMaySurvive: ReadonlyMap<string, unknown>;
}

/** How to tell whether the object of a record this deploy dropped or replaced stays in AWS. */
function survivalOf(
  replacementRun: ReplacedOldCopies | undefined,
  template: CloudFormationTemplate | undefined
): [(logicalId: string) => boolean, TemplatePolicies] {
  return [
    (logicalId) =>
      replacementRun !== undefined &&
      (replacementRun.retainedOldOnReplacement.has(logicalId) ||
        replacementRun.replacedOldMaySurvive.has(logicalId)),
    (logicalId) => {
      const def = template?.Resources?.[logicalId];
      return def === undefined
        ? undefined
        : { deletionPolicy: def.DeletionPolicy, updateReplacePolicy: def.UpdateReplacePolicy };
    },
  ];
}

/** Replace changed records, never mutate them: unchanged ones are shared with the loaded state. */
export function pruneMembersSiblingsStoppedWriting(
  previous: Readonly<Record<string, ResourceState>>,
  next: Record<string, ResourceState>,
  replacementRun?: ReplacedOldCopies,
  template?: CloudFormationTemplate,
  dropped: { before?: DroppedRecords; now?: DroppedRecords } = {}
): number {
  const [oldMaySurvive, templatePolicies] = survivalOf(replacementRun, template);
  let changed = 0;
  for (const [logicalId, stopped] of membersSiblingsStoppedWriting(
    previous,
    next,
    oldMaySurvive,
    templatePolicies
  )) {
    const record = next[logicalId];
    const observed = record?.observedProperties;
    if (record === undefined || observed === undefined) continue;
    const pruned = withoutStoppedSiblingMembers(observed, stopped, record.properties);
    if (pruned === observed) continue;
    next[logicalId] = {
      ...record,
      observedProperties: carryRedactionMarks(observed, pruned),
    };
    changed++;
  }
  for (const [logicalId, stopped] of sgRulesSiblingsStoppedWriting(
    previous,
    next,
    oldMaySurvive,
    templatePolicies
  )) {
    const record = next[logicalId];
    const observed = record?.observedProperties;
    if (record === undefined || observed === undefined) continue;
    const pruned = withoutStoppedSiblingSgRules(observed, stopped, record.properties);
    if (pruned === observed) continue;
    next[logicalId] = {
      ...record,
      observedProperties: carryRedactionMarks(observed, pruned),
    };
    changed++;
  }
  for (const [logicalId, stopped] of tableMembersSiblingsStoppedWriting(
    previous,
    next,
    oldMaySurvive,
    templatePolicies
  )) {
    const record = next[logicalId];
    const observed = record?.observedProperties;
    if (record === undefined || observed === undefined) continue;
    const pruned = withoutStoppedTableMembers(observed, stopped, record.properties);
    if (pruned === observed) continue;
    next[logicalId] = {
      ...record,
      observedProperties: carryRedactionMarks(observed, pruned),
    };
    changed++;
  }
  for (const [logicalId, stopped] of busStatementsStoppedWriting(
    previous,
    next,
    oldMaySurvive,
    templatePolicies
  )) {
    const record = next[logicalId];
    const observed = record?.observedProperties;
    if (record === undefined || observed === undefined) continue;
    const pruned = withoutStoppedBusStatements(observed, stopped, record.properties);
    if (pruned === observed) continue;
    next[logicalId] = {
      ...record,
      observedProperties: carryRedactionMarks(observed, pruned),
    };
    changed++;
  }
  // A capture can hold the member of a redacted sibling this deploy then deleted.
  const gone = goneRecords(previous, next);
  const healed = resourcesWithoutRedactedSiblingMembers(
    next,
    redactedSiblingsAmong([
      ...Object.entries(next),
      ...Object.entries(droppedRedactedSiblings(dropped.now)),
      ...Object.entries(droppedRedactedSiblings(dropped.before)).map(
        ([id, record]): [string, unknown] => [`${id} (before)`, record]
      ),
      ...Object.entries(previous).map(([id, record]): [string, unknown] => [
        `${id} (before)`,
        id in gone ? record : record && { ...record, past: true },
      ]),
    ])
  );
  for (const [logicalId, record] of Object.entries(healed)) {
    if (record === next[logicalId]) continue;
    next[logicalId] = record;
    changed++;
  }
  return changed;
}

export function pruneStoppedSiblingMembersBestEffort(
  logger: Pick<Logger, 'debug'>,
  ...args: Parameters<typeof pruneMembersSiblingsStoppedWriting>
): void {
  try {
    pruneMembersSiblingsStoppedWriting(...args);
  } catch (err) {
    const cause = err instanceof Error ? err.name : typeof err;
    logger.debug(
      safeMsg`Sibling-written members (IAM lists, security-group rules and the other sibling-owned lists) were not pruned from the observed baselines (${cause}); they stay until 'cdkd state refresh-observed'.`
    );
  }
}

const STANDALONE_SIBLING: Record<'Roles' | 'Users' | 'Groups', { type: string; field: string }> = {
  Roles: { type: 'AWS::IAM::RolePolicy', field: 'RoleName' },
  Users: { type: 'AWS::IAM::UserPolicy', field: 'UserName' },
  Groups: { type: 'AWS::IAM::GroupPolicy', field: 'GroupName' },
};

export interface ObservedCaptureSiblingsDeps {
  options: Pick<DeployEngineOptions, 'captureObservedState'>;
  buildResolverContext: BuildResolverContextFn;
  resolver: Pick<IntrinsicFunctionResolver, 'resolve'>;
}

export async function buildObservedCaptureSiblings(
  deps: ObservedCaptureSiblingsDeps,
  resourceType: string,
  capturedLogicalId: string,
  capturedPhysicalId: string,
  template: CloudFormationTemplate | undefined,
  stateResources: Record<string, ResourceState>,
  stackName: string,
  parameterValues?: Record<string, unknown>,
  conditions?: Record<string, boolean>
): Promise<import('../../types/resource.js').ReadCurrentStateContext | undefined> {
  if (deps.options.captureObservedState !== true) return undefined;
  if (resourceType === 'AWS::EC2::SecurityGroup') {
    return buildSgRuleCaptureSiblings(
      deps,
      capturedLogicalId,
      capturedPhysicalId,
      template,
      stateResources,
      stackName,
      parameterValues,
      conditions
    );
  }
  const attachmentField = managedPolicyAttachmentField(resourceType);
  if (!attachmentField) return undefined;
  const resources = template?.Resources;
  if (!resources) return undefined;

  let resolverContext: import('../intrinsic-function-resolver.js').ResolverContext | undefined;

  const isRefTo = (value: unknown, logicalId: string): boolean =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['Ref'] === logicalId;

  const siblings: NonNullable<
    import('../../types/resource.js').ReadCurrentStateContext['siblings']
  > = {};
  const standaloneType = STANDALONE_SIBLING[attachmentField];
  for (const [lid, res] of Object.entries(resources)) {
    if (lid === capturedLogicalId) continue;
    const props = (res.Properties ?? {}) as Record<string, unknown>;
    if (res.Type === 'AWS::IAM::ManagedPolicy') {
      const attachments = props[attachmentField];
      const arn = stateResources[lid]?.physicalId;
      if (
        Array.isArray(attachments) &&
        typeof arn === 'string' &&
        arn !== '' &&
        attachments.some((a) => isRefTo(a, capturedLogicalId) || sameIamName(a, capturedPhysicalId))
      ) {
        siblings[lid] = {
          resourceType: 'AWS::IAM::ManagedPolicy',
          physicalId: arn,
          properties: { [attachmentField]: [capturedPhysicalId] },
        };
      }
      continue;
    }
    if (res.Type !== 'AWS::IAM::Policy' && res.Type !== standaloneType.type) continue;
    const attachments =
      res.Type === 'AWS::IAM::Policy' ? props[attachmentField] : [props[standaloneType.field]];
    if (!Array.isArray(attachments)) continue;
    const attachesToCaptured = attachments.some(
      (a) => isRefTo(a, capturedLogicalId) || sameIamName(a, capturedPhysicalId)
    );
    if (!attachesToCaptured) continue;
    let policyName: unknown = props['PolicyName'];
    if (policyName !== undefined && typeof policyName !== 'string') {
      resolverContext ??= deps.buildResolverContext(
        {
          template: template!,
          resources: stateResources,
          ...(parameterValues && { parameters: parameterValues }),
          ...(conditions && { conditions }),
        },
        stackName
      );
      try {
        policyName = await deps.resolver.resolve(policyName, resolverContext);
      } catch {
        continue;
      }
    }
    if (typeof policyName !== 'string') continue;
    siblings[lid] = {
      resourceType: 'AWS::IAM::Policy',
      properties: { [attachmentField]: [capturedPhysicalId], PolicyName: policyName },
    };
  }
  for (const [lid, rec] of Object.entries(stateResources)) {
    if (lid === capturedLogicalId || siblings[lid] !== undefined) continue;
    if (rec?.resourceType !== 'AWS::IAM::ManagedPolicy') continue;
    const recorded = rec.properties?.[attachmentField];
    const arn = rec.physicalId;
    if (typeof arn !== 'string' || arn === '' || !Array.isArray(recorded)) continue;
    if (!recorded.some((a) => sameIamName(a, capturedPhysicalId))) continue;
    siblings[lid] = {
      resourceType: 'AWS::IAM::ManagedPolicy',
      physicalId: arn,
      properties: { [attachmentField]: [capturedPhysicalId] },
    };
  }
  return Object.keys(siblings).length > 0 ? { siblings } : undefined;
}

export function stampReasonlessParameterRefusals(
  logger: Pick<Logger, 'debug'>,
  stateResources: Record<string, ResourceState>,
  template: CloudFormationTemplate | undefined
): void {
  let namesParameter: ParameterNamingVerdict | undefined;
  let stamped = 0;
  for (const [logicalId, resource] of Object.entries(stateResources)) {
    if (!hasReasonlessBaselineRefusal(resource)) continue;
    namesParameter ??= resourcesNamingDeclaredParameter(template);
    if (!namesParameter(logicalId)) continue;
    stateResources[logicalId] = {
      ...resource,
      observedBaselineRefusalReason: 'unverifiable-parameter',
    };
    stamped++;
  }
  if (namesParameter?.failedClosed !== undefined) {
    logger.debug(
      safeMsg`The template's parameter dependence could not be judged (${namesParameter.failedClosed}): every observed-baseline refusal recorded without a reason is treated as an unverifiable-parameter refusal (${stamped} stamped).`
    );
  }
  if (stamped > 0) {
    logger.debug(
      safeMsg`${stamped} resource(s) carry an observed-baseline refusal recorded without a reason by an older cdkd, and their template definition reads a template parameter: treated as an unverifiable-parameter refusal (kept until the resource is replaced or re-imported against a CloudFormation stack that proves the parameter).`
    );
  }
}
