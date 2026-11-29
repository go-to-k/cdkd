import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';

const mockCcSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>()),
  getCreateOnlyPropertyPaths: () => Promise.resolve([]),
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withCcReadBackDefaultRemovals } from '../../../src/provisioning/cc-read-back-default-paths.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

const T = 'AWS::Glue::DataCatalogEncryptionSettings';
const KEY = 'alias/aws/glue';
const DCES = '/DataCatalogEncryptionSettings';

/** A read model / desired bag (measured shape, go-to-k/cdkd#7241). */
function model(
  ear: Record<string, unknown> | undefined,
  cpe: Record<string, unknown> | undefined
): Record<string, unknown> {
  return { CatalogId: '123456789012', DataCatalogEncryptionSettings: settings(ear, cpe) };
}
function settings(
  ear: Record<string, unknown> | undefined,
  cpe: Record<string, unknown> | undefined
): Record<string, unknown> {
  return {
    ...(ear && { EncryptionAtRest: ear }),
    ...(cpe && { ConnectionPasswordEncryption: cpe }),
  };
}
/** The op the patch generator emits: it replaces a top-level property whole. */
function replaceSettings(value: Record<string, unknown>): JsonPatchOp[] {
  return [{ op: 'replace', path: DCES, value }];
}
const SSE_KMS = { CatalogEncryptionMode: 'SSE-KMS', SseAwsKmsKeyId: KEY };
const DISABLED = { CatalogEncryptionMode: 'DISABLED' };
const CPE_ON = { ReturnConnectionPasswordEncrypted: true, KmsKeyId: KEY };
const CPE_OFF = { ReturnConnectionPasswordEncrypted: false };

// `cdkd drift --revert`: the desired bag is the template overlaid on the AWS
// snapshot, so it holds the read-back key beside the mode / flag it restores.
describe('withCcReadBackDefaultRemovals: Glue catalog encryption, drift --revert (go-to-k/cdkd#7241)', () => {
  it('prunes the read-back SseAwsKmsKeyId beside the DISABLED it restores', () => {
    const live = model(SSE_KMS, CPE_ON);
    const desired = model({ ...SSE_KMS, CatalogEncryptionMode: 'DISABLED' }, CPE_ON);
    const patch = replaceSettings(settings({ ...SSE_KMS, CatalogEncryptionMode: 'DISABLED' }, CPE_ON));
    expect(withCcReadBackDefaultRemovals(T, patch, desired, live, true)).toEqual(
      replaceSettings(settings(DISABLED, CPE_ON))
    );
  });

  it('prunes the read-back connection KmsKeyId beside the false it restores', () => {
    const live = model(SSE_KMS, CPE_ON);
    const reverted = { ...CPE_ON, ReturnConnectionPasswordEncrypted: false };
    const desired = model(SSE_KMS, reverted);
    const patch = replaceSettings(settings(SSE_KMS, reverted));
    expect(withCcReadBackDefaultRemovals(T, patch, desired, live, true)).toEqual(
      replaceSettings(settings(SSE_KMS, CPE_OFF))
    );
  });

  it('prunes both keys when both are restored', () => {
    const live = model(SSE_KMS, CPE_ON);
    const value = settings(
      { ...SSE_KMS, CatalogEncryptionMode: 'DISABLED' },
      { ...CPE_ON, ReturnConnectionPasswordEncrypted: false }
    );
    const patch = replaceSettings(value);
    expect(
      withCcReadBackDefaultRemovals(T, patch, { CatalogId: '123456789012', DataCatalogEncryptionSettings: value }, live, true)
    ).toEqual(replaceSettings(settings(DISABLED, CPE_OFF)));
  });

  it('keeps the keys beside SSE-KMS and true (both use them)', () => {
    const live = model({ ...SSE_KMS, SseAwsKmsKeyId: 'alias/other' }, CPE_ON);
    const desired = model(SSE_KMS, CPE_ON);
    const patch = replaceSettings(settings(SSE_KMS, CPE_ON));
    expect(withCcReadBackDefaultRemovals(T, patch, desired, live, true)).toBe(patch);
  });

  it('returns the same patch when the op carries no key', () => {
    const live = model({ CatalogEncryptionMode: 'SSE-KMS' }, CPE_OFF);
    const desired = model(DISABLED, CPE_OFF);
    const patch = replaceSettings(settings(DISABLED, CPE_OFF));
    expect(withCcReadBackDefaultRemovals(T, patch, desired, live, true)).toBe(patch);
  });

  it('leaves a remove op on the property alone', () => {
    const live = model(SSE_KMS, CPE_OFF);
    const patch: JsonPatchOp[] = [{ op: 'remove', path: DCES }];
    expect(withCcReadBackDefaultRemovals(T, patch, { CatalogId: '123456789012' }, live, true)).toBe(
      patch
    );
  });
});

// A deploy: the op's value is the template's, which omits the key; a key the
// template declares is the user's.
describe('withCcReadBackDefaultRemovals: Glue catalog encryption, deploy (go-to-k/cdkd#7241)', () => {
  it('sends a key the template declares beside DISABLED, as CloudFormation would', () => {
    const live = model(SSE_KMS, CPE_OFF);
    const value = settings({ CatalogEncryptionMode: 'DISABLED', SseAwsKmsKeyId: KEY }, CPE_OFF);
    const patch = replaceSettings(value);
    expect(
      withCcReadBackDefaultRemovals(T, patch, { CatalogId: '123456789012', DataCatalogEncryptionSettings: value }, live)
    ).toBe(patch);
  });
});

describe('CloudControlProvider.update wiring: Glue catalog encryption (go-to-k/cdkd#7241)', () => {
  let sentPatch: JsonPatchOp[] | undefined;
  const LIVE = model(SSE_KMS, CPE_OFF);

  beforeEach(() => {
    mockCcSend.mockReset();
    sentPatch = undefined;
    mockCcSend.mockImplementation((command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return Promise.resolve({ ResourceDescription: { Properties: JSON.stringify(LIVE) } });
      }
      if (command instanceof UpdateResourceCommand) {
        sentPatch = JSON.parse(command.input.PatchDocument as string) as JsonPatchOp[];
        return Promise.reject(new Error('stop after UpdateResource'));
      }
      return Promise.reject(new Error(`unexpected command ${String(command)}`));
    });
  });

  it("sends drift --revert's DISABLED restore without the read-back key", async () => {
    const desired = model({ ...SSE_KMS, CatalogEncryptionMode: 'DISABLED' }, CPE_OFF);
    await new CloudControlProvider()
      .update('Enc', '123456789012', T, desired, LIVE, { desiredFromAwsReadback: true })
      .catch(() => undefined);

    expect(sentPatch).toEqual(replaceSettings(settings(DISABLED, CPE_OFF)));
  });
});
