import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * Use only SDK-provider-handled properties: every resource must stay on the SDK route, where
 * `isSameResource` lives.
 */
export class AccessKeyCloudMapFixForwardOrphanStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const baseUser = new iam.CfnUser(this, 'BaseUser', { userName: 'cdkd-akcfo-base-user' });
    const baseNamespace = new servicediscovery.CfnHttpNamespace(this, 'BaseNamespace', {
      name: 'cdkd-akcfo-ns',
    });

    if (process.env.WITH_ORPHANS === 'true') {
      const fixForward = process.env.ORPHAN_FIX_FORWARD === 'true';
      new iam.CfnAccessKey(this, 'KeyA', {
        userName: baseUser.ref,
        status: fixForward ? 'Active' : 'Inactive',
      });
      new servicediscovery.CfnService(this, 'ServiceA', {
        name: `cdkd-akcfo-svc-a${fixForward ? '-b' : ''}`,
        namespaceId: baseNamespace.attrId,
        serviceAttributes: { 'cdkd-akcfo': 'fix-forward-orphan' },
      });
    }
  }
}
