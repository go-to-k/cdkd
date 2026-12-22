import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export interface ProducerStackProps extends cdk.StackProps {
  readonly exportName: string;
}

export class ProducerStack extends cdk.Stack {
  readonly sharedParameter: ssm.StringParameter;

  constructor(scope: Construct, id: string, props: ProducerStackProps) {
    super(scope, id, props);

    this.sharedParameter = new ssm.StringParameter(this, 'SharedParameter', {
      stringValue: 'multi-stack-shared-payload-v1',
      description: 'Shared payload exported to the consumer stack via Fn::ImportValue.',
    });

    new cdk.CfnOutput(this, 'SharedValueExport', {
      value: this.sharedParameter.parameterName,
      exportName: props.exportName,
      description:
        'Export name resolved by the consumer stack\'s Lambda env var via Fn::ImportValue.',
    });
  }
}
