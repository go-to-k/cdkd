#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  S3Client,
  GetBucketTaggingCommand,
  PutBucketTaggingCommand,
} from '@aws-sdk/client-s3';
import { SNSClient, SetTopicAttributesCommand } from '@aws-sdk/client-sns';
import {
  IAMClient,
  PutRolePermissionsBoundaryCommand,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';
import { KMSClient, EnableKeyRotationCommand } from '@aws-sdk/client-kms';
import {
  CloudWatchLogsClient,
  PutLogGroupDeletionProtectionCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { ECSClient, UpdateClusterSettingsCommand } from '@aws-sdk/client-ecs';
import { GlueClient, UpdateDatabaseCommand } from '@aws-sdk/client-glue';
import {
  ApiGatewayV2Client,
  UpdateApiCommand,
  UpdateStageCommand,
} from '@aws-sdk/client-apigatewayv2';

const STACK = 'CdkdDriftRevertExample';
const REGION = process.env.AWS_REGION ?? 'us-east-1';
const INJECTED_TAG_KEY = 'IntegInjected';
const INJECTED_TAG_VALUE = 'yes';
const DRIFTED_DISPLAY_NAME = 'integ-display-DRIFTED';
const INJECTED_PERMISSIONS_BOUNDARY = 'arn:aws:iam::aws:policy/IAMReadOnlyAccess';
const INJECTED_INLINE_POLICY_NAME = 'InitialPolicy';
const INJECTED_INLINE_POLICY_BODY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Effect: 'Allow',
      Action: 's3:*',
      Resource: 'arn:aws:s3:::cdkd-drift-revert-placeholder/*',
    },
  ],
});
const DRIFTED_GLUE_DESCRIPTION = 'integ-DRIFTED';
// verify.sh step 5b asserts this same string.
const DRIFTED_GLUE_CONN = 'jdbc:mysql://db.internal:3306/app?password=live-value-2102';
const DRIFTED_API_DESCRIPTION = 'integ-Api-DRIFTED';
const DRIFTED_STAGE_DESCRIPTION = 'integ-Stage-DRIFTED';

interface StateShowOutput {
  state?: {
    outputs?: Record<string, string>;
  };
}

interface ResolvedIds {
  bucketName: string;
  topicArn: string;
  roleName: string;
  keyId: string;
  logGroupName: string;
  clusterName: string;
  glueDatabaseName: string;
  httpApiId: string;
  httpStageName: string;
}

function resolveResourceIds(): ResolvedIds {
  const envBucket = process.env.BUCKET_NAME;
  const envTopic = process.env.TOPIC_ARN;
  const envRole = process.env.ROLE_NAME;
  const envKey = process.env.KEY_ID;
  const envLogGroup = process.env.LOG_GROUP_NAME;
  const envCluster = process.env.CLUSTER_NAME;
  const envGlueDb = process.env.GLUE_DATABASE_NAME;
  const envHttpApi = process.env.HTTP_API_ID;
  const envHttpStage = process.env.HTTP_STAGE_NAME;
  if (
    envBucket &&
    envTopic &&
    envRole &&
    envKey &&
    envLogGroup &&
    envCluster &&
    envGlueDb &&
    envHttpApi &&
    envHttpStage
  ) {
    return {
      bucketName: envBucket,
      topicArn: envTopic,
      roleName: envRole,
      keyId: envKey,
      logGroupName: envLogGroup,
      clusterName: envCluster,
      glueDatabaseName: envGlueDb,
      httpApiId: envHttpApi,
      httpStageName: envHttpStage,
    };
  }

  const repoRoot = execSync('git rev-parse --show-toplevel').toString().trim();
  const cli = resolve(repoRoot, 'dist', 'cli.js');
  const stateBucket = process.env.STATE_BUCKET;
  const args = ['state', 'show', STACK, '--json'];
  if (stateBucket) args.push('--state-bucket', stateBucket);

  const stdout = execSync(`node ${JSON.stringify(cli)} ${args.join(' ')}`, {
    stdio: ['ignore', 'pipe', 'inherit'],
  }).toString();

  const parsed = JSON.parse(stdout) as StateShowOutput;
  const outputs = parsed.state?.outputs ?? {};
  const bucketName = outputs['BucketName'];
  const topicArn = outputs['TopicArn'];
  const roleName = outputs['RoleName'];
  const keyId = outputs['KeyId'];
  const logGroupName = outputs['LogGroupName'];
  const clusterName = outputs['ClusterName'];
  const glueDatabaseName = outputs['GlueDatabaseName'];
  const httpApiId = outputs['HttpApiId'];
  const httpStageName = outputs['HttpStageName'];
  if (
    !bucketName ||
    !topicArn ||
    !roleName ||
    !keyId ||
    !logGroupName ||
    !clusterName ||
    !glueDatabaseName ||
    !httpApiId ||
    !httpStageName
  ) {
    throw new Error(
      `Could not resolve all resource ids from state show JSON: ${JSON.stringify(outputs)}`
    );
  }
  return {
    bucketName,
    topicArn,
    roleName,
    keyId,
    logGroupName,
    clusterName,
    glueDatabaseName,
    httpApiId,
    httpStageName,
  };
}

