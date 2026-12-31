import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';

// covers: AWS::ApiGateway::Account
// covers: AWS::ApiGateway::RestApi
/**
 * ApplicationConfig (AWS refuses arbitrary attribute names) and MonetizationConfig (needs payment
 * setup) are deliberately not exercised.
 */
export class Wafv2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const updatePhase = process.env['CDKD_TEST_WAF_UPDATE'] === 'true';
    const removalPhase = process.env['CDKD_TEST_WAF_REMOVAL'] === 'true';

    // The second entry omits both Exclude* booleans on purpose: drift must tolerate AWS echoing
    // `false` defaults.
    const dataProtectionConfig: wafv2.CfnWebACL.DataProtectionConfigProperty = updatePhase
      ? {
          dataProtections: [
            {
              field: { fieldType: 'SINGLE_HEADER', fieldKeys: ['authorization'] },
              action: 'SUBSTITUTION',
            },
          ],
        }
      : {
          dataProtections: [
            {
              field: { fieldType: 'SINGLE_HEADER', fieldKeys: ['authorization'] },
              action: 'HASH',
              excludeRuleMatchDetails: true,
              excludeRateBasedDetails: false,
            },
            { field: { fieldType: 'QUERY_STRING' }, action: 'SUBSTITUTION' },
          ],
        };

    const ipSet = new wafv2.CfnIPSet(this, 'BlockedIPs', {
      name: `cdkd-test-blocked-ips-${cdk.Aws.ACCOUNT_ID}`,
      scope: 'REGIONAL',
      ipAddressVersion: 'IPV4',
      addresses: ['192.0.2.0/24', '198.51.100.0/24'],
      description: 'Test IP set for cdkd',
    });

    // Create this set in the same deploy that updates the web ACL, to hit WAF's
    // WAFUnavailableEntityException window for new entities.
    const updateRegexSet = updatePhase
      ? new wafv2.CfnRegexPatternSet(this, 'UpdateRegexSet', {
          name: `cdkd-test-update-regex-${cdk.Aws.ACCOUNT_ID}`,
          scope: 'REGIONAL',
          regularExpressionList: ['^/cdkd-7731'],
        })
      : undefined;

    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      defaultAction: { allow: {} },
      scope: 'REGIONAL',
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: 'cdkd-test-webacl',
        sampledRequestsEnabled: true,
      },
      name: `cdkd-test-webacl-${cdk.Aws.ACCOUNT_ID}`,
      description: 'cdkd integration test WebACL',
      ...(removalPhase
        ? {}
        : {
            dataProtectionConfig,
            onSourceDDoSProtectionConfig: { albLowReputationMode: 'ALWAYS_ON' },
          }),
      // Removing the last limit leaves `RequestBody: {}`, which AWS refuses and CloudFormation
      // accepts.
      associationConfig: {
        requestBody: removalPhase
          ? {}
          : { API_GATEWAY: { defaultSizeInspectionLimit: 'KB_32' } },
      },
      rules: [
        {
          name: 'RateLimitRule',
          priority: 1,
          action: { block: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'RateLimitRule',
            sampledRequestsEnabled: true,
          },
          statement: {
            rateBasedStatement: {
              limit: 2000,
              aggregateKeyType: 'IP',
              // Nested on purpose: covers the base64 conversion's recursion into
              // ScopeDownStatement. Base64 of 'cdkd-scoped'.
              scopeDownStatement: {
                byteMatchStatement: {
                  searchStringBase64: 'Y2RrZC1zY29wZWQ=',
                  fieldToMatch: { uriPath: {} },
                  positionalConstraint: 'CONTAINS',
                  textTransformations: [{ priority: 0, type: 'NONE' }],
                },
              },
            },
          },
        },
        {
          // Keep SearchStringBase64: it is CloudFormation-only (the SDK has just SearchString),
          // which is under test. Base64 of 'cdkd-blocked'.
          name: 'Base64ByteMatchRule',
          priority: 2,
          action: { block: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'Base64ByteMatchRule',
            sampledRequestsEnabled: true,
          },
          statement: {
            notStatement: {
              statement: {
                byteMatchStatement: {
                  searchStringBase64: 'Y2RrZC1ibG9ja2Vk',
                  fieldToMatch: { singleHeader: { Name: 'user-agent' } },
                  positionalConstraint: 'CONTAINS',
                  textTransformations: [{ priority: 0, type: 'LOWERCASE' }],
                },
              },
            },
          },
        },
        {
          // CFn `Arn` is `ARN` (required) in the SDK; nested under AndStatement on purpose to
          // cover the recursion.
          name: 'IPSetReferenceRule',
          priority: 3,
          action: { block: {} },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'IPSetReferenceRule',
            sampledRequestsEnabled: true,
          },
          statement: {
            andStatement: {
              statements: [
                { ipSetReferenceStatement: { arn: ipSet.attrArn } },
                {
                  byteMatchStatement: {
                    searchString: 'cdkd-plain',
                    fieldToMatch: { uriPath: {} },
                    positionalConstraint: 'CONTAINS',
                    textTransformations: [{ priority: 0, type: 'NONE' }],
                  },
                },
              ],
            },
          },
        },
        ...(updateRegexSet
          ? [
              {
                name: 'RegexSetReferenceRule',
                priority: 4,
                action: { block: {} },
                visibilityConfig: {
                  cloudWatchMetricsEnabled: true,
                  metricName: 'RegexSetReferenceRule',
                  sampledRequestsEnabled: true,
                },
                statement: {
                  regexPatternSetReferenceStatement: {
                    arn: updateRegexSet.attrArn,
                    fieldToMatch: { uriPath: {} },
                    textTransformations: [{ priority: 0, type: 'NONE' }],
                  },
                },
              },
            ]
          : []),
      ],
    });

    // Set by override because this aws-cdk-lib predates AnalyticsConfig.
    if (!removalPhase) {
      webAcl.addPropertyOverride('AnalyticsConfig', {
        Mode: updatePhase ? 'DISABLED' : 'CROSS_REGION',
      });
    }

    const api = new apigateway.RestApi(this, 'TestApi', {
      restApiName: `cdkd-wafv2-test-api`,
      description: 'Minimal API for WAFv2 WebACL association test',
      // Keep false: the default role is retained under a fixed name, so the next deploy fails with
      // "already exists".
      cloudWatchRole: false,
    });
    api.root.addMethod('GET', new apigateway.MockIntegration({
      integrationResponses: [{ statusCode: '200' }],
      requestTemplates: { 'application/json': '{"statusCode": 200}' },
    }), {
      methodResponses: [{ statusCode: '200' }],
    });

    // Nothing in the template uses it: verify.sh puts it on the stage outside cdkd.
    const swappedInAcl = new wafv2.CfnWebACL(this, 'SwappedInWebAcl', {
      defaultAction: { allow: {} },
      scope: 'REGIONAL',
      visibilityConfig: {
        cloudWatchMetricsEnabled: false,
        metricName: 'cdkd-test-swapped-in',
        sampledRequestsEnabled: false,
      },
      name: `cdkd-test-swapped-in-${cdk.Aws.ACCOUNT_ID}`,
    });
    new cdk.CfnOutput(this, 'SwappedInWebAclArn', { value: swappedInAcl.attrArn });
    new cdk.CfnOutput(this, 'StageArn', { value: api.deploymentStage.stageArn });

    new wafv2.CfnWebACLAssociation(this, 'WebAclAssociation', {
      webAclArn: webAcl.attrArn,
      resourceArn: api.deploymentStage.stageArn,
    });

    new cdk.CfnOutput(this, 'WebAclArn', {
      value: webAcl.attrArn,
    });

    new cdk.CfnOutput(this, 'WebAclId', {
      value: webAcl.attrId,
    });

    new cdk.CfnOutput(this, 'IPSetArn', {
      value: ipSet.attrArn,
      description: 'WAFv2 IP Set ARN',
    });

    new cdk.CfnOutput(this, 'ApiUrl', {
      value: api.url,
      description: 'API Gateway URL',
    });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'wafv2');
  }
}
