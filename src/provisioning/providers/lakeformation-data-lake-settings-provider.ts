import { randomUUID } from 'node:crypto';
import {
  GetDataLakeSettingsCommand,
  LakeFormationClient,
  PutDataLakeSettingsCommand,
  type DataLakeSettings,
} from '@aws-sdk/client-lakeformation';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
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
import { otherSurvivingRecordsOfType, recordSurvivorMovedId } from '../surviving-holders.js';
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
import type { ResourceState } from '../../types/state.js';
import {
  BOOLEAN_KEYS,
  DATA_LAKE_SETTINGS_TYPE,
  LIST_KEYS,
  declaredBoolean,
  declaredParameters,
  declaredProjection,
  isReplaceMode,
  liveEntries,
  malformedProperty,
  ownershipAttribute,
  planSettings,
  readOwnership,
  recordedIds,
  removalOf,
  unionAdded,
  withoutRemoved,
  type AddedSettings,
  type BooleanKey,
  type ListKey,
  type OwnershipRecord,
  type Plan,
} from './lakeformation-data-lake-settings/settings-merge.js';

/** The id CloudFormation gives the one stack that may manage the booleans. */
const BOOLEAN_OWNER_ID = 'main';

export const DATA_LAKE_SETTINGS_KEPT_REASON =
  'data lake settings that this resource declares but cdkd did not add stay in place';

/** One write at a time per Region: the API replaces the whole object and takes no version. */
const regionWrites = new Map<string, Promise<unknown>>();

async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
  const turn = (regionWrites.get(key) ?? Promise.resolve()).then(run, run);
  regionWrites.set(
    key,
    turn.catch(() => undefined)
  );
  return turn;
}

function catalogOf(physicalId: string): string {
  return physicalId.split('|')[0]!;
}

function idAttributes(physicalId: string): Record<string, string> {
  const [catalog, unique] = physicalId.split('|');
  return { CatalogId: catalog!, ...(unique !== undefined && { UniqueId: unique }) };
}

function declaresBoolean(properties: Readonly<Record<string, unknown>>): boolean {
  return BOOLEAN_KEYS.some((key) => properties[key] != null);
}

function describeIds(entries: ReadonlyArray<readonly [string, readonly string[]]>): string {
  return entries.map(([key, ids]) => `${key}: ${ids.join(', ')}`).join('; ');
}

/** The principal in Lake Formation's refusal of settings that name an identity IAM lacks. */
function refusedPrincipal(error: unknown): string | undefined {
  if (!errorNamed(error, 'InvalidInputException')) return undefined;
  return /Invalid principal, arn: (\S+)/.exec(describeAwsFailure(error).detail)?.[1];
}

