import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** covers: AWS::SSM::Parameter */
export class GetattFallbackGuardStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.GUARD_PHASE;
    const bogusAttribute = phase === 'warn' ? 'BogusName' : 'BogusArn';
    // Every `arn-resolves*` phase must be in this OR, or that phase DELETEs the resources an
    // earlier one created.
    const arnResolves = phase === 'arn-resolves' || phase === 'arn-resolves-update';
    const probeValue = phase === 'arn-resolves-update' ? 'guard-probe-updated' : 'guard-probe';

    const probe = new ssm.CfnParameter(this, 'Probe', {
      name: `${this.stackName}-param`,
      type: 'String',
      value: probeValue,
    });

    // Low-level cdk.Fn.getAtt so synth does not reject the deliberately nonexistent attribute
    // name.
    new ssm.CfnParameter(this, 'Consumer', {
      name: `${this.stackName}-param-consumer`,
      type: 'String',
      value:
        phase === 'output-strict'
          ? 'guard-consumer-literal'
          : arnResolves
            ?
              cdk.Fn.getAtt(probe.logicalId, 'Arn').toString()
            : cdk.Fn.getAtt(probe.logicalId, bogusAttribute).toString(),
    });

    if (arnResolves) {
      // The leading `/` is deliberate: it is folded into the ARN's `parameter/` separator, which a
      // flat name cannot exercise.
      const hierProbe = new ssm.CfnParameter(this, 'HierProbe', {
        name: `/${this.stackName}/hier/probe`,
        type: 'String',
        value: probeValue,
      });
      new ssm.CfnParameter(this, 'HierConsumer', {
        name: `/${this.stackName}/hier/consumer`,
        type: 'String',
        value: cdk.Fn.getAtt(hierProbe.logicalId, 'Arn').toString(),
      });
    }

    if (phase === 'output-strict') {
      new cdk.CfnOutput(this, 'BadOutput', {
        value: cdk.Fn.getAtt(probe.logicalId, 'BogusName').toString(),
      });
    }
  }
}
