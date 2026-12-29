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

    // Point-in-time recovery is set by a call after CreateTable, so a run killed in between leaves
    // the table without it.
    new dynamodb.CfnGlobalTable(this, 'Table', {
      tableName: 'cdkd-integ-rrmt-table',
      billingMode: 'PAY_PER_REQUEST',
      attributeDefinitions: [{ attributeName: failTable ? 'id' : 'pk', attributeType: 'S' }],
      keySchema: [{ attributeName: failTable ? 'id' : 'pk', keyType: 'HASH' }],
      replicas: [
        {
          region: this.region,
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
