import {
  CreateVariableCommand,
  DeleteEntityTypeCommand,
  DeleteEventTypeCommand,
  DeleteLabelCommand,
  DeleteOutcomeCommand,
  DeleteVariableCommand,
  DescribeDetectorCommand,
  GetDetectorVersionCommand,
  GetDetectorsCommand,
  GetEntityTypesCommand,
  GetEventTypesCommand,
  GetLabelsCommand,
  GetOutcomesCommand,
  GetRulesCommand,
  GetVariablesCommand,
  ListTagsForResourceCommand,
  PutEntityTypeCommand,
  PutLabelCommand,
  PutOutcomeCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateVariableCommand,
  type CreateVariableCommandInput,
  type Detector,
  type DetectorVersionSummary,
  type EventType,
  type FraudDetectorClient,
  type GetDetectorVersionResult,
  type RuleDetail,
  type Variable,
} from '@aws-sdk/client-frauddetector';
import { usableText, type FraudEntity, type InlineKind } from '../../frauddetector-model.js';
import { errorNamed } from '../../resource-absence.js';
import type { CfnTagEntry } from '../../tag-list.js';
import { planTagDiff } from '../../tag-list.js';
import { sdkTags } from './model.js';

/** The four kinds share these members; only a variable has the others. */
export type LiveEntity = Variable;

export const isMissing = (error: unknown): boolean =>
  errorNamed(error, 'ResourceNotFoundException');
export const isInUse = (error: unknown): boolean => errorNamed(error, 'ConflictException');

export interface FraudApi {
  /** Reads, and writes that can be repeated. */
  readonly client: FraudDetectorClient;
  /** Creates: Fraud Detector refuses the repeat of one that landed behind a 5xx. */
  readonly creator: FraudDetectorClient;
}

export async function orMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

/** What Fraud Detector takes as a name; it refuses to read any other, such as a redacted one. */
export const isReadableName = (name: string): boolean => /^[\w.-]+$/.test(name);

export async function readEntity(
  { client }: FraudApi,
  kind: InlineKind,
  name: string
): Promise<LiveEntity | undefined> {
  if (!isReadableName(name)) return undefined;
  const listed = await orMissing(async (): Promise<LiveEntity[] | undefined> => {
    switch (kind) {
      case 'variable':
        return (await client.send(new GetVariablesCommand({ name }))).variables;
      case 'label':
        return (await client.send(new GetLabelsCommand({ name }))).labels;
      case 'entity-type':
        return (await client.send(new GetEntityTypesCommand({ name }))).entityTypes;
      case 'outcome':
        return (await client.send(new GetOutcomesCommand({ name }))).outcomes;
    }
  });
  return listed?.find((entity) => entity.name === name);
}

export async function readEventType(
  { client }: FraudApi,
  name: string
): Promise<EventType | undefined> {
  if (!isReadableName(name)) return undefined;
  const read = await orMissing(() => client.send(new GetEventTypesCommand({ name })));
  return read?.eventTypes?.find((eventType) => eventType.name === name);
}

const LISTS = {
  variable: 'eventVariables',
  'entity-type': 'entityTypes',
  label: 'labels',
} as const;

export const listedIn = (live: EventType | undefined, kind: InlineKind): string[] =>
  live?.[LISTS[kind as keyof typeof LISTS]] ?? [];

export async function readDetector(
  { client }: FraudApi,
  detectorId: string
): Promise<Detector | undefined> {
  const read = await orMissing(() => client.send(new GetDetectorsCommand({ detectorId })));
  return read?.detectors?.find((detector) => detector.detectorId === detectorId);
}

async function allPages<T>(
  read: (token: { nextToken?: string }) => Promise<[T[] | undefined, string | undefined]>
): Promise<T[]> {
  const all: T[] = [];
  let nextToken: string | undefined;
  do {
    const [page, next] = await read(nextToken === undefined ? {} : { nextToken });
    all.push(...(page ?? []));
    nextToken = next;
  } while (nextToken);
  return all;
}

export const listVersions = (
  { client }: FraudApi,
  detectorId: string
): Promise<DetectorVersionSummary[]> =>
  allPages(async (token) => {
    const page = await client.send(new DescribeDetectorCommand({ detectorId, ...token }));
    return [page.detectorVersionSummaries, page.nextToken];
  });

