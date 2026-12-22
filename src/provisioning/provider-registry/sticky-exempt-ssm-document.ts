import type { StickyExemptEntry } from './sticky-exempt-entry.js';

export const SSM_DOCUMENT_ENTRY: StickyExemptEntry = {
  mode: 'sdk-coverage',
  physicalIdForm:
    'both layers store the document Name: the schema primaryIdentifier is Name and ' +
    'SSMDocumentProvider.create records the Name it sent to CreateDocument',
  issue: 'https://github.com/go-to-k/cdkd/issues/8052',
  integFixture: 'ssm-document-replace',
};
