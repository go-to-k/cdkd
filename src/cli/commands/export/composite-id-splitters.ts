import { displayPhysicalId } from '../../../provisioning/secret-physical-id.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { showRecordValue } from './render.js';
import { parseWebACLArn } from '../../../provisioning/providers/wafv2-arn.js';
import {
  APIGWV2_GENERATED_ID_PATTERN,
  APPCONFIG_ID_PATTERN,
  COGNITO_CLIENT_ID_PATTERN,
  COGNITO_DOMAIN_PATTERN,
  COGNITO_USER_POOL_ID_PATTERN,
  ECS_SERVICE_ARN_PATTERN,
  EIP_ALLOCATION_ID_PREFIX,
  EMR_CLUSTER_ID_PATTERN,
  parentChildSplitter,
  EIP_PUBLIC_IP_PATTERN,
  VPC_CIDR_ASSOCIATION_ID_PREFIX,
  VPC_ID_PATTERN,
  readStringProperty,
  resolveGatewayAttachmentType,
  resolveRouteDestination,
  restApiChildSplitter,
} from './composite-id-shapes.js';

export const UNBUILDABLE_IDENTIFIER_REMEDY =
  `To keep the resource, detach it from cdkd with ${cdkdRemedy('cdkd state orphan')} and --resource (the ` +
  'AWS resource stays) and remove it from the app before exporting, then adopt it into the ' +
  'CloudFormation stack with a CloudFormation resource import (cdk import); or destroy it ' +
  'first and let CloudFormation create it fresh. Please also open a cdkd issue naming the ' +
  'resource type (https://github.com/go-to-k/cdkd/issues).';

/**
 * `resourceIdentifier` must hold every primaryIdentifier field; `propertiesOverlay` must omit
 * readOnlyProperties (CFn rejects them).
 */
export interface CompositeIdResult {
  resourceIdentifier: Record<string, string>;
  propertiesOverlay?: Record<string, string>;
}

export type CompositeIdSplitter = (
  physicalId: string,
  properties: Record<string, unknown>
) => CompositeIdResult;

