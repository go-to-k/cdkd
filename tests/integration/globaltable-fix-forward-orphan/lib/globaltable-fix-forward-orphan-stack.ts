import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/** Use only properties the GlobalTable SDK provider handles, so the tables stay on the SDK route. */
export class GlobalTableFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const globalTable = (logicalId: string, tableName: string, ttl: boolean): void => {
      new dynamodb.CfnGlobalTable(this, logicalId, {
        tableName,
        keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
        attributeDefinitions: [{ attributeName: 'id', attributeType: 'S' }],
        billingMode: 'PAY_PER_REQUEST',
        replicas: [{ region: this.region }],
        ...(ttl && { timeToLiveSpecification: { attributeName: 'ttl', enabled: true } }),
      });
    };

    globalTable('BaseTable', 'cdkd-gtffo-base', false);

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      globalTable('OrphanA', `cdkd-gtffo-a${suffix}`, true);
      globalTable('OrphanC', `cdkd-gtffo-c${suffix}`, true);
    }
  }
}
