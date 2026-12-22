import { derivePartitionAndUrlSuffix } from './aws-partition.js';

/**
 * `region` must come from the writing S3 client, not CLI `--region`: a wrong-partition ARN is
 * accepted but the deny matches nothing.
 */
export function buildDenyExternalAccessPolicy(
  bucketName: string,
  accountId: string,
  region: string
): {
  Version: '2012-10-17';
  Statement: Array<{
    Sid: 'DenyExternalAccess';
    Effect: 'Deny';
    Principal: '*';
    Action: 's3:*';
    Resource: string[];
    Condition: { StringNotEquals: { 'aws:PrincipalAccount': string } };
  }>;
} {
  const { partition } = derivePartitionAndUrlSuffix(region);
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'DenyExternalAccess',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:*',
        Resource: [`arn:${partition}:s3:::${bucketName}`, `arn:${partition}:s3:::${bucketName}/*`],
        Condition: {
          StringNotEquals: {
            'aws:PrincipalAccount': accountId,
          },
        },
      },
    ],
  };
}
