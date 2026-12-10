import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';

/**
 * Integ probe for `AWS::Events::EventBusPolicy` — the resource-based policy
 * on a custom event bus (cross-account PutEvents grants). No SDK provider,
 * so this exercises the Cloud Control fallback for a policy-shaped resource.
 *
 * Phase 1 (no env): custom bus + a policy statement granting the own
 * account `events:PutEvents`.
 * Phase 2 (CDKD_TEST_UPDATE=true): the SAME statement gains a `Condition`
 * block — a pure key ADDITION inside a nested object. The deployed policy
 * must keep the full statement (Sid / Principal / Action / Resource) WITH
 * the added Condition, and `cdkd diff` must render the addition
 * symmetrically (`old: {}` / `new: {Condition: ...}` — issue #1608, where
 * the old side used to print the full statement and read as a removal of
 * everything else).
 *
 * Phase 3b (CDKD_TEST_UPDATE=true CDKD_TEST_BUS_POLICY_UPDATE=true): a second
 * bus declares its resource policy through the EventBus's own `Policy`
 * property (issue #5044: the SDK provider used to drop it). Its statement Sid
 * changes, and the whole document must be replaced, as CloudFormation
 * replaces it.
 *
 * Phase 3d (adding CDKD_TEST_BUS_POLICY_SID=true): the BusPolicy's
 * create-only `StatementId` changes while `cloudformation:DescribeType` is
 * unreachable (issue #8007). The type has no schema fixture, so only cdkd's
 * every-type create-only snapshot can classify it as a replacement.
 *
 * Destroy exercises the policy-before-bus deletion ordering.
 *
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

    // go-to-k/cdkd#6323: the bus itself changes in the same update as the
    // BusPolicy statement, so its re-captured baseline holds the policy the
    // sibling wrote BEFORE the Condition was added.
    const bus = new events.EventBus(this, 'Bus', {
      eventBusName: 'cdkd-integ-buspolicy-bus',
      ...(update ? { description: 'cdkd integ bus, updated' } : {}),
    });

    // go-to-k/cdkd#8007: `StatementId` is create-only, so Phase 3d's change of
    // it is a replacement, which a failed schema lookup must still preview.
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

    // Issue #5044: a bus whose policy is the EventBus `Policy` property.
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
