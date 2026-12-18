import { GetResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { pasteableAwsCommand } from '../replacement-protection-advice.js';
import type {
  CompanionSink,
  DeleteCompanionDeps,
  DeleteCompanionRow,
} from './delete-companions.js';

/**
 * go-to-k/cdkd#8558: what deleting an `AWS::SecurityLake::DataLake` leaves.
 * The delete handler holds only `securitylake:DeleteDataLake`. Measured in
 * us-east-1 (Cloud Control, the route cdkd deletes it through, and a
 * CloudFormation stack delete, alike): the region's data lake bucket (with
 * its data, and the replication rules to the rollup regions), the Glue
 * database, the metastore manager Lambda function, its two SQS queues and
 * the EventBridge rule all stay, and so do the Lake Formation settings the
 * create changed. While the resources stay, creating a data lake in
 * that region again fails ("An error occurred while creating DataLake").
 *
 * The copies replication made sit in the rollup region's data lake bucket,
 * which another declared `AWS::SecurityLake::DataLake` owns: they are not
 * named here (`DELETE_COPY_VERDICTS`, `user-owned`).
 *
 * Security Lake keeps one data lake per region, and names what it makes for
 * it by the region, so the names below are this data lake's. They are the
 * measured names (the rule's `_1_0_` is Security Lake's version), not read
 * back: a renamed one makes its command fail, never delete something else.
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
  // Not an ordering, but the one consequence worth saying below the list.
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
  // Measured: the settings stay as the create left them; cdkd cannot know
  // what they were before, so it prints no command.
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

/** The #8558 Security Lake row, spread into `DELETE_COMPANION_ROWS`. */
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
