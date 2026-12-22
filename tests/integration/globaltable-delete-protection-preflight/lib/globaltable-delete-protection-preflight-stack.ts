import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/** No deletion protection is declared on purpose: verify.sh turns it on out of band. */
export class GlobalTableDeleteProtectionPreflightStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const replicaRegion = process.env.REPLICA_REGION ?? 'us-west-2';

    new dynamodb.TableV2(this, 'Table', {
      tableName: 'CdkdGlobalTableDeleteProtectionPreflight',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      replicas: [{ region: replicaRegion }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
  }
}
