import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';

export interface DynamoDBGlobalTableImpliedStreamStackProps extends cdk.StackProps {
  readonly secondRegion: string;
}

/**
 * L1 on purpose: TableV2 always emits StreamSpecification for multi-replica tables, hiding the
 * stream auto-enable.
 * covers: AWS::DynamoDB::GlobalTable
 */
export class DynamoDBGlobalTableImpliedStreamStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DynamoDBGlobalTableImpliedStreamStackProps) {
    super(scope, id, props);

    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));

    const table = new ddb.CfnGlobalTable(this, 'ImpliedStreamTable', {
      tableName: `${this.stackName}-table`,
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: [{ attributeName: 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: 'pk', keyType: 'HASH' }],
      replicas: [
        {
          region: this.region,
          ...(modes.has('tag') && { tags: [{ key: 'Cdkd1723', value: 'tagged' }] }),
          ...(modes.has('pitr7') && {
            pointInTimeRecoverySpecification: {
              pointInTimeRecoveryEnabled: true,
              recoveryPeriodInDays: 7,
            },
          }),
          ...(modes.has('pitr-default') && {
            pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
          }),
        },
        { region: props.secondRegion },
      ],
      ...(modes.has('ttl') && {
        timeToLiveSpecification: { enabled: true, attributeName: 'expiresAt' },
      }),
      ...(modes.has('declare-stream') && {
        streamSpecification: { streamViewType: 'NEW_AND_OLD_IMAGES' },
      }),
    });
    table.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'TableName', { value: table.ref });
  }
}
