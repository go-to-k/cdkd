import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::SSM::Parameter */
export class ProducerStack extends cdk.Stack {
  readonly parameter: ssm.StringParameter;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    this.parameter = new ssm.StringParameter(this, 'ProducerParam', {
      parameterName: `/cdkd-5176/producer-${this.region}`,
      stringValue: 'producer',
    });
  }
}

/** The name each region's differently named producer exports (#9249). */
export const NAMED_EXPORT = 'CdkdIt9249Shared';

/** covers: AWS::SSM::Parameter */
export class NamedProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const parameter = new ssm.StringParameter(this, 'NamedParam', {
      parameterName: `/cdkd-9249/named-${this.region}`,
      stringValue: 'named',
    });
    this.exportValue(parameter.parameterName, { name: NAMED_EXPORT });
  }
}

export interface ConsumerStackProps extends cdk.StackProps {
  readonly producerParameterName: string;
}

/** covers: AWS::SSM::Parameter */
export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsumerStackProps) {
    super(scope, id, props);
    const prefix = process.env['CDKD_TEST_UPDATE'] === 'true' ? 'v2' : 'v1';
    new ssm.StringParameter(this, 'ConsumerParam', {
      parameterName: '/cdkd-5176/consumer',
      stringValue: `${prefix}:${props.producerParameterName}`,
    });
    const namedPrefix = process.env['CDKD_IT_9249_PREFIX'] ?? 'v1';
    new ssm.StringParameter(this, 'NamedConsumerParam', {
      parameterName: '/cdkd-9249/consumer',
      stringValue: `${namedPrefix}:${cdk.Fn.importValue(NAMED_EXPORT)}`,
    });
  }
}
