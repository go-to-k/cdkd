import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';

/**
 * covers: AWS::AppConfig::Application
 * covers: AWS::AppConfig::Environment
 * covers: AWS::CloudFront::Distribution
 */
export class CreateLostAnswerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const app = new appconfig.CfnApplication(this, 'App', { name: `${id}-app` });
    new appconfig.CfnEnvironment(this, 'Env', {
      applicationId: app.ref,
      name: `${id}-env`,
      description: 'made once',
      tags: [{ key: 'purpose', value: 'lost-answer' }],
    });

    new cloudfront.Distribution(this, 'Cdn', {
      comment: `${id}-cdn`,
      defaultBehavior: { origin: new origins.HttpOrigin('example.com') },
    });
  }
}

/** The application and an environment of the same name and description exist before the deploy. */
export class HeldEnvironmentStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new appconfig.CfnEnvironment(this, 'Env', {
      applicationId: process.env.HELD_APP_ID ?? 'unset00',
      name: `${id}-env`,
      description: 'made once',
    });
  }
}
