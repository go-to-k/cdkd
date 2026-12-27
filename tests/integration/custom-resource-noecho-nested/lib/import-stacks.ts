import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import { crHandler, noEchoLayer, noEchoNonce, valueResource } from './shared.ts';
import { NOECHO_PARAM_EXPORT_NAME, SHORT_NOECHO_EXPORT_NAME } from './param-value-stack.ts';

export const NOECHO_EXPORT_NAME = 'CdkdCrNoEchoNestedToken';
export const PLAIN_EXPORT_NAME = 'CdkdCrNoEchoNestedPlain';

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 * covers: AWS::Lambda::LayerVersion
 * covers: AWS::SSM::Parameter
 */
export class ImportProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const handler = crHandler(this, 'ProducerCrHandler', 'cdkd-integ-crnoecho-nested-producer');
    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    const noEchoCr = valueResource(this, 'ProducerNoEchoCr', handler, {
      prefix: 'noecho-producer-token',
      seed: modes.includes('producer-seed') ? 'updated' : 'integ',
      noEcho: true,
      nonce: noEchoNonce(),
    });
    const plainCr = valueResource(this, 'ProducerPlainCr', handler, {
      prefix: 'plain-producer-value',
      seed: 'integ',
      noEcho: false,
    });

    new ssm.StringParameter(this, 'ProducerNoEchoParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/producer/noecho',
      stringValue: noEchoCr.getAttString('Value'),
    });

    const pieceParam = new ssm.StringParameter(this, 'ProducerPieceParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/producer/piece',
      stringValue: cdk.Fn.select(1, cdk.Fn.split('noecho-', noEchoCr.getAttString('Value'))),
    });
    new cdk.CfnOutput(this, 'PieceOutput', { value: pieceParam.stringValue });

    noEchoLayer(
      this,
      'ProducerNoEchoLayer',
      'cdkd-integ-crnoecho-nested-producer-layer',
      noEchoCr.getAttString('Value')
    );

    new cdk.CfnOutput(this, 'NoEchoTokenExport', {
      value: noEchoCr.getAttString('Value'),
      exportName: NOECHO_EXPORT_NAME,
    }).overrideLogicalId('NoEchoTokenExport');
    new cdk.CfnOutput(this, 'PlainValueExport', {
      value: plainCr.getAttString('Value'),
      exportName: PLAIN_EXPORT_NAME,
    }).overrideLogicalId('PlainValueExport');
  }
}

/** covers: AWS::SSM::Parameter */
export class ImportConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Keep these properties constant across phases: a rotated token must reach AWS with no
    // own-property change.
    new ssm.StringParameter(this, 'NoEchoParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/consumer/noecho',
      stringValue: cdk.Fn.importValue(NOECHO_EXPORT_NAME),
    });
    new ssm.StringParameter(this, 'PlainParam', {
      parameterName: '/cdkd-integ/cr-noecho-nested/consumer/plain',
      stringValue: cdk.Fn.importValue(PLAIN_EXPORT_NAME),
    });
    const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
    new ssm.StringParameter(this, 'ImportedParamValue', {
      parameterName: '/cdkd-integ/cr-noecho-nested/consumer/paramvalue',
      stringValue: cdk.Fn.importValue(NOECHO_PARAM_EXPORT_NAME),
      description: modes.includes('consumer-edit') ? 'edited' : 'imported',
    });
    new ssm.StringParameter(this, 'ImportedShortJoin', {
      parameterName: '/cdkd-integ/cr-noecho-nested/consumer/short-join',
      stringValue: cdk.Fn.join('', ['u:', cdk.Fn.importValue(SHORT_NOECHO_EXPORT_NAME), '@h']),
    });
  }
}
