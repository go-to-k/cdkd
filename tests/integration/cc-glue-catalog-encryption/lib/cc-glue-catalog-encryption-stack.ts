import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import type { Construct } from 'constructs';

/**
 * Each version keeps one setting non-default: with both at defaults, the Cloud Control read
 * answers NotFound.
 */
export class CcGlueCatalogEncryptionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env['CDKD_TEST_UPDATE'] === 'true';
    new glue.CfnDataCatalogEncryptionSettings(this, 'Settings', {
      catalogId: this.account,
      dataCatalogEncryptionSettings: update
        ? {
            encryptionAtRest: { catalogEncryptionMode: 'SSE-KMS', sseAwsKmsKeyId: 'alias/aws/glue' },
            connectionPasswordEncryption: { returnConnectionPasswordEncrypted: false },
          }
        : {
            encryptionAtRest: { catalogEncryptionMode: 'DISABLED' },
            connectionPasswordEncryption: {
              returnConnectionPasswordEncrypted: true,
              kmsKeyId: 'alias/aws/glue',
            },
          },
    });
  }
}
