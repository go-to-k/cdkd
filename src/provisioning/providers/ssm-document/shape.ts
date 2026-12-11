import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { AttachmentsSource, DocumentRequires } from '@aws-sdk/client-ssm';

/**
 * Pure helpers for `AWS::SSM::Document` (go-to-k/cdkd#8052): how a template
 * value becomes the Systems Manager request, and how the response reads back
 * in CloudFormation's property shape. Mirrors CloudFormation's
 * `DocumentModelTranslator` (aws-cloudformation-resource-providers-ssm).
 */

/** The properties `UpdateDocument` writes, which only `UpdateMethod: NewVersion` updates in place. */
export const NEW_VERSION_PROPERTIES = [
  'Content',
  'Attachments',
  'VersionName',
  'DocumentFormat',
  'TargetType',
] as const;

/**
 * The properties whose change CloudFormation's handler refuses as a
 * create-only change (`NotUpdatable`, so CloudFormation replaces the
 * document) unless `UpdateMethod` is `NewVersion`. `Requires` is in this set
 * but not in {@link NEW_VERSION_PROPERTIES}: no Systems Manager API updates
 * it, and under `NewVersion` the handler ignores its change.
 */
export const REPLACE_METHOD_PROPERTIES = [...NEW_VERSION_PROPERTIES, 'Requires'] as const;

/** Whether `properties` asks for an in-place version on a change (`UpdateMethod: NewVersion`). */
export function isNewVersionUpdate(properties: Record<string, unknown>): boolean {
  // The same reading as the diff's `ssmDocumentChangeReplaces`: anything but
  // `NewVersion` is the default `Replace`.
  return properties['UpdateMethod'] === 'NewVersion';
}

/** Why {@link documentContent} could not build the request's content. */
export class DocumentContentError extends Error {}

/**
 * The `Content` string CreateDocument / UpdateDocument take. A template may
 * give the document as a string (sent as it is) or as an object, which is
 * serialized in the declared `DocumentFormat` (JSON when absent, its schema
 * default), as CloudFormation's handler does. An object under `TEXT` cannot
 * be serialized: CloudFormation fails it ("Document format not supported";
 * cfn-verdict: ssm-document-text-object-content).
 */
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

/**
 * The document content `GetDocument` returned, in the template's shape: a
 * JSON or YAML document is parsed back to an object (what CDK synthesizes and
 * what the Cloud Control read model reports), a `TEXT` one, or one that does
 * not parse, stays a string.
 */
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

/**
 * `Requires` as CreateDocument takes it, `undefined` when absent or empty
 * (CloudFormation's `translateRequires` sends none for an empty list).
 */
export function requiresParameter(value: unknown): DocumentRequires[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.filter(isRecord).map((entry) => {
    const out: DocumentRequires = { Name: optionalString(entry['Name']) };
    const version = optionalString(entry['Version']);
    if (version !== undefined) out.Version = version;
    return out;
  });
}

/** `Attachments` as CreateDocument / UpdateDocument take them, `undefined` when absent or empty. */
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

/** `DescribeDocument`'s `Requires`, in the template's shape. */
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
