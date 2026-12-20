import * as cdk from 'aws-cdk-lib';
import * as opensearch from 'aws-cdk-lib/aws-opensearchservice';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * Failure-seeking fixture for the CC-API attribute-enrichment gap on
 * `AWS::OpenSearchService::Domain`.
 *
 * OpenSearch Service Domain has NO SDK provider, so it always routes through
 * Cloud Control. Pre-fix, `Fn::GetAtt(<Domain>, 'DomainEndpoint')` (the
 * `https://search-...es.amazonaws.com` URL clients connect to) and
 * `Fn::GetAtt(<Domain>, 'Arn')` fell through the intrinsic resolver's
 * `constructAttribute` to the physicalId (the domain NAME) instead of the real
 * endpoint hostname / ARN — so a connection string or IAM resource statement
 * built from it pointed at garbage with a silent deploy success.
 *
 * This stack deploys the smallest public single-node domain (`t3.small.search`,
 * 10 GiB gp3, no VPC) and stores its `DomainEndpoint` / `Arn` into SSM
 * Parameters via Fn::GetAtt. verify.sh asserts the stored endpoint is the real
 * `*.es.amazonaws.com` hostname (not the domain name) and the Arn is a real
 * `arn:aws:es:...:domain/...` ARN.
 */
export class OpenSearchDomainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // L2 Domain for robust, battle-tested defaults (no VPC / no fine-grained
    // access control — a public single-node domain with no access policy is
    // inaccessible but valid, which is all this read-only endpoint test needs).
    // `CDKD_TEST_UPDATE` is a comma-separated list of the update phases below.
    const updates = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const domain = new opensearch.Domain(this, 'Domain', {
      // Explicit name (3-28 chars, lowercase letter-first) so verify.sh's
      // orphan sweep can match it deterministically; without it AWS
      // auto-generates an opaque name the sweep cannot find.
      domainName: 'cdkd-opensearch-getatt',
      version: opensearch.EngineVersion.openSearch('2.19'),
      capacity: {
        dataNodes: 1,
        dataNodeInstanceType: 't3.small.search',
        multiAzWithStandbyEnabled: false,
      },
      ebs: {
        volumeSize: 10,
        volumeType: cdk.aws_ec2.EbsDeviceVolumeType.GP3,
      },
      // Encrypted at rest from the start (issue #8716): AWS then fills
      // `EncryptionAtRestOptions.KmsKeyId` / `EncryptionMode` beside the
      // declared `Enabled`, the block a re-send must not drop. Step 2c's
      // `CDKD_TEST_UPDATE=...,encryption-off` asks to disable it, which
      // OpenSearch refuses on a live domain.
      encryptionAtRest: { enabled: !updates.includes('encryption-off') },
      // RETAIN is the L2 default for this stateful resource; force DESTROY so
      // the integ leaves no orphan.
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Reach the underlying L1 to read the exact CFn return-value attributes the
    // enrichment targets (DomainEndpoint / Arn), rather than the L2 getters
    // which may synthesize the ARN client-side instead of via Fn::GetAtt.
    const cfnDomain = domain.node.defaultChild as opensearch.CfnDomain;

    // `CDKD_TEST_UPDATE=policy` adds an access policy (the L1 property: the L2
    // `accessPolicies` prop writes it through a custom resource instead). The
    // domain declares neither `AdvancedOptions` nor `AIMLOptions`, and Cloud
    // Control reads back defaults for both that `UpdateDomainConfig` refuses
    // unless the update drops them (issue #6676).
    // Step 2d (issue #8724): `advanced-two` declares two advanced options,
    // `advanced-one` drops one of them; AWS also fills its own defaults into
    // `AdvancedOptions` beside them.
    if (updates.includes('advanced-two') || updates.includes('advanced-one')) {
      cfnDomain.advancedOptions = {
        'indices.query.bool.max_clause_count': '1024',
        ...(updates.includes('advanced-two') && { 'indices.fielddata.cache.size': '20' }),
      };
    }

    if (updates.includes('policy')) {
      cfnDomain.accessPolicies = {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { AWS: `arn:aws:iam::${this.account}:root` },
            Action: 'es:ESHttpGet',
            Resource: `arn:aws:es:${this.region}:${this.account}:domain/cdkd-opensearch-getatt/*`,
          },
        ],
      };
    }

    // LOAD-BEARING: these SSM Parameters' Value is a Fn::GetAtt against the
    // domain's computed endpoint / ARN. Pre-fix they resolved to the domain
    // name (garbage); post-fix they hold the real endpoint hostname / ARN.
    new ssm.CfnParameter(this, 'DomainEndpointParam', {
      name: '/cdkd-integ/opensearch-domain/endpoint',
      type: 'String',
      value: cfnDomain.attrDomainEndpoint,
    });
    new ssm.CfnParameter(this, 'DomainArnParam', {
      name: '/cdkd-integ/opensearch-domain/arn',
      type: 'String',
      value: cfnDomain.attrArn,
    });

    new cdk.CfnOutput(this, 'DomainName', { value: domain.domainName });
  }
}
