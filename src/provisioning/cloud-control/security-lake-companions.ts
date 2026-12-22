import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type {
  CompanionSink,
  DeleteCompanionDeps,
  DeleteCompanionRow,
} from './delete-companions.js';

/**
 * Names are derived, not read back; a wrong one must fail, never delete something else.
 * Rollup-region copies belong to another DataLake: never name them.
 */

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

async function securityLakeCompanions(
  physicalId: string,
  _properties: Record<string, unknown> | undefined,
  deps: DeleteCompanionDeps,
  sink: CompanionSink
): Promise<void> {
  let response: { ResourceDescription?: { Properties?: unknown } };
  try {
    response = (await deps.clients.cloudControl.send(
      new GetResourceCommand({ TypeName: 'AWS::SecurityLake::DataLake', Identifier: physicalId }),
      deps.signal !== undefined ? { abortSignal: deps.signal } : undefined
    )) as typeof response;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'ResourceNotFoundException') return;
    throw error;
  }
  const raw = response.ResourceDescription?.Properties;
  const model = typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
  if (model === undefined) return;
  const region = deps.region;
  const cmd = pasteableAwsCommand(deps.mask);
  sink.billing =
    'the bucket keeps billing for the data it stores, and the queues and function stay in the account';
  sink.order =
    'Security Lake refuses to create a data lake in this region again while these remain.';
  const bucket = str(model['S3BucketArn'])?.match(/^arn:[^:]+:s3:::([^/]+)$/)?.[1];
  if (bucket !== undefined) {
    sink.survivors.push({
      what:
        `S3 bucket ${bucket} (the data lake's data, versioned, with its replication rules; in a ` +
        `rollup region it also holds the data other regions replicated into it): empty every ` +
        `object version first, and keep what you still need`,
      commands: [cmd`aws s3api delete-bucket --bucket ${bucket} --region ${region}`],
    });
  } else {
    sink.unidentified.push(
      `the data lake bucket, whose ARN Cloud Control did not answer; find it as ` +
        `aws-security-data-lake-${region}-* with ${cmd`aws s3api list-buckets`.render()}`
    );
  }
  const glueDatabase = `amazon_security_lake_glue_db_${region.replace(/-/g, '_')}`;
  sink.survivors.push({
    what: `Glue database ${glueDatabase} and its tables`,
    commands: [cmd`aws glue delete-database --name ${glueDatabase} --region ${region}`],
  });
  const fn = `AmazonSecurityLakeMetastoreManager-${region}`;
  sink.survivors.push({
    what: `Lambda function ${fn}`,
    commands: [cmd`aws lambda delete-function --function-name ${fn} --region ${region}`],
  });
  for (const suffix of ['Queue', 'Dlq']) {
    const queue = `AmazonSecurityLakeManager-${region}-${suffix}`;
    sink.survivors.push({
      what: `SQS queue ${queue} (delete it by the URL the first command prints)`,
      commands: [
        cmd`aws sqs get-queue-url --queue-name ${queue} --region ${region}`,
        cmd`aws sqs delete-queue --queue-url QUEUE_URL --region ${region}`,
      ],
    });
  }
  // cdkd cannot know the prior Lake Formation settings, so print no command.
  sink.survivors.push({
    what:
      `Lake Formation settings in ${region}: Security Lake made its metastore manager role a ` +
      `data lake administrator and emptied the IAM_ALLOWED_PRINCIPALS default permissions`,
    commands: [],
  });
  const rule = `SecurityLake_GlueTableUpdaterRule_1_0_${region}`;
  sink.survivors.push({
    what: `EventBridge rule ${rule} (remove the targets the first command lists, then the rule)`,
    commands: [
      cmd`aws events list-targets-by-rule --rule ${rule} --region ${region}`,
      cmd`aws events remove-targets --rule ${rule} --ids TARGET_ID --region ${region}`,
      cmd`aws events delete-rule --name ${rule} --region ${region}`,
    ],
  });
}

const hint = pasteableAwsCommand();

export const SECURITY_LAKE_ROWS: Readonly<Record<string, DeleteCompanionRow>> = {
  'AWS::SecurityLake::DataLake': {
    service: 'Security Lake',
    read: securityLakeCompanions,
    findBy: (region) =>
      `the data lake bucket aws-security-data-lake-${region}-* ` +
      `(${hint`aws s3api list-buckets`.render()}) and what Security Lake named for ${region}: ` +
      `the Glue database amazon_security_lake_glue_db_*, the Lambda function, SQS queues and ` +
      `EventBridge rule whose names start with AmazonSecurityLake or SecurityLake_`,
    evidence:
      '#8558: Cloud Control and CloudFormation deletes left the bucket, the Glue database, the ' +
      'metastore manager function, two SQS queues and the EventBridge rule; a re-create failed ' +
      'until they were gone',
  },
};
