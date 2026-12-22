import { derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';

export function isSqsQueueUrl(value: string): boolean {
  return value.startsWith('https://sqs.') && value.includes('/');
}

/** Not a CloudFormation attribute; the ':' keeps any template Fn::GetAtt from colliding with it. */
export const WRITTEN_QUEUES_KEY = 'cdkd:WrittenQueues';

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

export function canonicalJson(value: unknown): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v !== null && typeof v === 'object') {
      // Null prototype keeps a __proto__ member as an own key so it is compared.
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

export function canonicalPolicy(text: string): string {
  try {
    return canonicalJson(JSON.parse(text) as unknown);
  } catch {
    return `raw:${text}`;
  }
}

export function policyReference(document: unknown): string | undefined {
  if (typeof document === 'string' && document.length > 0) return canonicalPolicy(document);
  if (document !== null && typeof document === 'object') return canonicalJson(document);
  return undefined;
}

export function queuePartition(queueUrl: string, clientRegion: string): string {
  const m = /^https?:\/\/(?:sqs\.)?([a-z]{2}(?:-[a-z]+)+-\d+)\./.exec(queueUrl);
  return derivePartitionAndUrlSuffix(m?.[1] ?? clientRegion).partition;
}

export function splitQueueUrls(physicalId: string): string[] {
  return physicalId.split(',').filter((url) => url.length > 0);
}
