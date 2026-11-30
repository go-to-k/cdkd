import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';

/**
 * Recognize an SQS queue URL. AWS standard form is
 * `https://sqs.<region>.amazonaws.com/<account>/<name>`; FIFO queues end
 * in `.fifo`. Non-standard partitions (`amazonaws.com.cn` /
 * `c2s.ic.gov` / etc.) are accepted via the broader prefix check.
 */
export function isSqsQueueUrl(value: string): boolean {
  return value.startsWith('https://sqs.') && value.includes('/');
}

/**
 * The attribute key under which cdkd records every queue URL a create or
 * update wrote, comma-joined (go-to-k/cdkd#4594). Not a CloudFormation
 * attribute: no template can `Fn::GetAtt` it, and no CloudFormation name
 * contains `:`.
 */
export const WRITTEN_QUEUES_KEY = 'cdkd:WrittenQueues';

/**
 * The queues a record names as written: its id plus its written-set
 * attribute's URLs. An attribute that is absent, or any of whose entries is
 * not a queue URL (state redaction can rewrite a secret-derived segment),
 * contributes nothing, so only the id is named.
 */
export function recordedQueues(
  physicalId: string,
  attributes: Readonly<Record<string, unknown>> | undefined
): string[] {
  const named = splitQueueUrls(physicalId);
  const value = attributes?.[WRITTEN_QUEUES_KEY];
  if (typeof value !== 'string') return named;
  const recorded = splitQueueUrls(value);
  if (recorded.length === 0 || !recorded.every(isListedQueueUrl)) return named;
  for (const url of recorded) if (!named.includes(url)) named.push(url);
  return named;
}

/** A bag's string `Queues` entries that are single queue URLs, deduplicated. */
export function listedQueues(bag: Record<string, unknown>): string[] {
  const listed = bag['Queues'];
  if (!Array.isArray(listed)) return [];
  const out: string[] = [];
  for (const entry of listed) {
    if (typeof entry === 'string' && isListedQueueUrl(entry) && !out.includes(entry)) {
      out.push(entry);
    }
  }
  return out;
}

export function isListedQueueUrl(value: string): boolean {
  return isSqsQueueUrl(value) && !value.includes(',') && !value.includes('*');
}

/** A JSON value with object keys sorted at every depth, serialized; array order kept. */
export function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      // Null prototype: a `__proto__` member stays an own key and is compared.
      const out = Object.create(null) as Record<string, unknown>;
      for (const key of Object.keys(v).sort()) {
        out[key] = sortKeys((v as Record<string, unknown>)[key]);
      }
      return out;
    }
    return v;
  };
  const sorted = sortKeys(value);
  return JSON.stringify(sorted);
}

/**
 * A policy string's content key: its canonical JSON, or — when it does not
 * parse — the raw text under a prefix no canonical form can produce, so
 * unparseable text matches only itself.
 */
export function canonicalPolicy(text: string): string {
  try {
    return canonicalJson(JSON.parse(text) as unknown);
  } catch {
    return `raw:${text}`;
  }
}

/** A policy document's content key, or `undefined` when there is none to compare. */
export function policyReference(document: unknown): string | undefined {
  if (typeof document === 'string' && document.length > 0) return canonicalPolicy(document);
  if (document !== null && typeof document === 'object') return canonicalJson(document);
  return undefined;
}

/**
 * The partition of the region a queue URL names (`sqs.<region>.amazonaws.com`,
 * `<region>.queue.amazonaws.com`), else of the client's region.
 */
export function queuePartition(queueUrl: string, clientRegion: string): string {
  const m = /^https?:\/\/(?:sqs\.)?([a-z]{2}(?:-[a-z]+)+-\d+)\./.exec(queueUrl);
  return derivePartitionAndUrlSuffix(m?.[1] ?? clientRegion).partition;
}

/** The queue URLs a physical id names. */
export function splitQueueUrls(physicalId: string): string[] {
  return physicalId.split(',').filter((url) => url.length > 0);
}
