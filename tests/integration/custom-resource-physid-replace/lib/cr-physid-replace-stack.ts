import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cr from 'aws-cdk-lib/custom-resources';

/**
 * covers: AWS::CloudFormation::CustomResource
 * covers: AWS::Lambda::Function
 * covers: AWS::SSM::Parameter
 */
export class CrPhysidReplaceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const root = `/cdkd-integ/${this.stackName}`;
    const onEvent = new lambda.Function(this, 'OnEvent', {
      functionName: `${this.stackName}-on-event`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { ROOT: root },
      code: lambda.Code.fromInline(`
const {
  SSMClient, PutParameterCommand, DeleteParameterCommand, GetParameterCommand,
} = require('@aws-sdk/client-ssm');
const ssm = new SSMClient({});
exports.handler = async (event) => {
  const name = event.ResourceProperties.Name;
  const present = async (key) => {
    try {
      await ssm.send(new GetParameterCommand({ Name: process.env.ROOT + '/' + key }));
      return true;
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
      return false;
    }
  };
  if (event.ResourceProperties.Role === 'pause') {
    // Created after Late, so the rollback's CREATE steps take Late first.
    if (event.RequestType === 'Create') await new Promise((resolve) => setTimeout(resolve, 8000));
    if (event.RequestType === 'Delete' && (await present('slow-pause'))) {
      await ssm.send(new PutParameterCommand({
        Name: process.env.ROOT + '/pausing', Value: 'yes', Type: 'String', Overwrite: true,
      }));
      // Held until the script, having sent the interrupt, writes release-pause.
      for (let waited = 0; waited < 25000 && !(await present('release-pause')); waited += 1000) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    return { PhysicalResourceId: 'pause' };
  }
  if (event.ResourceProperties.Role === 'minted') {
    // Every Create and Update makes a new object and answers its generated id.
    if (event.RequestType === 'Delete') {
      try {
        await ssm.send(new DeleteParameterCommand({
          Name: process.env.ROOT + '/minted/' + event.PhysicalResourceId,
        }));
      } catch (err) {
        if (err.name !== 'ParameterNotFound') throw err;
      }
      return { PhysicalResourceId: event.PhysicalResourceId };
    }
    const id = 'minted-' + Math.random().toString(36).slice(2, 10);
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/minted/' + id, Value: 'empty', Type: 'String',
    }));
    return { PhysicalResourceId: id };
  }
  if (event.ResourceProperties.Role === 'tail') return { PhysicalResourceId: 'tail' };
  if (event.ResourceProperties.Role === 'holder') {
    // Its id moves with Name; its Delete fails while block-holder-delete is set.
    const id = event.RequestType === 'Delete' ? event.PhysicalResourceId : event.ResourceProperties.Name;
    if (event.RequestType === 'Delete') {
      if (await present('block-holder-delete')) throw new Error('cdkd-integ deliberate Holder delete failure');
      try {
        await ssm.send(new DeleteParameterCommand({ Name: process.env.ROOT + '/holder/' + id }));
      } catch (err) {
        if (err.name !== 'ParameterNotFound') throw err;
      }
      await ssm.send(new PutParameterCommand({
        Name: process.env.ROOT + '/deleted/' + id, Value: id, Type: 'String', Overwrite: true,
      }));
      return { PhysicalResourceId: id };
    }
    if (event.RequestType === 'Update' && (await present('slow-keeper'))) {
      await ssm.send(new PutParameterCommand({
        Name: process.env.ROOT + '/pausing-keeper', Value: 'yes', Type: 'String', Overwrite: true,
      }));
      // Held until the script, having sent the interrupt, writes release-keeper.
      for (let waited = 0; waited < 25000 && !(await present('release-keeper')); waited += 1000) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/holder/' + id, Value: event.ResourceProperties.Target,
      Type: 'String', Overwrite: true,
    }));
    return { PhysicalResourceId: id };
  }
  if (event.ResourceProperties.Role === 'reader') {
    const slot = event.ResourceProperties.Slot || 'reader';
    const at = process.env.ROOT + '/' + slot;
    if (event.RequestType === 'Delete') {
      try {
        await ssm.send(new DeleteParameterCommand({ Name: at }));
      } catch (err) {
        if (err.name !== 'ParameterNotFound') throw err;
      }
      return { PhysicalResourceId: slot };
    }
    if (event.RequestType === 'Update' && (await present('block-reader'))) {
      throw new Error('cdkd-integ deliberate Reader update failure');
    }
    await ssm.send(new PutParameterCommand({
      Name: at, Value: event.ResourceProperties.Target, Type: 'String', Overwrite: true,
    }));
    // The update reaches AWS, then fails: the journal keeps it as an attempt AWS may hold.
    if (event.RequestType === 'Update' && (await present('fail-reader-after'))) {
      throw new Error('cdkd-integ deliberate Reader failure after its write');
    }
    return { PhysicalResourceId: slot };
  }
  if (event.ResourceProperties.Role === 'gate') {
    if (event.RequestType !== 'Delete' && event.ResourceProperties.Fail === 'yes') {
      throw new Error('cdkd-integ deliberate Gate failure');
    }
    return { PhysicalResourceId: 'gate' };
  }
  if (event.RequestType === 'Delete') {
    const id = event.PhysicalResourceId;
    try {
      await ssm.send(new DeleteParameterCommand({ Name: process.env.ROOT + '/res/' + id }));
    } catch (err) {
      if (err.name !== 'ParameterNotFound') throw err;
    }
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/deleted/' + id, Value: name, Type: 'String', Overwrite: true,
    }));
    return { PhysicalResourceId: id };
  }
  // A Create refuses a name it already holds (Overwrite: false).
  await ssm.send(new PutParameterCommand({
    Name: process.env.ROOT + '/res/' + name, Value: name, Type: 'String',
    Overwrite: event.RequestType === 'Update',
  }));
  if (event.RequestType === 'Update') {
    await ssm.send(new PutParameterCommand({
      Name: process.env.ROOT + '/updated/' + name, Value: event.PhysicalResourceId,
      Type: 'String', Overwrite: true,
    }));
  }
  return { PhysicalResourceId: name, Data: { Name: name } };
};
`),
    });
    onEvent.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:DeleteParameter', 'ssm:GetParameter'],
        resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${root}/*`],
      })
    );

    const provider = new cr.Provider(this, 'Provider', { onEventHandler: onEvent });
    const mode = process.env.CDKD_TEST_UPDATE;
    const versions: Record<string, number> = {
      true: 2,
      fail: 3,
      rollback: 4,
      orphan: 5,
      'failed-reader': 6,
      'attempt-created': 2,
      'interrupt-old': 7,
      'interrupt-new': 7,
      'holder-base': 2,
      'holder-move': 9,
      'leftover-base': 2,
      'leftover-leaf': 2,
      'leftover-keeper': 2,
      'reuse-away': 8,
      'reuse-back': 2,
    };
    const version = versions[mode ?? ''] ?? 1;
    const gateFails = [
      'fail',
      'rollback',
      'orphan',
      'interrupt-old',
      'interrupt-new',
      'holder-move',
      'leftover-leaf',
      'leftover-keeper',
      'reuse-away',
      'reuse-back',
    ].includes(mode ?? '');
    const res = new cdk.CustomResource(this, 'Res', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidReplace',
      properties: { Name: `${this.stackName}-name-${version}` },
    });
    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidGate',
      properties: {
        Role: 'gate',
        Fail: gateFails ? 'yes' : 'no',
        // A second failing deploy must change Gate again to fail it again.
        ...(mode === 'interrupt-new' && { Round: '2' }),
        ...(mode === 'leftover-keeper' && { Round: '3' }),
        ...(mode === 'reuse-back' && { Round: '4' }),
      },
    });
    // Created by the deploy whose failed Reader update names it: the rollback must not delete it
    // while that update stays unreverted.
    const attempt =
      mode === 'attempt-created'
        ? new ssm.CfnParameter(this, 'AttemptTarget', {
            name: `${root}/attempt-target`,
            type: 'String',
            value: 'attempt',
          })
        : undefined;
    // Reads Res's physical id, so a rollback that moves Res off an id must ask whether it is read.
    const reader = new cdk.CustomResource(this, 'Reader', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidReader',
      properties: { Role: 'reader', Target: attempt?.ref ?? res.ref },
    });
    // Its handler answers a new id on every Update, so a rollback that sends one loses the original.
    const minted = new cdk.CustomResource(this, 'Minted', {
      serviceToken: provider.serviceToken,
      resourceType: 'Custom::CdkdPhysidMinted',
      properties: { Role: 'minted', Plan: mode === 'rollback' ? 'b' : 'a' },
    });
    gate.node.addDependency(minted);
    gate.node.addDependency(res);
    gate.node.addDependency(reader);
    if (mode === 'holder-base' || mode === 'holder-move') {
      // NoEcho on the moved-to copy only keeps the id the revert moves off unlisted (no entry can
      // carry the value its Delete needs); the reverted baseline holds no mask, so it is sent.
      const secret =
        mode === 'holder-move'
          ? new cdk.CfnParameter(this, 'HolderSecret', {
              type: 'String',
              noEcho: true,
              default: 'cdkd-integ-holder-secret',
            }).valueAsString
          : 'cdkd-integ-holder-plain';
      const holder = new cdk.CustomResource(this, 'Holder', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidHolder',
        properties: {
          Role: 'holder',
          Name: `${this.stackName}-holder-${version}`,
          Target: res.ref,
          Secret: secret,
        },
      });
      gate.node.addDependency(holder);
    }
    if (mode === 'leftover-base' || mode === 'leftover-leaf' || mode === 'leftover-keeper') {
      // Leaf, an SSM parameter (no custom resource), is replaced by the older failed deploy; Keeper
      // reads it and moves its id in the newer one, with a NoEcho value so that id is never listed.
      const leaf = new ssm.CfnParameter(this, 'Leaf', {
        name: `${root}/leaf-${mode === 'leftover-base' ? 'a' : 'b'}`,
        type: 'String',
        value: 'leaf',
      });
      const keeper = new cdk.CustomResource(this, 'Keeper', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidHolder',
        properties: {
          Role: 'holder',
          Name: `${this.stackName}-keeper-${mode === 'leftover-keeper' ? 'b' : 'a'}`,
          Target: leaf.ref,
          Secret:
            mode === 'leftover-keeper'
              ? new cdk.CfnParameter(this, 'KeeperSecret', {
                  type: 'String',
                  noEcho: true,
                  default: 'cdkd-integ-keeper-secret',
                }).valueAsString
              : 'cdkd-integ-keeper-plain',
        },
      });
      // Depends on Keeper, so its revert follows Keeper's and holds the rollback for the interrupt.
      const anchor = new cdk.CustomResource(this, 'Anchor', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidHolder',
        properties: {
          Role: 'holder',
          Name: `${this.stackName}-anchor`,
          Target: mode === 'leftover-keeper' ? 'moved' : 'base',
        },
      });
      anchor.node.addDependency(keeper);
      gate.node.addDependency(leaf);
      gate.node.addDependency(keeper);
      gate.node.addDependency(anchor);
    }
    if (mode === 'interrupt-new') {
      // Created by the newer failed deploy: Late reads Res's id and is left by `--orphan`; Pause,
      // independent of it and created after it, holds the rollback in its gated Delete; Tail, which
      // Pause depends on, is deleted after Pause, so the interrupt lands inside this segment.
      const tail = new cdk.CustomResource(this, 'Tail', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidTail',
        properties: { Role: 'tail' },
      });
      const pause = new cdk.CustomResource(this, 'Pause', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidPause',
        properties: { Role: 'pause' },
      });
      const late = new cdk.CustomResource(this, 'Late', {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::CdkdPhysidReader',
        properties: { Role: 'reader', Slot: 'late', Target: res.ref },
      });
      pause.node.addDependency(tail);
      gate.node.addDependency(late);
      gate.node.addDependency(pause);
    }
  }
}
