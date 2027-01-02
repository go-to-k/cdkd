import * as cdk from 'aws-cdk-lib';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

export const PARAMETERS = 120;
/** SES answers about one template request a second. */
export const TEMPLATES = 12;

export class DriftManyResourcesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    for (let i = 0; i < PARAMETERS; i++) {
      new ssm.StringParameter(this, `Parameter${i}`, {
        parameterName: `/cdkd-integ-drift-many/${i}`,
        stringValue: `value-${i}`,
      });
    }
    for (let i = 0; i < TEMPLATES; i++) {
      new ses.CfnTemplate(this, `Template${i}`, {
        template: {
          templateName: `cdkd-integ-drift-many-${i}`,
          subjectPart: `Subject ${i}`,
          textPart: `Text ${i}`,
        },
      });
    }
  }
}
