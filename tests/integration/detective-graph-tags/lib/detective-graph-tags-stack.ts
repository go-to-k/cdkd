import * as cdk from 'aws-cdk-lib';
import * as detective from 'aws-cdk-lib/aws-detective';
import type { Construct } from 'constructs';

/**
 * Outside an AWS Organization, Cloud Control cannot read a Detective graph and refuses every update.
 *
 * covers: AWS::Detective::Graph
 */
export class DetectiveGraphTagsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = Number(process.env.CDKD_TEST_PHASE ?? '1');
    const graph = new detective.CfnGraph(this, 'Graph', {
      tags: phase === 3 ? undefined : [{ key: 'cdkd-integ', value: `phase-${phase}` }],
    });
    new cdk.CfnOutput(this, 'GraphArn', { value: graph.attrArn });
  }
}
