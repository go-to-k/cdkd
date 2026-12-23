import { FraudDetectorClient, type Detector } from '@aws-sdk/client-frauddetector';
import { getLogger } from '../../utils/logger.js';
import { safeMsg } from '../../utils/display-safe.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import {
  CdkdError,
  ProvisioningError,
  ResourceUpdateNotSupportedError,
} from '../../utils/error-handler.js';
import { isSameIdentityValue } from '../../deployment/recorded-identity-attributes.js';
import { continueAfterDeadline } from '../../deployment/resource-deadline.js';
import { deployReplaceCommand } from '../../utils/pasteable-command.js';
import {
  markNameCollision,
  markNonRetryable,
  markRedactedCause,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { definedAttributes } from '../attribute-map.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { markDeleteStarted } from '../delete-started.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import { nameOfArn, usableText, type FraudEntity } from '../frauddetector-model.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { stateOrphanRecordRemedy } from '../state-orphan-remedy.js';
import { confirmRecordedIdentity } from '../recorded-identity-read.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { readAbsenceInRegion } from '../resource-absence.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { arnInRegion } from './orphan-absence-ids.js';
import {
  isMissing,
  listVersions,
  readDetector,
  isReadableName,
  readEventType,
  type FraudApi,
} from './frauddetector-detector/api.js';
import { createDetector, newProgress, undoCreate } from './frauddetector-detector/create.js';
import {
  entityKey,
  inlineKeys,
  readDetectorModel,
  recordedMemberKeys,
  declaredStatus,
  RESOURCE_TYPE,
  type DetectorModel,
} from './frauddetector-detector/model.js';
import {
  addUnfinished,
  confirmAttempts,
  CREATED_PATH,
  deleteOwned,
  nameIsSecret,
  unprovenAmong,
  noneOwned,
  OWNED_KEY,
  ownedByCreationTimes,
  ownedItem,
  ownedText,
  recordedOwned,
  shownKeys,
  type Attempts,
  type Owned,
} from './frauddetector-detector/ownership.js';
import { readDetectorState, UNORDERED_PATHS } from './frauddetector-detector/read-state.js';
import { updateDetector } from './frauddetector-detector/update.js';
import {
  currentVersionId,
  removeDetector,
  takeBack,
  type CreatedVersions,
} from './frauddetector-detector/versions.js';
import { UNSETTLED_ITEMS_PER_PATH_CAP } from '../../state/unsettled-properties.js';
import type {
  CreateContext,
  ReadCurrentStateContext,
  ResourceCreateResult,
  ResourceDeleteResult,
  ResourceImportInput,
  ResourceImportResult,
  ResourceNotFound,
  ResourceProvider,
  ResourceUpdateResult,
  UpdateContext,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';

const TAKEN =
  'another caller created a detector with this DetectorId during the create; it was left in place';

/**
 * An SDK provider because Cloud Control's handler gets only the identifier: without the event type
 * and the rules it fails every read, update and delete with InternalFailure, where CloudFormation,
 * which sends the previous model, succeeds (#9003).
 */
export class FraudDetectorDetectorProvider implements ResourceProvider {
  private api: FraudApi | undefined;
  private readonly providerRegion = ambientRegion();
  private logger = getLogger().child('FraudDetectorDetectorProvider');
  /** What creation times proved, for a delete tried again after the detector itself is gone. */
  private readonly provenBeforeDelete = new Map<string, Owned>();
  /** What a failed update marked, for a retry in this process. */
  private readonly unfinishedUpdates = new Map<string, Set<string>>();

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::FraudDetector::Detector',
      new Set([
        'AssociatedModels',
        'Description',
        'DetectorId',
        'DetectorVersionStatus',
        'EventType',
        'RuleExecutionMode',
        'Rules',
        'Tags',
      ]),
    ],
  ]);

  removalHandledInUpdate = this.handledProperties;

  private getApi(): FraudApi {
    const open = (): FraudDetectorClient =>
      new FraudDetectorClient({
        ...ambientClientDefaults(),
        ...(this.providerRegion ? { region: this.providerRegion } : {}),
      });
    this.api ??= { client: open(), creator: withoutServerErrorRetries(open()) };
    return this.api;
  }

  /** AWS's text can name the caller, so the message carries its class and debug its text. */
  private wrapError(
    mask: MaskerFn,
    error: unknown,
    lead: string,
    logicalId: string,
    physicalId?: string
  ): unknown {
    if (error instanceof CdkdError) return error;
    const cause = error instanceof Error ? error : undefined;
    const build = (text: string): ProvisioningError =>
      new ProvisioningError(`${lead}: ${text}`, RESOURCE_TYPE, logicalId, physicalId, cause);
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(`${lead}: ${mask(failure.detail)}`));
    const wrapped = build(mask(failure.summary));
    return cause === undefined ? wrapped : markRedactedCause(wrapped);
  }

  private detectorRefusal(
    logicalId: string,
    what: string,
    physicalId?: string,
    not = physicalId === undefined ? 'created' : 'updated'
  ): ProvisioningError {
    return markNonRetryable(
      new ProvisioningError(
        safeMsg`Fraud Detector detector ${logicalId}: ${what}` + ` — the detector was not ${not}`,
        RESOURCE_TYPE,
        logicalId,
        physicalId
      )
    );
  }

  private modelOf(
    logicalId: string,
    properties: Record<string, unknown>,
    physicalId?: string
  ): DetectorModel {
    const model = readDetectorModel(properties);
    if (typeof model === 'string') throw this.detectorRefusal(logicalId, model, physicalId);
    return model;
  }

  refuseCreate(
    logicalId: string,
    _resourceType: string,
    properties: Record<string, unknown>
  ): void {
    this.modelOf(logicalId, properties);
  }

  private warner(logicalId: string, mask: MaskerFn): (message: string) => void {
    return (message) =>
      this.logger.warn(mask(safeMsg`Fraud Detector detector ${logicalId}: ${message}`));
  }

  private confirmDetector(
    live: Detector | undefined,
    logicalId: string,
    physicalId: string,
    recordedTime: unknown,
    not?: string
  ): void {
    if (live === undefined) return;
    const [recorded, found] = [usableText(recordedTime), live.createdTime];
    const other =
      live.arn !== physicalId ||
      (recorded !== undefined && found !== undefined && !isSameIdentityValue(recorded, found));
    if (!other) return;
    throw this.detectorRefusal(
      logicalId,
      `the detector now holding this DetectorId is not the recorded one (its ${
        live.arn === physicalId ? 'CreatedTime' : 'Arn'
      } differs)`,
      physicalId,
      not
    );
  }

  private existingEntity(
    logicalId: string,
    mask: MaskerFn,
    physicalId?: string
  ): (entity: FraudEntity) => never {
    return (entity) => {
      // Never "already exists": read as the detector's own collision, `--replace` would delete it.
      throw this.detectorRefusal(
        logicalId,
        mask(
          `the template declares ${shownKeys([entityKey(entity)], mask)} with Inline: true, and AWS has one ` +
            `that cdkd did not record as created by this detector. Reference it by Arn with Inline: false, or delete it`
        ),
        physicalId
      );
    };
  }

  async create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const model = this.modelOf(logicalId, properties);
    const api = this.getApi();
    const progress = newProgress();
    let physicalId: string | undefined;
    try {
      return await createDetector(
        model,
        {
          api,
          mask,
          warn: this.warner(logicalId, mask),
          refuseDetector: (existed) => {
            if (!existed) throw this.detectorRefusal(logicalId, TAKEN);
            throw markNameCollision(
              this.detectorRefusal(logicalId, 'a detector with this DetectorId already exists')
            );
          },
          refuseExisting: this.existingEntity(logicalId, mask),
          onDetector: (arn) => {
            physicalId = arn;
            reportCreatedResource(logicalId, resourceType, arn);
          },
          finish: async (arn, versionId, owned) => {
            const recordable = await this.recordable(
              api,
              progress.attempts,
              owned,
              logicalId,
              mask
            );
            return {
              physicalId: arn,
              attributes: await this.attributesOf(api, arn, versionId, recordable),
            };
          },
        },
        progress
      );
    } catch (error) {
      const lead = safeMsg`Failed to create Fraud Detector detector ${logicalId}`;
      const thrown = this.wrapError(mask, error, lead, logicalId, physicalId);
      // Past the reads, "already exists" is about an entity, not the detector.
      if (progress.writing) markAuxiliaryFailure(thrown, logicalId);
      await this.undo(api, model, progress, thrown, logicalId, physicalId, mask);
      throw thrown;
    }
  }

  /** What AWS took and never showed has no creation time to record, so a destroy will leave it. */
  private async recordable(
    api: FraudApi,
    attempts: Attempts,
    owned: Owned,
    logicalId: string,
    mask: MaskerFn
  ): Promise<Owned> {
    await confirmAttempts(api, attempts, (key, time) => owned.entities.set(key, time));
    const secret = [...owned.entities.keys()].filter(
      (key) => !key.startsWith('detector/') && nameIsSecret(key, mask)
    );
    if (secret.length + attempts.size > 0) {
      this.warner(
        logicalId,
        mask
      )(
        `a destroy will leave ${shownKeys([...secret, ...attempts.keys()], mask)} in place: ` +
          `cdkd records no secret name, nor an entity that AWS does not show yet`
      );
    }
    const kept = [...owned.entities].filter(
      ([key]) => !secret.includes(key) && !key.startsWith('detector/')
    );
    return { ...owned, entities: new Map(kept) };
  }

  private async undo(
    api: FraudApi,
    model: DetectorModel,
    progress: ReturnType<typeof newProgress>,
    thrown: unknown,
    logicalId: string,
    physicalId: string | undefined,
    mask: MaskerFn
  ): Promise<void> {
    const warn = this.warner(logicalId, mask);
    const made = [...progress.owned.entities.keys(), ...progress.attempts.keys()];
    if (made.length === 0) return;
    try {
      const { kept, unproven } = await continueAfterDeadline(() =>
        undoCreate(api, model, progress)
      );
      if (physicalId !== undefined) retractCreatedResource(logicalId, RESOURCE_TYPE, physicalId);
      if (kept.length > 0) {
        warn(`the failed create left ${shownKeys(kept, mask)}, which is in use`);
      }
      if (unproven.length > 0) {
        warn(
          `${shownKeys(unproven, mask)} may exist after a failed request, and cdkd cannot show that this create ` +
            `made it, so it was left in place. Delete it before the next deploy if nothing needs it`
        );
        if (thrown instanceof Error) markNonRetryable(thrown);
      }
    } catch (error) {
      warn(
        `the failed create could not delete everything it made (${describeAwsFailure(error).summary}). ` +
          `Check ${shownKeys(made, mask)}`
      );
      // A repeat would only be refused for what this attempt left, hiding what failed.
      if (thrown instanceof Error) markNonRetryable(thrown);
      if (physicalId !== undefined) {
        markCreatedBeforeFailure(thrown, logicalId, RESOURCE_TYPE, physicalId);
      }
    }
  }

  private async attributesOf(
    api: FraudApi,
    physicalId: string,
    versionId: string | undefined,
    owned: Owned | undefined,
    known?: Detector
  ): Promise<Record<string, unknown>> {
    const detector = known ?? (await readDetector(api, nameOfArn(physicalId)));
    const eventType = await readEventType(api, detector?.eventTypeName ?? '');
    return definedAttributes({
      Arn: physicalId,
      CreatedTime: detector?.createdTime,
      LastUpdatedTime: detector?.lastUpdatedTime,
      DetectorVersionId: versionId,
      'EventType.Arn': eventType?.arn,
      'EventType.CreatedTime': eventType?.createdTime,
      'EventType.LastUpdatedTime': eventType?.lastUpdatedTime,
      [OWNED_KEY]: owned === undefined ? undefined : ownedText(owned),
    });
  }

  private needsReplacement(logicalId: string, what: string): never {
    throw new ResourceUpdateNotSupportedError(
      RESOURCE_TYPE,
      logicalId,
      `${what}; re-deploy with ${deployReplaceCommand()}`
    );
  }

  private refuseUnchangeable(
    logicalId: string,
    model: DetectorModel,
    previous: DetectorModel,
    physicalId: string
  ): void {
    const cannot = (what: string): never => this.needsReplacement(logicalId, what);
    if (model.detectorId !== nameOfArn(physicalId)) cannot('DetectorId cannot change in place');
    if (
      (model.eventType.name !== previous.eventType.name &&
        !isRedactedRecordedValue(previous.eventType.name)) ||
      model.eventType.inline !== previous.eventType.inline
    ) {
      cannot('the Name and the Inline of EventType cannot change in place');
    }
    for (const entity of model.eventType.members.filter((e) => e.kind === 'variable' && e.inline)) {
      const before = previous.eventType.members.find((e) => entityKey(e) === entityKey(entity));
      for (const member of ['DataSource', 'DataType', 'VariableType']) {
        const [was, is] = [before?.declared[member], entity.declared[member]];
        if (
          before?.inline === true &&
          was != null &&
          is != null &&
          was !== is &&
          !isRedactedRecordedValue(was)
        ) {
          cannot(`the ${member} of a variable cannot change in place`);
        }
      }
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.getApi().client.config.region() : undefined,
      context?.expectedRegion,
      resourceType,
      logicalId,
      physicalId,
      'pre-update'
    );
    const mask = maskerOrIdentity(context?.maskSecrets);
    const warn = this.warner(logicalId, mask);
    const model = this.modelOf(logicalId, properties, physicalId);
    const recorded = readDetectorModel(previousProperties);
    const unreadable = typeof recorded === 'string';
    if (unreadable) warn('the recorded properties are unreadable, so nothing is removed');
    const previous = unreadable ? model : recorded;
    this.refuseUnchangeable(logicalId, model, previous, physicalId);

    const resend = (key: string): boolean =>
      unreadable || context?.unsettledProperties?.has(key) === true;
    const replaying = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    const api = this.getApi();
    const created: CreatedVersions = { rules: [] };
    const attempts: Attempts = new Map();
    // The engine tries a throttled update again without telling it what the first try marked.
    const unfinished = this.unfinishedUpdates.get(physicalId) ?? new Set<string>();
    this.unfinishedUpdates.set(physicalId, unfinished);
    const given = context?.unsettledItems?.get(CREATED_PATH) ?? new Set<string>();
    const recordedOwner = recordedOwned(context?.recordedAttributes);
    const generation = recordedOwner?.generation ?? 0;
    let unmarked = 0;
    const marked = (): void => {
      const items = [...unfinished].filter((item) => !given.has(item));
      const room = Math.max(0, UNSETTLED_ITEMS_PER_PATH_CAP - given.size);
      if (items.length === 0) return;
      unmarked = Math.max(0, items.length - room);
      context?.markUnsettled?.('EventType');
      context?.markAttempted?.(CREATED_PATH, items.slice(0, room));
    };
    marked();
    const onMade = (key: string, value: string | null): void => {
      // A version id that equals a secret value is still AWS's own number.
      if (!key.startsWith('version/') && nameIsSecret(key, mask)) return;
      unfinished.add(ownedItem(generation, key, value));
      marked();
    };
    /** The last value that landed: the previous side of an unsettled property is AWS's. */
    const settled = (key: string): unknown =>
      context?.unsettledProperties?.has(key)
        ? context.unsettledRecordedValues?.[key]
        : previousProperties[key];
    try {
      const owned =
        recordedOwner ??
        (unreadable
          ? noneOwned()
          : // A replay's previous side is what an attempt asked for, or what AWS holds.
            await ownedByCreationTimes(api, replaying ? model : previous));
      // Only a rollback asks what the recorded write took over from; the rest is from an earlier try.
      if (!replaying) for (const id of owned.versions.keys()) owned.versions.set(id, null);
      addUnfinished(owned, new Map([[CREATED_PATH, new Set([...given, ...unfinished])]]));
      const versionId = await updateDetector(
        model,
        previous,
        context?.recordedAttributes?.['DetectorVersionId'],
        { eventType: resend('EventType'), rules: resend('Rules'), tags: resend('Tags') },
        owned,
        {
          api,
          warn,
          unsettle: (property) => context?.markUnsettled?.(property),
          mask,
          attempts,
          confirmDetector: (live) => {
            const time = context?.recordedAttributes?.['CreatedTime'];
            this.confirmDetector(live, logicalId, physicalId, time);
            const holds = live?.eventTypeName ?? model.eventType.name;
            if (
              isRedactedRecordedValue(previous.eventType.name) &&
              holds !== model.eventType.name
            ) {
              this.needsReplacement(logicalId, 'the Name of EventType cannot change in place');
            }
          },
          onMade,
          replaying,
          settledStatus: settled('DetectorVersionStatus') ?? 'DRAFT',
          refuseExisting: replaying ? () => {} : this.existingEntity(logicalId, mask, physicalId),
          onDropped: (dropped) => {
            // What only a failed update added cannot leave the event type either.
            const members = recordedMemberKeys(settled('EventType'));
            const refused = replaying ? [] : dropped.filter((key) => members.includes(key));
            const what = `Fraud Detector removes no entry from an event type`;
            if (refused.length > 0) {
              this.needsReplacement(
                logicalId,
                mask(`${what} (${shownKeys(refused, mask)}); put it back, or replace the detector`)
              );
            }
            // Not named: one may be a secret of the update that failed, which this run cannot mask.
            warn(`${what}, so ${dropped.length} that the template does not list stay(s)`);
          },
        },
        created
      );
      owned.generation += 1;
      const recordable = await this.recordable(api, attempts, owned, logicalId, mask);
      const attributes = await this.attributesOf(api, physicalId, versionId, recordable);
      this.unfinishedUpdates.delete(physicalId);
      return {
        physicalId,
        wasReplaced: false,
        attributes,
        // The record holds them now.
        leftUnsettledItems: { [CREATED_PATH]: [] },
      };
    } catch (error) {
      let left = [...attempts.keys()];
      try {
        const unproven = await continueAfterDeadline(() => confirmAttempts(api, attempts, onMade));
        left = [...unproven, ...attempts.keys()];
      } catch {
        // `left` still names them.
      }
      if (left.length > 0) {
        warn(
          `${shownKeys(left, mask)} may exist after a failed request, and the record does not show that cdkd made it`
        );
      }
      if (unmarked > 0) {
        warn(
          `the record holds no more than ${UNSETTLED_ITEMS_PER_PATH_CAP} of the entities a failed update made, so ${unmarked} more are not recorded as cdkd's: no later deploy or destroy deletes them`
        );
      }
      try {
        await continueAfterDeadline(() => takeBack(api, model.detectorId, created));
      } catch (left) {
        warn(
          `the failed update left an unused rule or detector version (${describeAwsFailure(left).summary}); the destroy deletes it`
        );
      }
      const lead = safeMsg`Failed to update Fraud Detector detector ${logicalId}`;
      throw this.wrapError(mask, error, lead, logicalId, physicalId);
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void | ResourceDeleteResult> {
    const mask = maskerOrIdentity(context?.maskSecrets);
    const warn = this.warner(logicalId, mask);
    const api = this.getApi();
    const detectorId = nameOfArn(physicalId);
    const progress = { stripped: false };
    try {
      let gone = false;
      const read = async (): Promise<Detector> => {
        const live = await readDetector(api, detectorId);
        gone = live === undefined;
        if (live === undefined) throw new Error('the detector is gone');
        this.confirmDetector(live, logicalId, physicalId, undefined, 'deleted');
        return live;
      };
      try {
        const confirmed = await confirmRecordedIdentity({
          label: 'Fraud Detector detector',
          permission: 'frauddetector:GetDetectors',
          resourceType,
          logicalId,
          physicalId,
          context,
          read,
          identityOf: ({ createdTime }) => createdTime,
        });
        if (confirmed === undefined) await read();
      } catch (error) {
        if (!gone) throw error;
        assertRegionMatch(
          await api.client.config.region(),
          context?.expectedRegion,
          resourceType,
          logicalId,
          physicalId
        );
      }
      const model = properties === undefined ? 'no properties' : readDetectorModel(properties);
      // Read by itself: a model that cannot be read must not hide it.
      const declaredId = properties?.['DetectorId'];
      if (
        !gone &&
        typeof declaredId === 'string' &&
        isReadableName(declaredId) &&
        declaredId !== detectorId
      ) {
        throw this.detectorRefusal(
          logicalId,
          'the DetectorId recorded for it names another detector than its physical id; ' +
            'set DetectorId to the detector it was imported from, or drop the record with ' +
            stateOrphanRecordRemedy(context, logicalId),
          physicalId,
          'deleted'
        );
      }
      let owned =
        recordedOwned(context?.recordedAttributes) ?? this.provenBeforeDelete.get(physicalId);
      if (owned === undefined) {
        owned =
          gone || typeof model === 'string'
            ? noneOwned()
            : await ownedByCreationTimes(api, { ...model, detectorId });
        this.provenBeforeDelete.set(physicalId, owned);
      }
      addUnfinished(owned, context?.owedItems);
      if (!gone) await removeDetector(api, detectorId, progress);
      const { kept } = await deleteOwned(api, owned.entities);
      this.provenBeforeDelete.delete(physicalId);
      if (typeof model === 'string' && context?.recordedAttributes?.[OWNED_KEY] === undefined) {
        warn(
          `the recorded properties are unreadable, so entities they declare with Inline: true may be left in place`
        );
      }
      const declared = typeof model === 'string' ? [] : inlineKeys(model);
      const left = [...kept, ...(await unprovenAmong(api, declared, owned.entities))];
      if (left.length === 0) return;
      warn(
        `left ${shownKeys(left, mask)} in place: another resource uses it, or cdkd cannot show that it ` +
          `created it. Delete it yourself if nothing needs it`
      );
      return {
        outcome: 'deleted',
        leftInPlace: 'Fraud Detector entities that are in use or that cdkd did not create',
      };
    } catch (error) {
      const lead = safeMsg`Failed to delete Fraud Detector detector ${logicalId}`;
      const wrapped = this.wrapError(mask, error, lead, logicalId, physicalId);
      throw progress.stripped ? markDeleteStarted(wrapped) : wrapped;
    }
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    if (attributeName === 'Arn') return physicalId;
    const api = this.getApi();
    const detector = await readDetector(api, nameOfArn(physicalId));
    if (detector === undefined) return undefined;
    const versionId = currentVersionId(await listVersions(api, nameOfArn(physicalId)), undefined);
    const attributes = await this.attributesOf(api, physicalId, versionId, undefined, detector);
    return attributes[attributeName];
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return [...this.handledProperties.get(RESOURCE_TYPE)!];
  }

  getDriftUnorderedPaths(_resourceType: string): string[] {
    return [...UNORDERED_PATHS];
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string,
    properties?: Record<string, unknown>,
    context?: ReadCurrentStateContext
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const state = await readDetectorState(
      this.getApi(),
      nameOfArn(physicalId),
      physicalId,
      context?.attributes?.['DetectorVersionId'],
      properties
    );
    return state ?? RESOURCE_NOT_FOUND;
  }

  async readResourceAbsence(
    physicalId: string,
    _resourceType: string,
    { expectedRegion }: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    const rest = /^detector\/[0-9a-z_-]+$/;
    if (!arnInRegion(physicalId, 'frauddetector', expectedRegion, rest)) return undefined;
    const api = this.getApi();
    const read = async (): Promise<boolean | undefined> => {
      const detector = await readDetector(api, nameOfArn(physicalId));
      if (detector === undefined) return true;
      return detector.arn === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(api.client, expectedRegion, read, isMissing);
  }

  /**
   * An operator's import proves nothing about who created the entities the template declares inline,
   * so a destroy leaves them. A CloudFormation stack created its own.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const explicit = resolveExplicitPhysicalId(input, 'DetectorId');
    if (explicit === undefined) return null;
    const api = this.getApi();
    const detector = await readDetector(api, nameOfArn(explicit));
    if (detector?.arn === undefined) return null;
    if (explicit.startsWith('arn:') && explicit !== detector.arn) return null;
    const model = readDetectorModel(input.cloudFormationDeployedProperties ?? input.properties);
    // Read by itself: the rest of a template can still hold references.
    const declaredId = input.properties['DetectorId'];
    if (typeof declaredId === 'string' && declaredId !== detector.detectorId) {
      throw this.detectorRefusal(
        input.logicalId,
        'the DetectorId of the template names another detector than the one to import',
        undefined,
        'imported'
      );
    }
    // Without the deployed template, `model` is only what the local one declares.
    const fromCloudFormation =
      input.knownPhysicalIdFromCloudFormation === true &&
      input.cloudFormationDeployedProperties !== undefined &&
      typeof model !== 'string';
    const owned = fromCloudFormation ? await ownedByCreationTimes(api, model) : noneOwned();
    const versionId = currentVersionId(
      await listVersions(api, nameOfArn(detector.arn)),
      undefined,
      declaredStatus(input.properties)
    );
    if (!fromCloudFormation && (typeof model === 'string' || inlineKeys(model).length > 0)) {
      this.logger.warn(
        safeMsg`Fraud Detector detector ${input.logicalId}: the event type and the entities its template declares with Inline: true were not created by cdkd, so a destroy leaves them in place`
      );
    }
    return {
      physicalId: detector.arn,
      attributes: await this.attributesOf(api, detector.arn, versionId, owned, detector),
    };
  }
}
