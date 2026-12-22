import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Keep the Activity type: it has no SDK provider (Cloud Control path) and its `Fn::GetAtt` `Name`
 * is a writable property.
 * covers: AWS::StepFunctions::Activity
 * covers: AWS::SSM::Parameter
 */
export class ImportReimportMaskedAttrsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = String(this.node.tryGetContext('phase') ?? '1');

    const activity = new sfn.CfnActivity(this, 'Act', {
      name: 'cdkd-import-reimport-masked-attrs-activity',
      // The tag is a writable non-attribute key, so deploy always has something to mask.
      tags: [{ key: 'cdkd-integ', value: 'import-reimport-masked-attrs' }],
    });
    activity.overrideLogicalId('Act');

    const param = new ssm.CfnParameter(this, 'NameParam', {
      name: '/cdkd-integ/import-reimport-masked-attrs/activity-name',
      type: 'String',
      value: activity.attrName,
      description: `cdkd issue 2927 consumer, phase ${phase}`,
    });
    param.overrideLogicalId('NameParam');
  }
}
