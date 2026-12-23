import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * Removals on the Cloud Control route that ended in another state than CloudFormation leaves
 * (go-to-k/cdkd#8876). The document and the stream have SDK providers, so verify.sh recreates
 * them through Cloud Control and pins them there.
 *
 * covers: AWS::SSM::Document
 * covers: AWS::Kinesis::Stream
 * covers: AWS::GlobalAccelerator::CrossAccountAttachment
 *
 * RES_PHASE: 1 creates them. 2 removes the document's VersionName beside a tag change. 3 changes
 * its content. 4 removes the on-demand stream's StreamModeDetails alone. 5 also declares ShardCount.
 * The attachment drops a tag in 2, changes its name and tags in 3, and has no Tags from 4 on.
 * RES_REFUSED_TAG=1 changes its name beside tags AWS refuses.
 */
export class CcRemovalEndStatesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.RES_PHASE ?? '1');

    new cdk.CfnResource(this, 'Doc', {
      type: 'AWS::SSM::Document',
      properties: {
        DocumentType: 'Command',
        // Only a YAML document gets a new version from Cloud Control for the removal alone.
        DocumentFormat: 'YAML',
        UpdateMethod: 'NewVersion',
        VersionName: phase === 1 ? 'first' : undefined,
        Content: {
          schemaVersion: '2.2',
          description: phase < 3 ? 'one' : 'two',
          mainSteps: [
            { action: 'aws:runShellScript', name: 's', inputs: { runCommand: ['echo hi'] } },
          ],
        },
        Tags: [{ Key: 'phase', Value: phase === 1 ? 'a' : 'b' }],
      },
    });

    new cdk.CfnResource(this, 'Stream', {
      type: 'AWS::Kinesis::Stream',
      properties: {
        StreamModeDetails: phase < 4 ? { StreamMode: 'ON_DEMAND' } : undefined,
        ShardCount: phase === 5 ? 4 : undefined,
      },
    });

    const tags = [
      [{ Key: 'a', Value: '1' }, { Key: 'gone', Value: 'x' }],
      [{ Key: 'a', Value: '1' }],
      [{ Key: 'a', Value: '2' }, { Key: 'new', Value: '1' }],
    ][phase - 1];
    // Global Accelerator refuses this value, after Cloud Control has changed the name.
    const refused = process.env.RES_REFUSED_TAG === '1';
    if (refused) tags?.push({ Key: 'owner', Value: 'mine' }, { Key: 'long', Value: 'x'.repeat(300) });
    new cdk.CfnResource(this, 'Attachment', {
      type: 'AWS::GlobalAccelerator::CrossAccountAttachment',
      properties: { Name: `cdkd-cc-removal-${refused ? 'refused' : phase < 3 ? 'one' : 'two'}`, Tags: tags },
    });
  }
}
