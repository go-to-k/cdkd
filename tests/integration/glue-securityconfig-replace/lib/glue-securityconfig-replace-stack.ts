import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as glue from 'aws-cdk-lib/aws-glue';

/** The physical Name is fixed so verify.sh can assert the replacement re-creates the same name. */
export class GlueSecurityConfigReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const mode = process.env.CDKD_TEST_UPDATE === 'true' ? 'DISABLED' : 'SSE-S3';

    new glue.CfnSecurityConfiguration(this, 'SecConfig', {
      name: 'cdkd-replace-test-secconfig',
      encryptionConfiguration: {
        s3Encryptions: [{ s3EncryptionMode: mode }],
      },
    });
  }
}
