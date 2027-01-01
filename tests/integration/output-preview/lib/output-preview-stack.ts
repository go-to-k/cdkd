import * as cdk from 'aws-cdk-lib';
import { CfnParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const segment = 'CdkdOutputPreviewSegment';

/** covers: AWS::SSM::Parameter */
export class OutputPreviewStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const step = process.env.CDKD_TEST_UPDATE;
    const network = new CfnParameter(this, 'Published', {
      name: `/${id}/published`,
      type: 'String',
      value: '10.122.0.0/16',
    });
    const show = new cdk.CfnCondition(this, 'Show', {
      expression: cdk.Fn.conditionEquals(step === 'hide' ? 'no' : 'yes', 'yes'),
    });
    const reader = step?.startsWith('reader-');
    const changed = (reader && step !== 'reader-base') || ['change', 'legacy', 'literal'].includes(step ?? '');
    const published = step === 'export' || reader;
    const missing = `{{resolve:secretsmanager:cdkd-output-preview-${process.env.CDKD_PREVIEW_RUN}:SecretString:missing}}`;
    let value = cdk.Fn.select(changed ? 3 : 1, cdk.Fn.cidr(network.attrValue, 4, '8'));
    if (step === 'literal') {
      new cdk.CfnOutput(this, 'Lookup', { value: missing, exportName: 'CdkdOutputPreviewAlias' });
    }
    if (step === 'retry') {
      const toggle = new cdk.CfnParameter(this, 'Toggle', {
        type: 'AWS::SSM::Parameter::Value<String>',
        default: `/${id}/${process.env.CDKD_PREVIEW_RUN}`,
      });
      const useSecret = new cdk.CfnCondition(this, 'UseSecret', {
        expression: cdk.Fn.conditionEquals(toggle.valueAsString, 'lookup'),
      });
      const useSecretName = new cdk.CfnCondition(this, 'UseSecretName', {
        expression: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(toggle.valueAsString, 'recover')),
      });
      value = cdk.Fn.conditionIf(useSecret.logicalId, missing, value).toString();
      new cdk.CfnOutput(this, 'FirstPublication', { value });
      new cdk.CfnOutput(this, 'FailedName', {
        condition: useSecretName,
        value: 'ready',
        exportName: cdk.Fn.join('-', [cdk.Aws.STACK_NAME, missing]),
      });
    }
    new cdk.CfnOutput(this, segment, {
      condition: show,
      value,
      ...(published && { exportName: segment }),
      ...(step === 'legacy' && { exportName: 'CdkdOutputPreviewAlias' }),
    });
  }
}

export class OutputPreviewConsumer extends cdk.Stack {
  constructor(scope: Construct, id: string, producer: cdk.Stack, props: cdk.StackProps) {
    super(scope, id, props);
    new CfnParameter(this, 'Published', {
      name: `/${id}/published`,
      type: 'String',
      value: 'unchanged',
    });
    const step = process.env.CDKD_TEST_UPDATE;
    const readSegment = cdk.Fn.getStackOutput(producer.stackName, segment);
    if (step === 'reader-local') {
      new cdk.CfnOutput(this, 'Pending', { value: readSegment });
    }
    const segmentValue = step === 'reader-import' ? cdk.Fn.importValue(segment) : readSegment;
    new cdk.CfnOutput(this, step === 'reader-rename' ? 'New' : 'ConsumedSegment', {
      exportName: cdk.Fn.sub('${AWS::StackName}-shared'),
      value: step === 'reader-local' ? '10.122.1.0/24' : segmentValue,
    });
    new cdk.CfnOutput(this, 'Local', {
      value: step === 'reader-local' ? 'edited-local' : 'original-local',
    });
  }
}
