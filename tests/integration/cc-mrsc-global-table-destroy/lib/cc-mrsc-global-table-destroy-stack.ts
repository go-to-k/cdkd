import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';

/**
 * Issue #8541: two global tables in multi-Region strong consistency (MRSC),
 * which cdkd sends through Cloud Control (`MultiRegionConsistency` and
 * `GlobalTableWitnesses` are SDK-unwired). Cloud Control's delete handler
 * removed the replicas one at a time, which DynamoDB refuses for such a table,
 * so the destroy failed and left both tables billing.
 *
 * - `ThreeReplicas`: replicas in us-east-1, us-east-2 and us-west-2, with
 *   write auto-scaling and per-replica read auto-scaling, so every region
 *   holds scaling targets the destroy must deregister.
 * - `WitnessTable`: replicas in us-east-1 and us-east-2, a witness in
 *   us-west-2, the same auto-scaling.
 *
 * MRSC accepts only this US region set, so the stack deploys to us-east-1.
 *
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
