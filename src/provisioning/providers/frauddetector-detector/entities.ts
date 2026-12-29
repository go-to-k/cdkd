import { isDeepStrictEqual } from 'node:util';
import { PutEventTypeCommand, type EventType } from '@aws-sdk/client-frauddetector';
import {
  EVENT_TYPE_MEMBERS,
  usableText,
  type FraudEntity,
  type InlineKind,
} from '../../frauddetector-model.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import {
  applyTags,
  createVariable,
  listedIn,
  putEntity,
  readEntity,
  readEventType,
  updateVariable,
  type FraudApi,
  type LiveEntity,
} from './api.js';
import {
  entityKey,
  entityTagHolders,
  eventTypeKey,
  inlineEntities,
  namedEntities,
  sameItems,
  sdkTags,
  type DetectorModel,
  type EventTypeModel,
} from './model.js';
import { noteFreshTags } from '../../tag-list.js';
import { planningTagsOf, tagHolderAt } from '../../tag-sends.js';
import { confirmAttempts, nameIsSecret, shownKeys, type Attempts } from './ownership.js';

export interface EntityChange {
  api: FraudApi;
  mask: (text: string) => string;
  attempts: Attempts;
  previous: DetectorModel | undefined;
  /** Send every declared tag: an earlier attempt may not have. */
  resend: boolean;
  /** Called right after a creation, with the time AWS gave it. */
  onCreated: (key: string, createdTime: string) => void;
  isOwned: (key: string, live: { createdTime?: string | undefined }) => boolean;
  /** Returns only in a replay, which takes the entity over without owning it. */
  refuseExisting: (entity: FraudEntity) => void;
  warn: (message: string) => void;
}

/** An inline outcome that exists is taken over, as with CloudFormation; the others are not. */
const refusesExisting = (kind: InlineKind): boolean => kind !== 'outcome';

export async function settleInlineEntities(
  model: DetectorModel,
  change: EntityChange
): Promise<void> {
  const earlier = change.previous === undefined ? undefined : namedEntities(change.previous);
  // Which entity a masked name stands for cannot be told, so it lets nothing be written. A name that
  // is no secret now is another's: skipped, it would be recorded readable and written by the next update.
  const masked = new Set(
    [...(earlier?.values() ?? [])]
      .filter((e) => e.inline && isRedactedRecordedValue(e.name))
      .map((e) => e.kind)
  );
  let untold = 0;
  for (const entity of inlineEntities(model)) {
    const key = entityKey(entity);
    const before = earlier?.get(key);
    if (
      before?.inline === true &&
      !change.resend &&
      isDeepStrictEqual(before.declared, entity.declared)
    ) {
      continue;
    }
    const live = await readEntity(change.api, entity.kind, entity.name);
    const holders = entityTagHolders(model, entity);
    if (live === undefined) {
      await createEntity(entity, change);
      planningTagsOf(holders, () => noteFreshTags(entity.declared['Tags']));
    } else {
      if (before?.inline !== true && refusesExisting(entity.kind) && !change.isOwned(key, live)) {
        if (before === undefined && masked.has(entity.kind) && nameIsSecret(key, change.mask)) {
          untold += 1;
          continue;
        }
        change.refuseExisting(entity);
      }
      await planningTagsOf(holders, () => updateEntity(entity, before, live, change));
    }
  }
  if (untold > 0) {
    change.warn(
      `${untold} inline variable(s), entity type(s) or label(s) stay as they are in AWS: the record holds such a name masked, so cdkd cannot show that they are its own`
    );
  }
}

async function createEntity(entity: FraudEntity, change: EntityChange): Promise<void> {
  const key = entityKey(entity);
  change.attempts.set(key, 'sent');
  if (entity.kind === 'variable') await createVariable(change.api, entity);
  else await putEntity(change.api, entity, true);
  change.attempts.set(key, 'made');
  const unproven = await confirmAttempts(change.api, change.attempts, change.onCreated);
  if (unproven.includes(key) && refusesExisting(entity.kind)) change.refuseExisting(entity);
}

