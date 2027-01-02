import { displayIdent } from '../../utils/display-safe.js';
import { SECRET_MASK, carriesSecretMask } from '../secret-redaction.js';
import { isDynamicReferenceString } from '../secret-redaction/rules.js';
import { parseWebACLArn } from '../../provisioning/providers/wafv2-arn.js';
import {
  COMPOSITE_ID_SEPARATOR,
  canonicalizeRoute53QueryName,
  segmentAfterAnchor,
} from '../../provisioning/composite-id.js';
import {
  s3TablesTableRefFromPhysicalId,
  s3TablesNamespaceRefFromPhysicalId,
  vpcGatewayAttachmentRefFromPhysicalId,
  REF_FROM_PHYSICAL_ID_HELPERS,
  REF_RETURNS_ARN_FROM_STATE,
  isPlaceholderArn,
} from './ref-values/type-refs.js';

export {
  s3TablesTableRefFromPhysicalId,
  lacksRecordedTableArn,
  s3TablesNamespaceRefFromPhysicalId,
  vpcGatewayAttachmentRefFromPhysicalId,
  lacksRecordedRefArn,
  REF_ARN_ATTRIBUTE_HEALED,
  REF_RETURNS_ARN_FROM_STATE,
  isPlaceholderArn,
} from './ref-values/type-refs.js';

export const AWS_NO_VALUE = Symbol('AWS::NoValue');

/**
 * Add a type only if its CFn `Ref` is the segment after the LAST `|`; verify per type (docs or
 * measured), not from the id shape.
 */
export const REF_RETURNS_SEGMENT_AFTER_PIPE = new Set<string>([
  'AWS::ApiGateway::Model',
  'AWS::ApiGateway::RequestValidator',
  'AWS::ApiGateway::Stage',
  'AWS::ApiGateway::Resource',
  'AWS::ApiGateway::Authorizer',
  'AWS::ApiGatewayV2::Stage',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Model',
  'AWS::ApiGatewayV2::Deployment',
  'AWS::ApiGatewayV2::RouteResponse',
  'AWS::ApiGatewayV2::IntegrationResponse',
  'AWS::Cognito::UserPoolClient',
  'AWS::Cognito::UserPoolResourceServer',
  'AWS::Cognito::UserPoolGroup',
  'AWS::Cognito::UserPoolIdentityProvider',
  'AWS::Cognito::UserPoolDomain',
  'AWS::Cognito::UserPoolUser',
  'AWS::AppConfig::Environment',
  'AWS::AppConfig::ConfigurationProfile',
  'AWS::AppConfig::HostedConfigurationVersion',
  'AWS::AppConfig::Deployment',
  'AWS::SSM::MaintenanceWindowTarget',
  'AWS::SSM::MaintenanceWindowTask',
  'AWS::CodeDeploy::DeploymentGroup',
  'AWS::GuardDuty::Filter',
  'AWS::AutoScaling::LifecycleHook',
  'AWS::ServiceDiscovery::Instance',
  'AWS::EC2::ClientVpnTargetNetworkAssociation',
  'AWS::GuardDuty::PublishingDestination',
  'AWS::GuardDuty::Master',
  'AWS::GuardDuty::Member',
  'AWS::EMR::InstanceFleetConfig',
  // S3Tables Namespace/Table and Glue::Table are deliberately absent: their `Ref` is not the last
  // `|` segment.
]);

/**
 * Ref is the FIRST segment. ApiGateway V1 and V2 Authorizer/Deployment orders are opposite; check
 * each type's primaryIdentifier.
 */
export const REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE = new Set<string>([
  'AWS::EC2::EIP',
  'AWS::ApiGateway::Deployment',
  'AWS::ApiGateway::DocumentationPart',
  'AWS::ApiGatewayV2::Authorizer',
  'AWS::ApiGatewayV2::ApiMapping',
  'AWS::ECS::Service',
  'AWS::EC2::VPCCidrBlock',
  'AWS::SES::ReceiptRule',
  'AWS::GuardDuty::IPSet',
  'AWS::GuardDuty::ThreatIntelSet',
  'AWS::EMR::InstanceGroupConfig',
]);

