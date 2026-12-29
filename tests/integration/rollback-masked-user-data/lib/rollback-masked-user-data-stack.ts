import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * covers: AWS::EC2::LaunchTemplate
 *
 * State masks both templates' `UserData` whole, and AWS never returns it to cdkd.
 * `MASKED_UD_TOKEN` changes the NoEcho value of both, `MASKED_UD_TEXT` the plain text around it in
 * `Script`. `MASKED_UD_FAIL=true` adds a parameter AWS refuses, after both.
 */
export class RollbackMaskedUserDataStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const token = new cdk.CfnParameter(this, 'Token', {
      noEcho: true,
      default: process.env['MASKED_UD_TOKEN'] ?? 'made-up-token-one',
    });
    const text = process.env['MASKED_UD_TEXT'] ?? 'one';
    const template = (name: string, userData: string): ec2.CfnLaunchTemplate =>
      new ec2.CfnLaunchTemplate(this, name, {
        launchTemplateData: { instanceType: 't3.micro', userData: cdk.Fn.base64(userData) },
      });
    const plain = template('Plain', token.valueAsString);
    const script = template('Script', `#!/bin/bash\necho ${text}\nexport TOKEN=${token.valueAsString}\n`);

    if (process.env['MASKED_UD_FAIL'] === 'true') {
      const failing = new ssm.CfnParameter(this, 'Failing', {
        type: 'String',
        value: 'letters',
        allowedPattern: '^[0-9]+$',
      });
      failing.addDependency(plain);
      failing.addDependency(script);
    }
  }
}
