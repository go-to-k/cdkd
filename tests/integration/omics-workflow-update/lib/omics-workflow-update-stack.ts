import * as cdk from 'aws-cdk-lib';
import { CfnWorkflow, CfnWorkflowVersion } from 'aws-cdk-lib/aws-omics';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8798: the WDL input has no description, so Cloud Control's read
 * model holds `ParameterTemplate.s.Description: ""`, which its own schema
 * refuses: no Cloud Control patch can update these resources, and the member
 * sits under the create-only ParameterTemplate, so cdkd must not re-send without
 * it. Phases (CDKD_TEST_PHASE): 1 creates; 2 changes Description and Tags (one
 * key changed, one removed), refused once with the cause; 3 removes Description.
 * covers: AWS::Omics::Workflow
 * covers: AWS::Omics::WorkflowVersion
 */
export class OmicsWorkflowUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? '1';
    const definition = new Asset(this, 'Definition', {
      path: join(dirname(fileURLToPath(import.meta.url)), '..', 'workflow'),
    });
    const description = phase === '1' ? 'd1' : phase === '2' ? 'd2' : undefined;
    const tags: Record<string, string> = phase === '1' ? { k: 'v', gone: 'x' } : { k: 'v2' };
    const common = {
      definitionUri: definition.s3ObjectUrl,
      engine: 'WDL',
      main: 'main.wdl',
      storageType: 'STATIC',
      storageCapacity: 1200,
      tags,
      ...(description === undefined ? {} : { description }),
    };
    const workflow = new CfnWorkflow(this, 'Wf', {
      // verify.sh's teardown sweep deletes only this run's name (CDKD_RUN_TOKEN).
      name: `${this.stackName}-wf-${process.env['CDKD_RUN_TOKEN'] ?? 'local'}`,
      ...common,
    });
    const version = new CfnWorkflowVersion(this, 'WfV', {
      workflowId: workflow.ref,
      versionName: 'v1',
      ...common,
    });
    new cdk.CfnOutput(this, 'WorkflowId', { value: workflow.ref });
    new cdk.CfnOutput(this, 'VersionArn', { value: version.attrArn });
  }
}