export const REF_RETURNS_NAME_FROM_ARN = new Map<string, string>([
  ['AWS::Events::Rule', ':rule/'],
  ['AWS::CloudTrail::Trail', ':trail/'],
]);

/** `arity` is the exact segment count required; `index` is 0-based. */
export const REF_RETURNS_SEGMENT_AT_INDEX = new Map<string, { arity: number; index: number }>([
  ['AWS::Route53::RecordSet', { arity: 3, index: 1 }],
  ['AWS::Route53::RecordSetGroup', { arity: 2, index: 1 }],
]);

export function graphQLSchemaCfnId(physicalId: string): string {
  return /^[a-z0-9]+$/.test(physicalId) ? `${physicalId}GraphQLSchema` : physicalId;
}

/**
 * Keep scoped to REF_RETURNS_ARN_FROM_STATE ARN attributes: a match lets the heal overwrite the
 * recorded value.
 */
export function isStalePlaceholderArnAttribute(
  resourceType: string,
  attributeName: string,
  value: unknown
): boolean {
  const arnAttributeKeys = REF_RETURNS_ARN_FROM_STATE.get(resourceType);
  if (!arnAttributeKeys?.includes(attributeName)) return false;
  return typeof value === 'string' && isPlaceholderArn(value);
}

export type RefStateLookup = (
  keys: readonly string[],
  options?: RefStateLookupOptions
) => string | undefined;

export interface RefStateLookupOptions {
  /** For callers with no redaction bag: scan past a masked value for a clean one in a later bag. */
  readonly preferCleanValue?: boolean;
  readonly dynamicReferenceIsRedacted?: boolean;
}

/**
 * Pass `onMaskedValue` only if the caller refuses on report: it skips masks, else the unguarded
 * raw id is served.
 */
export function refStateLookupFromResource(
  resource: {
    properties?: Record<string, unknown>;
    attributes?: Record<string, unknown>;
  },
  onMaskedValue?: (key: string) => void
): RefStateLookup {
  return (keys, options) => {
    let deferredMask: string | undefined;
    let masked: { readonly key: string; readonly notify: (key: string) => void } | undefined;
    for (const source of [resource.properties, resource.attributes]) {
      if (!source) continue;
      for (const key of keys) {
        // allow-template-keyed-bag-read: `keys` is the fixed list cdkd passes to a
        // `RefStateLookup`, not template text.
        const value = source[key];
        if (typeof value === 'string' && value.length > 0) {
          const dynamicReference =
            options?.dynamicReferenceIsRedacted === true && isDynamicReferenceString(value);
          if (carriesSecretMask(value) || dynamicReference) {
            if (onMaskedValue === undefined) {
              const served = dynamicReference ? SECRET_MASK : value;
              if (options?.preferCleanValue !== true) return served;
              deferredMask ??= served;
              continue;
            }
            masked ??= { key, notify: onMaskedValue };
            continue;
          }
          return value;
        }
      }
    }
    if (deferredMask !== undefined) return deferredMask;
    if (masked !== undefined) masked.notify(masked.key);
    return undefined;
  };
}

/**
 * Either name may contain `|`, so anchor on the recorded DatabaseName; keep in step with
 * GlueProvider's `decodeTableId`.
 */
export function glueTableRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string | undefined {
  const firstPipe = physicalId.indexOf(COMPOSITE_ID_SEPARATOR);
  if (firstPipe < 0) return undefined;
  if (physicalId.includes(COMPOSITE_ID_SEPARATOR, firstPipe + 1) && stateLookup) {
    const anchor = stateLookup(['DatabaseName'], { preferCleanValue: true });
    if (anchor !== undefined && carriesSecretMask(anchor)) return anchor;
    const tableName = segmentAfterAnchor(physicalId, anchor);
    if (tableName !== undefined) return tableName;
    const catalogId = stateLookup(['CatalogId'], { preferCleanValue: true });
    if (
      typeof catalogId === 'string' &&
      typeof anchor === 'string' &&
      !carriesSecretMask(catalogId)
    ) {
      const ccTableName = segmentAfterAnchor(
        physicalId,
        `${catalogId}${COMPOSITE_ID_SEPARATOR}${anchor}`
      );
      if (ccTableName !== undefined) return ccTableName;
    }
  }
  return physicalId.substring(firstPipe + 1);
}

