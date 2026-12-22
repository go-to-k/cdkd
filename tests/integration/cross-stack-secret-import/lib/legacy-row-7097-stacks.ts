import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

class Row7097 extends cdk.NestedStack {
  readonly piece: string;
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    const x = new cdk.CfnParameter(this, 'X', { type: 'String' });
    x.overrideLogicalId('X');
    const piece = new cdk.CfnOutput(this, 'Piece', {
      value: cdk.Fn.select(0, cdk.Fn.split('/', x.valueAsString)),
    });
    piece.overrideLogicalId('Piece');
    this.piece = 'Piece';
  }
}

export class Producer7097Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { pinParam: string; longParam: string; exportName: string }) {
    super(scope, id, props);
    const row = new Row7097(this, 'Row', {
      parameters: {
        X: `{{resolve:ssm-secure:${props.pinParam}}}/{{resolve:ssm-secure:${props.longParam}}}`,
      },
    });
    (row.nestedStackResource as cdk.CfnResource).overrideLogicalId('Row');
    const out = new cdk.CfnOutput(this, 'Out', {
      value: (row.nestedStackResource as cdk.CfnResource).getAtt('Outputs.Piece').toString(),
      exportName: props.exportName,
    });
    out.overrideLogicalId('Out');
  }
}

export class Consumer7097Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { exportName: string; parameterName: string }) {
    super(scope, id, props);
    // Marker must not read the import: a property reading the masked export is refused. Only the
    // output reads it.
    const marker = new ssm.StringParameter(this, 'Marker', {
      parameterName: props.parameterName,
      stringValue: 'cdkd-7097-consumer',
    });
    (marker.node.defaultChild as ssm.CfnParameter).overrideLogicalId('Marker');
    const shown = new cdk.CfnOutput(this, 'Shown', {
      value: cdk.Fn.join('', ['pre-', cdk.Fn.importValue(props.exportName)]),
    });
    shown.overrideLogicalId('Shown');
  }
}
