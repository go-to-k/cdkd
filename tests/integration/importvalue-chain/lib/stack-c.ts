import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class StackC extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const importedDerived = cdk.Fn.importValue('ChainDerivedValue');

    new ssm.StringParameter(this, 'ImportedDerivedParam', {
      parameterName: '/cdkd-integ/importvalue-chain/c-imported-derived',
      stringValue: importedDerived,
      description:
        'Stores the derived value Stack C imported from Stack B via ' +
        'Fn::ImportValue. The resolved value proves the transitive ' +
        'A -> B -> C chain (B derived it from A; C imported it from B).',
    });
  }
}