/** CloudFormation's `Ref` has no trailing dot and is lower-case; an octal escape stays as declared. */
function cfnRecordName(name: string): string {
  // A reference to a secret is case-sensitive.
  if (name.includes('{{resolve:')) return name;
  return name.toLowerCase().replace(/\.$/, '');
}

/**
 * Anchor on recorded Type and Name like Route53Provider; an unanchored id can be the record name
 * itself and passes through.
 */
export function recordSetRefFromPhysicalId(
  physicalId: string,
  stateLookup?: RefStateLookup
): string | undefined {
  const firstPipe = physicalId.indexOf(COMPOSITE_ID_SEPARATOR);
  const lastPipe = physicalId.lastIndexOf(COMPOSITE_ID_SEPARATOR);
  if (firstPipe <= 0 || lastPipe === firstPipe) return undefined;
  const name = physicalId.slice(firstPipe + 1, lastPipe);
  if (!name.includes(COMPOSITE_ID_SEPARATOR) || !stateLookup) return undefined;
  // Check `Type` first, so a masked `Name` is never reported for an id whose type does not match.
  const anchorOptions = { dynamicReferenceIsRedacted: true } as const;
  const recordedType = stateLookup(['Type'], anchorOptions);
  if (recordedType !== undefined && carriesSecretMask(recordedType)) return recordedType;
  if (recordedType === undefined || physicalId.slice(lastPipe + 1) !== recordedType) {
    return undefined;
  }
  const recordedName = stateLookup(['Name'], anchorOptions);
  if (recordedName !== undefined && carriesSecretMask(recordedName)) return recordedName;
  if (recordedName === undefined) return undefined;
  return canonicalizeRoute53QueryName(name) === canonicalizeRoute53QueryName(recordedName)
    ? cfnRecordName(name)
    : undefined;
}

