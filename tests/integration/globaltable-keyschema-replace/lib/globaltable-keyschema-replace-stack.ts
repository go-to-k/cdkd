import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** The table name is fixed on purpose: a custom name makes the replacement delete-first. */
export class GlobalTableKeySchemaReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');

    new dynamodb.TableV2(this, 'Table', {
      tableName: 'CdkdGlobalTableKeySchemaReplace',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      ...(modes.includes('sk') && {
        sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      }),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Changes in the same deploy, so a refusal that comes mid-deploy shows here.
    new ssm.StringParameter(this, 'Witness', {
      parameterName: '/cdkd-integ/globaltable-keyschema-replace/witness',
      stringValue: modes.includes('sk') ? 'v2' : 'v1',
    });
  }
}
