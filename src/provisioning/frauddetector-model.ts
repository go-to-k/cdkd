import { isPlainObject } from './cc-patch-model.js';
import { isTruthyCfnBoolean } from './data-delete-intent.js';

export type InlineKind = 'variable' | 'label' | 'entity-type' | 'outcome';

/** An entity whose `Inline` is not true is only referenced: nothing here writes or deletes it. */
export interface FraudEntity {
  kind: InlineKind;
  name: string;
  inline: boolean;
  declared: Readonly<Record<string, unknown>>;
}

export const usableText = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** The last segment of a Fraud Detector ARN: no name of the service holds a slash. */
export const nameOfArn = (arn: string): string => arn.slice(arn.lastIndexOf('/') + 1);

export const isInline = (entry: Readonly<Record<string, unknown>>): boolean =>
  isTruthyCfnBoolean(entry['Inline']);

export function fraudEntityName(entry: Readonly<Record<string, unknown>>): string | undefined {
  const arn = usableText(entry['Arn']);
  const name = usableText(entry['Name']);
  if (isInline(entry)) return name ?? (arn === undefined ? undefined : nameOfArn(arn));
  return arn === undefined ? name : usableText(nameOfArn(arn));
}

/** `undefined` when an entry names nothing. */
export function readFraudEntities(value: unknown, kind: InlineKind): FraudEntity[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return undefined;
  const entities: FraudEntity[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) return undefined;
    const name = fraudEntityName(entry);
    if (name === undefined) return undefined;
    entities.push({ kind, name, inline: isInline(entry), declared: entry });
  }
  return entities;
}

export const EVENT_TYPE_MEMBERS = [
  ['EventVariables', 'variable'],
  ['EntityTypes', 'entity-type'],
  ['Labels', 'label'],
] as const satisfies ReadonlyArray<readonly [string, InlineKind]>;
