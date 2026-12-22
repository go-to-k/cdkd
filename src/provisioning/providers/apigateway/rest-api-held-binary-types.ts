import { GetRestApiCommand, type PatchOperation } from '@aws-sdk/client-api-gateway';
import type { ApiGatewayProvider } from '../apigateway-provider.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { KeepMode } from './removal-restore.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import { pasteableAwsCommand } from '../../replacement-protection-advice.js';

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((v) => typeof v === 'string' && !isRedactedRecordedValue(v))
  );
}

export function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function definitionBinaryMediaTypes(body: unknown): Set<string> {
  let definition: unknown = body;
  if (typeof body === 'string') {
    if (!isJsonText(body)) return new Set();
    definition = JSON.parse(body);
  }
  const types =
    definition !== null && typeof definition === 'object' && !Array.isArray(definition)
      ? (definition as Record<string, unknown>)['x-amazon-apigateway-binary-media-types']
      : undefined;
  return new Set(
    Array.isArray(types) ? types.filter((t): t is string => typeof t === 'string') : []
  );
}

function definitionUnreadable(properties: Readonly<Record<string, unknown>>): boolean {
  const body = properties['Body'];
  return properties['BodyS3Location'] != null || (typeof body === 'string' && !isJsonText(body));
}

export function restoredBinaryMediaTypes(
  properties: Readonly<Record<string, unknown>>,
  mode: KeepMode
): string[] | undefined {
  if (mode.kind !== 'replay' || definitionUnreadable(properties)) return undefined;
  const snapshot = mode.restoredObservedProperties;
  const observed = snapshot?.['BinaryMediaTypes'];
  return snapshot !== undefined && isStringList(observed) ? [...observed] : undefined;
}

/**
 * With `Mode` omitted, CloudFormation merges binary media types but cdkd's `overwrite` put clears
 * them, so the caller must add these back.
 */
export async function binaryMediaTypesHeldAcrossPut(
  this: ApiGatewayProvider,
  restApiId: string,
  properties: Readonly<Record<string, unknown>>,
  mode: KeepMode,
  label: string
): Promise<string[]> {
  if (mode.kind === 'readback') return [];
  const restored = restoredBinaryMediaTypes(properties, mode);
  if (restored !== undefined) return restored;
  const resp = await this.apiGatewayClient.send(new GetRestApiCommand({ restApiId }));
  const live = resp.binaryMediaTypes ?? [];
  if (mode.kind === 'replay' && live.length > 0) {
    mode.warn(
      `${label}: cdkd recorded no usable pre-deploy reading of the binary media types (or the ` +
        `restored definition is one it cannot read), so the ` +
        `live ones (which the failed deploy may have added) stay after the restored definition ` +
        `is put. Declare BinaryMediaTypes, or a Mode, to set them.`
    );
  }
  return [...live];
}

/**
 * The previous record's list is not what AWS holds; read live, and let a failed read throw before
 * any write.
 */
export async function liveBinaryMediaTypesWithoutPut(
  this: ApiGatewayProvider,
  restApiId: string,
  properties: Readonly<Record<string, unknown>>,
  previousProperties: Readonly<Record<string, unknown>>,
  restored: readonly string[]
): Promise<string[] | undefined> {
  const declared = (bag: Readonly<Record<string, unknown>>): Set<string> =>
    new Set(
      Array.isArray(bag['BinaryMediaTypes'])
        ? bag['BinaryMediaTypes'].filter((t): t is string => typeof t === 'string')
        : []
    );
  const next = declared(properties);
  const prev = declared(previousProperties);
  const same = next.size === prev.size && [...next].every((t) => prev.has(t));
  if (same && restored.length === 0) return undefined;
  const resp = await this.apiGatewayClient.send(new GetRestApiCommand({ restApiId }));
  return [...(resp.binaryMediaTypes ?? [])];
}

export function warnLostHeldTypes(
  log: Pick<MaskedLogSinks, 'warn' | 'mask'>,
  label: string,
  restApiId: string,
  held: readonly string[],
  patchOperations: readonly PatchOperation[]
): void {
  const lost = held.filter((t) =>
    patchOperations.some((op) => op.op === 'add' && op.path === `/binaryMediaTypes/${segment(t)}`)
  );
  if (lost.length === 0) return;
  const aws = pasteableAwsCommand(log.mask);
  const ops = lost.map((t) => `op=add,path=/binaryMediaTypes/${segment(t)}`).join(' ');
  log.warn(
    `${label}: the OpenAPI put cleared the binary media types ${lost.join(', ')} and putting ` +
      `them back failed. A rollback restores them only from a recorded pre-deploy reading; ` +
      `otherwise add them back with: ` +
      aws`aws apigateway update-rest-api --rest-api-id ${restApiId} --patch-operations ${ops}`.render()
  );
}

function segment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}
