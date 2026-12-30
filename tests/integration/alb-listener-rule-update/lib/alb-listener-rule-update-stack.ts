import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import type { Construct } from 'constructs';

/**
 * Two listener rules whose conditions CDK synthesizes in the
 * `PathPatternConfig` / `HostHeaderConfig` / `HttpHeaderConfig` form
 * (go-to-k/cdkd#6663).
 * `CDKD_TEST_UPDATE=true` changes RuleA's action and RuleB's priority while
 * the conditions stay the same: the update the Cloud Control read model's
 * duplicate `Values` used to make `ModifyRule` refuse. It also gives RuleC a
 * second condition (go-to-k/cdkd#7271): after a later `drift --revert` AWS
 * reads that rule's two conditions back in the other order.
 * `CDKD_TEST_UPDATE=swap` swaps RuleA's and RuleB's priorities, an update
 * `ModifyRule` refuses, so the deploy fails and rolls back (go-to-k/cdkd#8827).
 */
export class AlbListenerRuleUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const isUpdate = process.env['CDKD_TEST_UPDATE'] === 'true';
    const isSwap = process.env['CDKD_TEST_UPDATE'] === 'swap';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'pub', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const lb = new elbv2.ApplicationLoadBalancer(this, 'Lb', { vpc, internetFacing: true });
    const listener = lb.addListener('Http', {
      port: 80,
      open: true,
      defaultAction: elbv2.ListenerAction.fixedResponse(404, {
        contentType: 'text/plain',
        messageBody: 'none',
      }),
    });

    new elbv2.ApplicationListenerRule(this, 'RuleA', {
      listener,
      priority: isSwap ? 20 : 10,
      conditions: [
        elbv2.ListenerCondition.pathPatterns(['/a*']),
        elbv2.ListenerCondition.httpHeader('X-Fixture', ['yes']),
      ],
      action: elbv2.ListenerAction.fixedResponse(200, {
        contentType: 'text/plain',
        messageBody: isUpdate ? 'rule-a-v2' : 'rule-a-v1',
      }),
    });
    new elbv2.ApplicationListenerRule(this, 'RuleB', {
      listener,
      priority: isUpdate ? 25 : isSwap ? 10 : 20,
      conditions: [
        elbv2.ListenerCondition.hostHeaders(['b.example.com']),
        elbv2.ListenerCondition.pathPatterns(['/b*']),
      ],
      action: elbv2.ListenerAction.fixedResponse(200, {
        contentType: 'text/plain',
        messageBody: 'rule-b',
      }),
    });

    // go-to-k/cdkd#7271: one condition at create; a changed path, an HTTP header
    // condition and a new priority on the update, the shape AWS later reorders.
    new elbv2.ApplicationListenerRule(this, 'RuleC', {
      listener,
      priority: isUpdate ? 32 : 30,
      conditions: isUpdate
        ? [
            elbv2.ListenerCondition.pathPatterns(['/c2*']),
            elbv2.ListenerCondition.httpHeader('X-Rule-C', ['yes']),
          ]
        : [elbv2.ListenerCondition.pathPatterns(['/c*'])],
      action: elbv2.ListenerAction.fixedResponse(200, {
        contentType: 'text/plain',
        messageBody: 'rule-c',
      }),
    });

    // go-to-k/cdkd#9730: a CloudFront origin check, whose secret stands in a list AWS reorders and
    // extends. RuleE's secret is too short to search for.
    const secretName = process.env['CDKD_TEST_HEADER_SECRET'];
    // The rules that declare the header first: AWS returns each rule's conditions in an order of
    // its own, and verify.sh wants the template to differ from it.
    const headerFirst = (process.env['CDKD_TEST_SECRET_HEADER_FIRST'] ?? '').split(',');
    const secretPriority = Number(process.env['CDKD_TEST_SECRET_RULE_PRIORITY'] ?? '40');
    for (const [i, [id, field]] of (secretName
      ? ([
          ['RuleD', 'long'],
          ['RuleE', 'short'],
        ] as const)
      : []
    ).entries()) {
      const conditions = [
        elbv2.ListenerCondition.pathPatterns([`/${field}*`]),
        elbv2.ListenerCondition.httpHeader('X-Origin-Verify', [
          `{{resolve:secretsmanager:${secretName}:SecretString:${field}}}`,
        ]),
      ];
      new elbv2.ApplicationListenerRule(this, id, {
        listener,
        priority: secretPriority + i,
        conditions: headerFirst.includes(field) ? conditions.reverse() : conditions,
        action: elbv2.ListenerAction.fixedResponse(200, {
          contentType: 'text/plain',
          messageBody: field,
        }),
      });
    }

    // go-to-k/cdkd#8427 / #8428: an HTTPS listener whose default action is
    // authenticate-oidc. Its ClientSecret is write-only: AWS never returns it,
    // and ModifyListener refuses an OIDC action without it. The certificate is
    // a self-signed one verify.sh uploads to IAM. go-to-k/cdkd#8430: the
    // members AWS fills when omitted (Scope, SessionCookieName,
    // OnUnauthenticatedRequest, the fixed response's ContentType) are left
    // out, and SessionTimeout is the string CDK synthesizes, which AWS reads
    // back as a number: a template-baseline comparison stays clean anyway.
    const certificateArn = process.env['CDKD_TEST_OIDC_CERT_ARN'];
    // go-to-k/cdkd#9822, #9823: the next deploy names the secret no more and keeps the stored one.
    const keepSecret = process.env['CDKD_TEST_OIDC_KEEP'] === 'true';
    if (certificateArn) {
      const oidcListener = new elbv2.CfnListener(this, 'OidcListener', {
        loadBalancerArn: lb.loadBalancerArn,
        port: 8443,
        protocol: 'HTTPS',
        certificates: [{ certificateArn }],
        defaultActions: [
          {
            type: 'authenticate-oidc',
            order: 1,
            authenticateOidcConfig: {
              issuer: 'https://idp.example.com',
              authorizationEndpoint: 'https://idp.example.com/authorize',
              tokenEndpoint: 'https://idp.example.com/token',
              userInfoEndpoint: 'https://idp.example.com/userinfo',
              clientId: 'cdkd-integ',
              // A dummy: nothing authenticates against it.
              ...(keepSecret ? { scope: 'openid email' } : { clientSecret: 'cdkd-integ-oidc-dummy-8427' }),
              sessionTimeout: '3600',
            },
          },
          {
            type: 'fixed-response',
            order: 2,
            fixedResponseConfig: { statusCode: '200', messageBody: 'oidc' },
          },
        ],
      });
      new cdk.CfnOutput(this, 'OidcListenerArn', { value: oidcListener.ref });
      const oidcRule = new elbv2.CfnListenerRule(this, 'OidcRule', {
        listenerArn: oidcListener.ref,
        priority: 10,
        conditions: [{ field: 'path-pattern', pathPatternConfig: { values: ['/oidc*'] } }],
        actions: [
          {
            type: 'authenticate-oidc',
            order: 1,
            authenticateOidcConfig: {
              issuer: 'https://idp.example.com',
              authorizationEndpoint: 'https://idp.example.com/authorize',
              tokenEndpoint: 'https://idp.example.com/token',
              userInfoEndpoint: 'https://idp.example.com/userinfo',
              clientId: 'cdkd-integ',
              ...(!keepSecret && { clientSecret: 'cdkd-integ-oidc-dummy-8427' }),
              useExistingClientSecret: keepSecret,
            },
          },
          { type: 'fixed-response', order: 2, fixedResponseConfig: { statusCode: '200' } },
        ],
      });
      new cdk.CfnOutput(this, 'OidcRuleArn', { value: oidcRule.ref });
    }

    // go-to-k/cdkd#8430: a listener forwarding to one target group, which AWS
    // reads back with the `ForwardConfig` that one target means.
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'Tg', {
      vpc,
      port: 80,
      targetType: elbv2.TargetType.IP,
    });
    const forwardListener = lb.addListener('Fwd', {
      port: 8080,
      open: true,
      defaultTargetGroups: [targetGroup],
    });
    new cdk.CfnOutput(this, 'ForwardListenerArn', { value: forwardListener.listenerArn });

    // go-to-k/cdkd#8442: a weighted forward over two target groups, whose
    // `TargetGroups` AWS reads back in its own order on both routes.
    const secondTargetGroup = new elbv2.ApplicationTargetGroup(this, 'TgB', {
      vpc,
      port: 80,
      targetType: elbv2.TargetType.IP,
    });
    const weightedListener = lb.addListener('Weighted', {
      port: 8081,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: true,
      defaultAction: elbv2.ListenerAction.weightedForward([
        { targetGroup, weight: 10 },
        { targetGroup: secondTargetGroup, weight: 90 },
      ]),
    });
    new cdk.CfnOutput(this, 'WeightedListenerArn', { value: weightedListener.listenerArn });

    new cdk.CfnOutput(this, 'VpcId', { value: vpc.vpcId });
    new cdk.CfnOutput(this, 'LoadBalancerArn', { value: lb.loadBalancerArn });
    new cdk.CfnOutput(this, 'ListenerArn', { value: listener.listenerArn });
  }
}
