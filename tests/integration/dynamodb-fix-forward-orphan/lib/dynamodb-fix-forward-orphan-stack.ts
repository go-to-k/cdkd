import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/**
 * Use only SDK-provider-handled properties so tables stay on the SDK route; on-demand billing
 * keeps orphans from paying for capacity.
 */
export class DynamoDBFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'dynamodb-fix-forward-orphan');

    const table = (logicalId: string, tableName: string, ttl: boolean): void => {
      new dynamodb.CfnTable(this, logicalId, {
        tableName,
        keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
        attributeDefinitions: [{ attributeName: 'id', attributeType: 'S' }],
        billingMode: 'PAY_PER_REQUEST',
        ...(ttl && { timeToLiveSpecification: { attributeName: 'ttl', enabled: true } }),
      });
    };

    table('BaseTable', 'cdkd-ddbffo-base', false);

    if (process.env.WITH_ORPHANS === 'true') {
      const suffix = process.env.ORPHAN_FIX_FORWARD === 'true' ? '-b' : '';
      table('OrphanA', `cdkd-ddbffo-a${suffix}`, true);
      table('OrphanC', `cdkd-ddbffo-c${suffix}`, true);
    }
  }
}