async function injectS3Drift(bucketName: string): Promise<void> {
  const s3 = new S3Client({ region: REGION });

  let existing: { Key?: string; Value?: string }[] = [];
  try {
    const got = await s3.send(new GetBucketTaggingCommand({ Bucket: bucketName }));
    existing = got.TagSet ?? [];
  } catch (err) {
    const e = err as { name?: string; Code?: string };
    if (e?.name !== 'NoSuchTagSet' && e?.Code !== 'NoSuchTagSet') {
      throw err;
    }
  }

  const filtered = existing.filter((t) => t.Key !== INJECTED_TAG_KEY);
  filtered.push({ Key: INJECTED_TAG_KEY, Value: INJECTED_TAG_VALUE });

  await s3.send(
    new PutBucketTaggingCommand({
      Bucket: bucketName,
      Tagging: { TagSet: filtered as { Key: string; Value: string }[] },
    })
  );
  console.log(
    `[inject] s3: added tag ${INJECTED_TAG_KEY}=${INJECTED_TAG_VALUE} to bucket ${bucketName} (preserved ${existing.length} pre-existing tag(s))`
  );
}

async function injectSnsDrift(topicArn: string): Promise<void> {
  const sns = new SNSClient({ region: REGION });
  await sns.send(
    new SetTopicAttributesCommand({
      TopicArn: topicArn,
      AttributeName: 'DisplayName',
      AttributeValue: DRIFTED_DISPLAY_NAME,
    })
  );
  console.log(`[inject] sns: set DisplayName=${DRIFTED_DISPLAY_NAME} on topic ${topicArn}`);

}

async function injectIamDrift(roleName: string): Promise<void> {
  const iam = new IAMClient({ region: REGION });

  await iam.send(
    new PutRolePermissionsBoundaryCommand({
      RoleName: roleName,
      PermissionsBoundary: INJECTED_PERMISSIONS_BOUNDARY,
    })
  );
  console.log(
    `[inject] iam: attached PermissionsBoundary=${INJECTED_PERMISSIONS_BOUNDARY} to role ${roleName}`
  );

  await iam.send(
    new PutRolePolicyCommand({
      RoleName: roleName,
      PolicyName: INJECTED_INLINE_POLICY_NAME,
      PolicyDocument: INJECTED_INLINE_POLICY_BODY,
    })
  );
  console.log(
    `[inject] iam: rewrote inline policy ${INJECTED_INLINE_POLICY_NAME} on role ${roleName} (Action: s3:GetObject -> s3:*)`
  );
}

async function injectKmsDrift(keyId: string): Promise<void> {
  const kms = new KMSClient({ region: REGION });
  await kms.send(new EnableKeyRotationCommand({ KeyId: keyId }));
  console.log(`[inject] kms: enabled key rotation on key ${keyId}`);
}

async function injectLogsDrift(logGroupName: string): Promise<void> {
  const logs = new CloudWatchLogsClient({ region: REGION });
  await logs.send(
    new PutLogGroupDeletionProtectionCommand({
      logGroupIdentifier: logGroupName,
      deletionProtectionEnabled: true,
    })
  );
  console.log(
    `[inject] logs: enabled DeletionProtectionEnabled on log group ${logGroupName}`
  );
}

async function injectEcsDrift(clusterName: string): Promise<void> {
  const ecs = new ECSClient({ region: REGION });
  await ecs.send(
    new UpdateClusterSettingsCommand({
      cluster: clusterName,
      settings: [{ name: 'containerInsights', value: 'disabled' }],
    })
  );
  console.log(
    `[inject] ecs: set containerInsights=disabled on cluster ${clusterName}`
  );
}

async function injectGlueDrift(glueDatabaseName: string): Promise<void> {
  const glue = new GlueClient({ region: REGION });
  await glue.send(
    new UpdateDatabaseCommand({
      Name: glueDatabaseName,
      DatabaseInput: {
        Name: glueDatabaseName,
        Description: DRIFTED_GLUE_DESCRIPTION,
        // UpdateDatabase replaces DatabaseInput: omitting Parameters erases them.
        Parameters: { conn: DRIFTED_GLUE_CONN },
      },
    })
  );
  console.log(
    `[inject] glue: set Description=${DRIFTED_GLUE_DESCRIPTION} and Parameters.conn on database ${glueDatabaseName}`
  );
}

async function injectApiGwV2Drift(httpApiId: string, httpStageName: string): Promise<void> {
  const apigw = new ApiGatewayV2Client({ region: REGION });
  await apigw.send(
    new UpdateApiCommand({
      ApiId: httpApiId,
      Description: DRIFTED_API_DESCRIPTION,
    })
  );
  console.log(
    `[inject] apigwv2: set Api Description=${DRIFTED_API_DESCRIPTION} on api ${httpApiId}`
  );

  await apigw.send(
    new UpdateStageCommand({
      ApiId: httpApiId,
      StageName: httpStageName,
      Description: DRIFTED_STAGE_DESCRIPTION,
    })
  );
  console.log(
    `[inject] apigwv2: set Stage Description=${DRIFTED_STAGE_DESCRIPTION} on stage ${httpApiId}/${httpStageName}`
  );
}

async function main(): Promise<void> {
  const ids = resolveResourceIds();
  await injectS3Drift(ids.bucketName);
  await injectSnsDrift(ids.topicArn);
  await injectIamDrift(ids.roleName);
  await injectKmsDrift(ids.keyId);
  await injectLogsDrift(ids.logGroupName);
  await injectEcsDrift(ids.clusterName);
  await injectGlueDrift(ids.glueDatabaseName);
  await injectApiGwV2Drift(ids.httpApiId, ids.httpStageName);
  console.log('[inject] drift injected — `cdkd drift` should now report exit 1');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
