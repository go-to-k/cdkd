import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as glue from 'aws-cdk-lib/aws-glue';

// covers: AWS::IAM::ManagedPolicy
export class ImportAutoModeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // No `managedPolicyName`: a CloudFormation-generated name is the case under test.
    const policy = new iam.ManagedPolicy(this, 'Policy', {
      description: 'cdkd import auto-mode integ probe (issue #1128)',
      statements: [
        new iam.PolicyStatement({
          actions: ['s3:ListAllMyBuckets'],
          resources: ['*'],
        }),
      ],
    });

    new cdk.CfnOutput(this, 'PolicyArn', {
      value: policy.managedPolicyArn,
      description: 'ARN of the probe policy (CloudFormation-generated name)',
    });

    const database = new glue.CfnDatabase(this, 'Database', {
      catalogId: cdk.Aws.ACCOUNT_ID,
      databaseInput: {
        name: 'cdkd_import_auto_mode_db',
        description: 'cdkd import auto-mode integ probe (issue #1651)',
      },
    });

    const table = new glue.CfnTable(this, 'Table', {
      catalogId: cdk.Aws.ACCOUNT_ID,
      // Keep this a `Ref`, not a literal: import must resolve it to pair CFn's bare table name
      // with a database.
      databaseName: database.ref,
      tableInput: {
        name: 'cdkd_import_auto_mode_table',
        description: 'cdkd import auto-mode integ probe (issue #1651)',
        tableType: 'EXTERNAL_TABLE',
        storageDescriptor: {
          columns: [{ name: 'id', type: 'string' }],
        },
      },
    });
    table.addDependency(database);

    if (String(this.node.tryGetContext('cdkdImportNoRoles')) === '1') {
      new iam.CfnInstanceProfile(this, 'NoRolesProfile', { roles: [] }).addPropertyDeletionOverride(
        'Roles'
      );
    }

    if (String(this.node.tryGetContext('cdkdImportUndeclaredKey')) === '1') {
      (policy.node.defaultChild as iam.CfnManagedPolicy).addPropertyOverride(
        'CdkdBogus7590',
        'x'
      );
    }

    new cdk.CfnOutput(this, 'TableName', {
      value: table.ref,
      description:
        "CloudFormation's physicalId for the table — the table NAME alone, " +
        "never cdkd's composite <db>|<table> (issue #1651)",
    });
  }
}
