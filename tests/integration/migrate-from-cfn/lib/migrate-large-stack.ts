import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

/** Must exceed the 51,200-byte UpdateStack TemplateBody limit, to take the S3 TemplateURL path. */
export class MigrateLargeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const padding = '/* '.padEnd(60000, 'x') + ' */';
    const code = `exports.handler = async () => ({ ok: true });\n${padding}\n`;

    new lambda.Function(this, 'BigLambda', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(code),
      description: 'cdkd integ — migrate-from-cfn large (>51,200B) path',
    });
  }
}
