import * as cdk from 'aws-cdk-lib';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import type { Construct } from 'constructs';

/** A state machine whose definition Step Functions refuses, beside the role this deploy creates. */
export class BadDefinitionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    new sfn.StateMachine(this, 'BadMachine', {
      definitionBody: sfn.DefinitionBody.fromString(
        JSON.stringify({ StartAt: 'Missing', States: { A: { Type: 'Pass', End: true } } })
      ),
    });
  }
}
