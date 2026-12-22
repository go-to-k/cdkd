import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';

/**
 * Consecutive deploys must differ or nothing flips; verify.sh diffs with `pinned` (seed equals
 * flip).
 */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  pinned: 'a',
  flip: 'b',
};

/** Also each ACL's metric name. Must stay in sync with verify.sh. */
export const REGIONAL_ACL_NAME = 'cdkd-reroute-ct10-acl';
export const CLOUDFRONT_ACL_NAME = 'cdkd-reroute-ct10-cfacl';

/**
 * covers: AWS::WAFv2::WebACL
 * covers: AWS::CodeCommit::Repository
 */
export class CcToSdkRerouteCommonTypes10Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phase] ?? 'a';

    const webAcl = (logicalId: string, name: string, aclScope: 'REGIONAL' | 'CLOUDFRONT') => {
      const acl = new wafv2.CfnWebACL(this, logicalId, {
        name,
        scope: aclScope,
        description: `phase-${value}`,
        defaultAction: { allow: {} },
        visibilityConfig: {
          sampledRequestsEnabled: false,
          cloudWatchMetricsEnabled: false,
          metricName: name,
        },
      });
      acl.overrideLogicalId(logicalId);
      return acl;
    };
    const regional = webAcl('RerouteRegionalWebAcl', REGIONAL_ACL_NAME, 'REGIONAL');
    const cloudFront = webAcl('RerouteCloudFrontWebAcl', CLOUDFRONT_ACL_NAME, 'CLOUDFRONT');

    const repository = new codecommit.CfnRepository(this, 'RerouteRepository', {
      repositoryName: 'cdkd-reroute-ct10-repo',
      repositoryDescription: `phase-${value}`,
    });
    repository.overrideLogicalId('RerouteRepository');
    repository.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'RegionalWebAclRef', { value: regional.ref });
    new cdk.CfnOutput(this, 'RegionalWebAclArn', { value: regional.attrArn });
    new cdk.CfnOutput(this, 'RegionalWebAclId', { value: regional.attrId });
    new cdk.CfnOutput(this, 'CloudFrontWebAclRef', { value: cloudFront.ref });
    new cdk.CfnOutput(this, 'CloudFrontWebAclArn', { value: cloudFront.attrArn });
    new cdk.CfnOutput(this, 'CloudFrontWebAclId', { value: cloudFront.attrId });
    new cdk.CfnOutput(this, 'RepositoryRef', { value: repository.ref });
    new cdk.CfnOutput(this, 'RepositoryName', { value: repository.attrName });
    new cdk.CfnOutput(this, 'RepositoryArn', { value: repository.attrArn });
  }
}