function principalIn(added: AddedSettings, arn: string): boolean {
  return LIST_KEYS.some((key) => added[key]?.includes(arn));
}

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
    maxAttempts: 8,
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
    const { DataLakeSettings: settings } = await this.getClient().send(
      new GetDataLakeSettingsCommand({ CatalogId: catalogId })
    );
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
        : safeMsg` The template names ${unknown}, which IAM does not have.`;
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
          ? 'MutationType REPLACE is written through Cloud Control only; drop --prefer-sdk-route for it'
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
    plan: (live: DataLakeSettings, added: AddedSettings) => Plan,
    dropDead: (arn: string) => boolean,
    declared?: Readonly<Record<string, unknown>>
  ): Promise<{ first: DataLakeSettings; last: DataLakeSettings; added: AddedSettings }> {
    const { maxAttempts, conflictDelayMs, verifyDelayMs, sleep } = this.writeLoop;
    const lock = `${this.providerRegion ?? ''}|${catalogId}`;
    let first: DataLakeSettings | undefined;
    let added: AddedSettings = {};
    let unanswered: AddedSettings = {};
    let wrote = false;
    let lastError: unknown;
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
          first ??= live;
          // A write whose answer was lost: what it added is there now.
          added = unionAdded(added, presentIn(live, unanswered));
          unanswered = {};
          const planned = plan(live, added);
          if (!planned.changed) return { done: live };
          throwIfDeadlineExpired(lastError);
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
              wrote = true;
              return { wait: 'conflict' };
            }
            const dead = refusedPrincipal(error);
            if (dead !== undefined && dropDead(dead)) return { wait: undefined };
            throw error;
          }
          added = unionAdded(added, planned.added);
          wrote = true;
          return { wait: 'verify' };
        });
        if (step.done !== undefined) {
          throwIfDeadlineExpired(lastError);
          return { first: first!, last: step.done, added };
        }
        if (step.wait === 'verify') await sleep(verifyDelayMs);
        if (step.wait === 'conflict') {
          await sleep(conflictDelayMs * attempt * (0.5 + Math.random()));
        }
      }
      throw markNonRetryable(
        new Error(
          'another writer kept changing the data lake settings of this Region; run the command again when it is done'
        )
      );
    } catch (error) {
      if (declared !== undefined && wrote) {
        const taken = unionAdded(added, unanswered);
        await continueAfterDeadline(() => this.undo(catalogId, lock, first!, declared, taken));
      }
      throw error;
    }
  }

  /** Takes out what a failed write added and puts back the scalar values it changed. */
  private async undo(
    catalogId: string,
    lock: string,
    first: DataLakeSettings,
    declared: Readonly<Record<string, unknown>>,
    added: AddedSettings
  ): Promise<void> {
    const { maxAttempts, conflictDelayMs, verifyDelayMs, sleep } = this.writeLoop;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const settled = await serialized(lock, async () => {
          const live = await this.read(catalogId);
          const { next, changed } = planSettings(
            live,
            priorScalars(first, live, declared),
            removalOf(added),
            added
          );
          if (!changed) return true;
          await this.getClient().send(
            new PutDataLakeSettingsCommand({ CatalogId: catalogId, DataLakeSettings: next })
          );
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

  private deadPrincipalError(logicalId: string, arn: string, physicalId?: string): Error {
    return markNonRetryable(
      new ProvisioningError(
        safeMsg`Data lake settings ${logicalId}: the settings of this Region name ${arn}, which no longer exists in IAM, and Lake Formation refuses every change until that entry is gone. This resource did not add it, so cdkd leaves it: remove it (Lake Formation console, "Administrative roles and tasks"), then run the command again.`,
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
      const { first, last, added } = await this.converge(
        accountId,
        (live) => planSettings(live, properties, removalOf({}), {}),
        (arn) => {
          if (declares(properties, arn)) return false;
          throw this.deadPrincipalError(logicalId, arn);
        },
        properties
      );
      this.warnAlreadyThere(logicalId, properties, first, added, mask);
      this.warnEmptyPermissions(logicalId, properties, last);
      const unique = declaresBoolean(properties) ? BOOLEAN_OWNER_ID : randomUUID();
      const physicalId = `${accountId}|${unique}`;
      return {
        physicalId,
        attributes: {
          ...idAttributes(physicalId),
          ...ownershipAttribute(withoutSecrets({ all: added, last: added }, mask)),
        },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'create', logicalId, undefined);
    }
  }

  private warnAlreadyThere(
    logicalId: string,
    properties: Record<string, unknown>,
    before: DataLakeSettings,
    added: AddedSettings,
    mask: MaskerFn
  ): void {
    const there = LIST_KEYS.flatMap((key) => {
      const live = new Set(liveEntries(before, key).map((entry) => entry.id));
      const ids = [...recordedIds(properties, key)].filter(
        (id) => live.has(id) && added[key]?.includes(id) !== true
      );
      return ids.length > 0 ? [[key, ids] as const] : [];
    });
    const booleans = BOOLEAN_KEYS.filter(
      (key) => declaredBoolean(properties, key) === true && before[key] === true
    );
    if (booleans.length > 0) there.push(['already on' as ListKey, booleans]);
    if (there.length === 0) return;
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: the Region already had ${describeIds(there)}. This resource did not add them, so destroying it leaves them. If an interrupted deploy of this stack added them, remove them yourself after the destroy.`
      )
    );
  }

  /** APPEND only adds, so an empty list cannot turn off "Use only IAM access control". */
  private warnEmptyPermissions(
    logicalId: string,
    properties: Record<string, unknown>,
    live: DataLakeSettings
  ): void {
    const ignored = (
      ['CreateDatabaseDefaultPermissions', 'CreateTableDefaultPermissions'] as const
    ).filter((key) => {
      const value = properties[key];
      return Array.isArray(value) && value.length === 0 && liveEntries(live, key).length > 0;
    });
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
      throw this.settingsRefusal(
        logicalId,
        'MutationType cannot change on an existing resource, as in CloudFormation. Keep the mode, or remove the resource, deploy, and declare it again with the other mode',
        physicalId
      );
    }
    this.refuseUnusable(logicalId, properties, physicalId);
    if (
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
    let owned = recorded?.all ?? {};
    // A rollback takes back what the write it reverts added, and nothing older.
    const takeBack =
      context?.replayingState === true && context.desiredFromAwsReadback !== true
        ? withoutDeclared(recorded?.last ?? {}, properties)
        : {};
    const { mine, shares } = splitByHolder(takeBack, logicalId, physicalId);
    let removal = mine;
    try {
      const { last, added } = await this.converge(
        catalogOf(physicalId),
        (live) => planSettings(live, properties, removalOf(removal), owned),
        (arn) => {
          if (declares(properties, arn)) return false;
          if (!principalIn(owned, arn)) throw this.deadPrincipalError(logicalId, arn, physicalId);
          this.warnDead(logicalId, arn, mask);
          removal = unionAdded(removal, deadEntry(owned, arn));
          return true;
        },
        properties
      );
      owned = withoutRemoved(owned, removalOf(unionAdded(removal, takeBack)));
      handOver(shares);
      this.warnKeptAfterRemoval(logicalId, properties, previousProperties, last, mask);
      this.warnEmptyPermissions(logicalId, properties, last);
      return {
        physicalId,
        wasReplaced: false,
        attributes: {
          ...idAttributes(physicalId),
          ...ownershipAttribute(
            withoutSecrets({ all: unionAdded(owned, added), last: added }, mask)
          ),
        },
      };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'update', logicalId, physicalId);
    }
  }

  private warnDead(logicalId: string, arn: string, mask: MaskerFn): void {
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: removing ${arn}, which an earlier deploy of this resource added and IAM no longer has. Lake Formation refuses every change while it is listed.`
      )
    );
  }

  private warnKeptAfterRemoval(
    logicalId: string,
    properties: Record<string, unknown>,
    previous: Record<string, unknown>,
    live: DataLakeSettings,
    mask: MaskerFn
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
    const parameters = Object.keys(parametersOf(previous)).filter(
      (name) =>
        parametersOf(properties)[name] === undefined && live.Parameters?.[name] !== undefined
    );
    if (parameters.length > 0) kept.push(['Parameters', parameters]);
    if (kept.length === 0) return;
    this.logger.warn(
      mask(
        safeMsg`Data lake settings ${logicalId}: no longer declared but still in the Region's settings: ${describeIds(kept)}. MutationType APPEND only adds, as in CloudFormation. Remove them in Lake Formation if nothing needs them.`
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
    const owned = recorded?.all ?? {};
    const { mine, shares } = splitByHolder(declaredPart(owned, properties), logicalId, physicalId);
    let removal = mine;
    let keptAllowList = false;
    let live: DataLakeSettings;
    try {
      ({ last: live } = await this.converge(
        catalogOf(physicalId),
        (current) => {
          const plan = planSettings(current, undefined, removalOf(removal), owned);
          keptAllowList = plan.keptAllowList;
          return plan;
        },
        (arn) => {
          if (!principalIn(owned, arn)) throw this.deadPrincipalError(logicalId, arn, physicalId);
          this.warnDead(logicalId, arn, mask);
          removal = unionAdded(removal, deadEntry(owned, arn));
          return true;
        }
      ));
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapSettingsError(mask, error, 'delete', logicalId, physicalId);
    }
    handOver(shares);
    const passedOn = shares.map(({ share }) => share).reduce(unionAdded, {});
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
          safeMsg`Data lake settings ${logicalId}: left in the Region's settings: ${describeIds(Object.entries(declaredLeft))}. ${why}. Remove them in Lake Formation if nothing needs them.`
        )
      );
    }
    const parameters = Object.keys(parametersOf(properties));
    if (parameters.length > 0) {
      this.logger.warn(
        safeMsg`Data lake settings ${logicalId}: the Parameters ${parameters.join(', ')} keep their values, as in CloudFormation.`
      );
    }
    const dropped = presentIn(live, withoutDeclared(owned, properties ?? {}));
    if (Object.keys(dropped).length > 0) {
      this.logger.warn(
        mask(
          safeMsg`Data lake settings ${logicalId}: an earlier deploy added ${describeIds(Object.entries(dropped))}, and the template no longer declared them, so they stay, as in CloudFormation. Remove them in Lake Formation if nothing needs them.`
        )
      );
    }
    return Object.keys(declaredLeft).length > 0 || Object.keys(dropped).length > 0;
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

function presentIn(live: DataLakeSettings, added: AddedSettings): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', readonly string[]>> = {};
  for (const key of LIST_KEYS) {
    const held = new Set(liveEntries(live, key).map((entry) => entry.id));
    const ids = (added[key] ?? []).filter((id) => held.has(id));
    if (ids.length > 0) out[key] = ids;
  }
  const on = (added.Booleans ?? []).filter((key) => live[key as BooleanKey] === true);
  if (on.length > 0) out.Booleans = on;
  return out;
}

/** The part of `added` that `properties` still names; a boolean counts only while it is on. */
function declaredPart(
  added: AddedSettings,
  properties: Readonly<Record<string, unknown>> | undefined
): AddedSettings {
  const out: Partial<Record<ListKey | 'Booleans', readonly string[]>> = {};
  for (const key of LIST_KEYS) {
    const named = recordedIds(properties, key);
    const ids = (added[key] ?? []).filter((id) => named.has(id));
    if (ids.length > 0) out[key] = ids;
  }
  const on = (added.Booleans ?? []).filter(
    (key) => declaredBoolean(properties, key as BooleanKey) === true
  );
  if (on.length > 0) out.Booleans = on;
  return out;
}

function withoutDeclared(
  added: AddedSettings,
  properties: Readonly<Record<string, unknown>>
): AddedSettings {
  return withoutRemoved(added, removalOf(declaredPart(added, properties)));
}

function declares(properties: Readonly<Record<string, unknown>>, arn: string): boolean {
  return LIST_KEYS.some((key) => recordedIds(properties, key).has(arn));
}

function deadEntry(owned: AddedSettings, arn: string): AddedSettings {
  return Object.fromEntries(
    LIST_KEYS.filter((key) => owned[key]?.includes(arn)).map((key) => [key, [arn]])
  );
}

function parametersOf(
  properties: Readonly<Record<string, unknown>> | undefined
): Record<string, string> {
  const parameters = declaredParameters(properties);
  return typeof parameters === 'object' ? parameters : {};
}

/** The booleans and Parameters a write set, at the values they had before it. */
function priorScalars(
  first: DataLakeSettings,
  live: DataLakeSettings,
  declared: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const prior: Record<string, unknown> = {};
  for (const key of BOOLEAN_KEYS) {
    const want = declaredBoolean(declared, key);
    const before = first[key] ?? false;
    if (want !== undefined && want !== before && (live[key] ?? false) === want) prior[key] = before;
  }
  const parameters = Object.entries(parametersOf(declared)).flatMap(([name, value]) => {
    const before = first.Parameters?.[name];
    return before !== undefined && before !== value && live.Parameters?.[name] === value
      ? [[name, before] as const]
      : [];
  });
  if (parameters.length > 0) prior['Parameters'] = Object.fromEntries(parameters);
  return prior;
}

interface HolderShare {
  readonly holder: string;
  readonly record: ResourceState;
  readonly share: AddedSettings;
}

/** Splits off what another record of this stack still declares; that record then answers for it. */
function splitByHolder(
  added: AddedSettings,
  logicalId: string,
  physicalId: string
): { mine: AddedSettings; shares: HolderShare[] } {
  let mine = added;
  const shares: HolderShare[] = [];
  for (const [holder, record] of otherSurvivingRecordsOfType(DATA_LAKE_SETTINGS_TYPE, logicalId)) {
    if (catalogOf(record.physicalId) !== catalogOf(physicalId)) continue;
    const share = declaredPart(mine, record.properties);
    if (Object.keys(share).length === 0) continue;
    shares.push({ holder, record, share });
    mine = withoutRemoved(mine, removalOf(share));
  }
  return { mine, shares };
}

function handOver(shares: readonly HolderShare[]): void {
  for (const { holder, record, share } of shares) {
    const theirs = readOwnership(record.attributes) ?? { all: {}, last: {} };
    recordSurvivorMovedId(
      holder,
      record.physicalId,
      ownershipAttribute({ all: unionAdded(theirs.all, share), last: theirs.last })
    );
  }
}

/** State holds no secret: an entry built from one is left out and so reads as not cdkd's. */
function withoutSecrets(record: OwnershipRecord, mask: MaskerFn): OwnershipRecord {
  const clear = (added: AddedSettings): AddedSettings =>
    Object.fromEntries(
      Object.entries(added).flatMap(([key, ids]) => {
        const kept = ids.filter((id) => mask(id) === id);
        return kept.length > 0 ? [[key, kept]] : [];
      })
    );
  return { all: clear(record.all), last: clear(record.last) };
}
