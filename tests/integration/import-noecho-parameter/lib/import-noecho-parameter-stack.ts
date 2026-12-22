import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/** covers: AWS::SSM::Parameter */
export class ImportNoEchoParameterStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const account = cdk.Stack.of(this).account;

    new cdk.CfnParameter(this, 'NoEchoToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_IMPORT_NOECHO_TOKEN'] ?? 'cdkd-import-noecho-unset',
    });
    new cdk.CfnParameter(this, 'NoEchoShort', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_IMPORT_NOECHO_SHORT'] ?? 'qzz',
    });

    new ssm.CfnParameter(this, 'NoEchoConsumer', {
      name: `cdkd-test-import-noecho-${account}`,
      type: 'String',
      value: cdk.Fn.sub('token-${NoEchoToken}'),
    });
    new ssm.CfnParameter(this, 'NoEchoShortConsumer', {
      name: `cdkd-test-import-noecho-short-${account}`,
      type: 'String',
      value: cdk.Fn.ref('NoEchoShort'),
    });
    new ssm.CfnParameter(this, 'PlainConsumer', {
      name: `cdkd-test-import-noecho-plain-${account}`,
      type: 'String',
      value: 'plain-control-value',
    });
  }
}
