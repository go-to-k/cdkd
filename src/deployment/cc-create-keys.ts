import { ingressRuleSourceKey, recordedSgRuleId } from '../provisioning/sg-rule-identity.js';
import { isUsableIdentityValue } from './recorded-identity-attributes.js';
import { appSyncGraphQLApiSdkPhysicalId } from '../provisioning/sticky-exempt-physical-id.js';
import { canonicalizeRoute53QueryName } from '../provisioning/composite-id.js';
import {
  bareHostedZoneId,
  normalizeRecordName,
  parseRecordSetCompositeId,
} from '../provisioning/providers/route53/shared.js';
import { cfnRefValueFromPhysicalId } from './intrinsic-resolver/ref-values.js';
import { UNREVIEWED_HELD_KEY_TYPES } from '../provisioning/unreviewed-safety.generated.js';
import { hasReadableOrphans, unreadableOrphanRecords } from '../state/malformed-resources-bag.js';
import { CdkdError } from '../utils/error-handler.js';
import { markNonRetryable } from './retryable-errors/marks.js';
import type { CompletedOperation } from './rollback-executor/types.js';
import type { RollbackJournalSegment } from '../types/rollback-journal.js';
import type { StackOrphanRecord, StackState } from '../types/state.js';
import { vpcGatewayAttachmentRefFromPhysicalId } from './intrinsic-resolver/ref-values/type-refs.js';
import { physicalIdKey } from './replacement-name-holder/name-keys.js';

interface KeyRecord {
  readonly resourceType?: unknown;
  readonly physicalId?: unknown;
  readonly properties?: Record<string, unknown> | undefined;
  readonly attributes?: Record<string, unknown> | undefined;
}

type Records = Readonly<Record<string, KeyRecord>>;
type OtherCopies = Pick<StackState, 'supersededResources' | 'orphans'>;

/** The same stack's other copies, including those a replay leaves behind. */
export interface CcCreateHistory {
  readonly state?: OtherCopies | undefined;
  /** Null means the journal was unreadable. Undefined means no journal. */
  readonly segments?: readonly RollbackJournalSegment[] | null | undefined;
  readonly completedOps?: readonly CompletedOperation[];
  /** Shared across completed and failed replays, including earlier segments. */
  readonly retained?: Map<KeyRecord, string>;
  readonly mintedOrphans?: readonly StackOrphanRecord[];
  readonly supersededHost?: OtherCopies;
  readonly failedOps?:
    | readonly {
        logicalId?: string;
        resourceType: string;
        physicalId?: string | undefined;
        physicalIdRecoveredFromError?: boolean | undefined;
        attemptedProperties?: Record<string, unknown> | undefined;
      }[]
    | undefined;
  readonly resumes?: ReadonlyMap<string, { resourceType: string; identifier: string }>;
}

/** These SDK providers store one component as the physical id. */
const SDK_ID_FIELD = new Map([
  ['AWS::ApiGateway::Stage', 'StageName'],
  ['AWS::ApiGateway::Deployment', 'DeploymentId'],
  ['AWS::Lambda::Permission', 'Id'],
  ['AWS::EMR::InstanceFleetConfig', 'InstanceFleetId'],
  ['AWS::EMR::InstanceGroupConfig', 'InstanceGroupId'],
]);

/** Match the SDK's octal, case and trailing-dot comparison, then escape
 * literal separators so the normalized name stays a single key field. */
export function recordSetNameKey(name: string): string {
  return canonicalizeRoute53QueryName(normalizeRecordName(name));
}

/** An SDK record chosen by HostedZoneName has the resolved id only in
 * its address. A legacy import may instead have just a name containing
 * pipes, so require both anchors before extracting the zone (#3890). */
