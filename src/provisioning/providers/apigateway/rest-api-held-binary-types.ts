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

/**
 * The `x-amazon-apigateway-binary-media-types` an inline `Body` (an object or
 * JSON text) declares; empty for YAML, an S3 definition, or none.
 */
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

/** A definition whose binary media types cdkd cannot read (the drift reader's rule). */
function definitionUnreadable(properties: Readonly<Record<string, unknown>>): boolean {
  const body = properties['Body'];
  return properties['BodyS3Location'] != null || (typeof body === 'string' && !isJsonText(body));
}

/**
 * go-to-k/cdkd#7869 (the #7507 rule): on a rollback revert, the binary media
 * types the restored record OBSERVED, which the revert must leave live
 * whatever the failed deploy declared; `undefined` when there is no such
 * reading, or it is unusable, or the restored definition is one the reader
 * cannot see into (it then keeps only the declared types).
 */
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
 * go-to-k/cdkd#7869: the binary media types a body put with `Mode` omitted
 * must leave live. CloudFormation replaces the definition but merges the
 * binary media types with the API's (real CloudFormation A/B, us-west-2: a
 * type the new definition drops stays), while the `overwrite` put cdkd sends
 * clears them, so the caller adds these back after the put.
 *
 * - a template update: what AWS holds right before the put (one
 *   `GetRestApi`, only on a body put with `Mode` omitted);
 * - a rollback revert: what the restored record OBSERVED (`BinaryMediaTypes`),
 *   so a type the failed deploy added goes. The reader leaves the restored
 *   definition's own types out of that reading (the put sets them again), but
 *   for a definition it cannot read (`BodyS3Location`, YAML text) it keeps only
 *   the declared ones, which would drop a type an earlier deploy kept: that,
 *   or no usable snapshot, takes what AWS holds, said aloud;
 * - a `cdkd drift --revert` readback: none (its desired side declares no body).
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
 * go-to-k/cdkd#7869: the binary media types AWS holds, for an update that puts
 * no body (a put answers the live list itself). The previous record's list is
 * not that: it lacks the definition's own types, a type an earlier body put
 * kept, and anything a forward put the record cannot see cleared (a
 * re-pointed `{{resolve:}}` reference). Read only when the patch may touch the
 * list — the declared lists differ, or a rollback revert restores observed
 * types — so an ordinary update makes no extra call; a failed read throws
 * before any write.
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

/**
 * go-to-k/cdkd#7869: the update's patch failed after the `overwrite` put
 * cleared the binary media types it was putting back (`held`). A rollback
 * reverts them only from a usable snapshot; a `--no-rollback` deploy leaves them gone,
 * so name each one and the command that adds it back.
 */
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

/** RFC 6901 escape for one JSON Pointer segment (`image/png` -> `image~1png`). */
function segment(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1');
}
