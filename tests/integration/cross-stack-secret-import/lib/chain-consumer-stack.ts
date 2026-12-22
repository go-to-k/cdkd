import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { CHAIN_PARAMETER_NAME, REEXPORT_NAME } from './shared.ts';

export class ChainConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'ChainedSecretParam', {
      parameterName: CHAIN_PARAMETER_NAME,
      stringValue: cdk.Fn.importValue(REEXPORT_NAME),
      description:
        'Holds the value imported from the consumer stack, which itself imported ' +
        'it from the producer. Readable in the clear on purpose: it is what proves ' +
        'the whole chain resolved (issue 2146).',
    });
  }
}
