import { GetRestApiCommand } from '@aws-sdk/client-api-gateway';
import type { ApiGatewayProvider } from '../apigateway-provider.js';
import { isRedactedRecordedValue } from '../../redacted-delete-address.js';
import type { KeepMode } from './removal-restore.js';

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((v) => typeof v === 'string' && !isRedactedRecordedValue(v))
  );
}

/** A definition whose binary media types cdkd cannot read (the drift reader's rule). */
function definitionUnreadable(properties: Readonly<Record<string, unknown>>): boolean {
  const body = properties['Body'];
  if (properties['BodyS3Location'] != null) return true;
  if (typeof body !== 'string') return false;
  try {
    JSON.parse(body);
    return false;
  } catch {
    return true;
  }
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
  if (mode.kind === 'replay' && !definitionUnreadable(properties)) {
    const snapshot = mode.restoredObservedProperties;
    const observed = snapshot?.['BinaryMediaTypes'];
    if (snapshot !== undefined && isStringList(observed)) return [...observed];
  }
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
