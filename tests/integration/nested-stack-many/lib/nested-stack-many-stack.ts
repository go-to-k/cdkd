import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

const NESTED = 30;

class Part extends cdk.NestedStack {
  constructor(scope: Construct, id: string, parameterName: string, value: string) {
    super(scope, id);
    new ssm.StringParameter(this, 'Value', { parameterName, stringValue: value });
  }
}

/**
 * 30 nested stacks, the first with a nested stack of its own. `NESTED_MANY_FAIL=true` changes every
 * value and adds a parameter that breaks its own `AllowedPattern` after all of them.
 */
export class NestedStackManyStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const fail = process.env['NESTED_MANY_FAIL'] === 'true';
    const value = fail ? 'v2' : 'v1';
    const parts = Array.from(
      { length: NESTED },
      (_, i) => new Part(this, `Part${i}`, `/${id}/part-${i}`, value)
    );
    new Part(parts[0]!, 'Inner', `/${id}/inner`, value);
    if (fail) {
      const failer = new ssm.CfnParameter(this, 'Failer', {
        name: `/${id}/failer`,
        type: 'String',
        value: 'not-a-number',
        allowedPattern: '^[0-9]+$',
      });
      for (const part of parts) failer.addDependency(part.nestedStackResource as cdk.CfnResource);
    }
  }
}
