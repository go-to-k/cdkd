/**
 * Cloud Control's previous model lacks write-only keys, so handlers see an unchanged re-send as a
 * change and may refuse it.
 */
import { isDeepStrictEqual } from 'node:util';
import type { TravelsWith } from './write-only-travel.js';

const RDS_CREATE_INPUTS = [
  'SourceDBInstanceIdentifier',
  'DBSnapshotIdentifier',
  'RestoreTime',
  'SourceDBInstanceAutomatedBackupsArn',
  'SourceDbiResourceId',
  'UseLatestRestorableTime',
] as const;

const NEVER_APPLIED_ON_UPDATE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::RDS::DBInstance', new Set<string>(RDS_CREATE_INPUTS)],
  ['AWS::SSM::Document', new Set(['Attachments'])],
  ['AWS::ElastiCache::ReplicationGroup', new Set(['NumNodeGroups', 'NodeGroupConfiguration'])],
]);

export function isNeverAppliedOnUpdate(resourceType: string, key: string): boolean {
  return NEVER_APPLIED_ON_UPDATE.get(resourceType)?.has(key) === true;
}

/**
 * Compare against the recorded value: the previous side comes from a live read, which never holds
 * write-only keys.
 */
export function unsettledWithoutNeverApplied(
  resourceType: string,
  unsettled: ReadonlySet<string> | undefined,
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  recorded?: Readonly<Record<string, unknown>>
): ReadonlySet<string> | undefined {
  const never = NEVER_APPLIED_ON_UPDATE.get(resourceType);
  if (unsettled === undefined || never === undefined) return unsettled;
  const before = (key: string): unknown =>
    recorded !== undefined && Object.hasOwn(recorded, key) ? recorded[key] : previous[key];
  const kept = [...unsettled].filter(
    (key) => !never.has(key) || !isDeepStrictEqual(desired[key], before(key))
  );
  return kept.length === unsettled.size ? unsettled : new Set(kept);
}

export const IMMUTABLE_ON_RESEND_ROWS: ReadonlyArray<[string, ReadonlyMap<string, TravelsWith>]> = [
  [
    'AWS::RDS::DBInstance',
    new Map<string, TravelsWith>([
      ...RDS_CREATE_INPUTS.map((key): [string, TravelsWith] => [key, []]),
      // ModifyDBInstance takes the password, managed-secret switch and authentication type
      // together.
      ['MasterUserPassword', ['ManageMasterUserPassword', 'MasterUserAuthenticationType']],
      ['MasterUserAuthenticationType', ['ManageMasterUserPassword', 'MasterUserPassword']],
      // The processor features apply with the class.
      ['UseDefaultProcessorFeatures', ['ProcessorFeatures', 'DBInstanceClass']],
    ]),
  ],
  // A re-sent unchanged password makes the handler reset it, which CloudFormation never does.
  [
    'AWS::RDS::DBCluster',
    new Map([['MasterUserPassword', ['ManageMasterUserPassword', 'MasterUserAuthenticationType']]]),
  ],
  ['AWS::DocDB::DBCluster', new Map([['MasterUserPassword', ['ManageMasterUserPassword']]])],
  [
    'AWS::SSM::Document',
    // A new document version (`UpdateMethod: NewVersion`) carries its attachments.
    new Map([
      ['Attachments', ['Content', 'DocumentFormat', 'Requires', 'TargetType', 'VersionName']],
    ]),
  ],
];

/**
 * A `{{resolve:...}}` password never equals its resolved value, so omit these even while another
 * key of the row changes.
 */
export const IMMUTABLE_ON_RESEND_APART: ReadonlyArray<[string, ReadonlySet<string>]> = [
  ...NEVER_APPLIED_ON_UPDATE,
];

export const IMMUTABLE_ON_RESEND_MEASURED_BESIDE: ReadonlyArray<[string, ReadonlySet<string>]> = [
  [
    'AWS::RDS::DBInstance',
    new Set([
      'AllowMajorVersionUpgrade',
      'ApplyImmediately',
      'CertificateRotationRestart',
      'DeleteAutomatedBackups',
    ]),
  ],
  ['AWS::SSM::Document', new Set(['UpdateMethod'])],
  ['AWS::RDS::DBCluster', new Set(['DeleteAutomatedBackups'])],
];
