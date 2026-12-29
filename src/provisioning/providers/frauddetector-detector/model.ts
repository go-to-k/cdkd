import type { ModelVersion } from '@aws-sdk/client-frauddetector';
import { isPlainObject } from '../../cc-patch-model.js';
import {
  EVENT_TYPE_MEMBERS,
  fraudEntityName,
  isInline,
  readFraudEntities,
  usableText,
  type FraudEntity,
} from '../../frauddetector-model.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import { tagHolderAt } from '../../tag-sends.js';
import { readTagList, type CfnTagEntry } from '../../tag-list.js';

export const RESOURCE_TYPE = 'AWS::FraudDetector::Detector';
/** The mode Fraud Detector gives a version whose request names none. */
export const DEFAULT_MODE = 'FIRST_MATCHED';

export interface RuleModel {
  id: string;
  expression: string;
  language: string;
  description: string | undefined;
  tags: unknown;
  outcomes: FraudEntity[];
}

export interface EventTypeModel {
  name: string;
  inline: boolean;
  description: string | undefined;
  tags: unknown;
  /** Empty for a referenced event type, whose members belong to its own resource. */
  members: FraudEntity[];
}

export interface DetectorModel {
  detectorId: string;
  description: string | undefined;
  status: 'ACTIVE' | 'DRAFT';
  mode: string;
  tags: unknown;
  eventType: EventTypeModel;
  rules: RuleModel[];
  externalModelEndpoints: string[];
  modelVersions: ModelVersion[];
}

export const tagsOf = (value: unknown): CfnTagEntry[] => {
  const read = readTagList(value, 'desired');
  return read.kind === 'tags' ? read.tags : [];
};

export const sdkTags = (value: unknown): { tags?: Array<{ key: string; value: string }> } => {
  const tags = tagsOf(value).map(({ Key, Value }) => ({ key: Key, value: Value }));
  return tags.length > 0 ? { tags } : {};
};

const tagsUsable = (value: unknown): boolean => readTagList(value, 'desired').kind === 'tags';

function readRule(entry: unknown, detectorId: string): RuleModel | string {
  if (!isPlainObject(entry)) return 'every Rules entry must be an object';
  const id = usableText(entry['RuleId']);
  const expression = usableText(entry['Expression']);
  if (id === undefined || expression === undefined) {
    return 'every Rules entry must declare RuleId and Expression (a rule named only by Arn cannot be deployed)';
  }
  if (entry['DetectorId'] !== undefined && entry['DetectorId'] !== detectorId) {
    return 'every Rules entry must name the DetectorId of its own detector';
  }
  const outcomes = readFraudEntities(entry['Outcomes'], 'outcome');
  if (outcomes === undefined || outcomes.length === 0) {
    return 'every Rules entry must list Outcomes, each with a Name or an Arn';
  }
  if (!tagsUsable(entry['Tags']) || !outcomes.every((o) => tagsUsable(o.declared['Tags']))) {
    return 'Tags of a rule or an outcome must be a list of Key and Value pairs';
  }
  return {
    id,
    expression,
    language: usableText(entry['Language']) ?? 'DETECTORPL',
    description: usableText(entry['Description']),
    tags: entry['Tags'],
    outcomes,
  };
}

function readEventType(value: unknown): EventTypeModel | string {
  if (!isPlainObject(value)) return 'EventType must be an object';
  const name = fraudEntityName(value);
  if (name === undefined) return 'EventType must declare a Name or an Arn';
  const inline = isInline(value);
  const members: FraudEntity[] = [];
  for (const [key, kind] of inline ? EVENT_TYPE_MEMBERS : []) {
    const read = readFraudEntities(value[key], kind);
    if (read === undefined) return `EventType.${key} must list entries with a Name or an Arn`;
    members.push(...read);
  }
  if (inline && ![value['Tags'], ...members.map((m) => m.declared['Tags'])].every(tagsUsable)) {
    return 'Tags inside EventType must be a list of Key and Value pairs';
  }
  return {
    name,
    inline,
    description: usableText(value['Description']),
    tags: value['Tags'],
    members,
  };
}

function readModels(
  value: unknown
): Pick<DetectorModel, 'externalModelEndpoints' | 'modelVersions'> | string {
  const problem = 'AssociatedModels must list the Arn of an external model or of a model version';
  const externalModelEndpoints: string[] = [];
  const modelVersions: ModelVersion[] = [];
  if (value !== undefined && value !== null && !Array.isArray(value)) return problem;
  for (const entry of (value ?? []) as unknown[]) {
    const arn = isPlainObject(entry) ? usableText(entry['Arn']) : undefined;
    const [head, first, second, third, ...rest] = (arn ?? '').split('/');
    if (head?.endsWith(':external-model') && first && second === undefined) {
      externalModelEndpoints.push(first);
    } else if (head?.endsWith(':model-version') && first && second && third && rest.length === 0) {
      modelVersions.push({
        modelType: first as ModelVersion['modelType'],
        modelId: second,
        modelVersionNumber: third,
      });
    } else {
      return problem;
    }
  }
  return { externalModelEndpoints, modelVersions };
}

