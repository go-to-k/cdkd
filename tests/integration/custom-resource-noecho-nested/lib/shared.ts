import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Construct } from 'constructs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The handler must assemble the value: a NoEcho value equal to one of the resource's own whole
 * string leaves is not masked and persists in the clear.
 */
export function crHandler(scope: Construct, id: string, functionName: string): lambda.Function {
  return new lambda.Function(scope, id, {
    functionName,
    runtime: lambda.Runtime.NODEJS_20_X,
    handler: 'index.handler',
    timeout: cdk.Duration.seconds(30),
    code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  const props = event.ResourceProperties || {};
  console.log('CR request:', event.RequestType, event.LogicalResourceId);
  if (event.RequestType === 'Delete') {
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'cr-noecho-nested' };
  }
  const seed = props.Seed || 'noseed';
  // The physical id must NOT embed the value: a mask-only needle takes a leaf
  // only WHOLE, so a physical id containing the token would persist it, and
  // it stays stable across the phase-2 Seed change so that is an in-place
  // UPDATE rather than a replacement.
  // IdFromSeed (go-to-k/cdkd#3722): a resource whose physical id DOES move
  // with its Seed, so an Update answers with a new PhysicalResourceId and a
  // Ref reader has to follow it. Never set on a NoEcho resource.
  const response = {
    PhysicalResourceId:
      props.IdFromSeed === 'true'
        ? 'cr-noecho-nested-id-' + seed
        : 'cr-noecho-nested-' + event.LogicalResourceId,
    Data: { Value: props.Prefix + '-' + seed },
  };
  // Assembled, so that no template or state text spells it. Must match SHORT_TOKEN in verify.sh.
  if (props.ShortCode === 'true') response.Data.Code = ['q7', 'z'].join('');
  if (props.Sensitive === 'true') response.NoEcho = true;
  return response;
};
`),
  });
}

export function valueResource(
  scope: Construct,
  id: string,
  handler: lambda.IFunction,
  props: { prefix: string; seed: string; noEcho: boolean; idFromSeed?: boolean; nonce?: string; shortCode?: boolean }
): cdk.CustomResource {
  return new cdk.CustomResource(scope, id, {
    serviceToken: handler.functionArn,
    properties: {
      Prefix: props.prefix,
      Seed: props.seed,
      Sensitive: props.noEcho ? 'true' : 'false',
      ...(props.idFromSeed === true && { IdFromSeed: 'true' }),
      ...(props.shortCode === true && { ShortCode: 'true' }),
      ...(props.nonce !== undefined && { Nonce: props.nonce }),
    },
  });
}

export function noEchoNonce(): string {
  const modes = (process.env['CDKD_TEST_UPDATE'] ?? '').split(',');
  return modes.includes('nonce') ? 'n1' : 'n0';
}

/**
 * Not a name property: a NoEcho name becomes the physical id, which is never masked and would fail
 * the whole-blob greps.
 */
export function noEchoLayer(
  scope: Construct,
  id: string,
  layerVersionName: string,
  description: string
): lambda.LayerVersion {
  const layer = new lambda.LayerVersion(scope, id, {
    layerVersionName,
    code: lambda.Code.fromAsset(path.join(__dirname, '..', 'layer')),
    description,
  });
  (layer.node.defaultChild as cdk.CfnResource).overrideLogicalId(id);
  return layer;
}
