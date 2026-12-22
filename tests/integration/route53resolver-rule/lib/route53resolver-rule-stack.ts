import * as cdk from 'aws-cdk-lib';
import * as route53resolver from 'aws-cdk-lib/aws-route53resolver';
import type { Construct } from 'constructs';

/** covers: AWS::Route53Resolver::ResolverRule */
export class Route53ResolverRuleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const moved = (process.env.CDKD_TEST_UPDATE ?? '').split(',').includes('domain');

    new route53resolver.CfnResolverRule(this, 'Rule', {
      name: `cdkd-integ-resolver-rule-7070-${process.env.CDKD_INTEG_RUN_ID ?? 'unset'}`,
      ruleType: 'SYSTEM',
      domainName: moved ? 'cdkd-integ-7070-b.example.internal' : 'cdkd-integ-7070-a.example.internal',
    });
  }
}
