import * as cdk from 'aws-cdk-lib';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export const QUEUES = 120;
/** SES answers about one template request a second. */
export const TEMPLATES = 12;

export class DriftManyResourcesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    for (let i = 0; i < QUEUES; i++) {
      new sqs.Queue(this, `Queue${i}`, { visibilityTimeout: cdk.Duration.seconds(30 + i) });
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