export const COMPOSITE_ID_SPLITTERS: Record<string, CompositeIdSplitter> = {
  // CloudFormation imports the settings of a Region only as `main`, whichever id created them.
  'AWS::LakeFormation::DataLakeSettings': (id) => ({
    resourceIdentifier: { CatalogId: id.split('|')[0]!, UniqueId: 'main' },
    propertiesOverlay: {},
  }),
  'AWS::ApiGateway::Method': (id) => {
    const parts = id.split('|');
    if (parts.length !== 3) {
      throw new Error(
        `expected 3 parts (restApiId|resourceId|httpMethod), got ${parts.length}: ${showRecordValue(id)}`
      );
    }
    const map = { RestApiId: parts[0]!, ResourceId: parts[1]!, HttpMethod: parts[2]! };
    return { resourceIdentifier: map };
  },
  // State holds either a bare `resourceId` (SDK) or `restApiId|resourceId` (Cloud Control).
  // `ResourceId` is read-only.
  'AWS::ApiGateway::Resource': (physicalId, properties) => {
    if (!physicalId.trim()) {
      throw new Error('empty physical id for AWS::ApiGateway::Resource (expected a resourceId)');
    }
    const parts = physicalId.split('|');
    if (parts.length > 2) {
      throw new Error(
        `expected a bare resourceId or 'restApiId|resourceId', got ${parts.length} parts: ${showRecordValue(physicalId)}`
      );
    }
    if (parts.length === 2) {
      const [restApiId, resourceId] = parts as [string, string];
      if (!restApiId || !resourceId) {
        throw new Error(`empty part in 'restApiId|resourceId': ${showRecordValue(physicalId)}`);
      }
      return {
        resourceIdentifier: { RestApiId: restApiId, ResourceId: resourceId },
        propertiesOverlay: { RestApiId: restApiId },
      };
    }
    const restApiId = readStringProperty(properties, 'RestApiId', 'AWS::ApiGateway::Resource');
    return {
      resourceIdentifier: { RestApiId: restApiId, ResourceId: physicalId },
      propertiesOverlay: { RestApiId: restApiId },
    };
  },
  // State holds `<gatewayId>|<vpcId>` (SDK) or `<AttachmentType>|<vpcId>` (Cloud Control).
  'AWS::EC2::VPCGatewayAttachment': (physicalId, properties) => {
    const parts = physicalId.split('|');
    if (parts.length !== 2) {
      throw new Error(
        `expected 2 parts ('<gatewayId>|<vpcId>' or '<AttachmentType>|<vpcId>'), ` +
          `got ${parts.length}: ${showRecordValue(physicalId)}`
      );
    }
    const [first, vpcId] = parts as [string, string];
    if (!first || !vpcId) {
      throw new Error(`empty part in composite physical id: ${showRecordValue(physicalId)}`);
    }
    return {
      resourceIdentifier: {
        AttachmentType: resolveGatewayAttachmentType(first, properties),
        VpcId: vpcId,
      },
      propertiesOverlay: { VpcId: vpcId },
    };
  },
  'AWS::EC2::VPCCidrBlock': (physicalId, properties) => {
    if (!physicalId.trim()) {
      throw new Error('empty physical id for AWS::EC2::VPCCidrBlock (expected an association id)');
    }
    const parts = physicalId.split('|').map((p) => p.trim());
    if (parts.length > 2) {
      throw new Error(
        `expected a bare '<Id>' or '<Id>|<VpcId>', got ${parts.length} parts: ${showRecordValue(physicalId)}`
      );
    }
    const id = parts[0]!;
    if (!id) {
      throw new Error(`empty part in '<Id>|<VpcId>': ${showRecordValue(physicalId)}`);
    }
    if (!id.startsWith(VPC_CIDR_ASSOCIATION_ID_PREFIX)) {
      throw new Error(
        `${showRecordValue(physicalId)} does not start with an association id: CloudFormation identifies an ` +
          `AWS::EC2::VPCCidrBlock by [Id, VpcId], so the first segment must be a ` +
          `'${VPC_CIDR_ASSOCIATION_ID_PREFIX}…' id. State entry may be corrupt, or the segments ` +
          `may be reversed; re-deploy the resource to refresh state`
      );
    }
    let vpcId: string;
    if (parts.length === 2) {
      vpcId = parts[1]!;
      if (!vpcId) {
        throw new Error(`empty part in '<Id>|<VpcId>': ${showRecordValue(physicalId)}`);
      }
    } else {
      vpcId = readStringProperty(properties, 'VpcId', 'AWS::EC2::VPCCidrBlock');
    }
    if (!VPC_ID_PATTERN.test(vpcId)) {
      throw new Error(
        `${showRecordValue(vpcId)} is not a VPC id (expected 'vpc-…', not an association id): ` +
          `${showRecordValue(physicalId)} may have its segments reversed`
      );
    }
    return {
      resourceIdentifier: { Id: id, VpcId: vpcId },
      propertiesOverlay: { VpcId: vpcId },
    };
  },
  // `CidrBlock` (read-only) holds whichever destination kind the route declares: IPv4, IPv6 or
  // prefix list.
  'AWS::EC2::Route': (physicalId, properties) => {
    const parts = physicalId.split('|');
    if (parts.length !== 2) {
      throw new Error(
        `expected 2 parts ('<routeTableId>|<destination>'), got ${parts.length}: ${showRecordValue(physicalId)}`
      );
    }
    const [routeTableId, destination] = parts as [string, string];
    if (!routeTableId.trim() || !destination.trim()) {
      throw new Error(
        `empty part in '<routeTableId>|<destination>': ${showRecordValue(physicalId)}`
      );
    }
    return {
      resourceIdentifier: {
        RouteTableId: routeTableId,
        CidrBlock: resolveRouteDestination(destination, properties),
      },
      propertiesOverlay: { RouteTableId: routeTableId },
    };
  },
  // Both identifier fields are read-only, so the overlay is deliberately empty.
  'AWS::EC2::EIP': (physicalId) => {
    const parts = physicalId.split('|');
    if (parts.length !== 2) {
      throw new Error(
        `expected 2 parts ('<publicIp>|<allocationId>'), got ${parts.length}: ${showRecordValue(physicalId)}. ` +
          `CloudFormation identifies an AWS::EC2::EIP by BOTH fields, and neither can be ` +
          `recovered from the other; re-deploy the resource to refresh state`
      );
    }
    const [first, second] = parts as [string, string];
    if (!first.trim() || !second.trim()) {
      throw new Error(`empty part in '<publicIp>|<allocationId>': ${showRecordValue(physicalId)}`);
    }
    const allocationFirst = first.startsWith(EIP_ALLOCATION_ID_PREFIX);
    const publicIp = allocationFirst ? second : first;
    const allocationId = allocationFirst ? first : second;
    if (
      !allocationId.startsWith(EIP_ALLOCATION_ID_PREFIX) ||
      !EIP_PUBLIC_IP_PATTERN.test(publicIp)
    ) {
      throw new Error(
        `${showRecordValue(physicalId)} is not an '<publicIp>|<allocationId>' pair: CloudFormation identifies ` +
          `an AWS::EC2::EIP by [PublicIp, AllocationId], so one segment must be an allocation ` +
          `id ('${EIP_ALLOCATION_ID_PREFIX}…') and the other a dotted-quad public IP. State ` +
          `entry may be corrupt or written by an older cdkd binary; re-deploy the resource to ` +
          `refresh state`
      );
    }
    return {
      resourceIdentifier: { PublicIp: publicIp, AllocationId: allocationId },
      propertiesOverlay: {},
    };
  },
  'AWS::ApiGateway::Deployment': restApiChildSplitter({
    resourceType: 'AWS::ApiGateway::Deployment',
    childField: 'DeploymentId',
    childFirstInCompositeId: true,
    narrowOverlayToRestApiId: true,
  }),
  'AWS::ApiGateway::Stage': restApiChildSplitter({
    resourceType: 'AWS::ApiGateway::Stage',
    childField: 'StageName',
    childFirstInCompositeId: false,
    narrowOverlayToRestApiId: false,
  }),
  'AWS::ApiGateway::Authorizer': restApiChildSplitter({
    resourceType: 'AWS::ApiGateway::Authorizer',
    childField: 'AuthorizerId',
    childFirstInCompositeId: false,
    narrowOverlayToRestApiId: true,
  }),
  'AWS::ApiGateway::Model': restApiChildSplitter({
    resourceType: 'AWS::ApiGateway::Model',
    childField: 'Name',
    childFirstInCompositeId: false,
    narrowOverlayToRestApiId: false,
  }),
  'AWS::ApiGateway::RequestValidator': restApiChildSplitter({
    resourceType: 'AWS::ApiGateway::RequestValidator',
    childField: 'RequestValidatorId',
    childFirstInCompositeId: false,
    narrowOverlayToRestApiId: true,
  }),
  'AWS::ApiGatewayV2::Integration': parentChildSplitter({
    resourceType: 'AWS::ApiGatewayV2::Integration',
    parentField: 'ApiId',
    childField: 'IntegrationId',
    parentPattern: APIGWV2_GENERATED_ID_PATTERN,
    childPattern: APIGWV2_GENERATED_ID_PATTERN,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: true,
    narrowOverlayToParent: true,
  }),
  'AWS::ApiGatewayV2::Route': parentChildSplitter({
    resourceType: 'AWS::ApiGatewayV2::Route',
    parentField: 'ApiId',
    childField: 'RouteId',
    parentPattern: APIGWV2_GENERATED_ID_PATTERN,
    childPattern: APIGWV2_GENERATED_ID_PATTERN,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: true,
    narrowOverlayToParent: true,
  }),
  'AWS::CustomerProfiles::IntentDefinition': (physicalId) => {
    const parts = physicalId.split('|');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`expected '<domainName>|<intentDomain>', got ${showRecordValue(physicalId)}`);
    }
    return { resourceIdentifier: { DomainName: parts[0], IntentDomain: parts[1] } };
  },
  'AWS::S3Tables::Namespace': (physicalId) => {
    const parts = physicalId.split('|');
    if (parts.length !== 2) {
      throw new Error(
        `expected 2 parts ('<tableBucketARN>|<namespaceName>'), got ${parts.length}: ${showRecordValue(physicalId)}`
      );
    }
    const [tableBucketARN, namespace] = parts as [string, string];
    if (!tableBucketARN || !namespace) {
      throw new Error(
        `empty part in '<tableBucketARN>|<namespaceName>': ${showRecordValue(physicalId)}`
      );
    }
    return { resourceIdentifier: { TableBucketARN: tableBucketARN, Namespace: namespace } };
  },
  'AWS::ApiGatewayV2::Stage': (physicalId, properties) => {
    if (!physicalId.trim()) {
      throw new Error('empty physical id for AWS::ApiGatewayV2::Stage (expected a StageName)');
    }
    const parts = physicalId.split('|');
    if (parts.length > 2) {
      throw new Error(
        `expected a bare StageName or '<apiId>|<stageName>', got ${parts.length} parts: ` +
          `${showRecordValue(physicalId)}`
      );
    }
    if (parts.length === 2) {
      const [apiId, stageName] = parts as [string, string];
      if (!apiId || !stageName) {
        throw new Error(`empty part in '<apiId>|<stageName>': ${showRecordValue(physicalId)}`);
      }
      return { resourceIdentifier: { ApiId: apiId, StageName: stageName } };
    }
    const apiId = readStringProperty(properties, 'ApiId', 'AWS::ApiGatewayV2::Stage');
    return { resourceIdentifier: { ApiId: apiId, StageName: physicalId } };
  },

  'AWS::Lambda::EventInvokeConfig': (physicalId) => {
    if (!physicalId.trim()) {
      throw new Error(
        'empty physical id for AWS::Lambda::EventInvokeConfig ' +
          "(expected '<functionName>|<qualifier>' or a bare function name)"
      );
    }
    const separator = physicalId.indexOf('|');
    if (separator === -1) {
      return { resourceIdentifier: { FunctionName: physicalId, Qualifier: '$LATEST' } };
    }
    const functionName = physicalId.slice(0, separator);
    const qualifier = physicalId.slice(separator + 1);
    if (!functionName.trim() || !qualifier.trim()) {
      throw new Error(`empty part in '<functionName>|<qualifier>': ${showRecordValue(physicalId)}`);
    }
    return { resourceIdentifier: { FunctionName: functionName, Qualifier: qualifier } };
  },
  // Older state may hold `<functionArn>|<statementId>`. `Id` is read-only.
  'AWS::Lambda::Permission': (physicalId, properties) => {
    const functionName = readStringProperty(properties, 'FunctionName', 'AWS::Lambda::Permission');
    const statementId = physicalId.includes('|') ? physicalId.split('|').pop()! : physicalId;
    return {
      resourceIdentifier: { FunctionName: functionName, Id: statementId },
      propertiesOverlay: { FunctionName: functionName },
    };
  },
  // id is `<apiId>|<apiKeyId>`, the key ARN (`apikeys` or `apikey`), or a bare key id (parent from
  // `ApiId`).
  'AWS::AppSync::ApiKey': (physicalId, properties) => {
    const trimmed = physicalId.trim();
    if (!trimmed) {
      throw new Error(
        "empty physical id for AWS::AppSync::ApiKey (expected 'apiId|apiKeyId', the key ARN, or a bare apiKeyId)"
      );
    }
    const arnMatch = /^arn:[^:]+:appsync:[^:]*:[^:]*:apis\/([^/|]+)\/apikeys?\/([^/|]+)$/.exec(
      trimmed
    );
    if (arnMatch) {
      const [, apiId, apiKeyId] = arnMatch as unknown as [string, string, string];
      return {
        resourceIdentifier: { ApiId: apiId, ApiKeyId: apiKeyId },
        propertiesOverlay: { ApiId: apiId },
      };
    }
    if (trimmed.startsWith('arn:')) {
      throw new Error(
        `${showRecordValue(displayPhysicalId('AWS::AppSync::ApiKey', physicalId))} looks like an ARN but is not an AppSync API key ARN ` +
          `(expected arn:<partition>:appsync:<region>:<account>:apis/<apiId>/apikeys/<apiKeyId>)`
      );
    }
    const parts = trimmed.split('|');
    if (parts.length > 2) {
      throw new Error(
        `expected 'apiId|apiKeyId', the key ARN, or a bare apiKeyId, got ${parts.length} parts: ${showRecordValue(displayPhysicalId('AWS::AppSync::ApiKey', physicalId))}`
      );
    }
    if (parts.length === 2) {
      const [apiId, apiKeyId] = parts as [string, string];
      if (!apiId.trim() || !apiKeyId.trim()) {
        throw new Error(
          `empty part in 'apiId|apiKeyId': ${showRecordValue(displayPhysicalId('AWS::AppSync::ApiKey', physicalId))}`
        );
      }
      return {
        resourceIdentifier: { ApiId: apiId, ApiKeyId: apiKeyId },
        propertiesOverlay: { ApiId: apiId },
      };
    }
    const apiId = readStringProperty(properties, 'ApiId', 'AWS::AppSync::ApiKey');
    return {
      resourceIdentifier: { ApiId: apiId, ApiKeyId: trimmed },
      propertiesOverlay: { ApiId: apiId },
    };
  },
  'AWS::Cognito::UserPoolClient': parentChildSplitter({
    resourceType: 'AWS::Cognito::UserPoolClient',
    parentField: 'UserPoolId',
    childField: 'ClientId',
    parentPattern: COGNITO_USER_POOL_ID_PATTERN,
    childPattern: COGNITO_CLIENT_ID_PATTERN,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: false,
    narrowOverlayToParent: true,
  }),
  'AWS::Cognito::UserPoolDomain': parentChildSplitter({
    resourceType: 'AWS::Cognito::UserPoolDomain',
    parentField: 'UserPoolId',
    childField: 'Domain',
    parentPattern: COGNITO_USER_POOL_ID_PATTERN,
    childPattern: COGNITO_DOMAIN_PATTERN,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: false,
    narrowOverlayToParent: false,
  }),
  'AWS::ApiGatewayV2::Authorizer': parentChildSplitter({
    resourceType: 'AWS::ApiGatewayV2::Authorizer',
    parentField: 'ApiId',
    childField: 'AuthorizerId',
    parentPattern: APIGWV2_GENERATED_ID_PATTERN,
    childPattern: APIGWV2_GENERATED_ID_PATTERN,
    childFirstInCompositeId: true,
    parentAndChildShapesOverlap: true,
    narrowOverlayToParent: true,
  }),
  // State holds the service ARN (SDK) or `serviceArn|cluster` (Cloud Control).
  'AWS::ECS::Service': (physicalId, properties) => {
    const [serviceArn = '', cluster, ...rest] = physicalId.split('|');
    if (!ECS_SERVICE_ARN_PATTERN.test(serviceArn) || rest.length > 0 || cluster === '') {
      throw new Error(
        `expected a service ARN or 'serviceArn|cluster', got ${showRecordValue(displayPhysicalId('AWS::ECS::Service', physicalId))}`
      );
    }
    const recorded = properties['Cluster'];
    const known = cluster ?? ECS_SERVICE_ARN_PATTERN.exec(serviceArn)?.[1];
    const nameOf = (value: string): string => value.slice(value.lastIndexOf('/') + 1);
    let resolved = known ?? 'default';
    if (typeof recorded === 'string' && recorded) {
      if (known !== undefined && nameOf(recorded) !== nameOf(known)) {
        throw new Error(
          `the service is in the cluster ${showRecordValue(known)}, not in the recorded Cluster ` +
            `${showRecordValue(recorded)}: the record is stale; re-deploy the resource to refresh state`
        );
      }
      resolved = recorded;
    }
    return {
      resourceIdentifier: { ServiceArn: serviceArn, Cluster: resolved },
      propertiesOverlay: { Cluster: resolved },
    };
  },
  // State holds the ARN (SDK) or `name|id|scope` (Cloud Control).
  'AWS::WAFv2::WebACL': (physicalId, properties) => {
    let joined = physicalId;
    if (physicalId.startsWith('arn:')) {
      const { name, id, scope } = parseWebACLArn(physicalId);
      joined = [name, id, scope].join('|');
    }
    const { resourceIdentifier } = splitCloudControlIdentifier(
      'AWS::WAFv2::WebACL',
      ['Name', 'Id', 'Scope'],
      joined,
      properties
    );
    return {
      resourceIdentifier,
      propertiesOverlay: { Name: resourceIdentifier['Name']!, Scope: resourceIdentifier['Scope']! },
    };
  },
  'AWS::AppConfig::Environment': parentChildSplitter({
    resourceType: 'AWS::AppConfig::Environment',
    parentField: 'ApplicationId',
    childField: 'EnvironmentId',
    parentPattern: APPCONFIG_ID_PATTERN,
    childPattern: APPCONFIG_ID_PATTERN,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: true,
    narrowOverlayToParent: true,
  }),
  'AWS::EMR::InstanceFleetConfig': parentChildSplitter({
    resourceType: 'AWS::EMR::InstanceFleetConfig',
    parentField: 'ClusterId',
    childField: 'InstanceFleetId',
    parentPattern: EMR_CLUSTER_ID_PATTERN,
    childPattern: /^if-[0-9A-Z]+$/,
    childFirstInCompositeId: false,
    parentAndChildShapesOverlap: false,
    narrowOverlayToParent: true,
  }),
  'AWS::EMR::InstanceGroupConfig': parentChildSplitter({
    resourceType: 'AWS::EMR::InstanceGroupConfig',
    parentField: 'JobFlowId',
    childField: 'InstanceGroupId',
    parentPattern: EMR_CLUSTER_ID_PATTERN,
    childPattern: /^ig-[0-9A-Z]+$/,
    childFirstInCompositeId: true,
    parentAndChildShapesOverlap: false,
    narrowOverlayToParent: true,
  }),
  // State holds the name (SDK), which may itself hold a `|`, or `catalogId|name` (Cloud Control).
  'AWS::Glue::Connection': (physicalId, properties) => {
    const catalogId = readStringProperty(properties, 'CatalogId', 'AWS::Glue::Connection');
    const name = physicalId.startsWith(`${catalogId}|`)
      ? physicalId.slice(catalogId.length + 1)
      : physicalId;
    if (!name.trim()) {
      throw new Error('empty connection name in the physical id of AWS::Glue::Connection');
    }
    return {
      resourceIdentifier: { CatalogId: catalogId, Name: name },
      propertiesOverlay: { CatalogId: catalogId },
    };
  },
  // Without a `BasePath`, Cloud Control's id ends in an empty value. An import identifier value
  // cannot be empty: it is API Gateway's name for that mapping, `(none)`.
  'AWS::ApiGateway::BasePathMapping': (physicalId, properties) => {
    // CloudFormation compares `(none)` with the declared value, and fails the IMPORT on `''`.
    if (properties['BasePath'] === '') {
      throw new Error(
        "the base path mapping declares an empty BasePath (basePath: ''), which CloudFormation " +
          'cannot import; remove basePath from the app, deploy, then export'
      );
    }
    const { resourceIdentifier } = splitCloudControlIdentifier(
      'AWS::ApiGateway::BasePathMapping',
      ['DomainName', 'BasePath'],
      physicalId.endsWith('|') ? physicalId.concat('(none)') : physicalId,
      properties
    );
    return {
      resourceIdentifier,
      propertiesOverlay: { DomainName: resourceIdentifier['DomainName']! },
    };
  },
};

