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

const movedPrefix = (): string => `/cdkd-split-piece/${process.env.CDKD_TEST_SUFFIX ?? 'local'}/moved`;
const parameterIn = (
  stack: cdk.Stack,
  logicalId: string,
  props: Omit<ssm.CfnParameterProps, 'type'>
): ssm.CfnParameter => {
  const created = new ssm.CfnParameter(stack, logicalId, { type: 'String', ...props });
  created.overrideLogicalId(logicalId);
  return created;
};
const firstOf = (value: string): string => cdk.Fn.select(0, cdk.Fn.split('-', value));

/** Outputs what its parameters make of a secret that verify.sh rotates: a piece, and the whole. */
export class MovedSecretProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const secret = cdk.SecretValue.secretsManager(
      `cdkd-split-piece-moved-${process.env.CDKD_TEST_SUFFIX ?? 'local'}`
    ).unsafeUnwrap();
    // A new description sends each parameter again, with the version of the secret of that day.
    const description = process.env.CDKD_TEST_PRODUCER_TEXT ?? 'first';
    // The asterisks are the text itself, beside values that cdkd stores as the same asterisks.
    const sources = { Piece: firstOf(secret), Whole: secret, Note: '*** do not edit ***' };
    for (const [name, value] of Object.entries(sources)) {
      const source = parameterIn(this, name, {
        name: `${movedPrefix()}/${name.toLowerCase()}`,
        value,
        description,
      });
      new cdk.CfnOutput(this, `${name}Out`, { value: source.attrValue });
    }
  }
}

/** Reads those outputs. verify.sh never edits InPlace and Derived. */
export class MovedSecretConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { producer: string }) {
    super(scope, id, props);
    const read = (OutputName: string): string =>
      cdk.Token.asString({ 'Fn::GetStackOutput': { StackName: props.producer, OutputName } });
    parameterIn(this, 'InPlace', { name: `${movedPrefix()}/in-place`, value: read('PieceOut') });
    parameterIn(this, 'Derived', {
      name: `${movedPrefix()}/derived`,
      value: firstOf(read('WholeOut')),
    });
    parameterIn(this, 'NoteReader', {
      name: `${movedPrefix()}/note-reader`,
      value: read('NoteOut'),
    });
    // The name is create-only.
    if (process.env.CDKD_TEST_NAMED !== 'false') {
      parameterIn(this, 'CreateOnly', {
        name: cdk.Fn.join('', [`${movedPrefix()}/by-`, read('PieceOut')]),
        value: 'named',
      });
    }
  }
}