function recordSetKey(id: string, record: KeyRecord): string | undefined {
  const props = record.properties;
  const name = props?.['Name'];
  const kind = props?.['Type'];
  const set = props?.['SetIdentifier'] ?? '';
  if (typeof name !== 'string' || typeof kind !== 'string' || typeof set !== 'string')
    return undefined;
  let zone = props?.['HostedZoneId'];
  if (typeof zone !== 'string' || !zone) {
    const parsed = parseRecordSetCompositeId(id);
    if (!parsed || parsed.type !== kind || recordSetNameKey(parsed.name) !== recordSetNameKey(name))
      return undefined;
    zone = parsed.hostedZoneId;
  }
  if (typeof zone !== 'string' || !zone) return undefined;
  return [recordSetNameKey(name), bareHostedZoneId(zone), kind, set].join('|');
}

/** Match the CC spelling as well as the provider's exact address. No schema lookup. */
function recordedKey(type: string, id: string, record: KeyRecord): string | undefined {
  const fields = UNREVIEWED_HELD_KEY_TYPES.get(type);
  if (!fields?.length) return undefined;
  if (type === 'AWS::Route53::RecordSet') return recordSetKey(id, record);
  const sdkField = id.includes('|') ? undefined : SDK_ID_FIELD.get(type);
  const parts: string[] = [];
  for (const field of fields) {
    // An SDK provider can generate or rewrite a name. A template property
    // alone is not evidence against its recorded single-field physical id.
    const value =
      field === sdkField
        ? id
        : (record.attributes?.[field] ??
          (fields.length > 1 ? record.properties?.[field] : undefined));
    if (typeof value !== 'string' || !value || value.includes('***')) return undefined;
    parts.push(value);
  }
  return parts.join('|');
}

function keysOf(type: string, id: string): string[] {
  if (type === 'AWS::Route53::RecordSet') {
    // CC uses Name|HostedZoneId|Type|SetIdentifier. Both the DNS name
    // and the case-sensitive set identifier can contain a literal pipe.
    // Returned IDs have no field boundaries. Any valid split can veto a
    // create, none is proof of ownership. Look ahead for overlapping splits.
    const keys: string[] = [];
    const split = /(?=(\|((?:\/hostedzone\/)?[Zz][A-Za-z0-9]*)\|([A-Z0-9]+)(?:\||$)))/g;
    for (const match of id.matchAll(split)) {
      if (!match.index) continue;
      // A wire name is at most 255 bytes, even if every byte is
      // represented by a four-character octal escape in the identifier.
      if (match.index > 4 * 255) break;
      const name = recordSetNameKey(id.slice(0, match.index));
      const set = id.slice(match.index + match[1]!.length);
      keys.push(type + '\0' + [name, bareHostedZoneId(match[2]!), match[3], set].join('|'));
    }
    if (keys.length) return keys;
  }
  return [keyOf(type, id)];
}

