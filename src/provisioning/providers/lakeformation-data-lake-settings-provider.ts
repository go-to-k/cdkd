import { randomUUID } from 'node:crypto';
import {
  LakeFormationClient,
  PutDataLakeSettingsCommand,
  type DataLakeSettings,
} from '@aws-sdk/client-lakeformation';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getAccountInfo } from '../../deployment/intrinsic-function-resolver.js';
import {
  isAmbiguousOutcomeError,
  isTransientServerError,
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import {
  continueAfterDeadline,
  deadlineSleep,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed } from '../resource-absence.js';
import { readsStatusAgain } from '../status-read-again.js';
import type {
  CreateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceProvider,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import {
  BOOLEAN_KEYS,
  DATA_LAKE_SETTINGS_TYPE,
  LIST_KEYS,
  commonAdded,
  declaredBoolean,
  declaresBoolean,
  declaredProjection,
  isReplaceMode,
  liveEntries,
  malformedProperty,
  ownershipAttributes,
  planSettings,
  readOwnership,
  recordedOwnershipKeys,
  recordedIds,
  removalOf,
  unionAdded,
  withoutRemoved,
  type AddedSettings,
  type LastWrite,
  type OwnershipRecord,
  type Plan,
} from './lakeformation-data-lake-settings/settings-merge.js';
import {
  catalogOf,
  presentIn,
  declaredPart,
  withoutDeclared,
  declares,
  entriesOf,
  booleansLeft,
  differsFrom,
  idAttributes,
  keptParameters,
  leftNew,
  secretLists,
  ignoredEmptyPermissions,
  turnedOffForeign,
  isNamed,
  declaredByLeaving,
  unrestoredParameters,
  heldBySiblings,
  type UndoTarget,
  parametersOf,
  priorScalars,
  type HolderShare,
  splitByHolder,
  stillIn,
  handOver,
  changedBy,
  scalarsToRestore,
  withoutDeclaredBooleans,
  withoutForeign,
  withoutSecrets,
  allShares,
  scalarIn,
  writtenScalars,
  type WrittenScalar,
  stillRestorable,
  type WrittenScalars,
} from './lakeformation-data-lake-settings/ownership.js';
import {
  describeIds,
  refusedPrincipal,
  shownId,
} from './lakeformation-data-lake-settings/entry-text.js';
import {
  readSettings,
  serialized,
  unmodelledIn,
} from './lakeformation-data-lake-settings/settings-calls.js';

/** The id CloudFormation gives the one stack that may manage the booleans. */
const BOOLEAN_OWNER_ID = 'main';

export const DATA_LAKE_SETTINGS_KEPT_REASON =
  'data lake settings that cdkd did not add, or that the template had dropped, stay in place';

/**
 * The APPEND mode of the type, which Cloud Control's handler refuses outside CloudFormation. A
 * Region has one settings object that its stacks share, so every write merges into the live one.
 * `MutationType: REPLACE` stays on Cloud Control.
 */
export class LakeFormationDataLakeSettingsProvider implements ResourceProvider {
  private client: LakeFormationClient | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('LakeFormationDataLakeSettingsProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::LakeFormation::DataLakeSettings',
      new Set([
        'Admins',
        'AllowExternalDataFiltering',
        'AllowFullTableExternalDataAccess',
        'AuthorizedSessionTagValueList',
        'CreateDatabaseDefaultPermissions',
        'CreateTableDefaultPermissions',
        'ExternalDataFilteringAllowList',
        'MutationType',
        'Parameters',
        'ReadOnlyAdmins',
        'TrustedResourceOwners',
      ]),
    ],
  ]);

  /** A removed property stays in the live settings, as in CloudFormation, with a warning. */
  removalHandledInUpdate = new Map<string, ReadonlySet<string>>([
    [
      'AWS::LakeFormation::DataLakeSettings',
      new Set([
        'Admins',
        'AllowExternalDataFiltering',
        'AllowFullTableExternalDataAccess',
        'AuthorizedSessionTagValueList',
        'CreateDatabaseDefaultPermissions',
        'CreateTableDefaultPermissions',
        'ExternalDataFilteringAllowList',
        'MutationType',
        'Parameters',
        'ReadOnlyAdmins',
        'TrustedResourceOwners',
      ]),
    ],
  ]);

  /**
   * `verifyDelayMs` outlasts another writer's gap between its read and its write, so the read that
   * ends the loop sees whether that write dropped this one.
   */
  writeLoop = {
    maxAttempts: 12,
    conflictDelayMs: 300,
    verifyDelayMs: 1_000,
    sleep: (ms: number): Promise<void> => deadlineSleep(ms),
  };

  private getClient(): LakeFormationClient {
    this.client ??= new LakeFormationClient({
      ...ambientClientDefaults(),
      ...(this.providerRegion && { region: this.providerRegion }),
    });
    return this.client;
  }

  private async read(catalogId: string): Promise<DataLakeSettings> {
    const settings = await readSettings(this.getClient(), catalogId);
    if (settings === undefined) {
      throw new Error('Lake Formation returned no data lake settings');
    }
    return settings;
  }

  private settingsRefusal(logicalId: string, what: string, physicalId?: string): ProvisioningError {
    return markNonRetryable(
      new ProvisioningError(
        safeMsg`Data lake settings ${logicalId}: ${what}. Nothing was changed.`,
        DATA_LAKE_SETTINGS_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  private wrapSettingsError(
    mask: MaskerFn,
    error: unknown,
    verb: string,
    logicalId: string,
    physicalId: string | undefined
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(
        safeMsg`Failed to ${verb} data lake settings ${logicalId}: ${text}`,
        DATA_LAKE_SETTINGS_TYPE,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const unknown = refusedPrincipal(error);
    const hint =
      unknown === undefined
        ? ''
        : safeMsg` The template names ${mask(unknown)}, which IAM does not have.`;
    return markRedactedCause(build(mask(`${failure.summary}${hint}`)));
  }

  refuseCreate(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>
  ): void {
    this.refuseUnusable(logicalId, properties);
  }

  private refuseUnusable(
    logicalId: string,
    properties: Record<string, unknown>,
    physicalId?: string
  ): void {
    const mode = properties['MutationType'];
    if (mode != null && mode !== 'APPEND') {
      throw this.settingsRefusal(
        logicalId,
        isReplaceMode(properties)
          ? 'MutationType REPLACE is written through Cloud Control only. Drop --prefer-sdk-route for it, or declare it under a new logical id if this one was another resource before'
          : 'MutationType must be APPEND or REPLACE',
        physicalId
      );
    }
    const malformed = malformedProperty(properties);
    if (malformed !== undefined) {
      throw this.settingsRefusal(
        logicalId,
        `${malformed} does not have the shape it needs`,
        physicalId
      );
    }
  }

  /**
   * Reads, merges and writes until a read taken after the last write shows nothing left to do.
   * Returns what its writes added; a failure takes those additions out again before it throws.
   */
  private async converge(
    catalogId: string,
    plan: (live: DataLakeSettings, wrote: boolean) => Plan,
    dropDead: (arn: string) => boolean,
    undoFor?: UndoTarget
  ): Promise<{
    last: DataLakeSettings;
    added: AddedSettings;
    scalars: WrittenScalars;
  }> {
    const { maxAttempts, conflictDelayMs, verifyDelayMs, sleep } = this.writeLoop;
    const lock = `${this.providerRegion ?? ''}|${catalogId}`;
    let added: AddedSettings = {};
    let unanswered: AddedSettings = {};
    const scalars = new Map<string, WrittenScalar>();
    let unansweredScalars: WrittenScalars = new Map();
    let wrote = false;
    let lastError: unknown;
    let warnedOfLoss = false;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        throwIfDeadlineExpired(lastError);
        const step = await serialized(lock, async () => {
          let live: DataLakeSettings;
          try {
            live = await this.read(catalogId);
          } catch (error) {
            // Failing here would report a write that landed as one that did not.
            if (!wrote || !readsStatusAgain(error, this.logger, 'data lake settings')) throw error;
            lastError = error;
            return { wait: 'conflict' };
          }
          // A write whose answer was lost: what it added is there now.
          added = unionAdded(added, presentIn(live, unanswered));
          for (const [name, scalar] of unansweredScalars) {
            if (scalarIn(live, name) === scalar.value) scalars.set(name, scalar);
          }
          unanswered = {};
          unansweredScalars = new Map();
          const planned = plan(live, wrote);
          if (!planned.changed) return { done: live };
          throwIfDeadlineExpired(lastError);
          const lost = unmodelledIn(live);
          if (lost.length > 0 && !warnedOfLoss) {
            warnedOfLoss = true;
            this.logger.warn(
              safeMsg`The data lake settings of this Region hold ${lost.join(', ')}, which this version of cdkd does not know. Lake Formation replaces the whole object on every write, so this write can reset it: check it in Lake Formation afterwards, and upgrade cdkd.`
            );
          }
          try {
            await this.getClient().send(
              new PutDataLakeSettingsCommand({
                CatalogId: catalogId,
                DataLakeSettings: planned.next,
              })
            );
          } catch (error) {
            lastError = error;
            if (errorNamed(error, 'ConcurrentModificationException')) return { wait: 'conflict' };
            if (isAmbiguousOutcomeError(error) || isTransientServerError(error)) {
              unanswered = planned.added;
              unansweredScalars = writtenScalars(live, planned);
              wrote = true;
              return { wait: 'conflict' };
            }
            const dead = refusedPrincipal(error);
            if (dead !== undefined && dropDead(dead)) return { wait: undefined };
            throw error;
          }
          added = unionAdded(added, planned.added);
          for (const [name, scalar] of writtenScalars(live, planned)) scalars.set(name, scalar);
          wrote = true;
          lastError = undefined;
          return { wait: 'verify' };
        });
        if (step.done !== undefined) {
          throwIfDeadlineExpired(lastError);
          return { last: step.done, added, scalars };
        }
        if (step.wait === 'verify') await sleep(verifyDelayMs);
        if (step.wait === 'conflict') {
          await sleep(conflictDelayMs * attempt * (0.5 + Math.random()));
        }
      }
      if (lastError !== undefined && !errorNamed(lastError, 'ConcurrentModificationException')) {
        throw lastError;
      }
      throw markNonRetryable(
        new Error(
          'another writer kept changing the data lake settings of this Region; run the command again when it is done'
        )
      );
    } catch (error) {
      if (undoFor !== undefined && wrote) {
        const taken = unionAdded(added, unanswered);
        await continueAfterDeadline(() =>
          this.undo(undoFor, lock, new Map([...scalars, ...unansweredScalars]), taken)
        );
      }
      throw error;
    }
  }

  /**
   * Takes out what a failed write added and puts back the scalar values it changed, except what
   * another resource of the stack declares: that one found it there and added nothing.
   */
  private async undo(
    target: UndoTarget,
    lock: string,
    written: Map<string, WrittenScalar>,
    added: AddedSettings
  ): Promise<void> {
    const { maxAttempts, conflictDelayMs, verifyDelayMs, sleep } = this.writeLoop;
    let lastError: unknown;
    let undone = false;
    const { logicalId } = target;
    const catalogId = catalogOf(target.physicalId);
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const settled = await serialized(lock, async () => {
          const live = await this.read(catalogId);
          if (!undone) {
            // Somebody changed it since: it stays, whatever a retry reads.
            for (const [name, { value }] of written) {
              if (scalarIn(live, name) !== value) written.delete(name);
            }
          }
          const { mine, own, shares } = heldBySiblings(added, written, target);
          const { next, changed } = planSettings(
            live,
            priorScalars(live, own),
            removalOf(mine),
            mine
          );
          if (!changed) {
            handOver(stillIn(live, shares), logicalId);
            const stuck = leftNew(live, own);
            if (stuck.length > 0) {
              this.logger.warn(
                safeMsg`Data lake settings ${logicalId}: a failed write set ${stuck.join(', ')}, which the Region did not have before, and cdkd does not take it out. Review it in Lake Formation.`
              );
            }
            return true;
          }
          await this.getClient().send(
            new PutDataLakeSettingsCommand({ CatalogId: catalogId, DataLakeSettings: next })
          );
          undone = true;
          return false;
        });
        if (settled) return;
        await sleep(verifyDelayMs);
      } catch (error) {
        lastError = error;
        if (
          !errorNamed(error, 'ConcurrentModificationException') &&
          !readsStatusAgain(error, this.logger, 'data lake settings')
        )
          break;
        await sleep(conflictDelayMs * attempt * (0.5 + Math.random()));
      }
    }
    this.logger.debug(safeMsg`Undo failed: ${describeAwsFailure(lastError).summary}`);
    this.logger.warn(
      'cdkd could not take back data lake settings that a failed write had changed. Review the ' +
        'data lake administrators and settings of this Region in the Lake Formation console: ' +
        'entries this resource declares may still be there.'
    );
  }

  private deadPrincipalError(
    mask: MaskerFn,
    logicalId: string,
    arn: string,
    physicalId?: string
  ): Error {
    return markNonRetryable(
      new ProvisioningError(
        mask(
          safeMsg`Data lake settings ${logicalId}: the settings of this Region name ${mask(arn)}, which no longer exists in IAM, and Lake Formation refuses every change until that entry is gone. This resource did not add that entry, so cdkd leaves it: remove it (Lake Formation console, "Administrative roles and tasks"), then run the command again.`
        ),
        DATA_LAKE_SETTINGS_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  async create(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    this.refuseUnusable(logicalId, properties);
    this.logger.debug(safeMsg`Creating data lake settings ${logicalId}`);
    try {
      const region = this.providerRegion ?? (await this.getClient().config.region());
      const { accountId } = await getAccountInfo(region);
      const { last, added, scalars } = await this.converge(
        accountId,
        (live) => planSettings(live, properties, removalOf({}), {}),
        (arn) => {
          if (declares(properties, arn)) return false;
          throw this.deadPrincipalError(mask, logicalId, arn);
        },
        { logicalId, physicalId: accountId, mask }
      );
      this.warnNotAdded(logicalId, properties, {}, last, added, mask);
      this.warnTurnedOff(logicalId, {}, scalars);
      this.warnEmptyPermissions(logicalId, properties, last);
      const unique = declaresBoolean(properties) ? BOOLEAN_OWNER_ID : randomUUID();
      const physicalId = `${accountId}|${unique}`;
      return {
        physicalId,
        attributes: {
          ...idAttributes(physicalId),
          ...ownershipAttributes(
            this.recordable(
              logicalId,
              { all: added, last: { added, changed: changedBy(scalars, {}) } },
              mask
            )
          ),
        },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'create', logicalId, undefined);
    }
  }

  /** `owned` holds what this write and earlier ones added. */
  private warnNotAdded(
    logicalId: string,
    properties: Record<string, unknown>,
    previous: Record<string, unknown>,
    live: DataLakeSettings,
    owned: AddedSettings,
    mask: MaskerFn
  ): void {
    const there: Array<readonly [string, readonly string[]]> = LIST_KEYS.flatMap((key) => {
      const held = new Set(liveEntries(live, key).map((entry) => entry.id));
      const before = recordedIds(previous, key);
      const ids = [...recordedIds(properties, key)].filter(
        (id) => held.has(id) && !before.has(id) && owned[key]?.includes(id) !== true
      );
      return ids.length > 0 ? [[key, ids] as const] : [];
    });
    const booleans = BOOLEAN_KEYS.filter(
      (key) =>
        declaredBoolean(properties, key) === true &&
        declaredBoolean(previous, key) !== true &&
        live[key] === true &&
        owned.Booleans?.includes(key) !== true
    );
    if (booleans.length > 0) there.push(['already on', booleans]);
    if (there.length === 0) return;
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: the Region already had ${describeIds(there, mask)}. This resource did not add them, so destroying it leaves them. If an interrupted deploy of this stack added them, remove them yourself after the destroy.`
      )
    );
  }

  private warnAddedAgain(
    logicalId: string,
    previous: Record<string, unknown>,
    added: AddedSettings,
    mask: MaskerFn
  ): void {
    const again = Object.entries(declaredPart(added, previous));
    if (again.length === 0) return;
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: added again ${describeIds(again, mask)}, which something other than cdkd had taken out of the Region's settings. The template still declares them: remove them there if they must stay out.`
      )
    );
  }

  /** One switch serves the Region, so `false` also ends what another stack turned on. */
  private warnTurnedOff(logicalId: string, owned: AddedSettings, written: WrittenScalars): void {
    const off = turnedOffForeign(owned, written);
    if (off.length === 0) return;
    this.logger.warn(
      safeMsg`Data lake settings ${logicalId}: turned off ${off.join(' and ')}, which this resource had not turned on. Destroying it does not turn it on again.`
    );
  }

  /** A record names no secret, so an entry built from one cannot be claimed. */
  private recordable(
    logicalId: string,
    record: { readonly all: AddedSettings; readonly last?: LastWrite },
    mask: MaskerFn,
    untrackedBefore: readonly string[] = []
  ): Parameters<typeof ownershipAttributes>[0] {
    const secret = LIST_KEYS.filter((key) =>
      record.all[key]?.some((id) => shownId(id, mask) !== id)
    );
    if (secret.length > 0) {
      this.logger.warn(
        safeMsg`Data lake settings ${logicalId}: an entry of ${secret.join(' and ')} is built from a secret, so cdkd does not record that it added it. Destroying or rolling back leaves it: remove it in Lake Formation.`
      );
    }
    return {
      all: withoutSecrets(record.all, mask),
      ...(record.last !== undefined && {
        last: { ...record.last, added: withoutSecrets(record.last.added, mask) },
      }),
      untracked: [...new Set([...untrackedBefore, ...secret])],
    };
  }

  /** APPEND only adds, so an empty list cannot turn off "Use only IAM access control". */
  private warnEmptyPermissions(
    logicalId: string,
    properties: Record<string, unknown>,
    live: DataLakeSettings
  ): void {
    const ignored = ignoredEmptyPermissions(properties, live);
    if (ignored.length === 0) return;
    this.logger.warn(
      safeMsg`Data lake settings ${logicalId}: an empty ${ignored.join(' and ')} changes nothing with MutationType APPEND, as in CloudFormation, so new catalog objects keep the default grants the Region has. MutationType REPLACE sets an empty list.`
    );
  }

  async update(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    await this.assertRegion(logicalId, physicalId, context?.expectedRegion, 'pre-update');
    if (isReplaceMode(properties) !== isReplaceMode(previousProperties)) {
      // The failed update being reverted was refused right here, before any write.
      if (context?.previousIsAttempted) {
        const kept = recordedOwnershipKeys(context.recordedAttributes);
        const attributes = { ...idAttributes(physicalId), ...kept };
        return { physicalId, wasReplaced: false, attributes };
      }
      throw this.settingsRefusal(
        logicalId,
        'MutationType cannot change on an existing resource, as in CloudFormation. Keep the mode, or remove the resource, deploy, and declare it again with the other mode',
        physicalId
      );
    }
    this.refuseUnusable(logicalId, properties, physicalId);
    // A replay restores a template that this same id had, as an imported one can.
    if (
      context?.replayingState !== true &&
      declaresBoolean(properties) &&
      !declaresBoolean(previousProperties) &&
      !physicalId.endsWith(`|${BOOLEAN_OWNER_ID}`)
    ) {
      throw this.settingsRefusal(
        logicalId,
        `${BOOLEAN_KEYS.filter((key) => properties[key] != null).join(' and ')} cannot be added to a resource created without a boolean, as in CloudFormation: one resource per Region manages them. Declare them on a new resource (a new logical id)`,
        physicalId
      );
    }
    const recorded = readOwnership(context?.recordedAttributes);
    const target: UndoTarget = { logicalId, physicalId, mask };
    const replay = context?.replayingState === true;
    const rollback = replay && context.desiredFromAwsReadback !== true;
    // A failed update recorded nothing: the recorded write is an older deploy's.
    const reverted = rollback && !context?.previousIsAttempted ? recorded?.last : undefined;
    const changed = reverted?.changed ?? {};
    let restorable = changed;
    let dead: AddedSettings = {};
    let claim:
      | {
          owned: AddedSettings;
          takeBack: AddedSettings;
          mine: AddedSettings;
          shares: HolderShare[];
        }
      | undefined;
    const claimAt = (live: DataLakeSettings, wrote: boolean): void => {
      if (claim !== undefined && wrote) return;
      // An entry gone before cdkd's write is no longer cdkd's, whoever adds it next.
      const owned = presentIn(live, claim?.owned ?? recorded?.all ?? {});
      const takeBack = rollback
        ? withoutDeclared(commonAdded(reverted?.added ?? {}, owned), properties)
        : {};
      const split = splitByHolder(takeBack, logicalId, physicalId);
      claim = { owned, takeBack, ...split };
    };
    try {
      const { last, added, scalars } = await this.converge(
        catalogOf(physicalId),
        (live, wrote) => {
          claimAt(live, wrote);
          const { owned, mine, shares } = claim!;
          let wanted = properties;
          if (rollback) {
            // APPEND removed no entry, so one a rollback misses was taken out by somebody else.
            const left = [
              ...shares,
              ...booleansLeft(live, properties, previousProperties, restorable, target),
            ];
            wanted = scalarsToRestore(live, properties, previousProperties, restorable, left);
            // A value somebody changed before cdkd's write is theirs, whoever sets it next.
            if (!wrote) restorable = stillRestorable(restorable, wanted);
          }
          // Filtering the template or a sibling still declares outlives the last allowed account.
          const mayTurnOff = withoutDeclaredBooleans(
            splitByHolder(owned, logicalId, physicalId).mine,
            properties,
            true
          );
          return planSettings(live, wanted, removalOf(unionAdded(mine, dead)), mayTurnOff);
        },
        (arn) => {
          if (declares(properties, arn)) return false;
          const owned = claim?.owned ?? {};
          if (!isNamed(owned, arn) || isNamed(dead, arn)) {
            throw this.deadPrincipalError(mask, logicalId, arn, physicalId);
          }
          this.warnDead(logicalId, arn, mask);
          dead = unionAdded(dead, entriesOf(owned, arn));
          return true;
        },
        target
      );
      const { owned, takeBack, shares } = claim!;
      const left = booleansLeft(last, properties, previousProperties, changed, target);
      this.warnLeftForSibling(logicalId, left);
      handOver([...stillIn(last, shares), ...left], logicalId);
      // What is gone or off by now belongs to whoever brings it back, and a boolean a rollback
      // turned on again belongs to whoever had it on before.
      const kept = withoutRemoved(owned, removalOf(unionAdded(takeBack, dead)));
      const claimed = rollback ? withoutForeign(added, changed) : added;
      const all = presentIn(last, unionAdded(kept, claimed));
      const unrestored = rollback
        ? unrestoredParameters(last, properties, previousProperties, changed)
        : [];
      if (rollback) {
        this.warnNotPutBack(logicalId, properties, last, mask);
        this.warnUnrestored(logicalId, unrestored);
      } else {
        this.warnNotAdded(logicalId, properties, previousProperties, last, all, mask);
        this.warnTurnedOff(logicalId, owned, scalars);
        this.warnAddedAgain(logicalId, previousProperties, added, mask);
        this.warnEmptyPermissions(logicalId, properties, last);
      }
      this.warnKeptAfterRemoval(logicalId, properties, previousProperties, last, mask, unrestored);
      // A drift revert is no deploy, so it leaves the last one's part alone.
      const deployed = !replay && context?.desiredFromAwsReadback !== true;
      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          ...idAttributes(physicalId),
          ...ownershipAttributes(
            this.recordable(
              logicalId,
              { all, ...(deployed && { last: { added, changed: changedBy(scalars, owned) } }) },
              mask,
              recorded?.untracked
            )
          ),
        },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'update', logicalId, physicalId);
    }
  }

  private warnUnrestored(logicalId: string, names: readonly string[]): void {
    if (names.length === 0) return;
    this.logger.warn(
      safeMsg`Data lake settings ${logicalId}: the reverted deploy changed ${names.join(', ')}, which the restored template does not declare. cdkd records no value it replaced, so the rollback leaves the deploy's value: set the old one in Lake Formation.`
    );
  }

  private warnNotPutBack(
    logicalId: string,
    properties: Record<string, unknown>,
    live: DataLakeSettings,
    mask: MaskerFn
  ): void {
    const { missing, differ } = differsFrom(live, properties);
    if (missing.length === 0 && differ.length === 0) return;
    const parts = [
      ...(missing.length > 0 ? [`${describeIds(missing, mask)} (missing)`] : []),
      ...(differ.length > 0 ? [`${differ.join(', ')} (another value)`] : []),
    ].join('; ');
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: the Region's settings differ from the restored template: ${parts}. The rollback left it, because the reverted deploy did not cause it or another resource of this stack declares it. ${proseQuoted(cdkdRemedy('cdkd drift', '--revert'))} applies the template.`
      )
    );
  }

  private warnLeftForSibling(logicalId: string, left: readonly HolderShare[]): void {
    const names = [...new Set(left.flatMap(({ changed }) => Object.keys(changed ?? {})))];
    if (names.length === 0) return;
    this.logger.warn(
      safeMsg`Data lake settings ${logicalId}: the rollback left ${names.join(', ')} as the reverted deploy set it, because another resource of this stack declares it. If that resource is rolled back too, check the value.`
    );
  }

  private warnDead(logicalId: string, arn: string, mask: MaskerFn): void {
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: removing ${mask(arn)}, which an earlier deploy of this resource added and IAM no longer has. Lake Formation refuses every change while it is listed.`
      )
    );
  }

  private warnKeptAfterRemoval(
    logicalId: string,
    properties: Record<string, unknown>,
    previous: Record<string, unknown>,
    live: DataLakeSettings,
    mask: MaskerFn,
    named: readonly string[]
  ): void {
    const kept: Array<readonly [string, readonly string[]]> = LIST_KEYS.flatMap((key) => {
      const now = recordedIds(properties, key);
      const held = new Set(liveEntries(live, key).map((entry) => entry.id));
      const ids = [...recordedIds(previous, key)].filter((id) => !now.has(id) && held.has(id));
      return ids.length > 0 ? [[key, ids] as const] : [];
    });
    const booleans = BOOLEAN_KEYS.filter(
      (key) =>
        declaredBoolean(previous, key) === true && properties[key] == null && live[key] === true
    );
    if (booleans.length > 0) kept.push(['still on', booleans]);
    const parameters = keptParameters(properties, previous, live, named);
    if (parameters.length > 0) kept.push(['Parameters', parameters]);
    if (kept.length === 0) return;
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: no longer declared but still in the Region's settings: ${describeIds(kept, mask)}. MutationType APPEND only adds, as in CloudFormation. Remove them in Lake Formation if nothing needs them.`
      )
    );
  }

  async delete(
    logicalId: string,
    physicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    await this.assertRegion(logicalId, physicalId, context?.expectedRegion, 'pre-delete');
    const recorded = readOwnership(context?.recordedAttributes);
    let start: { owned: AddedSettings; mine: AddedSettings; shares: HolderShare[] } | undefined;
    const superseded = context?.supersededCopy === true;
    const startAt = (current: DataLakeSettings, wrote: boolean): void => {
      if (start !== undefined && wrote) return;
      // Settled by cdkd's own write: what somebody adds during a retry is theirs.
      const owned = presentIn(current, start?.owned ?? recorded?.all ?? {});
      const { mine, shares } = splitByHolder(
        declaredPart(owned, properties),
        logicalId,
        physicalId,
        superseded
      );
      // What the template dropped stays; a record of this stack that declares it takes it over.
      const dropped = splitByHolder(
        withoutDeclared(owned, properties ?? {}),
        logicalId,
        physicalId,
        superseded
      );
      // What moved to a resource that this operation deletes too has no holder left.
      const moved = declaredByLeaving(dropped.mine, logicalId, physicalId);
      start = {
        owned,
        mine: unionAdded(mine, moved),
        shares: [...shares, ...dropped.shares],
      };
    };
    let dead: AddedSettings = {};
    let keptAllowList = false;
    let live: DataLakeSettings;
    try {
      ({ last: live } = await this.converge(
        catalogOf(physicalId),
        (current, wrote) => {
          startAt(current, wrote);
          const { owned, mine, shares } = start!;
          const plan = planSettings(
            current,
            undefined,
            removalOf(unionAdded(mine, dead)),
            withoutRemoved(owned, removalOf(allShares(shares)))
          );
          keptAllowList = plan.keptAllowList;
          return plan;
        },
        (arn) => {
          const owned = start?.owned ?? {};
          if (!isNamed(owned, arn) || isNamed(dead, arn)) {
            throw this.deadPrincipalError(mask, logicalId, arn, physicalId);
          }
          this.warnDead(logicalId, arn, mask);
          dead = unionAdded(dead, entriesOf(owned, arn));
          return true;
        }
      ));
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'delete', logicalId, physicalId);
    }
    const { owned, shares } = start!;
    handOver(stillIn(live, shares), logicalId, superseded);
    const passedOn = allShares(shares);
    const left = this.warnLeft(logicalId, properties, owned, recorded, passedOn, live, mask);
    if (!left && !keptAllowList) return;
    return { outcome: 'deleted', leftInPlace: DATA_LAKE_SETTINGS_KEPT_REASON };
  }

  private warnLeft(
    logicalId: string,
    properties: Record<string, unknown> | undefined,
    owned: AddedSettings,
    recorded: OwnershipRecord | undefined,
    passedOn: AddedSettings,
    live: DataLakeSettings,
    mask: MaskerFn
  ): boolean {
    const still = presentIn(live, {
      ...Object.fromEntries(LIST_KEYS.map((key) => [key, [...recordedIds(properties, key)]])),
      Booleans: BOOLEAN_KEYS.filter((key) => declaredBoolean(properties, key) === true),
    });
    const declaredLeft = withoutRemoved(still, removalOf(passedOn));
    if (Object.keys(declaredLeft).length > 0) {
      const why =
        recorded === undefined
          ? 'cdkd has no record of who added them (an imported resource, or a state record without that information)'
          : 'cdkd did not add them, or something else still needs them';
      this.logger.warn(
        mask(
          safeMsg`Data lake settings ${logicalId}: left in the Region's settings: ${describeIds(Object.entries(declaredLeft), mask)}. ${why}. Remove them in Lake Formation if nothing needs them.`
        )
      );
    }
    const parameters = Object.keys(parametersOf(properties));
    if (parameters.length > 0) {
      this.logger.warn(
        safeMsg`Data lake settings ${logicalId}: the Parameters ${parameters.join(', ')} keep their values, as in CloudFormation.`
      );
    }
    const dropped = presentIn(
      live,
      withoutRemoved(withoutDeclared(owned, properties ?? {}), removalOf(passedOn))
    );
    if (Object.keys(dropped).length > 0) {
      this.logger.warn(
        mask(
          safeMsg`Data lake settings ${logicalId}: an earlier deploy added ${describeIds(Object.entries(dropped), mask)}, and the template no longer declared them, so they stay, as in CloudFormation. Remove them in Lake Formation if nothing needs them.`
        )
      );
    }
    const untracked = secretLists(recorded, properties);
    if (untracked.length > 0) {
      this.logger.warn(
        safeMsg`Data lake settings ${logicalId}: an entry of ${untracked.join(' and ')} that was built from a secret may still be there, because cdkd does not record such an entry. Remove it in Lake Formation if nothing needs it.`
      );
    }
    return (
      [declaredLeft, dropped].some((left) => Object.keys(left).length > 0) || untracked.length > 0
    );
  }

  private async assertRegion(
    logicalId: string,
    physicalId: string,
    expected: string | undefined,
    phase: 'pre-update' | 'pre-delete'
  ): Promise<void> {
    if (expected === undefined) return;
    assertRegionMatch(
      await this.getClient().config.region(),
      expected,
      DATA_LAKE_SETTINGS_TYPE,
      logicalId,
      physicalId,
      phase
    );
  }

  getAttribute(physicalId: string, _resourceType: string, attributeName: string): Promise<unknown> {
    return Promise.resolve(idAttributes(physicalId)[attributeName]);
  }

  getDriftUnknownPaths(): string[] {
    return ['MutationType'];
  }

  getDriftReadbackKeys(): readonly string[] {
    return [...LIST_KEYS, ...BOOLEAN_KEYS, 'Parameters'];
  }

  getDriftUnorderedPaths(): string[] {
    return [...LIST_KEYS];
  }

  /** Only what the record declares: the rest of the Region's settings belongs to others. */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    if (properties === undefined) return undefined;
    return declaredProjection(await this.read(catalogOf(physicalId)), properties);
  }

  /** The settings have no name; CloudFormation's id is the catalog alone. */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const known = input.knownPhysicalId;
    if (!known) return null;
    const [catalog, unique] = known.split('|');
    await this.read(catalog!);
    const id = unique ?? (declaresBoolean(input.properties) ? BOOLEAN_OWNER_ID : randomUUID());
    const physicalId = `${catalog}|${id}`;
    return { physicalId, attributes: idAttributes(physicalId) };
  }
}
