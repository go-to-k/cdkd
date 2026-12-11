import { createOnlyOf, setOutputOverrides, TAG_THROWS, type TypeCase } from './sdk-wire-harness.js';
import { SSMDocumentProvider } from '../../../src/provisioning/providers/ssm-document-provider.js';

/**
 * Wire case for `AWS::SSM::Document` (go-to-k/cdkd#8052), run by
 * `sdk-wire-coverage-ssm-document.test.ts`. The bag declares
 * `UpdateMethod: NewVersion`, the method under which a change updates in
 * place; under the default `Replace` the diff replaces the document instead.
 */

/** Every probe direction. */
const ALL_DIRECTIONS = ['create', 'update-add', 'update-remove'];

const NOT_SENT_UPDATE_METHOD =
  'UpdateMethod is a directive for the next update (write-only); no Systems Manager call takes it';
const REQUIRES_NOT_UPDATABLE =
  "no Systems Manager API changes a document's requirements, and CloudFormation's handler ignores the change under NewVersion (the provider warns)";

export const CASES_SSM_DOCUMENT: TypeCase[] = [
  {
    resourceType: 'AWS::SSM::Document',
    provider: () => {
      const provider = new SSMDocumentProvider();
      provider.statusWait = { pollIntervalMs: 1, timeoutMs: 1_000, sleep: () => Promise.resolve() };
      return provider;
    },
    physicalId: 'doc',
    createOnly: createOnlyOf('AWS::SSM::Document'),
    // Every version answers Active, so the status wait reads nothing.
    arm: () =>
      setOutputOverrides({
        CreateDocumentCommand: () => ({ DocumentDescription: { Status: 'Active' } }),
        UpdateDocumentCommand: () => ({
          DocumentDescription: { Status: 'Active', DocumentVersion: '2', DefaultVersion: '2' },
        }),
      }),
    exempt: {
      Attachments:
        'no CloudFormation A/B of its removal exists: the #8040 measurement could not build a document AWS accepts with attachments (create failed "Document has invalid section: files"); create() and update() send it as CloudFormation\'s handler does (unit-tested in ssm-document-provider.test.ts)',
    },
    targets: [0, 1].map((i) => ({
      path: ['Tags', i],
      command: 'RemoveTagsFromResourceCommand',
      names: `k${i + 1}`,
      notNames: `k${2 - i}`,
    })),
    bags: [
      {
        name: 'every declared property (UpdateMethod NewVersion)',
        bag: {
          Name: 'doc',
          DocumentType: 'Command',
          // A string, as a template may give it: the document is the version's
          // whole body, never a struct whose members update on their own.
          Content: '{"schemaVersion":"2.2","mainSteps":[]}',
          DocumentFormat: 'JSON',
          TargetType: '/AWS::EC2::Instance',
          VersionName: 'vn0',
          Requires: [{ Name: 'dep', Version: '1' }],
          Tags: [
            { Key: 'k1', Value: 'v1' },
            { Key: 'k2', Value: 'v2' },
          ],
          UpdateMethod: 'NewVersion',
        },
        expectedSilent: {
          ...Object.fromEntries(
            ['create', 'create-vary', 'update-add', 'update-remove', 'update-vary'].map((d) => [
              `${d}:UpdateMethod`,
              NOT_SENT_UPDATE_METHOD,
            ])
          ),
          ...Object.fromEntries(
            ['update-add', 'update-remove'].flatMap((d) =>
              ['Requires', 'Requires.0', 'Requires.0.Name', 'Requires.0.Version'].map((p) => [
                `${d}:${p}`,
                REQUIRES_NOT_UPDATABLE,
              ])
            )
          ),
          'update-vary:Requires.0.Name': REQUIRES_NOT_UPDATABLE,
          'update-vary:Requires.0.Version': REQUIRES_NOT_UPDATABLE,
        },
        expectedRemovalThrows: {
          'create:Content': { why: 'Content is required by the schema', says: /Content is required/ },
          'update-remove:Content': {
            why: 'Content is required by the schema: a new version needs one',
            says: /Content must be a string or an object/,
          },
          ...TAG_THROWS(ALL_DIRECTIONS, 2),
        },
      },
    ],
  },
];
