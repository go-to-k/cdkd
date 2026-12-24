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
    const firstPiece = (reference: string): string =>
      cdk.Fn.select(0, cdk.Fn.split('-', reference));
    const updated = process.env.CDKD_TEST_UPDATE === 'true';
    const failing = process.env.CDKD_TEST_FAIL === 'true';
    const spell = (reference: string): string => (updated ? firstPiece(reference) : reference);
    const spellPlain = (reference: string): string =>
      updated || failing ? firstPiece(reference) : reference;

    const parameter = (logicalId: string, name: string, value: string): ssm.CfnParameter => {
      const created = new ssm.CfnParameter(this, logicalId, { type: 'String', name, value });
      created.overrideLogicalId(logicalId);
      return created;
    };
    const prefix = `/cdkd-split-piece/${suffix}`;
    const plain = parameter('Plain', `${prefix}/plain`, spellPlain(cut));
    const named = parameter('Named', spell(cut), 'named');
    parameter('Reader', `${prefix}/reader`, named.ref);
    // This secret holds no delimiter, so its first piece is the whole value AWS already has.
    const samePlain = parameter('SamePlain', `${prefix}/same-plain`, spellPlain(uncut));
    parameter('SameNamed', spell(uncut), 'same');

    // A new description sends SamePlain, whose value does not move.
    for (const sent of [plain, samePlain]) sent.description = failing ? 'second' : 'first';
    if (failing) {
      // AWS refuses this one, so the deploy rolls the other two back.
      const refused = parameter('Refused', `${prefix}/refused`, 'does-not-match');
      refused.allowedPattern = '^never$';
      refused.addResourceDependency(plain);
      refused.addResourceDependency(samePlain);
    }

    new cdk.CfnOutput(this, 'Piece', { value: spell(cut) });
  }
}
