import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { AttachmentsSource, DocumentRequires } from '@aws-sdk/client-ssm';

export const NEW_VERSION_PROPERTIES = [
  'Content',
  'Attachments',
  'VersionName',
  'DocumentFormat',
  'TargetType',
] as const;

export const REPLACE_METHOD_PROPERTIES = [...NEW_VERSION_PROPERTIES, 'Requires'] as const;

export function isNewVersionUpdate(properties: Record<string, unknown>): boolean {
  return properties['UpdateMethod'] === 'NewVersion';
}

export class DocumentContentError extends Error {}

/** cfn-verdict: ssm-document-text-object-content). */
export function documentContent(content: unknown, format: unknown): string {
  if (typeof content === 'string') return content;
  if (content === null || typeof content !== 'object') {
    throw new DocumentContentError('Content must be a string or an object');
  }
  if (format === undefined || format === null || format === 'JSON') {
    return JSON.stringify(content, null, 2);
  }
  if (format === 'YAML') return stringifyYaml(content);
  throw new DocumentContentError(
    'Content given as an object needs DocumentFormat JSON or YAML (it cannot be serialized as TEXT)'
  );
}

export function readContent(content: string | undefined, format: string | undefined): unknown {
  if (content === undefined) return undefined;
  try {
    if (format === 'YAML') {
      const parsed: unknown = parseYaml(content);
      return parsed !== null && typeof parsed === 'object' ? parsed : content;
    }
    if (format === undefined || format === 'JSON') return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
  return content;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? undefined
      : String(value);

export function requiresParameter(value: unknown): DocumentRequires[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.filter(isRecord).map((entry) => {
    const out: DocumentRequires = { Name: optionalString(entry['Name']) };
    const version = optionalString(entry['Version']);
    if (version !== undefined) out.Version = version;
    return out;
  });
}

export function attachmentsParameter(value: unknown): AttachmentsSource[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.filter(isRecord).map((entry) => {
    const out: AttachmentsSource = {};
    const key = optionalString(entry['Key']);
    if (key !== undefined) out.Key = key as AttachmentsSource['Key'];
    if (Array.isArray(entry['Values'])) out.Values = entry['Values'].map((v) => String(v));
    const name = optionalString(entry['Name']);
    if (name !== undefined) out.Name = name;
    return out;
  });
}

export function readRequires(
  requires: readonly DocumentRequires[] | undefined
): Array<Record<string, string>> {
  return (requires ?? []).map((r) => {
    const out: Record<string, string> = {};
    if (r.Name !== undefined) out['Name'] = r.Name;
    if (r.Version !== undefined) out['Version'] = r.Version;
    return out;
  });
}
