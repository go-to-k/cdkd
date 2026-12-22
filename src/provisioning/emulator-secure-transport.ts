/**
 * Emulator lacks aws:SecureTransport, so TLS Deny blocks everything. Drop only under the emulator,
 * on the wire, never against AWS; state keeps the template.
 */
import { awsEndpointOverrideActive } from '../utils/aws-client-defaults.js';
import { getLogger } from '../utils/logger.js';
import { safeMsg } from '../utils/display-safe.js';

function isFalseOnly(value: unknown): boolean {
  const values = Array.isArray(value) ? value : [value];
  if (values.length !== 1) return false;
  const v = values[0];
  return v === false || (typeof v === 'string' && v.toLowerCase() === 'false');
}

export function isInsecureTransportDeny(statement: unknown): boolean {
  if (statement === null || typeof statement !== 'object' || Array.isArray(statement)) return false;
  const s = statement as Record<string, unknown>;
  if (s['Effect'] !== 'Deny') return false;
  const condition = s['Condition'];
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) return false;
  for (const [operator, block] of Object.entries(condition as Record<string, unknown>)) {
    if (operator !== 'Bool' && operator !== 'BoolIfExists') continue;
    if (block === null || typeof block !== 'object' || Array.isArray(block)) continue;
    for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
      if (key.toLowerCase() === 'aws:securetransport' && isFalseOnly(value)) return true;
    }
  }
  return false;
}

/**
 * If dropping the TLS Deny leaves no statements, return undefined so no policy is sent: on the
 * emulator the Deny-only policy refuses every request.
 */
function withoutInsecureTransportDenies(document: unknown): { document: unknown; dropped: number } {
  let parsed: unknown = document;
  if (typeof document === 'string') {
    try {
      parsed = JSON.parse(document);
    } catch {
      return { document, dropped: 0 };
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { document, dropped: 0 };
  }
  const statements = (parsed as Record<string, unknown>)['Statement'];
  if (!Array.isArray(statements)) return { document, dropped: 0 };
  const kept = statements.filter((statement) => !isInsecureTransportDeny(statement));
  const dropped = statements.length - kept.length;
  if (dropped === 0) return { document, dropped: 0 };
  if (kept.length === 0) return { document: undefined, dropped };
  return { document: { ...(parsed as Record<string, unknown>), Statement: kept }, dropped };
}

export function sentPolicyDocument(document: unknown): unknown {
  if (!awsEndpointOverrideActive()) return document;
  return withoutInsecureTransportDenies(document).document;
}

export function sendsNoPolicy(document: unknown): boolean {
  return document != null && sentPolicyDocument(document) === undefined;
}

export function policyDocumentForEmulator(
  document: unknown,
  resourceType: string,
  logicalId: string
): unknown {
  if (!awsEndpointOverrideActive()) return document;
  const { document: sent, dropped } = withoutInsecureTransportDenies(document);
  if (dropped === 0) return document;
  const what = dropped === 1 ? 'a Deny statement' : `${dropped} Deny statements`;
  const outcome = sent === undefined ? ', which leaves no statement, so no policy is set' : '';
  getLogger().warn(
    safeMsg`--aws-emulator: left ${what} on aws:SecureTransport out of ${logicalId} (${resourceType})${outcome}: AWS Emulator does not evaluate that key, so the statement would deny every request; on AWS it never matches an HTTPS request. The state record keeps the templated policy.`
  );
  return sent;
}

export function serializeResourcePolicy(
  document: unknown,
  resourceType: string,
  logicalId: string
): string | undefined {
  const sent = policyDocumentForEmulator(document, resourceType, logicalId);
  if (sent === undefined) return undefined;
  return typeof sent === 'string' ? sent : JSON.stringify(sent);
}
