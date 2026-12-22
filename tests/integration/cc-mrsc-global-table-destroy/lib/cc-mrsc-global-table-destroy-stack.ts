import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/**
 * MRSC accepts only the US region set used here (us-east-1, us-east-2, us-west-2), so the stack
 * deploys to us-east-1.
 * covers: AWS::DynamoDB::GlobalTable
 */
export class CcMrscGlobalTableDestroyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const scaling = {
      minCapacity: 1,
      maxCapacity: 5,
      targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
    };
    const table = (logicalId: string, tableName: string, regions: string[], witness?: string) =>
      new dynamodb.CfnGlobalTable(this, logicalId, {
        tableName,
        attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
        keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
        billingMode: 'PROVISIONED',
        multiRegionConsistency: 'STRONG',
        writeProvisionedThroughputSettings: { writeCapacityAutoScalingSettings: scaling },
        replicas: regions.map((region) => ({
          region,
          readProvisionedThroughputSettings: { readCapacityAutoScalingSettings: scaling },
        })),
        ...(witness !== undefined && { globalTableWitnesses: [{ region: witness }] }),
      });
    table('ThreeReplicas', 'CdkdCcMrscThreeReplicas', ['us-east-1', 'us-east-2', 'us-west-2']);
    table('WitnessTable', 'CdkdCcMrscWitness', ['us-east-1', 'us-east-2'], 'us-west-2');
  }
}
