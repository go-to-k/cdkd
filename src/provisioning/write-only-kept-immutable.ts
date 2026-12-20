/**
 * Rows of `WRITE_ONLY_KEYS_KEPT_WHEN_OMITTED` (`write-only-properties.ts`)
 * for write-only keys a handler compares between its previous and desired
 * models and refuses to change (go-to-k/cdkd#8749). A LEAF.
 *
 * Cloud Control hands the handler the model it READ as the previous one, and
 * that model holds no write-only key, so re-sending one UNCHANGED reads to
 * the handler as a change it refuses `NotUpdatable`, on every update of the
 * resource. CloudFormation hands it the previous TEMPLATE, which holds the
 * key, so it sends nothing. Omitted, the handler leaves each key alone.
 * `write-only-handler-immutability-8749.test.ts` walks the replacement rules
 * for every write-only key such a check reads.
 *
 * Measured (us-east-1, raw Cloud Control A/B; a `Tags` change alone
 * succeeded each time):
 *  - `AWS::RDS::DBInstance`: the RDS handler's `isChangeMutable` failed "Resource
 *    is immutable" on a re-sent `SourceDBInstanceIdentifier` (a MySQL read
 *    replica) and `DBSnapshotIdentifier` (an instance restored from a DB
 *    snapshot). The point-in-time inputs run the same check in the handler
 *    source (`analyzer/replacement-rules/rds-immutability.ts`). A re-sent
 *    `MasterUserPassword` reset the master credentials (RDS event "Reset
 *    master credentials"); a re-sent `MasterUserAuthenticationType` FAILED on
 *    a replica and, without a password beside it, on a standalone instance;
 *    a re-sent `UseDefaultProcessorFeatures` modified the instance class.
 *  - Passwords a re-send resets to the same value (#8757 review, #8759): see
 *    the RDS and DocDB cluster rows. A declared `RotateMasterUserPassword:
 *    true` is NOT a row on DocDB or Lightsail: CloudFormation's own tags-only
 *    update rotated it too (#8759), so the re-send is parity (DocDB's needs
 *    `cc-read-back-exclusive-keys.ts` to succeed at all).
 *  - `AWS::SSM::Document`: a re-sent `Attachments` failed "Create-Only Property
 *    cannot be updated." on an Automation document holding an attachment;
 *    omitted, the attachment and the document version stayed.
 *  - `AWS::ElastiCache::ReplicationGroup` (cluster mode): a re-sent unchanged
 *    `NumNodeGroups` or `NodeGroupConfiguration` failed "Immutable"
 *    (go-to-k/cdkd#8739), and Cloud Control refuses a change of either before
 *    applying anything (#7100). Their kept-when-omitted rows live in
 *    `write-only-properties.ts`; listed here, an old record's mark on them is
 *    dropped too (go-to-k/cdkd#8750). The row covers every group: a
 *    cluster-mode-disabled one's re-send was not measured.
 */
import { isDeepStrictEqual } from 'node:util';
import type { TravelsWith } from './write-only-travel.js';

/** The RDS restore inputs and a replica's source: `isChangeMutable` reads each. */
const RDS_CREATE_INPUTS = [
  'SourceDBInstanceIdentifier',
  'DBSnapshotIdentifier',
  'RestoreTime',
  'SourceDBInstanceAutomatedBackupsArn',
  'SourceDbiResourceId',
  'UseLatestRestorableTime',
] as const;

/** Per type, the row keys no update applies: the handler refuses any change to them. */
const NEVER_APPLIED_ON_UPDATE: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['AWS::RDS::DBInstance', new Set<string>(RDS_CREATE_INPUTS)],
  ['AWS::SSM::Document', new Set(['Attachments'])],
  ['AWS::ElastiCache::ReplicationGroup', new Set(['NumNodeGroups', 'NodeGroupConfiguration'])],
]);

/** Whether no update of `resourceType` applies `key` (see {@link NEVER_APPLIED_ON_UPDATE}). */
export function isNeverAppliedOnUpdate(resourceType: string, key: string): boolean {
  return NEVER_APPLIED_ON_UPDATE.get(resourceType)?.has(key) === true;
}

/**
 * `unsettled` (an earlier failed update's marks, which every Cloud Control
 * patch re-sends) without the keys of {@link NEVER_APPLIED_ON_UPDATE} the
 * template leaves unchanged: no update can have applied part of one, so the
 * mark only re-sends the value the handler refuses. A record written before
 * go-to-k/cdkd#8749 carries such a mark from the refused update itself.
 *
 * "Unchanged" compares against `recorded` (`UpdateContext.unsettledRecordedValues`,
 * the record's value) where it holds the key: the deploy hands the provider
 * each unsettled name's previous value from the LIVE read
 * (`settleUnsettledPrevious`), which never holds a write-only key, so the
 * previous side alone would call every such key changed (go-to-k/cdkd#8750).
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
      // ModifyDBInstance takes the password, the managed-secret switch and the
      // authentication type together.
      ['MasterUserPassword', ['ManageMasterUserPassword', 'MasterUserAuthenticationType']],
      ['MasterUserAuthenticationType', ['ManageMasterUserPassword', 'MasterUserPassword']],
      // The processor features apply with the class.
      ['UseDefaultProcessorFeatures', ['ProcessorFeatures', 'DBInstanceClass']],
    ]),
  ],
  // Not an immutable key: a re-sent unchanged password made the handler's
  // ModifyDBCluster carry `masterUserPassword` (CloudTrail), a reset to the
  // same value CloudFormation never sends (#8757 review, us-east-1).
  [
    'AWS::RDS::DBCluster',
    new Map([['MasterUserPassword', ['ManageMasterUserPassword', 'MasterUserAuthenticationType']]]),
  ],
  // Same as the RDS cluster (#8759): the re-send made ModifyDBCluster carry
  // `masterUserPassword` (CloudTrail); omitted, ModifyDBCluster carried none.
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
 * Row keys left out while another key of the row changes (`ROW_KEYS_MEASURED_APART`):
 * no update applies them, so a re-send beside a password or processor change
 * only adds the refusal. A `{{resolve:...}}` password in the record never
 * equals its resolved value, so without this a snapshot-restored instance
 * with a generated password would re-send `DBSnapshotIdentifier` every time.
 */
export const IMMUTABLE_ON_RESEND_APART: ReadonlyArray<[string, ReadonlySet<string>]> = [
  ...NEVER_APPLIED_ON_UPDATE,
];

/**
 * The other write-only keys measured re-sent beside the omitted ones, with a
 * `Tags` change: each succeeded with no other service event. RDS: on a MySQL
 * read replica beside an omitted `SourceDBInstanceIdentifier`. SSM: beside an
 * omitted `Attachments`. (`SourceRegion` is create-only, so never re-sent
 * unchanged: Cloud Control refuses it before the handler runs.)
 */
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
  // Beside an omitted `MasterUserPassword` on an Aurora MySQL cluster.
  ['AWS::RDS::DBCluster', new Set(['DeleteAutomatedBackups'])],
];
