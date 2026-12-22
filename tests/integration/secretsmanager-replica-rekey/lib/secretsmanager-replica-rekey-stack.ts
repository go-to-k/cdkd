import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/** covers: AWS::SecretsManager::Secret */
export class SecretsmanagerReplicaRekeyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const replicaRegion = process.env.CDKD_REPLICA_REGION ?? 'us-west-2';
    const replicaKey = process.env.CDKD_TEST_REPLICA_KEY;

    new secretsmanager.CfnSecret(this, 'Replicated', {
      name: `${id}-replicated`,
      description: 'cdkd issues #5302 / #5323 probe: replicated secret',
      generateSecretString: { passwordLength: 32, excludePunctuation: true },
      replicaRegions: [
        {
          region: replicaRegion,
          ...(replicaKey ? { kmsKeyId: replicaKey } : {}),
        },
      ],
    });
  }
}
