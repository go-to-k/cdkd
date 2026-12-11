import type { StickyExemptEntry } from './sticky-exempt-entry.js';

/**
 * `AWS::SSM::Document`'s `STICKY_CC_MIGRATION_EXEMPT` row, apart from the
 * table so that `sticky-exempt.ts` stays under the src file-size cap.
 *
 * Cloud Control only until its SDK provider (go-to-k/cdkd#8052), so every
 * document deployed before then is recorded `cc-api`. Admission fixes that
 * record's update: a document AWS drops a declared `Requires` from (a
 * `Command` document) reads back `Requires: []`, and every Cloud Control
 * update of it then fails, on the model's `minItems: 1` or, with the member
 * changed or removed, as a create-only `Requires` change (measured us-east-1,
 * 2026-12-11). Cloud Control misbehaves only on that update, hence
 * `sdk-coverage`.
 */
export const SSM_DOCUMENT_ENTRY: StickyExemptEntry = {
  mode: 'sdk-coverage',
  physicalIdForm:
    'both layers store the document Name: the schema primaryIdentifier is Name and ' +
    'SSMDocumentProvider.create records the Name it sent to CreateDocument',
  issue: 'https://github.com/go-to-k/cdkd/issues/8052',
  integFixture: 'ssm-document-replace',
};
