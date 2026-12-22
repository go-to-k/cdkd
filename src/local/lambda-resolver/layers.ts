import type { StackInfo } from '../../synthesis/assembly-reader.js';
import { stringifyValue } from '../../utils/stringify.js';
import { derivePartitionAndUrlSuffix } from '../../utils/aws-partition.js';
import { LocalInvokeResolutionError, type ResolvedLambdaLayer } from './types.js';
import { resolveAssetCodePath } from './asset-code.js';

export function resolveLambdaLayers(
  stack: StackInfo,
  logicalId: string,
  props: Record<string, unknown>
): ResolvedLambdaLayer[] {
  const layers = props['Layers'];
  if (layers === undefined) return [];
  if (!Array.isArray(layers)) {
    throw new LocalInvokeResolutionError(
      `Lambda '${logicalId}' has a non-array Layers property. Expected an array of LayerVersion references.`
    );
  }
  if (layers.length === 0) return [];

  const resources = stack.template.Resources ?? {};
  const out: ResolvedLambdaLayer[] = [];
  for (let i = 0; i < layers.length; i++) {
    const entry: unknown = layers[i];

    if (typeof entry === 'string') {
      const parsed = classifyLayerVersionArn(entry);
      if (!parsed.ok) {
        throw new LocalInvokeResolutionError(
          `Lambda '${logicalId}' has a Layers entry [${i}] cdkd cannot resolve locally: literal string '${entry}'. ` +
            'Expected a same-stack Ref / Fn::GetAtt to an AWS::Lambda::LayerVersion ' +
            'OR a literal layer-version ARN of the form ' +
            'arn:aws:lambda:<region>:<account>:layer:<name>:<version>.' +
            describeLayerArnRejection(parsed.rejection)
        );
      }
      out.push({ kind: 'arn', logicalId: parsed.value.arn, ...parsed.value });
      continue;
    }

    const layerLogicalId = pickLayerLogicalId(entry);
    if (!layerLogicalId) {
      throw new LocalInvokeResolutionError(
        `Lambda '${logicalId}' has a Layers entry [${i}] cdkd cannot resolve locally: ${describeLayerEntry(entry)}. ` +
          'Expected a same-stack Ref / Fn::GetAtt to an AWS::Lambda::LayerVersion ' +
          'OR a literal layer-version ARN of the form ' +
          'arn:aws:lambda:<region>:<account>:layer:<name>:<version>.'
      );
    }

    const layerResource = resources[layerLogicalId];
    if (!layerResource) {
      throw new LocalInvokeResolutionError(
        `Lambda '${logicalId}' Layers entry [${i}] references '${layerLogicalId}', ` +
          `but no resource with that logical ID exists in stack '${stack.stackName}'.`
      );
    }
    if (layerResource.Type !== 'AWS::Lambda::LayerVersion') {
      throw new LocalInvokeResolutionError(
        `Lambda '${logicalId}' Layers entry [${i}] references '${layerLogicalId}' (${layerResource.Type}), ` +
          'which is not an AWS::Lambda::LayerVersion.'
      );
    }

    const assetPath = resolveAssetCodePath(stack, layerLogicalId, layerResource, {
      acceptZipFile: true,
    });
    out.push({ kind: 'asset', logicalId: layerLogicalId, assetPath });
  }
  return out;
}

/**
 * Loose on purpose (regions like eusc-de-east-1), but keeps a region shape: unrecognised junk
 * would derive partition `aws` and pass.
 */
const LAYER_ARN_REGION = '[a-z]{2,}(?:-[a-z]+)+-\\d+';

const LAYER_ARN_PATTERN = new RegExp(
  `^arn:([a-z][a-z0-9-]*):lambda:(${LAYER_ARN_REGION}):(\\d{12}):layer:([A-Za-z0-9_-]+):(\\d+)$`
);

export interface ParsedLayerVersionArn {
  arn: string;
  region: string;
  accountId: string;
  name: string;
  version: string;
}

/**
 * derivedFromTable separates a known partition from the `aws` fallback for a region no table rule
 * matches; messages must not state the fallback as fact.
 */
export type LayerArnRejection =
  | { kind: 'shape' }
  | {
      kind: 'partition';
      partition: string;
      region: string;
      derived: string;
      derivedFromTable: boolean;
    };

export type LayerArnClassification =
  | { ok: true; value: ParsedLayerVersionArn }
  | { ok: false; rejection: LayerArnRejection };

export function classifyLayerVersionArn(input: string): LayerArnClassification {
  const m = LAYER_ARN_PATTERN.exec(input);
  if (!m) return { ok: false, rejection: { kind: 'shape' } };
  const partition = m[1]!;
  const region = m[2]!;
  const derived = derivePartitionAndUrlSuffix(region).partition;
  if (derived !== partition) {
    return {
      ok: false,
      rejection: {
        kind: 'partition',
        partition,
        region,
        derived,
        derivedFromTable: derived !== 'aws',
      },
    };
  }
  return {
    ok: true,
    value: { arn: input, region, accountId: m[3]!, name: m[4]!, version: m[5]! },
  };
}

function describeLayerArnRejection(rejection: LayerArnRejection): string {
  if (rejection.kind === 'shape') return '';
  const { partition, region, derived, derivedFromTable } = rejection;
  const head = ` The partition '${partition}' does not match region '${region}'`;
  return derivedFromTable
    ? `${head}, which is in partition '${derived}'.`
    : `${head}: no partition prefix matches that region, so cdkd resolves it to the commercial partition '${derived}'.`;
}

function pickLayerLogicalId(entry: unknown): string | undefined {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
  const obj = entry as Record<string, unknown>;
  if (typeof obj['Ref'] === 'string') return obj['Ref'];
  if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string') return arg[0];
    // The string form of Fn::GetAtt is YAML-only and never emitted by cdk synth, so it is rejected
    // on purpose.
  }
  return undefined;
}

function describeLayerEntry(entry: unknown): string {
  if (typeof entry === 'string') return `literal ARN '${entry}'`;
  if (entry === null) return 'null';
  if (typeof entry !== 'object') return stringifyValue(entry);
  try {
    const json = JSON.stringify(entry);
    return json.length > 120 ? json.substring(0, 117) + '...' : json;
  } catch {
    return Object.prototype.toString.call(entry);
  }
}