export function cfnRefValueFromPhysicalId(
  resourceType: string,
  physicalId: string,
  stateLookup?: RefStateLookup
): string {
  if (resourceType === 'AWS::S3Tables::Table') {
    return s3TablesTableRefFromPhysicalId(physicalId, stateLookup);
  }
  if (resourceType === 'AWS::S3Tables::Namespace') {
    return s3TablesNamespaceRefFromPhysicalId(physicalId);
  }
  if (resourceType === 'AWS::EC2::VPCGatewayAttachment') {
    return vpcGatewayAttachmentRefFromPhysicalId(physicalId);
  }
  if (resourceType === 'AWS::AppSync::GraphQLSchema') {
    return graphQLSchemaCfnId(physicalId);
  }
  const typeRef = REF_FROM_PHYSICAL_ID_HELPERS.get(resourceType);
  if (typeRef) return typeRef(physicalId, stateLookup);
  if (resourceType === 'AWS::Glue::Table') {
    const tableName = glueTableRefFromPhysicalId(physicalId, stateLookup);
    if (tableName !== undefined) {
      return tableName;
    }
  }
  // Log stream and subscription filter names may contain `|`; log group names cannot.
  if (resourceType === 'AWS::Logs::LogStream') {
    const i = physicalId.indexOf('|');
    if (i >= 0) return physicalId.substring(i + 1);
  }
  if (resourceType === 'AWS::Logs::SubscriptionFilter') {
    const i = physicalId.lastIndexOf('|');
    if (i >= 0) return physicalId.substring(0, i);
  }
  // The id is `<SelectionId>_<BackupPlanId>`; read the recorded attribute rather than splitting on
  // `_`.
  if (resourceType === 'AWS::Backup::BackupSelection' && stateLookup) {
    const selectionId = stateLookup(['SelectionId']);
    if (selectionId) {
      return selectionId;
    }
  }
  if (resourceType === 'AWS::CodeCommit::Repository' && stateLookup) {
    const repositoryId = stateLookup(['RepositoryId']);
    if (repositoryId) {
      return repositoryId;
    }
  }
  if (resourceType === 'AWS::WAFv2::WebACL' && physicalId.startsWith('arn:')) {
    const { id, name, scope } = parseWebACLArn(physicalId);
    if (name && id) {
      return `${name}|${id}|${scope}`;
    }
    return physicalId;
  }
  const nameMarker = REF_RETURNS_NAME_FROM_ARN.get(resourceType);
  if (nameMarker && physicalId.startsWith('arn:')) {
    const markerIdx = physicalId.indexOf(nameMarker);
    if (markerIdx >= 0) {
      const segment = physicalId.substring(markerIdx + nameMarker.length);
      // Split on the LAST slash: partner bus names contain `/`, rule names cannot. A type whose
      // names allow `/` needs its own handling.
      const slashIdx = segment.lastIndexOf('/');
      if (slashIdx >= 0) {
        return `${segment.substring(0, slashIdx)}|${segment.substring(slashIdx + 1)}`;
      }
      return segment;
    }
  }
  if (REF_RETURNS_SEGMENT_AFTER_PIPE.has(resourceType)) {
    const pipeIdx = physicalId.lastIndexOf('|');
    if (pipeIdx >= 0) {
      return physicalId.substring(pipeIdx + 1);
    }
  }
  if (REF_RETURNS_SEGMENT_BEFORE_FIRST_PIPE.has(resourceType)) {
    const pipeIdx = physicalId.indexOf('|');
    if (pipeIdx >= 0) {
      return physicalId.substring(0, pipeIdx);
    }
  }
  if (resourceType === 'AWS::Route53::RecordSet') {
    const recordName = recordSetRefFromPhysicalId(physicalId, stateLookup);
    if (recordName !== undefined) {
      return recordName;
    }
  }
  const segmentSpec = REF_RETURNS_SEGMENT_AT_INDEX.get(resourceType);
  if (segmentSpec) {
    const parts = physicalId.split('|');
    if (parts.length === segmentSpec.arity) {
      const segment = parts[segmentSpec.index];
      if (segment) {
        return resourceType === 'AWS::Route53::RecordSet' ? cfnRecordName(segment) : segment;
      }
    }
  }
  const arnAttributeKeys = REF_RETURNS_ARN_FROM_STATE.get(resourceType);
  if (arnAttributeKeys && stateLookup) {
    const arn = stateLookup(arnAttributeKeys);
    if (arn && !isPlaceholderArn(arn)) {
      return arn;
    }
  }
  return physicalId;
}

/** `Fn::Transform` is expanded at synthesis; listing it keeps a stray occurrence from throwing. */
export const HANDLED_INTRINSIC_KEYS = new Set<string>([
  'Ref',
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Cidr',
  'Fn::Transform',
]);

export function detectUnknownIntrinsicKey(obj: Record<string, unknown>): string | undefined {
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    return undefined;
  }
  const key = keys[0]!;
  if (key !== 'Ref' && !key.startsWith('Fn::')) {
    return undefined;
  }
  if (HANDLED_INTRINSIC_KEYS.has(key)) {
    return undefined;
  }
  return key;
}

export function buildUnknownIntrinsicError(key: string): Error {
  const title = `Support intrinsic ${key}`;
  const issueUrl =
    `https://github.com/go-to-k/cdkd/issues/new` +
    `?title=${encodeURIComponent(title)}&labels=intrinsic-support`;
  // `key` is untrusted template text: quote only plain keys. The whitespace test rejects
  // `displayIdent`'s own truncated output.
  const shown =
    !/\s/.test(key) && displayIdent(key) === key
      ? `"${key}"`
      : 'whose name is not a plain identifier';
  return new Error(
    `Unsupported CloudFormation intrinsic function ${shown}: ` +
      `cdkd does not support resolving it yet. ` +
      `Deploying this template would produce a broken value. ` +
      `Please request support by opening an issue: ${issueUrl}`
  );
}