/**
 * Cloud Control's identifier is the `primaryIdentifier` members joined with `|` in the registry's
 * order. Only for a record Cloud Control manages: an SDK provider picks its own physical id.
 */
export function splitCloudControlIdentifier(
  resourceType: string,
  fields: readonly string[],
  physicalId: string,
  properties: Record<string, unknown>
): CompositeIdResult {
  const shown = (): string => showRecordValue(displayPhysicalId(resourceType, physicalId));
  const recorded = fields.map((field) =>
    field
      .split('.')
      .reduce<unknown>(
        (at, key) =>
          at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined,
        properties
      )
  );
  // A value may itself hold a `|`: the recorded values decide when they rebuild the whole id.
  const parts =
    recorded.every((value) => typeof value === 'string') && recorded.join('|') === physicalId
      ? recorded
      : physicalId.split('|');
  if (parts.length !== fields.length || parts.some((part) => !part.trim())) {
    throw new Error(
      `${shown()} does not hold one value for each of ${fields.join(', ')}, which CloudFormation ` +
        `identifies ${resourceType} by. ${UNBUILDABLE_IDENTIFIER_REMEDY}`
    );
  }
  const resourceIdentifier: Record<string, string> = {};
  const propertiesOverlay: Record<string, string> = {};
  fields.forEach((field, index) => {
    const part = parts[index]!;
    const declared = recorded[index];
    const numeric = typeof declared === 'number';
    if ((numeric || typeof declared === 'string') && String(declared) !== part) {
      throw new Error(
        `${shown()} does not carry the recorded ${field} ${showRecordValue(declared)}, so cdkd ` +
          `cannot tell which resource CloudFormation would import. ${UNBUILDABLE_IDENTIFIER_REMEDY}`
      );
    }
    resourceIdentifier[field] = part;
    // The overlay writes strings: leave a number as the template declares it.
    if (!numeric) propertiesOverlay[field] = part;
  });
  return { resourceIdentifier, propertiesOverlay };
}

export function hasCompositeIdSplitter(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(COMPOSITE_ID_SPLITTERS, resourceType);
}

export function splitCompositePhysicalId(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {}
): CompositeIdResult {
  // `Object.hasOwn`, not a bare index: `constructor` / `toString` would resolve to a function.
  const splitter = Object.hasOwn(COMPOSITE_ID_SPLITTERS, resourceType)
    ? COMPOSITE_ID_SPLITTERS[resourceType]
    : undefined;
  if (!splitter) {
    throw new Error(`no composite-id splitter registered for ${resourceType}`);
  }
  return splitter(physicalId, properties);
}
