import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type { Construct } from 'constructs';

/**
 * Seeded S3 keys must not be `<sha256>.<ext>`-shaped: gc keeps such tokens regardless of host,
 * hiding matcher bugs.
 * covers: AWS::Lambda::Function
 * covers: AWS::IAM::Role
 */
export class GcCustomAssetNamesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const journalMode = process.env['CDKD_TEST_UPDATE'] === 'journal';
    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(journalMode ? 'lambda-v2' : 'lambda'),
      environment: {
        GC_INTEG_UPPER_DIGEST_REF: process.env['GC_INTEG_UPPER_DIGEST_REF'] ?? 'unset',
        GC_INTEG_DUALSTACK_FIPS_TAG_REF:
          process.env['GC_INTEG_DUALSTACK_FIPS_TAG_REF'] ?? 'unset',
        GC_INTEG_S3_VIRTUAL_UPPER_REF: process.env['GC_INTEG_S3_VIRTUAL_UPPER_REF'] ?? 'unset',
        GC_INTEG_S3_VIRTUAL_MIXED_REF: process.env['GC_INTEG_S3_VIRTUAL_MIXED_REF'] ?? 'unset',
        GC_INTEG_S3_PATH_UPPER_REF: process.env['GC_INTEG_S3_PATH_UPPER_REF'] ?? 'unset',
        GC_INTEG_S3_PATH_MIXED_REF: process.env['GC_INTEG_S3_PATH_MIXED_REF'] ?? 'unset',
        GC_INTEG_S3_URI_UPPER_REF: process.env['GC_INTEG_S3_URI_UPPER_REF'] ?? 'unset',
        GC_INTEG_S3_VIRTUAL_BUCKETCASE_REF:
          process.env['GC_INTEG_S3_VIRTUAL_BUCKETCASE_REF'] ?? 'unset',
        // Negative controls: S3 compares a path or s3:// bucket case-sensitively, so these objects
        // must be DELETED.
        GC_INTEG_S3_PATH_BUCKETCASE_REF:
          process.env['GC_INTEG_S3_PATH_BUCKETCASE_REF'] ?? 'unset',
        GC_INTEG_S3_URI_BUCKETCASE_REF:
          process.env['GC_INTEG_S3_URI_BUCKETCASE_REF'] ?? 'unset',
      },
    });

    if (journalMode) {
      // Fails after the function's code update, so the v1 asset is named only by the rollback journal.
      const failing = new iam.Role(this, 'FailingRole', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: [
          iam.ManagedPolicy.fromManagedPolicyArn(
            this,
            'MissingPolicy',
            'arn:aws:iam::aws:policy/CdkdGcIntegPolicyThatDoesNotExist'
          ),
        ],
      });
      failing.node.addDependency(fn);
    }
  }
}
