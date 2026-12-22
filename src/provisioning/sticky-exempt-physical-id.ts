/**
 * Normalizers are strict: accept only the measured Cloud Control id shape and throw otherwise,
 * never guess an id.
 */

/** `properties` is the recorded bag, never the new desired one, which may rename the resource. */
export interface CcPhysicalIdContext {
  properties: Record<string, unknown>;
  region: string;
  accountId: string;
  partition: string;
}

const ECS_SERVICE_CC_ID =
  /^(arn:aws[-a-z]*:ecs:[a-z0-9-]+:\d{12}:service\/([A-Za-z0-9_-]+)(?:\/([A-Za-z0-9_-]+))?)\|([^|\s]+)$/;

const CLUSTER_ARN = /^arn:aws[-a-z]*:ecs:[a-z0-9-]+:\d{12}:cluster\/([A-Za-z0-9_-]+)$/;
const CLUSTER_NAME = /^[A-Za-z0-9_-]+$/;

export function ecsServiceSdkPhysicalId(ccPhysicalId: string): string {
  const match = ECS_SERVICE_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<serviceArn>|<cluster>` form Cloud Control records for AWS::ECS::Service'
    );
  }
  const [, serviceArn, first, second, clusterSegment] = match;
  const clusterArn = CLUSTER_ARN.exec(clusterSegment!);
  if (clusterArn === null && !CLUSTER_NAME.test(clusterSegment!)) {
    throw new Error(
      'the cluster segment of its recorded physical id is neither a cluster name nor a cluster ARN'
    );
  }
  const clusterName = clusterArn === null ? clusterSegment! : clusterArn[1]!;
  if (second !== undefined && first !== clusterName) {
    throw new Error(
      'its recorded physical id names one cluster in the service ARN and another after the `|`'
    );
  }
  return serviceArn!;
}

/** Anchoring the first segment to 10 chars refuses a reversed `<childId>|<restApiId>`. */
const REST_API_ID = '[a-z0-9]{10}';

/**
 * The live schema's order is `[RestApiId, AuthorizerId]`, the reverse of the committed schema
 * fixture.
 */
const APIGW_AUTHORIZER_CC_ID = new RegExp(`^${REST_API_ID}\\|([a-z0-9]+)$`);

export function apiGatewayAuthorizerSdkPhysicalId(ccPhysicalId: string): string {
  const match = APIGW_AUTHORIZER_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<restApiId>|<authorizerId>` form Cloud Control records for AWS::ApiGateway::Authorizer'
    );
  }
  return match[1]!;
}

const APIGW_STAGE_CC_ID = new RegExp(`^${REST_API_ID}\\|([A-Za-z0-9_-]+)$`);

export function apiGatewayStageSdkPhysicalId(ccPhysicalId: string): string {
  const match = APIGW_STAGE_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<restApiId>|<stageName>` form Cloud Control records for AWS::ApiGateway::Stage'
    );
  }
  return match[1]!;
}

const V2_API_ID = '[a-z0-9]{10}';

const V2_API_CHILD_CC_ID = new RegExp(`^${V2_API_ID}\\|([a-z0-9]+)$`);

function v2ApiChildSdkPhysicalId(ccPhysicalId: string, form: string, type: string): string {
  const match = V2_API_CHILD_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      `its recorded physical id is not the \`${form}\` form Cloud Control records for ${type}`
    );
  }
  return match[1]!;
}

export function apiGatewayV2IntegrationSdkPhysicalId(ccPhysicalId: string): string {
  return v2ApiChildSdkPhysicalId(
    ccPhysicalId,
    '<apiId>|<integrationId>',
    'AWS::ApiGatewayV2::Integration'
  );
}

export function apiGatewayV2RouteSdkPhysicalId(ccPhysicalId: string): string {
  return v2ApiChildSdkPhysicalId(ccPhysicalId, '<apiId>|<routeId>', 'AWS::ApiGatewayV2::Route');
}

/**
 * The live schema's order is `[AuthorizerId, ApiId]`, the reverse of the fixture and of the v1
 * authorizer.
 */
const V2_AUTHORIZER_CC_ID = new RegExp(`^([a-z0-9]+)\\|${V2_API_ID}$`);

export function apiGatewayV2AuthorizerSdkPhysicalId(ccPhysicalId: string): string {
  const match = V2_AUTHORIZER_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<authorizerId>|<apiId>` form Cloud Control records for AWS::ApiGatewayV2::Authorizer'
    );
  }
  return match[1]!;
}

const V2_STAGE_CC_ID = new RegExp(`^${V2_API_ID}\\|(\\$default|[A-Za-z0-9_-]+)$`);

export function apiGatewayV2StageSdkPhysicalId(ccPhysicalId: string): string {
  const match = V2_STAGE_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<apiId>|<stageName>` form Cloud Control records for AWS::ApiGatewayV2::Stage'
    );
  }
  return match[1]!;
}

