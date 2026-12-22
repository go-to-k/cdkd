/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { type MaskerFn, maskDeep } from '../../masked-retry-logger.js';
import { displayIdent, displaySafe } from '../../../utils/display-safe.js';
import { renderDisableCommand } from '../../replacement-protection-advice.js';

/**
 * The name is template-chosen: render the command only through renderDisableCommand, which
 * suppresses it for an unsafe or secret name.
 */
export function manualBucketDeletionClause(
  bucketName: string,
  maskSecrets: MaskerFn,
  journaled: boolean
): string {
  const command = renderDisableCommand({
    before: 'aws s3api delete-bucket --bucket',
    identifier: bucketName,
    maskSecrets,
  });
  const lead = journaled
    ? `Outside a rollback's re-create, the failed deploy's rollback journal records the bucket for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}; ` +
      'otherwise delete it yourself before the next deploy'
    : 'Manual deletion may be required before the next deploy';
  return command
    ? `${lead}: ${command}`
    : `${lead}, via the console: the bucket name ` +
        'cannot be reproduced safely on a command line, so any command shown here could act on a ' +
        'different bucket or run part of the name as shell.';
}

/** An `Id` can be a number (unquoted YAML); every side must normalize it through this helper. */
export function configItemId(item: unknown): string | undefined {
  if (!isPlainObject(item)) return undefined;
  const id = item['Id'];
  if (typeof id === 'string') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return undefined;
}

export function declaresBucketObjectLock(properties: Record<string, unknown>): boolean {
  return properties['ObjectLockEnabled'] === true || properties['ObjectLockEnabled'] === 'true';
}

export function declaresNestedObjectLock(properties: Record<string, unknown>): boolean {
  const cfg = properties['ObjectLockConfiguration'] as Record<string, unknown> | undefined;
  return cfg?.['ObjectLockEnabled'] === 'Enabled';
}

export function caughtErrorName(error: unknown): string {
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name !== '' ? name : 'unknown error';
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface PerItemApplyOutcome {
  skipped: number[];
  substituted: Map<number, Record<string, unknown>>;
}

export type ParsedConfigItem = Record<string, unknown> | undefined;

export function describeValue(value: unknown, maskSecrets: MaskerFn = (text) => text): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  // Mask BEFORE stringifying: JSON escaping would hide a secret from a message-level mask.
  if (typeof value === 'string')
    return `a string ${displaySafe(JSON.stringify(maskDeep(value, maskSecrets)))}`;
  if (isPlainObject(value)) {
    return `an object with keys [${Object.keys(value)
      .map((key) => displaySafe(maskSecrets(key)))
      .join(', ')}]`;
  }
  return `a ${typeof value} (${maskSecrets(String(value))})`;
}

export function coerceCfnNumber(value: unknown): number | undefined {
  // Check the type first: `Number([])` is 0 and `Number([5])` is 5.
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** S3 rejects two transitions with one StorageClass, so on a collision the plural array wins. */
export function mergeLegacySingular(
  plural: unknown,
  singular: unknown,
  onCollision: (storageClass: string) => void
): Array<Record<string, unknown>> {
  const out = (Array.isArray(plural) ? plural : []).filter(isPlainObject);
  if (!isPlainObject(singular)) return out;
  const sc = singular['StorageClass'];
  if (typeof sc === 'string' && out.some((e) => e['StorageClass'] === sc)) {
    onCollision(sc);
    return out;
  }
  return [...out, singular];
}

export function shownLifecycleRuleId(id: unknown): string {
  return id === undefined || id === null || id === '' ? '(no Id)' : displayIdent(id);
}
