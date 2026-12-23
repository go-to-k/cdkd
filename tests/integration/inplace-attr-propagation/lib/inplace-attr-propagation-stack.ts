import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**   covers: AWS::SSM::Parameter */
export class InplaceAttrPropagationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const baseValue = process.env.CDKD_TEST_UPDATE === 'true' ? 'world2' : 'world';

    const base = new ssm.StringParameter(this, 'Base', {
      parameterName: `/${this.stackName}/base`,
      stringValue: baseValue,
    });

    new ssm.StringParameter(this, 'Derived', {
      parameterName: `/${this.stackName}/derived`,
      stringValue: cdk.Fn.sub('hello-${BaseVal}', { BaseVal: base.stringValue }),
    });

    // go-to-k/cdkd#8950: the attribute name comes from a parameter.
    const attribute = new cdk.CfnParameter(this, 'AttributeName', { default: 'Value' });
    new ssm.StringParameter(this, 'DerivedByName', {
      parameterName: `/${this.stackName}/derived-by-name`,
      stringValue: cdk.Token.asString(
        cdk.Fn.getAtt(
          this.getLogicalId(base.node.defaultChild as cdk.CfnElement),
          attribute.valueAsString
        )
      ),
    });

    new cdk.CfnOutput(this, 'BaseValue', { value: base.stringValue });
  }
}
