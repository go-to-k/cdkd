import { createHash } from 'node:crypto';
import type { DocumentDescription, UpdateDocumentCommandInput } from '@aws-sdk/client-ssm';

export const isUnset = (value: unknown): boolean =>
  value === undefined || value === null || value === '';

/** Not Attachments: whether AWS compares them, or keeps removed ones, was not measured. */
export const VERSION_METADATA = ['DocumentFormat', 'TargetType', 'VersionName'] as const;

/** Only version metadata, or proven Content, changed, and the live version has every declared value. */
export function holdsVersionChanges(
  live: DocumentDescription,
  changes: readonly string[],
  properties: Record<string, unknown>,
  contentProven: boolean
): boolean {
  return (
    changes.every(
      (change) =>
        (change === 'Content' && contentProven) ||
        VERSION_METADATA.some((known) => known === change)
    ) &&
    VERSION_METADATA.every(
      (key) => isUnset(properties[key]) || live[key] === String(properties[key])
    )
  );
}

export const isUnusable = (version: DocumentDescription): boolean =>
  version.Status === 'Failed' || version.Status === 'Deleting';

/** AWS returns no source, so this tells only whether both have attachments, or neither. */
const attachmentsDisagree = (
  live: DocumentDescription,
  input: UpdateDocumentCommandInput
): boolean =>
  (live.AttachmentsInformation ?? []).length > 0 !== (input.Attachments ?? []).length > 0;

/** Undefined when AWS gives no SHA-256: an old document can have a Sha1 hash. */
export function holdsSentContent(
  live: DocumentDescription,
  input: UpdateDocumentCommandInput
): boolean | undefined {
  if (live.Hash === undefined || (live.HashType ?? 'Sha256') !== 'Sha256') return undefined;
  const hash = createHash('sha256')
    .update(input.Content ?? '')
    .digest('hex');
  return live.Hash === hash;
}

/** What keeps a version from being the one this update asks for; empty when it is that version. */
export function versionMismatches(
  version: DocumentDescription,
  input: UpdateDocumentCommandInput,
  sameContent: boolean
): string[] {
  const out: string[] = [];
  if (!sameContent) out.push('Content');
  if (
    version.DocumentFormat !== undefined &&
    version.DocumentFormat !== (input.DocumentFormat ?? 'JSON')
  ) {
    out.push('DocumentFormat');
  }
  // Every version reads the document's current TargetType, and an omitted one keeps it.
  if (input.TargetType !== undefined && version.TargetType !== input.TargetType) {
    out.push('TargetType');
  }
  // AWS returns names only, never the source, so equal attachments cannot be proven.
  if (input.Attachments !== undefined || (version.AttachmentsInformation ?? []).length > 0) {
    out.push('Attachments');
  }
  if (isUnusable(version)) {
    out.push(`Status (${version.Status})`);
  }
  return out;
}

/** Whether the version's content is the sent one, ready and with attachments only if sent some. */
export const provesContent = (
  live: DocumentDescription,
  input: UpdateDocumentCommandInput,
  sameContent: boolean | undefined
): boolean =>
  sameContent === true &&
  (live.Status === undefined || live.Status === 'Active') &&
  !attachmentsDisagree(live, input);

/** The metadata a change removes that the live version keeps. */
export const keptRemovals = (
  live: DocumentDescription,
  changes: readonly string[],
  properties: Record<string, unknown>,
  previous: Record<string, unknown>
): string[] =>
  VERSION_METADATA.filter(
    (key) =>
      changes.includes(key) &&
      isUnset(properties[key]) &&
      !isUnset(live[key]) &&
      // AWS gives every document a format, so one alone does not show that it was kept.
      (key !== 'DocumentFormat' || live[key] === String(previous[key]))
  );