export const declaredStatus = (properties: Record<string, unknown>): unknown =>
  properties['DetectorVersionStatus'] ?? 'DRAFT';

/** A string names what is wrong, without a value from the template. */
export function readDetectorModel(properties: Record<string, unknown>): DetectorModel | string {
  const detectorId = usableText(properties['DetectorId']);
  if (detectorId === undefined) return 'DetectorId must be a non-empty string';
  const status = declaredStatus(properties);
  if (status !== 'ACTIVE' && status !== 'DRAFT') {
    return 'DetectorVersionStatus must be ACTIVE or DRAFT';
  }
  const eventType = readEventType(properties['EventType']);
  if (typeof eventType === 'string') return eventType;
  if (!Array.isArray(properties['Rules']) || properties['Rules'].length === 0) {
    return 'Rules must be a non-empty list';
  }
  const rules: RuleModel[] = [];
  for (const entry of properties['Rules']) {
    const rule = readRule(entry, detectorId);
    if (typeof rule === 'string') return rule;
    if (rules.some((other) => other.id === rule.id)) return 'Rules must not repeat a RuleId';
    rules.push(rule);
  }
  if (!tagsUsable(properties['Tags'])) return 'Tags must be a list of Key and Value pairs';
  const models = readModels(properties['AssociatedModels']);
  if (typeof models === 'string') return models;
  return {
    detectorId,
    description: usableText(properties['Description']),
    status,
    mode: usableText(properties['RuleExecutionMode']) ?? DEFAULT_MODE,
    tags: properties['Tags'],
    eventType,
    rules,
    ...models,
  };
}

/** Every inline entity of the model, each name once: rules may share an outcome. */
export const inlineEntities = (model: DetectorModel): FraudEntity[] =>
  [...namedEntities(model).values()].filter((entity) => entity.inline);

/** Where the template declares the tags of an inline entity: rules may repeat an outcome. */
export const entityTagHolders = (model: DetectorModel, entity: FraudEntity): string[] => [
  ...EVENT_TYPE_MEMBERS.filter(([, kind]) => kind === entity.kind).map(([list]) =>
    tagHolderAt('EventType', [list, entity.name])
  ),
  ...(entity.kind === 'outcome'
    ? model.rules.map((rule) => tagHolderAt(['Rules', rule.id], ['Outcomes', entity.name]))
    : []),
];

export const entityKey = (entity: Pick<FraudEntity, 'kind' | 'name'>): string =>
  `${entity.kind}/${entity.name}`;

/** What no in-place update can change; the recorded side may hold a redacted value. */
export function eventTypeChangeRefusal(
  desired: EventTypeModel,
  recorded: EventTypeModel
): string | undefined {
  if (
    (desired.name !== recorded.name && !isRedactedRecordedValue(recorded.name)) ||
    desired.inline !== recorded.inline
  ) {
    return 'the Name and the Inline of EventType';
  }
  for (const entity of desired.members.filter((e) => e.kind === 'variable' && e.inline)) {
    const before = recorded.members.find((e) => entityKey(e) === entityKey(entity));
    if (before?.inline !== true) continue;
    for (const member of ['DataSource', 'DataType', 'VariableType']) {
      const [was, is] = [before.declared[member], entity.declared[member]];
      if (was != null && is != null && was !== is && !isRedactedRecordedValue(was)) {
        return `the ${member} of a variable`;
      }
    }
  }
  return undefined;
}

/** The entries a recorded event type lists; none of one that cannot be read. */
export function recordedMemberKeys(eventType: unknown): string[] {
  const read = readEventType(eventType);
  return typeof read === 'string' ? [] : read.members.map(entityKey);
}

export const eventTypeKey = (name: string): string => `event-type/${name}`;

export const sameItems = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

export const inlineKeys = (model: DetectorModel): string[] => [
  ...(model.eventType.inline ? [eventTypeKey(model.eventType.name)] : []),
  ...inlineEntities(model).map(entityKey),
];

/**
 * Entities the model names, referenced ones included: those are nobody's to delete. One entry with
 * Inline: true makes the entity inline, also when another refers to it.
 */
export function namedEntities(model: DetectorModel): Map<string, FraudEntity> {
  const named = new Map<string, FraudEntity>();
  for (const entity of [...model.eventType.members, ...model.rules.flatMap((r) => r.outcomes)]) {
    const key = entityKey(entity);
    if (named.get(key)?.inline !== true) named.set(key, entity);
  }
  return named;
}