export const listRules = ({ client }: FraudApi, detectorId: string): Promise<RuleDetail[]> =>
  allPages(async (token) => {
    const page = await client.send(new GetRulesCommand({ detectorId, ...token }));
    return [page.ruleDetails, page.nextToken];
  });

export const readVersion = (
  { client }: FraudApi,
  detectorId: string,
  detectorVersionId: string
): Promise<GetDetectorVersionResult> =>
  client.send(new GetDetectorVersionCommand({ detectorId, detectorVersionId }));

const variableInput = ({ name, declared }: FraudEntity) => ({
  name,
  ...optional('description', declared['Description']),
  ...optional('variableType', declared['VariableType']),
});

export async function createVariable({ creator }: FraudApi, entity: FraudEntity): Promise<void> {
  const { declared } = entity;
  await creator.send(
    new CreateVariableCommand({
      ...variableInput(entity),
      dataType: declared['DataType'] as CreateVariableCommandInput['dataType'],
      dataSource: declared['DataSource'] as CreateVariableCommandInput['dataSource'],
      defaultValue: textOf(declared['DefaultValue']),
      ...sdkTags(declared['Tags']),
    })
  );
}

/** A template may write a number or a boolean where the API takes a string. */
const textOf = (value: unknown): string | undefined =>
  value === undefined || value === null ? undefined : String(value as string | number | boolean);

const optional = <K extends string>(key: K, value: unknown): { [P in K]?: string } =>
  (usableText(value) === undefined ? {} : { [key]: value }) as { [P in K]?: string };

/** Fraud Detector keeps a description or a type that the request leaves out. */
export async function updateVariable({ client }: FraudApi, entity: FraudEntity): Promise<void> {
  const defaultValue = textOf(entity.declared['DefaultValue']);
  await client.send(
    new UpdateVariableCommand({
      ...variableInput(entity),
      ...(defaultValue !== undefined && { defaultValue }),
    })
  );
}

/** Creates the entity, or replaces its description: left out, it is cleared. */
export async function putEntity(
  { client }: FraudApi,
  entity: FraudEntity,
  withTags: boolean
): Promise<void> {
  const input = {
    name: entity.name,
    ...optional('description', entity.declared['Description']),
    ...(withTags && sdkTags(entity.declared['Tags'])),
  };
  if (entity.kind === 'label') await client.send(new PutLabelCommand(input));
  else if (entity.kind === 'entity-type') await client.send(new PutEntityTypeCommand(input));
  else if (entity.kind === 'outcome') await client.send(new PutOutcomeCommand(input));
}

type DeletableKind = InlineKind | 'event-type';

const deleteCommand = (kind: DeletableKind, input: { name: string }): DeleteVariableCommand => {
  if (kind === 'label') return new DeleteLabelCommand(input);
  if (kind === 'entity-type') return new DeleteEntityTypeCommand(input);
  if (kind === 'outcome') return new DeleteOutcomeCommand(input);
  if (kind === 'event-type') return new DeleteEventTypeCommand(input);
  return new DeleteVariableCommand(input);
};

export async function deleteEntity(
  { client }: FraudApi,
  kind: DeletableKind,
  name: string
): Promise<void> {
  await client.send(deleteCommand(kind, { name }));
}

export async function readTags({ client }: FraudApi, arn: string): Promise<CfnTagEntry[]> {
  const tags = await allPages(async (token) => {
    const page = await client.send(new ListTagsForResourceCommand({ resourceARN: arn, ...token }));
    return [page.tags, page.nextToken];
  });
  return tags.flatMap(({ key, value }) =>
    key === undefined ? [] : [{ Key: key, Value: value ?? '' }]
  );
}

/** Removes only a key the record named; `resend` sends every declared tag. */
export async function applyTags(
  { client }: FraudApi,
  arn: string | undefined,
  recorded: unknown,
  desired: unknown,
  resend = false
): Promise<void> {
  const { remove, set } = planTagDiff(recorded, desired);
  const send = resend ? planTagDiff([], desired).set : set;
  if (arn === undefined) return;
  if (remove.length > 0) {
    await client.send(new UntagResourceCommand({ resourceARN: arn, tagKeys: remove }));
  }
  if (send.size > 0) {
    await client.send(
      new TagResourceCommand({
        resourceARN: arn,
        tags: [...send].map(([key, value]) => ({ key, value })),
      })
    );
  }
}