function keyOf(type: string, id: string): string {
  if (type === 'AWS::AppSync::GraphQLApi' && id.startsWith('arn:')) {
    try {
      id = appSyncGraphQLApiSdkPhysicalId(id);
    } catch {
      // Unknown ARN shape: still protect its exact spelling.
    }
  } else if (type === 'AWS::CloudTrail::Trail') {
    id = cfnRefValueFromPhysicalId(type, id);
  } else if (type === 'AWS::KMS::Key') {
    // Explicit imports may retain a key ARN accepted by DescribeKey.
    // An alias is mutable and cannot be decoded into a key id.
    id = id.replace(/^arn:[^:]+:kms:[^:]+:\d{12}:key\//, '');
  } else if (type === 'AWS::CodeBuild::Project') {
    id = id.replace(/^arn:[^:]+:codebuild:[^:]+:\d{12}:project\//, '');
  } else if (type === 'AWS::ServiceDiscovery::Service') {
    id = id.replace(/^arn:[^:]+:servicediscovery:[^:]+:\d{12}:service\//, '');
  } else if (type === 'AWS::Route53::HostedZone') {
    id = bareHostedZoneId(id);
  } else if (type === 'AWS::Budgets::Budget') {
    id = id.replace(/^arn:[^:]+:budgets::\d{12}:budget\//, '');
  } else if (type === 'AWS::ApiGateway::Account') {
    // One control-plane account per region, including older imported ids.
    id = 'ApiGatewayAccount';
  } else if (type === 'AWS::Lambda::Permission') {
    // Fold the ARN or partial ARN to its function name, retaining any
    // qualifier and the statement id. A match vetoes a create only.
    id = id.replace(/^(?:arn:[^:]+:lambda:[^:]+:)?\d{12}:function:(?=[^|]+\|)/, '');
  } else if (type === 'AWS::EC2::VPCGatewayAttachment') {
    id = vpcGatewayAttachmentRefFromPhysicalId(id);
  }
  return type + '\0' + physicalIdKey(type, id);
}

/**
 * A Cloud Control create can write an existing object and return its id
 * (#8310). Index the stack once, only on the first such create. A key is
 * always scoped to the type and stack. Never put it in an error or a log.
 */
export class CcCreateKeys {
  private owners: Map<string, Set<string>> | undefined;
  private readonly claims = new Map<string, string>();
  private readonly gone = new Map<string, KeyRecord[]>();
  private readonly retained: Map<KeyRecord, string>;
  private readonly deleted = new Map<string, KeyRecord>();
  /** go-to-k/cdkd#8642: live records whose own failed update removed their resource. */
  private readonly ownRemoved = new Set<string>();

  private readonly records: Records;
  private readonly deletedBeforeCreate: ReadonlySet<string> | undefined;
  private readonly history: CcCreateHistory;
  private readonly before: Records | undefined;
  private readonly kept: ReadonlyArray<readonly [string, KeyRecord]>;

  constructor(
    records: Records,
    deletedBeforeCreate?: ReadonlySet<string>,
    history: CcCreateHistory = {},
    before?: Records,
    kept: ReadonlyArray<readonly [string, KeyRecord]> = []
  ) {
    this.records = records;
    this.deletedBeforeCreate = deletedBeforeCreate;
    this.history = history;
    this.retained = history.retained ?? new Map();
    this.before = before;
    this.kept = kept;
  }

  /** A reverse replacement confirmed its new copy deleted before re-creating the old one. */
  confirmDeleted(logicalId: string, current: KeyRecord): void {
    this.deleted.set(logicalId, current);
  }

  /**
   * go-to-k/cdkd#8642: AWS reported gone the resource this logical id's live
   * record names, after its own failed update removed it. The record holds no
   * key while the rollback re-creates it from that record; another logical
   * id's record still does.
   */
  confirmOwnRemoval(logicalId: string): void {
    this.ownRemoved.add(logicalId);
  }

  /** The re-create {@link confirmOwnRemoval} allowed has run: the record holds its key again. */
  endOwnRemoval(logicalId: string): void {
    this.ownRemoved.delete(logicalId);
  }

  /** A rollback intentionally left this copy in AWS and removed its live row. */
  retain(logicalId: string, record: KeyRecord): void {
    this.retained.set(record, logicalId);
    this.record('a retained copy of ' + logicalId, record);
  }

  /** A replay's survivor probe confirmed this old copy gone. */
  confirmGone(logicalId: string, previous: KeyRecord): void {
    const confirmed = this.gone.get(logicalId) ?? [];
    confirmed.push(previous);
    this.gone.set(logicalId, confirmed);
    // Rebuild on demand without discarding reservations.
    this.owners = undefined;
  }

  private confirmedGone(logicalId: string, record: KeyRecord): boolean {
    return this.gone.get(logicalId)?.some((previous) => this.sameCopy(record, previous)) ?? false;
  }

  /** Equal SDK ids need positive evidence of the same parent or source.
   * Unlike a holder veto, an undecidable comparison cannot release a key. */
  private sameCopy(record: KeyRecord, previous: KeyRecord): boolean {
    const { resourceType: type, physicalId: id } = record;
    if (typeof type !== 'string' || !isUsableIdentityValue(id)) return false;
    if (previous.resourceType !== type || previous.physicalId !== id) return false;
    if (type === 'AWS::EC2::SecurityGroupIngress' && id.includes('|')) {
      const source = ingressRuleSourceKey(record.properties);
      return (
        isUsableIdentityValue(source) &&
        source === ingressRuleSourceKey(previous.properties) &&
        recordedSgRuleId(record.attributes) === recordedSgRuleId(previous.attributes)
      );
    }
    if (type === 'AWS::Route53::RecordSet' || (SDK_ID_FIELD.has(type) && !id.includes('|'))) {
      const alias = recordedKey(type, id, record);
      return isUsableIdentityValue(alias) && alias === recordedKey(type, id, previous);
    }
    return true;
  }

  /** Newly recorded ids, including an SDK write beside a Cloud Control create. */
  record(logicalId: string, record: KeyRecord | undefined): void {
    if (!this.owners || !record) return;
    const { resourceType, physicalId } = record;
    if (
      typeof resourceType !== 'string' ||
      !UNREVIEWED_HELD_KEY_TYPES.has(resourceType) ||
      typeof physicalId !== 'string'
    )
      return;
    const add = (key: string): void => {
      const owners = this.owners!.get(key);
      if (owners) owners.add(logicalId);
      else this.owners!.set(key, new Set([logicalId]));
    };
    for (const key of keysOf(resourceType, physicalId)) add(key);
    const alias = recordedKey(resourceType, physicalId, record);
    if (alias !== undefined && alias !== physicalId) {
      for (const key of keysOf(resourceType, alias)) add(key);
    }
  }

  private index(): void {
    // Pending CREATE recovery can precede the command's ordinary state
    // checks. A partial index could incorrectly clear a pending request.
    const { state, mintedOrphans, supersededHost, segments, resumes } = this.history;
    if (segments === null) {
      throw markNonRetryable(
        new CdkdError(
          'Cannot verify Cloud Control ownership because the rollback journal could not be read. Check journal access and retry.',
          'UNREADABLE_CC_CREATE_HISTORY'
        )
      );
    }
    if (state && (!hasReadableOrphans(state) || unreadableOrphanRecords(state).length > 0)) {
      throw markNonRetryable(
        new CdkdError(
          'Cannot verify Cloud Control ownership because the stack has unreadable orphan records. Repair the stack state before retrying.',
          'UNREADABLE_ORPHANS'
        )
      );
    }
    this.owners = new Map();
    for (const [id, record] of Object.entries(this.records)) this.record(id, record);
    if (this.before && this.before !== this.records) {
      for (const [id, record] of Object.entries(this.before)) {
        if (this.records[id] !== record) this.record(id, record);
      }
    }
    // DeletionPolicy: Retain applies to the rollback of a CREATE. On an
    // UPDATE the same active row may be deleted under UpdateReplacePolicy.
    for (const [id, record] of this.kept) {
      if (this.records[id] !== record && this.deleted.get(id) !== record) {
        this.record('a retained copy of ' + id, record);
      }
    }
    for (const [record, id] of this.retained) this.record('a retained copy of ' + id, record);
    for (const rows of [state?.supersededResources, supersededHost?.supersededResources]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (row?.state && !this.confirmedGone(row.logicalId, row.state))
          this.record('a superseded copy of ' + row.logicalId, row.state);
      }
    }
    for (const rows of [state?.orphans, mintedOrphans]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (row?.state) this.record('an orphan of ' + row.logicalId, row.state);
      }
    }
    for (const ops of [
      this.history.completedOps,
      ...(segments ?? []).map((segment) => segment.operations),
    ]) {
      for (const op of ops ?? []) {
        const old = op.previousState;
        if (op.changeType !== 'UPDATE' || !old) continue;
        // Older journals predate oldResourceRetained. Only replacements
        // can leave an old copy behind, and an explicit false wins.
        const legacyRetain =
          op.oldResourceRetained === undefined &&
          old.updateReplacePolicy === 'Retain' &&
          !op.oldDeletedBeforeCreate &&
          op.wasReplaced !== false &&
          (op.wasReplaced === true || !this.sameCopy(old, op));
        if (op.oldResourceRetained ?? legacyRetain) {
          this.record('a retained copy of ' + op.logicalId, old);
        } else if (
          op.oldResourceMaySurvive !== undefined &&
          !this.confirmedGone(op.logicalId, old)
        ) {
          this.record('a superseded copy of ' + op.logicalId, old);
        }
      }
    }
    for (const ops of [
      this.history.failedOps,
      ...(segments ?? []).map((segment) => segment.failedOperations),
    ]) {
      for (const op of ops ?? []) {
        if (op.physicalIdRecoveredFromError !== undefined) {
          this.record('a journaled copy of ' + op.logicalId, {
            ...op,
            properties: op.attemptedProperties,
          });
        }
      }
    }
    for (const [id, resumed] of resumes ?? []) {
      for (const key of keysOf(resumed.resourceType, resumed.identifier)) {
        const prior = this.claims.get(key);
        if (prior !== undefined && prior !== id) {
          this.record('another pending create', { ...resumed, physicalId: resumed.identifier });
        } else this.claims.set(key, id);
      }
    }
  }

  /**
   * Reserve before sending and before any readback. A retry can use its
   * own reservation. Only the caller's active row can trigger delete-first:
   * another owner MUST take precedence, regardless of insertion order.
   */
  holder(
    resourceType: string,
    physicalId: string | undefined,
    logicalId: string,
    beforeDelete = false
  ): string | undefined {
    if (!UNREVIEWED_HELD_KEY_TYPES.has(resourceType)) return undefined;
    if (!this.owners) this.index();
    // Even an AWS-assigned ID needs readable history before we send
    // the request. Otherwise we could not check its eventual result.
    if (!physicalId) return undefined;
    const keys = keysOf(resourceType, physicalId);
    let own: string | undefined;
    for (const key of keys) {
      const owner = this.owner(resourceType, key, logicalId, beforeDelete);
      if (owner !== undefined && owner !== logicalId) return owner;
      own ??= owner;
    }
    // Multiple plausible addresses may veto a write but cannot prove
    // that this logical ID owns the target for a delete-first retry.
    if (own !== undefined) return keys.length === 1 ? own : 'a possible copy of ' + logicalId;
    for (const key of keys) this.claims.set(key, logicalId);
    return undefined;
  }

  private owner(
    resourceType: string,
    key: string,
    logicalId: string,
    beforeDelete: boolean
  ): string | undefined {
    const owners = this.owners!.get(key);
    // A readopted journal entry may now also be an active row. Name
    // that sibling first, while still giving every other copy a veto.
    let other: string | undefined;
    for (const owner of owners ?? []) {
      if (owner === logicalId) continue;
      if (Object.hasOwn(this.records, owner)) return owner;
      other ??= owner;
    }
    if (other !== undefined) return other;
    const claim = this.claims.get(key);
    if (claim !== undefined && claim !== logicalId) return claim;
    if (owners?.has(logicalId)) {
      const active = Object.hasOwn(this.records, logicalId);
      const live = active ? this.records[logicalId] : this.deleted.get(logicalId);
      const alias =
        live?.resourceType === resourceType && typeof live.physicalId === 'string'
          ? recordedKey(resourceType, live.physicalId, live)
          : undefined;
      if (
        live?.resourceType !== resourceType ||
        typeof live.physicalId !== 'string' ||
        (!keysOf(resourceType, live.physicalId).includes(key) &&
          (alias === undefined || !keysOf(resourceType, alias).includes(key)))
      ) {
        return 'a prior copy of ' + logicalId;
      }
      if (
        active &&
        !beforeDelete &&
        !this.deletedBeforeCreate?.has(logicalId) &&
        !this.ownRemoved.has(logicalId)
      ) {
        if (
          keysOf(resourceType, live.physicalId).length > 1 ||
          (alias !== undefined && keysOf(resourceType, alias).length > 1)
        ) {
          return 'a possible copy of ' + logicalId;
        }
        return logicalId;
      }
    }
    return undefined;
  }
}