async function updateEntity(
  entity: FraudEntity,
  before: FraudEntity | undefined,
  live: LiveEntity,
  change: EntityChange
): Promise<void> {
  const { declared } = entity;
  const differs = (member: string, value: unknown): boolean =>
    declared[member] != null &&
    String(declared[member] as string | number | boolean) !== (value ?? '');
  if (entity.kind === 'variable') {
    if (
      differs('Description', live.description) ||
      differs('DefaultValue', live.defaultValue) ||
      differs('VariableType', live.variableType)
    ) {
      await updateVariable(change.api, entity);
    }
    const kept = ['Description', 'DefaultValue', 'VariableType'].filter(
      (member) => declared[member] == null && before?.declared[member] != null
    );
    if (kept.length > 0) {
      change.warn(
        `Fraud Detector cannot unset ${kept.join(' or ')} of a variable, so ${shownKeys([entityKey(entity)], change.mask)} keeps the value it has`
      );
    }
  } else if (usableText(declared['Description']) !== usableText(live.description)) {
    await putEntity(change.api, entity, false);
  }
  await applyTags(
    change.api,
    live.arn,
    before?.inline === true ? before.declared['Tags'] : undefined,
    declared['Tags'],
    change.resend || before?.inline !== true
  );
}

/** Members of `previous` that `model` drops although the live event type has them. */
export function droppedMembers(
  model: EventTypeModel,
  previous: EventTypeModel,
  live: EventType | undefined
): string[] {
  const wanted = new Set(model.members.map(entityKey));
  return previous.members
    .filter((m) => !wanted.has(entityKey(m)) && listedIn(live, m.kind).includes(m.name))
    .map(entityKey);
}

/**
 * A put replaces the whole event type and may drop no member, so an update sends live ones back. A
 * create does not: AWS then refuses to drop them, which fails it as in CloudFormation.
 */
export async function settleEventType(model: DetectorModel, change: EntityChange): Promise<void> {
  const { eventType } = model;
  if (!eventType.inline) return;
  const { api, previous } = change;
  const live = await readEventType(api, eventType.name);
  const listed = (kind: InlineKind): string[] => [
    ...new Set([
      ...eventType.members.filter((m) => m.kind === kind).map((m) => m.name),
      ...(previous === undefined ? [] : listedIn(live, kind)),
    ]),
  ];
  const labels = listed('label');
  if (
    live === undefined ||
    usableText(live.description) !== eventType.description ||
    EVENT_TYPE_MEMBERS.some(([, kind]) => !sameItems(listed(kind), listedIn(live, kind)))
  ) {
    if (live === undefined) change.attempts.set(eventTypeKey(eventType.name), 'sent');
    await api.client.send(
      new PutEventTypeCommand({
        name: eventType.name,
        eventVariables: listed('variable'),
        entityTypes: listed('entity-type'),
        ...(labels.length > 0 && { labels }),
        ...(eventType.description !== undefined && { description: eventType.description }),
        ...(live?.eventIngestion !== undefined && { eventIngestion: live.eventIngestion }),
        ...(live?.eventOrchestration !== undefined && {
          eventOrchestration: live.eventOrchestration,
        }),
        ...(live === undefined && sdkTags(eventType.tags)),
      })
    );
  }
  const holder = tagHolderAt('EventType');
  if (live === undefined) {
    planningTagsOf([holder], () => noteFreshTags(eventType.tags));
    change.attempts.set(eventTypeKey(eventType.name), 'made');
    await confirmAttempts(api, change.attempts, change.onCreated);
    return;
  }
  await planningTagsOf([holder], () =>
    applyTags(
      api,
      live.arn,
      previous?.eventType.tags,
      eventType.tags,
      change.resend || previous === undefined
    )
  );
}
