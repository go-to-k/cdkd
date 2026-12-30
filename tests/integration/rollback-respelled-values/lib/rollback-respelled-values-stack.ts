import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as vpclattice from 'aws-cdk-lib/aws-vpclattice';
import type { Construct } from 'constructs';

/**
 * AWS reads a target group ARN back as its id. `CDKD_TEST_PRIORITY=20` is the priority the other
 * rule holds, so AWS refuses the update. verify.sh creates and rotates the secret, and
 * `CDKD_TEST_BLOCK=1` adds a queue AWS refuses, after the task definition and the service.
 *
 * covers: AWS::VpcLattice::Rule
 * covers: AWS::VpcLattice::Listener
 * covers: AWS::VpcLattice::TargetGroup
 * covers: AWS::VpcLattice::Service
 * covers: AWS::VpcLattice::AuthPolicy
 * covers: AWS::ECS::TaskDefinition
 */
export class RollbackRespelledValuesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const queue = new sqs.CfnQueue(this, 'Queue', { queueName: 'cdkd-integ-9672' });
    const targets = (process.env.CDKD_TEST_TARGETS ?? 'a,b').split(',');
    const schedule = new events.CfnRule(this, 'Schedule', {
      name: 'cdkd-integ-9672',
      scheduleExpression: 'rate(1 day)',
      state: 'DISABLED',
      targets: targets.map((target) => ({ id: target, arn: queue.attrArn, input: `"${target}"` })),
    });

    const group = (name: string) =>
      new vpclattice.CfnTargetGroup(this, `Group${name}`, {
        name: `cdkd-integ-9672-${name.toLowerCase()}`,
        type: 'LAMBDA',
      });
    const groups = { A: group('A'), B: group('B') };
    const forwardTo = (target: vpclattice.CfnTargetGroup) => ({
      forward: { targetGroups: [{ targetGroupIdentifier: target.ref, weight: 1 }] },
    });
    const service = new vpclattice.CfnService(this, 'Service', {
      name: process.env.CDKD_TEST_SERVICE ?? 'cdkd-integ-9672',
      authType: 'AWS_IAM',
    });
    // Its physical id is the service's.
    const policy = new vpclattice.CfnAuthPolicy(this, 'Policy', {
      resourceIdentifier: service.ref,
      policy: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: '*', Action: 'vpc-lattice-svcs:Invoke', Resource: '*' },
        ],
      },
    });
    const definition = new ecs.CfnTaskDefinition(this, 'Definition', {
      family: 'cdkd-integ-9672',
      containerDefinitions: [
        {
          name: 'c',
          image: 'public.ecr.aws/docker/library/busybox:stable',
          memory: 64,
          environment: [
            {
              name: 'PIN',
              value: `x-${cdk.SecretValue.secretsManager('cdkd-integ-9672', { jsonField: 'pin' }).unsafeUnwrap()}`,
            },
          ],
        },
      ],
      tags: [{ key: 'step', value: process.env.CDKD_TEST_TAG ?? 'one' }],
    });
    if (process.env.CDKD_TEST_BLOCK === '1') {
      const refused = new sqs.CfnQueue(this, 'Refused', { messageRetentionPeriod: 1 });
      refused.addDependency(service);
      refused.addDependency(definition);
      policy.addDependency(refused);
    }
    const listener = new vpclattice.CfnListener(this, 'Listener', {
      serviceIdentifier: service.ref,
      name: 'main',
      protocol: 'HTTP',
      port: 80,
      defaultAction: forwardTo(groups.A),
    });
    const rule = (name: string, priority: number, target: vpclattice.CfnTargetGroup) =>
      new vpclattice.CfnRule(this, `Rule${name}`, {
        serviceIdentifier: service.ref,
        listenerIdentifier: listener.ref,
        name: `${name.toLowerCase()}-rule`,
        priority,
        match: { httpMatch: { pathMatch: { match: { prefix: `/${name.toLowerCase()}` } } } },
        action: forwardTo(target),
      });
    const holder = rule('Holder', 20, groups.A);
    const moved = rule(
      'Moved',
      Number(process.env.CDKD_TEST_PRIORITY ?? '10'),
      process.env.CDKD_TEST_GROUP === 'B' ? groups.B : groups.A
    );
    moved.addDependency(holder);
    // The schedule is updated before AWS refuses the rule.
    moved.addDependency(schedule);
  }
}
