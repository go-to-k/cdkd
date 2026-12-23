import * as cdk from 'aws-cdk-lib';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import type { Construct } from 'constructs';

/** covers: AWS::Events::EventBus, AWS::Events::Rule */
export class ImportRuleEventBusStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const name = process.env.CDKD_TEST_NAME ?? 'cdkd-9034-local';
    const bus = new events.CfnEventBus(this, 'Bus', { name });
    new events.CfnRule(this, 'Rule', {
      name,
      description: process.env.CDKD_TEST_UPDATE === 'updated' ? 'updated' : 'by hand',
      eventPattern: { source: ['cdkd.9034'] },
      state: 'DISABLED',
      ...(process.env.CDKD_TEST_BUS === 'declared' && { eventBusName: bus.ref }),
    });
    // Only for the refused import: never deployed.
    if (process.env.CDKD_TEST_SERVICE === 'true') {
      new ecs.CfnService(this, 'Svc', { cluster: `${name}-declared`, taskDefinition: name });
    }
  }
}
