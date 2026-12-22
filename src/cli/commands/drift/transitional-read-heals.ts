import { coerceCfnBoolean } from '../../../provisioning/config-shape.js';

type Bag = Record<string, unknown>;

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const scalarText = (value: unknown): string | undefined =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined;

export function instanceMonitoringIsDeclared(properties: Bag, aws: Bag): boolean {
  const declared = coerceCfnBoolean(properties['Monitoring']);
  return declared !== undefined && aws['Monitoring'] === declared;
}

export function instanceProfileIsDeclared(properties: Bag, aws: Bag): boolean {
  const declared = properties['IamInstanceProfile'];
  const live = aws['IamInstanceProfile'];
  if (typeof declared !== 'string' || declared === '' || typeof live !== 'string') return false;
  if (live === declared) return true;
  return (
    live.startsWith('arn:') &&
    live.includes(':instance-profile/') &&
    live.slice(live.lastIndexOf('/') + 1) === declared
  );
}

export function instanceMetadataOptionsIsDeclared(
  properties: Bag,
  aws: Bag,
  observed: Bag
): boolean {
  const declared = properties['MetadataOptions'];
  const live = aws['MetadataOptions'];
  const recorded = observed['MetadataOptions'];
  if (!isBag(declared) || !isBag(live) || !isBag(recorded)) return false;
  const declaredKeys = Object.keys(declared);
  if (declaredKeys.length === 0) return false;
  for (const key of declaredKeys) {
    const want = scalarText(declared[key]);
    if (want === undefined || scalarText(live[key]) !== want) return false;
  }
  for (const key of new Set([...Object.keys(live), ...Object.keys(recorded)])) {
    if (declaredKeys.includes(key)) continue;
    if (scalarText(live[key]) !== scalarText(recorded[key])) return false;
  }
  return true;
}

export function efsBackupPolicyIsDeclared(properties: Bag, aws: Bag): boolean {
  const declared = properties['BackupPolicy'];
  const live = aws['BackupPolicy'];
  if (!isBag(declared) || !isBag(live)) return false;
  const status = declared['Status'];
  return typeof status === 'string' && status !== '' && live['Status'] === status;
}
