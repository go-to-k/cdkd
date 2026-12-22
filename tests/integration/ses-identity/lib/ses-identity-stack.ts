import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ses from 'aws-cdk-lib/aws-ses';

/**
 * covers: AWS::SES::ConfigurationSet
 * covers: AWS::SES::EmailIdentity
 * Confirmed CLEAN by a /hunt-bugs sweep (2026-07-17); this fixture is the
 * regression guard.
 */
export class SesIdentityStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const configSet = new ses.ConfigurationSet(this, 'ConfigSet', {
      configurationSetName: 'cdkd-integ-ses-config-set',
      reputationMetrics: update ? true : false,
      sendingEnabled: true,
    });

    const identity = new ses.EmailIdentity(this, 'Identity', {
      identity: ses.Identity.domain('cdkd-integ-ses.example.com'),
      configurationSet: configSet,
      mailFromDomain: update ? 'mail.cdkd-integ-ses.example.com' : undefined,
    });

    new cdk.CfnOutput(this, 'IdentityName', { value: identity.emailIdentityName });
  }
}
