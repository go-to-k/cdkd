import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Two SSM Command documents whose `content` changes (issue #6568).
 *
 * Every document goes through the SDK provider (go-to-k/cdkd#8052). Under the default `UpdateMethod: Replace` a `Content` change replaces the
 * document in CloudFormation; with `NewVersion` it adds a document version in
 * place. cdkd called every such change an in-place update, and the Cloud
 * Control handler refused the default one ("Create-Only Property cannot be
 * updated").
 *
 *  - `DocUnnamed`: no `name` and no `updateMethod` (the usual shape). The
 *    change must replace it create-first under a new generated name.
 *  - `DocNamed`: a fixed name and `updateMethod: 'NewVersion'`. The change
 *    must stay an in-place update that adds a version.
 *
 *  - `DocRequires` (go-to-k/cdkd#8052): an unnamed Command document that
 *    declares `Requires`, which AWS drops from a Command document. The
 *    verify moves it onto Cloud Control (`--recreate-via-cc-api`), whose
 *    every update of it failed (`#/Requires: expected minimum item count`);
 *    the update below changes only its tag, which must flip the record to
 *    the SDK provider under the same name and apply.
 *
 * `CDKD_TEST_UPDATE=true` changes the command the first two documents run
 * (v1 -> v2) and `DocRequires`' `cdkd-8052` tag (v1 -> v2). Every document
 * carries a stack tag, so the teardown finds a document a failed deploy
 * created before state recorded it.
 *
 * covers: AWS::SSM::Document
 */
export class SsmDocumentReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const marker = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';
    const content = (label: string) => ({
      schemaVersion: '2.2',
      description: `cdkd integ ${label} document`,
      mainSteps: [
        {
          action: 'aws:runShellScript',
          name: 'run',
          inputs: { runCommand: [`echo cdkd-${label}-${label === 'requires' ? 'v1' : marker}`] },
        },
      ],
    });
    const tags = [{ key: 'cdkd-integ', value: this.stackName }];

    // Deliberately no `name` and no `updateMethod`: the default Replace.
    const unnamed = new ssm.CfnDocument(this, 'DocUnnamed', {
      documentType: 'Command',
      content: content('unnamed'),
      tags,
    });

    const named = new ssm.CfnDocument(this, 'DocNamed', {
      documentType: 'Command',
      name: `${this.stackName}-named`,
      updateMethod: 'NewVersion',
      content: content('named'),
      tags,
    });

    const requiring = new ssm.CfnDocument(this, 'DocRequires', {
      documentType: 'Command',
      content: content('requires'),
      requires: [{ name: named.ref }],
      tags: [...tags, { key: 'cdkd-8052', value: marker }],
    });

    new cdk.CfnOutput(this, 'UnnamedDocumentName', { value: unnamed.ref });
    new cdk.CfnOutput(this, 'RequiresDocumentName', { value: requiring.ref });
    new cdk.CfnOutput(this, 'NamedDocumentName', { value: named.ref });
  }
}
