import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const fail = process.env.ROLLBACK_PARALLEL_FAIL === 'true';
const version = fail ? 'v2' : 'v1';

class Child extends cdk.NestedStack {
  constructor(scope: Construct, id: string, prefix: string) {
    super(scope, id);
    for (let i = 0; i < 6; i++) {
      new ssm.StringParameter(this, `Nested${i}`, {
        parameterName: `${prefix}/nested/${i}`,
        stringValue: `${version}-nested-${i}`,
      });
    }
  }
}

export class RollbackParallelStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = `/${this.stackName}`;

    for (let i = 0; i < 20; i++) {
      new ssm.StringParameter(this, `Free${i}`, {
        parameterName: `${prefix}/free/${i}`,
        stringValue: `${version}-free-${i}`,
      });
    }

    // Each reads the one before it, so these must keep their order.
    let last: ssm.CfnParameter | undefined;
    for (let i = 0; i < 4; i++) {
      last = new ssm.CfnParameter(this, `Chain${i}`, {
        name: `${prefix}/chain/${i}`,
        type: 'String',
        value: last === undefined ? `${version}-chain-0` : cdk.Fn.join('|', [last.attrValue, `${i}`]),
      });
    }

    new Child(this, 'Child', prefix);

    if (fail) {
      for (let i = 0; i < 8; i++) {
        new sqs.Queue(this, `Added${i}`, { queueName: `${this.stackName}-added-${i}` });
      }
      const others = [...this.node.children];
      // Breaks its own pattern, so the create fails once everything else is done.
      const failer = new ssm.CfnParameter(this, 'Failer', {
        type: 'String',
        value: 'no-digits',
        allowedPattern: '^[0-9]+$',
      });
      for (const other of others) failer.node.addDependency(other);
    }
  }
}
