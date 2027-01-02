import { noteFailedCall } from '../../utils/accepted-writes.js';
import { isTransientReadFailure } from '../status-read-again.js';
import { GetCloudFrontOriginAccessIdentityCommand } from '@aws-sdk/client-cloudfront';
import type { ReadCurrentStateContext } from '../../types/resource.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

export const OAI_USER_ARN_RE =
  /^arn:aws[a-z-]*:iam::cloudfront:user\/CloudFront Origin Access Identity ([A-Z0-9]+)$/;

/**
 * S3 can return an OAI principal as a bare `AIDA` user id right after PutBucketPolicy; other
 * prefixes are never an OAI.
 */
export const IAM_UNIQUE_ID_RE = /^AIDA[A-Z0-9]{12,}$/;

export function buildSiblingOaiCanonicalMap(
  context?: ReadCurrentStateContext
): Map<string, string> {
  const map = new Map<string, string>();
  for (const sib of Object.values(context?.siblings ?? {})) {
    if (sib.resourceType !== 'AWS::CloudFront::CloudFrontOriginAccessIdentity') continue;
    const canonical = sib.attributes?.['S3CanonicalUserId'];
    if (sib.physicalId && typeof canonical === 'string') {
      map.set(sib.physicalId, canonical);
    }
  }
  return map;
}

export function extractStatements(policyDoc: unknown): Record<string, unknown>[] {
  if (!policyDoc || typeof policyDoc !== 'object') return [];
  const stmt = (policyDoc as Record<string, unknown>)['Statement'];
  const arr = Array.isArray(stmt) ? stmt : stmt ? [stmt] : [];
  return arr.filter(
    (s): s is Record<string, unknown> => !!s && typeof s === 'object' && !Array.isArray(s)
  );
}

export function findTemplateCanonicalUser(
  awsStmt: Record<string, unknown>,
  templateStmts: Record<string, unknown>[]
): string | undefined {
  // S3 reads a one-element Action/Resource list back as a scalar.
  const one = (v: unknown): unknown => (Array.isArray(v) && v.length === 1 ? v[0] : v);
  const key = (s: Record<string, unknown>): string =>
    JSON.stringify([s['Effect'], one(s['Action']), one(s['Resource'])]);
  const want = key(awsStmt);
  const matches = templateStmts.filter((t) => key(t) === want);
  if (matches.length !== 1) return undefined;
  const principal = matches[0]!['Principal'];
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) return undefined;
  const canonical = (principal as Record<string, unknown>)['CanonicalUser'];
  return typeof canonical === 'string' ? canonical : undefined;
}

export function hasTemplateMatchedUniqueId(
  policyDoc: unknown,
  templateProps: Record<string, unknown> | undefined
): boolean {
  const templateStmts = extractStatements(templateProps?.['PolicyDocument']);
  if (templateStmts.length === 0) return false;
  return extractStatements(policyDoc).some((stmt) => {
    const principal = stmt['Principal'];
    if (!principal || typeof principal !== 'object' || Array.isArray(principal)) return false;
    const aws = (principal as Record<string, unknown>)['AWS'];
    return (
      typeof aws === 'string' &&
      IAM_UNIQUE_ID_RE.test(aws) &&
      findTemplateCanonicalUser(stmt, templateStmts) !== undefined
    );
  });
}

interface OaiLookup {
  canonical: string | null;
  failure?: unknown;
}

const oaiCanonicalUserIdCache = new Map<string, Promise<OaiLookup>>();

export function clearOaiCanonicalUserIdCacheForTest(): void {
  oaiCanonicalUserIdCache.clear();
}

/** Two reads at once share one lookup; a passing failure is not remembered. */
export async function resolveOaiCanonicalUserId(
  oaiId: string,
  debug: (message: string) => void
): Promise<string | null> {
  const shared = oaiCanonicalUserIdCache.get(oaiId);
  if (shared !== undefined) {
    const { canonical, failure } = await shared;
    if (failure !== undefined) noteFailedCall(failure);
    return canonical;
  }
  const lookup = (async (): Promise<OaiLookup> => {
    try {
      const resp = await getAwsClients().cloudFront.send(
        new GetCloudFrontOriginAccessIdentityCommand({ Id: oaiId })
      );
      return { canonical: resp.CloudFrontOriginAccessIdentity?.S3CanonicalUserId ?? null };
    } catch (failure) {
      if (isTransientReadFailure(failure)) oaiCanonicalUserIdCache.delete(oaiId);
      debug(
        `Could not resolve CloudFront OAI ${oaiId} canonical user id for bucket-policy drift normalization: ${
          describeAwsFailure(failure).detail
        } — leaving the principal unchanged.`
      );
      return { canonical: null, failure };
    }
  })();
  oaiCanonicalUserIdCache.set(oaiId, lookup);
  return (await lookup).canonical;
}
