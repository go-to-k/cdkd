import * as cdk from 'aws-cdk-lib';
import * as guardduty from 'aws-cdk-lib/aws-guardduty';
import type { Construct } from 'constructs';

/**
 * GuardDuty allows one detector per region; the `cdkd-integ` tag marks this fixture's, so
 * verify.sh never touches another.
 *   covers: AWS::GuardDuty::Detector
 */
export class GuarddutyDetectorUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const features: guardduty.CfnDetector.CFNFeatureConfigurationProperty[] = [
      { name: 'RDS_LOGIN_EVENTS', status: 'ENABLED' },
    ];
    if (modes.includes('features')) {
      features.push({ name: 'EKS_AUDIT_LOGS', status: 'DISABLED' });
    }

    const shape = process.env.CDKD_TEST_SHAPE ?? '';
    new guardduty.CfnDetector(this, 'Detector', {
      enable: true,
      ...(shape === '' ? { features } : {}),
      ...(shape === 'datasources' ? { dataSources: { s3Logs: { enable: false } } } : {}),
      ...(modes.includes('scalar') ? { findingPublishingFrequency: 'ONE_HOUR' } : {}),
      tags: [{ key: 'cdkd-integ', value: 'guardduty-detector-update' }],
    });
  }
}
