import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#7241. `AWS::Glue::DataCatalogEncryptionSettings` is
 * ACCOUNT-level and Cloud Control-routed. Its read model keeps
 * `EncryptionAtRest.SseAwsKmsKeyId` beside SSE-KMS and
 * `ConnectionPasswordEncryption.KmsKeyId` beside password encryption, and
 * `drift --revert` replaces the whole property with that read-back, so a
 * revert to `DISABLED` / `false` sent the key, which Glue refuses.
 *
 * Each version keeps one setting non-default: while both are at the defaults
 * the Cloud Control read handler answers NotFound (a CloudFormation create
 * with both at the defaults fails the same way).
 *
 * - v1: at rest DISABLED, password encryption on (AWS managed key);
 * - v2 (`CDKD_TEST_UPDATE=true`): at rest SSE-KMS (AWS managed key), password
 *   encryption off.
 *
 * `verify.sh` saves the account's settings first and restores them on exit.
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
