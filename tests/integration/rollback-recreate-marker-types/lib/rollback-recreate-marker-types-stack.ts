import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';

/**
 * CDKD_TEST_UPDATE=profile|table replaces that resource under its fixed name with one whose create
 * fails after `--replace` deleted the old one: a role / a stream that does not exist.
 * covers: AWS::DynamoDB::GlobalTable
 * covers: AWS::IAM::InstanceProfile
 */
export class RollbackRecreateMarkerTypesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const failProfile = process.env.CDKD_TEST_UPDATE === 'profile';
    const failTable = process.env.CDKD_TEST_UPDATE === 'table';

    const role = new iam.Role(this, 'Role', {
      roleName: 'cdkd-integ-rrmt-role',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
    });
    new iam.CfnInstanceProfile(this, 'Profile', {
      instanceProfileName: 'cdkd-integ-rrmt-profile',
      path: failProfile ? '/cdkd-9677/' : '/',
      roles: [failProfile ? 'cdkd-integ-rrmt-missing-role' : role.roleName],
    });

    // Point-in-time recovery and the scaling of the table and its index are set by calls after
    // CreateTable, so a run killed in between leaves the table without them.
    const scaling = (minCapacity: number) => ({
      writeCapacityAutoScalingSettings: {
        minCapacity,
        maxCapacity: 4,
        targetTrackingScalingPolicyConfiguration: { targetValue: 70 },
      },
    });
    new dynamodb.CfnGlobalTable(this, 'Table', {
      tableName: 'cdkd-integ-rrmt-table',
      billingMode: 'PROVISIONED',
      attributeDefinitions: [
        { attributeName: failTable ? 'id' : 'pk', attributeType: 'S' },
        { attributeName: 'gk', attributeType: 'S' },
      ],
      writeProvisionedThroughputSettings: scaling(1),
      globalSecondaryIndexes: [
        {
          indexName: 'gsi',
          keySchema: [{ attributeName: 'gk', keyType: 'HASH' }],
          projection: { projectionType: 'KEYS_ONLY' },
          writeProvisionedThroughputSettings: scaling(2),
        },
      ],
      keySchema: [{ attributeName: failTable ? 'id' : 'pk', keyType: 'HASH' }],
      replicas: [
        {
          region: this.region,
          readProvisionedThroughputSettings: { readCapacityUnits: 1 },
          globalSecondaryIndexes: [
            {
              indexName: 'gsi',
              readProvisionedThroughputSettings: { readCapacityUnits: 1 },
            },
          ],
          pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
          ...(failTable && {
            kinesisStreamSpecification: {
              streamArn: `arn:${cdk.Aws.PARTITION}:kinesis:${this.region}:${cdk.Aws.ACCOUNT_ID}:stream/cdkd-integ-rrmt-missing`,
            },
          }),
        },
      ],
    });
    cdk.Tags.of(role).add('cdkd:integ-fixture', 'rollback-recreate-marker-types');
  }
}
