import { maskDeep, type MaskerFn } from '../../masked-retry-logger.js';

export interface CfnCustomResourceResponse {
  Status: 'SUCCESS' | 'FAILED';
  Reason?: string;
  PhysicalResourceId?: string;
  StackId?: string;
  RequestId?: string;
  LogicalResourceId?: string;
  NoEcho?: boolean;
  Data?: Record<string, unknown>;
}

export interface CustomResourceResponsePayload {
  PhysicalResourceId?: string;
  Data?: Record<string, unknown>;
  NoEcho?: boolean;
  [key: string]: unknown;
}

export interface CustomResourceProviderConfig {
  responseBucket?: string;
  responsePrefix?: string;
  asyncResponseTimeoutMs?: number;
}

export function isCustomResourceResponsePayload(
  value: unknown
): value is CustomResourceResponsePayload {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const payload = value as Record<string, unknown>;

  if ('PhysicalResourceId' in payload && typeof payload['PhysicalResourceId'] !== 'string') {
    return false;
  }

  if ('Data' in payload) {
    if (typeof payload['Data'] !== 'object' || payload['Data'] === null) {
      return false;
    }
  }

  return true;
}

export function parseLambdaPayload(
  payloadBytes: Uint8Array | undefined,
  mask: MaskerFn | undefined
): CustomResourceResponsePayload {
  if (!payloadBytes) {
    return {};
  }

  const payloadString = Buffer.from(payloadBytes).toString();

  if (!payloadString || payloadString === 'null' || payloadString === '""') {
    return {};
  }

  const parsed: unknown = JSON.parse(payloadString);

  if (!isCustomResourceResponsePayload(parsed)) {
    // Mask BEFORE stringifying: JSON escaping defeats masking afterwards, and the payload can echo
    // resolved secrets.
    if (mask === undefined) {
      throw new Error(`Invalid Lambda response payload format: ${JSON.stringify(parsed)}`);
    }
    throw new Error(
      `Invalid Lambda response payload format: ${JSON.stringify(maskDeep(parsed, mask))}`
    );
  }

  return parsed;
}

export function asSentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

export function decodeInvokeLogTail(logResult: string | undefined): string | undefined {
  if (!logResult) return undefined;
  try {
    const decoded = Buffer.from(logResult, 'base64').toString('utf8');
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read only these fields: the response holds env vars and a presigned URL. Reason text carries
 * ARNs, so it is for debug logs only.
 */
export function lambdaStatusParts(response: unknown): { parts: string[]; reasons: string[] } {
  const config = (response as { Configuration?: unknown } | null | undefined)?.Configuration;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return { parts: [], reasons: [] };
  }
  const fields = config as Record<string, unknown>;
  const status: Array<[string, unknown, 'shown' | 'withheld']> = [
    ['State', fields['State'], 'shown'],
    ['StateReasonCode', fields['StateReasonCode'], 'shown'],
    ['StateReason', fields['StateReason'], 'withheld'],
    ['LastUpdateStatus', fields['LastUpdateStatus'], 'shown'],
    ['LastUpdateStatusReasonCode', fields['LastUpdateStatusReasonCode'], 'shown'],
    ['LastUpdateStatusReason', fields['LastUpdateStatusReason'], 'withheld'],
  ];
  const parts: string[] = [];
  const reasons: string[] = [];
  for (const [key, value, kind] of status) {
    if (typeof value !== 'string' || value === '') continue;
    if (kind === 'shown') parts.push(`${key}=${value}`);
    else {
      parts.push(`${key} withheld`);
      reasons.push(`${key}=${value}`);
    }
  }
  return { parts, reasons };
}
