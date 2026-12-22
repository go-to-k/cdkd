import { SECRET_MASK, type RecordedSecretValues } from './pairs.js';
import { isPlainObject } from './rules.js';
import { maskAtCoordinates, noEchoLeavesOf, valueAtCoordinate } from './noecho-leaves.js';
import { withOffTemplateEchoesMasked, type OffTemplateEchoRecord } from './off-template-echo.js';
import { templateGetAttNamesOf, withSecretAttributeKeysDropped } from './secret-attribute-keys.js';
import { withWholeNoEchoEchoesDeclared } from './whole-noecho-echo.js';

type StoredRecord = OffTemplateEchoRecord & Parameters<typeof withSecretAttributeKeysDropped>[0];

export interface StoredRecordInput {
  readonly logicalId: string;
  readonly state: StoredRecord;
  readonly resolved?: unknown;
  readonly templateProps?: unknown;
}

export function resolvedNoEchoTeacher(
  record: { noEchoLeaves?: unknown },
  stored: StoredRecordInput
): Record<string, unknown> | undefined {
  const resolved = stored.resolved;
  if (!isPlainObject(resolved)) return undefined;
  const coordinates = noEchoLeavesOf(record) ?? [];
  const scalar = (value: unknown): value is string | number | boolean =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  const silent: typeof coordinates = [];
  for (const coordinate of coordinates) {
    const value = valueAtCoordinate(resolved, coordinate);
    const literal = valueAtCoordinate(stored.templateProps, coordinate);
    if (!scalar(value) || value === '' || literal === value) {
      silent.push(coordinate);
    }
  }
  return silent.length === coordinates.length ? undefined : maskAtCoordinates(resolved, silent);
}

export function storedNoEchoInputsKnown(
  record: { noEchoLeaves?: unknown },
  stored: StoredRecordInput
): boolean {
  if (resolvedNoEchoTeacher(record, stored) !== undefined) return true;
  return (noEchoLeavesOf(record) ?? []).some((coordinate) => {
    const value = valueAtCoordinate(stored.state.properties, coordinate);
    return typeof value === 'string' && value !== '' && value !== SECRET_MASK;
  });
}

export function storedRecordFinisher(
  template: object,
  publicTokens: ReadonlySet<string>,
  stackName: string
): <R extends StoredRecord>(
  record: R,
  needles: RecordedSecretValues | undefined,
  stored: StoredRecordInput
) => R {
  return (record, needles, stored) => {
    const { logicalId, state } = stored;
    const readback = state.observedProperties;
    let masked = withOffTemplateEchoesMasked(
      record,
      {
        ...(state.properties !== undefined && { properties: state.properties }),
        ...(readback !== undefined && { readback }),
      },
      publicTokens
    );
    const resolvedBag = resolvedNoEchoTeacher(masked, stored);
    if (resolvedBag !== undefined) {
      masked = withOffTemplateEchoesMasked(
        masked,
        { properties: resolvedBag, ...(readback !== undefined && { readback }) },
        publicTokens
      );
    }
    masked = withWholeNoEchoEchoesDeclared(
      masked,
      [state.properties, resolvedBag],
      template,
      logicalId,
      stackName,
      isPlainObject(state.attributes) ? state.attributes : undefined
    );
    return withSecretAttributeKeysDropped(
      masked,
      resolvedBag === undefined ? masked : { ...masked, properties: resolvedBag },
      needles,
      templateGetAttNamesOf(template, logicalId),
      publicTokens
    );
  };
}
