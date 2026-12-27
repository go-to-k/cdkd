import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as iam from 'aws-cdk-lib/aws-iam';

export class ConditionsAndIfStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // cdkd has no --parameter flag, so `-c tier=...` sets the parameter Default to flip conditions
    // between deploys.
    const tierFromContext = (this.node.tryGetContext('tier') as string) ?? 'basic';

    const tierParam = new cdk.CfnParameter(this, 'Tier', {
      type: 'String',
      default: tierFromContext,
      allowedValues: ['basic', 'premium'],
      description: 'Service tier — drives every condition in this stack',
    });

    const regionParam = new cdk.CfnParameter(this, 'TargetRegionLabel', {
      type: 'String',
      default: this.node.tryGetContext('regionLabel') ?? 'primary',
      allowedValues: ['primary', 'secondary'],
      description: 'Region label — second axis for And/Or/Not conditions',
    });

    const isPremium = new cdk.CfnCondition(this, 'IsPremium', {
      expression: cdk.Fn.conditionEquals(tierParam.valueAsString, 'premium'),
    });

    const isPrimaryRegion = new cdk.CfnCondition(this, 'IsPrimaryRegion', {
      expression: cdk.Fn.conditionEquals(regionParam.valueAsString, 'primary'),
    });

    const isSecondaryRegion = new cdk.CfnCondition(this, 'IsSecondaryRegion', {
      expression: cdk.Fn.conditionNot(isPrimaryRegion),
    });

    const isPremiumPrimary = new cdk.CfnCondition(this, 'IsPremiumPrimary', {
      expression: cdk.Fn.conditionAnd(isPremium, isPrimaryRegion),
    });

    const isPremiumOrSecondary = new cdk.CfnCondition(this, 'IsPremiumOrSecondary', {
      expression: cdk.Fn.conditionOr(isPremium, isSecondaryRegion),
    });

    const tierLabelParam = new ssm.CfnParameter(this, 'TierLabelParam', {
      type: 'String',
      name: `/cdkd-conditions-if/${this.account}/tier-label`,
      value: cdk.Fn.conditionIf(isPremium.logicalId, 'tier-is-premium', 'tier-is-basic').toString(),
      description: 'Always created; Value is an Fn::If branch result',
    });

    const premiumOnlyParam = new ssm.CfnParameter(this, 'PremiumOnlyParam', {
      type: 'String',
      name: `/cdkd-conditions-if/${this.account}/premium-only`,
      value: 'present-only-in-premium',
      description: 'Created ONLY when the IsPremium condition is true',
    });
    premiumOnlyParam.cfnOptions.condition = isPremium;

    const premiumPrimaryParam = new ssm.CfnParameter(this, 'PremiumPrimaryParam', {
      type: 'String',
      name: `/cdkd-conditions-if/${this.account}/premium-primary`,
      value: 'premium-and-primary',
      description: 'Created ONLY when IsPremiumPrimary (Fn::And) is true',
    });
    premiumPrimaryParam.cfnOptions.condition = isPremiumPrimary;

    // #9255: in basic the middle part is AWS::NoValue and drops out with its delimiter.
    new ssm.CfnParameter(this, 'JoinedTierParam', {
      type: 'String',
      name: `/cdkd-conditions-if/${this.account}/joined-tier`,
      value: cdk.Fn.join(',', [
        'tier',
        cdk.Fn.conditionIf(isPremium.logicalId, 'premium', cdk.Aws.NO_VALUE).toString(),
        'end',
      ]),
      description: 'Fn::Join with an Fn::If -> AWS::NoValue part',
    });

    // #9406: CloudFormation decides a condition over the parameter value trimmed.
    const paddedTierParam = new cdk.CfnParameter(this, 'PaddedTier', {
      type: 'String',
      default: '  premium\t\n',
    });
    const isPaddedPremium = new cdk.CfnCondition(this, 'IsPaddedPremium', {
      expression: cdk.Fn.conditionEquals(paddedTierParam.valueAsString, 'premium'),
    });
    const paddedOnlyParam = new ssm.CfnParameter(this, 'PaddedOnlyParam', {
      type: 'String',
      name: `/cdkd-conditions-if/${this.account}/padded-only`,
      value: 'present-when-trimmed',
    });
    paddedOnlyParam.cfnOptions.condition = isPaddedPremium;

    // #9422: a record an earlier cdkd wrote holds a property built from a padded parameter untrimmed.
    // Premium deploys that value as a literal, basic builds it from the parameter: the value an
    // untrimmed binding gives did not change, so the create-only Description replaces nothing.
    // IAM refuses a tab or a newline in a Description, and keeps spaces.
    const paddedDescription = '  cdkd padded policy  ';
    // `-c description=<text>` really changes the value: it then reaches AWS trimmed.
    const descriptionFromContext = this.node.tryGetContext('description') as string | undefined;
    const descriptionParam = new cdk.CfnParameter(this, 'PaddedDescription', {
      type: 'String',
      default:
        descriptionFromContext === undefined ? paddedDescription : `  ${descriptionFromContext}  `,
    });
    const paddedPolicy = new iam.CfnManagedPolicy(this, 'PaddedPolicy', {
      description: tierFromContext === 'premium' ? paddedDescription : descriptionParam.valueAsString,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'sns:ListTopics', Resource: '*' }],
      },
    });
    new cdk.CfnOutput(this, 'PaddedPolicyArn', { value: paddedPolicy.ref });

    const topic = new sns.CfnTopic(this, 'NotificationTopic', {
      displayName: cdk.Fn.conditionIf(
        isPremium.logicalId,
        'Premium Notifications',
        cdk.Aws.NO_VALUE
      ).toString(),
      tags: [
        {
          key: 'Tier',
          value: cdk.Fn.conditionIf(isPremium.logicalId, 'premium', 'basic').toString(),
        },
        {
          key: 'PremiumOrSecondary',
          value: cdk.Fn.conditionIf(isPremiumOrSecondary.logicalId, 'yes', 'no').toString(),
        },
      ],
    });

    new cdk.CfnOutput(this, 'TierLabelParamName', {
      value: tierLabelParam.ref,
      description: 'Name of the always-created tier-label SSM parameter',
    });

    new cdk.CfnOutput(this, 'TopicArn', {
      value: topic.ref,
      description: 'ARN of the SNS topic',
    });

    new cdk.CfnOutput(this, 'PremiumOnlyParamName', {
      value: cdk.Fn.conditionIf(
        isPremium.logicalId,
        premiumOnlyParam.ref,
        'not-created-in-basic-tier'
      ).toString(),
      description: 'Premium-only SSM parameter name (conditional)',
    });
  }
}
