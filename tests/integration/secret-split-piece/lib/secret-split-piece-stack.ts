import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** covers: AWS::SSM::Parameter */
export class SecretSplitPieceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // verify.sh creates both secrets under these names.
    const suffix = process.env.CDKD_TEST_SUFFIX ?? 'local';
    // A token, not the reference text: CDK splits a plain string at synth.
    const secret = (name: string): string =>
      cdk.SecretValue.secretsManager(`cdkd-split-piece-${name}-${suffix}`).unsafeUnwrap();
    const cut = secret('cut');
    const uncut = secret('uncut');
    const spell = (reference: string): string =>
      process.env.CDKD_TEST_UPDATE === 'true'
        ? cdk.Fn.select(0, cdk.Fn.split('-', reference))
        : reference;

    const parameter = (logicalId: string, name: string, value: string): ssm.CfnParameter => {
      const created = new ssm.CfnParameter(this, logicalId, { type: 'String', name, value });
      created.overrideLogicalId(logicalId);
      return created;
    };
    const prefix = `/cdkd-split-piece/${suffix}`;
    parameter('Plain', `${prefix}/plain`, spell(cut));
    const named = parameter('Named', spell(cut), 'named');
    parameter('Reader', `${prefix}/reader`, named.ref);
    // This secret holds no delimiter, so its first piece is the whole value AWS already has.
    parameter('SamePlain', `${prefix}/same-plain`, spell(uncut));
    parameter('SameNamed', spell(uncut), 'same');

    new cdk.CfnOutput(this, 'Piece', { value: spell(cut) });
  }
}
