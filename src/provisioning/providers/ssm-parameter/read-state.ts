import {
  DescribeParametersCommand,
  GetParameterCommand,
  ListTagsForResourceCommand,
  ParameterNotFound,
} from '@aws-sdk/client-ssm';
import { normalizeAwsTagsToCfn } from '../../import-helpers.js';
import type { ResourceNotFound } from '../../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../../types/resource.js';
import type { SSMParameterProvider } from '../ssm-parameter-provider.js';

/**
 * SecureString is deliberately not decrypted (WithDecryption: false), so the plaintext never
 * crosses the wire.
 */
export async function readCurrentState(
  this: SSMParameterProvider,
  physicalId: string,
  _logicalId: string,
  _resourceType: string
): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
  let getResp: {
    Parameter?: { Type?: string; Value?: string; DataType?: string };
  };
  try {
    getResp = (await this.ssmClient.send(
      new GetParameterCommand({ Name: physicalId, WithDecryption: false })
    )) as unknown as typeof getResp;
  } catch (err) {
    if (err instanceof ParameterNotFound) return RESOURCE_NOT_FOUND;
    throw err;
  }
  const param = getResp.Parameter;
  if (!param) return undefined;

  const result: Record<string, unknown> = { Name: physicalId };
  if (param.Type !== undefined) result['Type'] = param.Type;
  if (param.Value !== undefined) result['Value'] = param.Value;
  if (param.DataType !== undefined) result['DataType'] = param.DataType;

  // DescribeParameters returns an empty list for a gone parameter, so any failure must throw, or
  // metadata is never compared.
  const desc = await this.ssmClient.send(
    new DescribeParametersCommand({
      ParameterFilters: [{ Key: 'Name', Values: [physicalId] }],
    })
  );
  const meta = desc.Parameters?.[0];
  result['Description'] = meta?.Description ?? '';
  result['AllowedPattern'] = meta?.AllowedPattern ?? '';
  if (meta?.Tier !== undefined) {
    result['Tier'] = meta.Tier;
  }

  const parsedPolicies: unknown[] = [];
  for (const p of meta?.Policies ?? []) {
    if (!p.PolicyText) continue;
    try {
      parsedPolicies.push(JSON.parse(p.PolicyText));
    } catch {
      parsedPolicies.push(p.PolicyText);
    }
  }
  // Always emit `[]` for no policies so a console-side add shows as drift.
  result['Policies'] = parsedPolicies;

  try {
    const tagsResp = await this.ssmClient.send(
      new ListTagsForResourceCommand({
        ResourceType: 'Parameter',
        ResourceId: physicalId,
      })
    );
    // CFn SSM Parameter Tags is a key->value map, not a list; a list shape always reads as drift.
    const tagArr = normalizeAwsTagsToCfn(tagsResp.TagList);
    result['Tags'] = Object.fromEntries(tagArr.map((t) => [t.Key, t.Value]));
  } catch (err) {
    if ((err as { name?: string }).name !== 'InvalidResourceId') throw err;
  }

  return result;
}