const APPSYNC_GRAPHQL_API_CC_ID =
  /^arn:aws(?:-[a-z]+)*:appsync:[a-z0-9-]+:\d{12}:apis\/([a-z0-9]{26})$/;

export function appSyncGraphQLApiSdkPhysicalId(ccPhysicalId: string): string {
  const match = APPSYNC_GRAPHQL_API_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the GraphQL API ARN Cloud Control records for AWS::AppSync::GraphQLApi'
    );
  }
  return match[1]!;
}

const S3VECTORS_BUCKET_CC_ID =
  /^arn:aws(?:-[a-z]+)*:s3vectors:[a-z0-9-]+:\d{12}:bucket\/([a-z0-9][a-z0-9.-]{1,61}[a-z0-9])$/;

export function s3VectorsVectorBucketSdkPhysicalId(ccPhysicalId: string): string {
  const match = S3VECTORS_BUCKET_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the vector bucket ARN Cloud Control records for AWS::S3Vectors::VectorBucket'
    );
  }
  return match[1]!;
}

function arnScope(ctx: CcPhysicalIdContext, type: string): CcPhysicalIdContext {
  if (!/^aws(?:-[a-z]+)*$/.test(ctx.partition)) {
    throw new Error(`the partition it would build the ${type} ARN in is not an AWS partition`);
  }
  if (!/^\d{12}$/.test(ctx.accountId)) {
    throw new Error(`the account it would build the ${type} ARN in is not a 12-digit account id`);
  }
  if (!/^[a-z0-9-]+$/.test(ctx.region)) {
    throw new Error(`the region it would build the ${type} ARN in is not a region name`);
  }
  return ctx;
}

const LOWERCASE_UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const WAFV2_WEB_ACL_CC_ID = new RegExp(
  `^([\\w-]{1,128})\\|(${LOWERCASE_UUID})\\|(REGIONAL|CLOUDFRONT)$`
);

export function wafv2WebAclSdkPhysicalId(ccPhysicalId: string, ctx: CcPhysicalIdContext): string {
  const match = WAFV2_WEB_ACL_CC_ID.exec(ccPhysicalId);
  if (match === null) {
    throw new Error(
      'its recorded physical id is not the `<Name>|<Id>|<Scope>` form Cloud Control records for AWS::WAFv2::WebACL'
    );
  }
  const [, name, id, scope] = match;
  if (ctx.properties['Scope'] !== scope) {
    throw new Error(
      'the scope in its recorded physical id is not the Scope its recorded properties declare'
    );
  }
  const declaredName = ctx.properties['Name'];
  if (declaredName !== undefined && declaredName !== name) {
    throw new Error(
      'the name in its recorded physical id is not the Name its recorded properties declare'
    );
  }
  const { partition, region, accountId } = arnScope(ctx, 'AWS::WAFv2::WebACL');
  if (scope === 'CLOUDFRONT' && region !== 'us-east-1') {
    throw new Error(
      `it is a CLOUDFRONT web ACL recorded in ${region}, while AWS serves that scope only from us-east-1`
    );
  }
  const kind = scope === 'CLOUDFRONT' ? 'global' : 'regional';
  return `arn:${partition}:wafv2:${region}:${accountId}:${kind}/webacl/${name}/${id}`;
}

const CODECOMMIT_REPOSITORY_CC_ID = new RegExp(`^${LOWERCASE_UUID}$`);

/** Must refuse a `{{resolve:...}}` reference or `***` mask held in place of a secret-derived name. */
const CODECOMMIT_REPOSITORY_NAME = /^[\w.-]{1,100}$/;

export function codeCommitRepositorySdkPhysicalId(
  ccPhysicalId: string,
  ctx: CcPhysicalIdContext
): string {
  if (!CODECOMMIT_REPOSITORY_CC_ID.test(ccPhysicalId)) {
    throw new Error(
      'its recorded physical id is not the RepositoryId Cloud Control records for AWS::CodeCommit::Repository'
    );
  }
  const name = ctx.properties['RepositoryName'];
  if (typeof name !== 'string' || !CODECOMMIT_REPOSITORY_NAME.test(name)) {
    throw new Error('its recorded properties hold no plain RepositoryName to address it by');
  }
  return name;
}
