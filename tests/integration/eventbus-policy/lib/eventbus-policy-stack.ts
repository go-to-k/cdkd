import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';

/**
 * covers: AWS::Events::EventBus
 * covers: AWS::Events::EventBusPolicy
 * Found by the 2026-08-11 /hunt-bugs sweep (deploy/update/destroy were all
 * clean; the diff RENDERING was the bug); this fixture is the regression
 * guard for both the CC-fallback update path and the #1608 diff shape.
 */
export class EventbusPolicyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';

    // The bus must change in the same update as the BusPolicy statement, so its re-captured
    // baseline is stale.
    const bus = new events.EventBus(this, 'Bus', {
      eventBusName: 'cdkd-integ-buspolicy-bus',
      ...(update
        ? {
            description:
              process.env.CDKD_TEST_BUS_DESCRIPTION === 'true'
                ? 'cdkd integ bus, updated twice'
                : 'cdkd integ bus, updated',
          }
        : {}),
    });

    const statementId =
      process.env.CDKD_TEST_BUS_POLICY_SID === 'true'
        ? 'cdkd-integ-buspolicy-stmt2'
        : 'cdkd-integ-buspolicy-stmt';
    new events.CfnEventBusPolicy(this, 'BusPolicy', {
      eventBusName: bus.eventBusName,
      statementId,
      statement: {
        Sid: statementId,
        Effect: 'Allow',
        Principal: { AWS: `arn:aws:iam::${this.account}:root` },
        Action: 'events:PutEvents',
        Resource: bus.eventBusArn,
        ...(update
          ? {
              Condition: {
                StringEquals: { 'events:detail-type': 'cdkd.integ' },
              },
            }
          : {}),
      },
    });

    const policyBusName = 'cdkd-integ-buspolicy-prop-bus';
    const policySid =
      process.env.CDKD_TEST_BUS_POLICY_UPDATE === 'true'
        ? 'cdkd-integ-buspolicy-prop-v2'
        : 'cdkd-integ-buspolicy-prop-v1';
    new events.CfnEventBus(this, 'PolicyPropBus', {
      name: policyBusName,
      policy: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: policySid,
            Effect: 'Allow',
            Principal: { AWS: `arn:${this.partition}:iam::${this.account}:root` },
            Action: 'events:PutEvents',
            Resource: `arn:${this.partition}:events:${this.region}:${this.account}:event-bus/${policyBusName}`,
          },
        ],
      },
    });

    new cdk.CfnOutput(this, 'BusArn', { value: bus.eventBusArn });
  }
}
