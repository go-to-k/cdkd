/**
 * go-to-k/cdkd#8801: a Storage Gateway file share's encryption setting under
 * `EncryptionType`, the deprecated `KMSEncrypted`, and `KMSKey`. Measured in
 * #8040 batch 13 (us-east-1) on both share types:
 *
 * - removing the last of `EncryptionType` / `KMSEncrypted` (either one, or
 *   both) while `KMSKey` stays declared: CloudFormation fails ("KMSKey is set,
 *   but EncryptionType is set to SseS3"); Cloud Control exits 0 and AWS keeps
 *   SseKms. With the other spelling kept, both engines keep SseKms;
 * - removing all three in one deploy: both engines reset to SseS3;
 * - removing `KMSKey` (and `EncryptionType`) after `EncryptionType` or
 *   `KMSEncrypted` left the template in an EARLIER deploy: CloudFormation
 *   resets all three; Cloud Control's read model still holds SseKms / true,
 *   so a patch removing only the template's keys was refused ("EncryptionType
 *   is set to SseKms or DsseKms but KMSKey is missing").
 */
import { GetResourceCommand, UpdateResourceCommand } from '@aws-sdk/client-cloudcontrol';
import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { findCcTopLevelRemovalRefusals } from '../../../src/provisioning/cc-top-level-removals.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    return { ...log, child: () => log };
  },
}));

const TYPES = ['AWS::StorageGateway::NFSFileShare', 'AWS::StorageGateway::SMBFileShare'] as const;
const KEY = 'arn:aws:kms:us-east-1:111111111111:key/k';
const base = {
  GatewayARN: 'arn:aws:storagegateway:us-east-1:111111111111:gateway/sgw-1',
  LocationARN: 'arn:aws:s3:::b',
  Role: 'arn:aws:iam::111111111111:role/r',
};
const kms = { EncryptionType: 'SseKms', KMSEncrypted: true, KMSKey: KEY };

describe('a file share EncryptionType removal beside a declared KMSKey is refused (#8801)', () => {
  const refusalsFor = (type: string, removed: readonly string[], recorded: Record<string, unknown>) =>
    findCcTopLevelRemovalRefusals({
      changes: new Map([
        [
          'S',
          {
            logicalId: 'S',
            resourceType: type,
            changeType: 'UPDATE',
            propertyChanges: removed.map((path) => ({
              path,
              oldValue: recorded[path],
              newValue: undefined,
              requiresReplacement: false,
            })),
          } as ResourceChange,
        ],
      ]),
      stateResources: {
        S: { physicalId: 'p', resourceType: type, properties: { ...base, ...recorded } } as unknown as ResourceState,
      },
      routesToCloudControl: () => true,
    }).map((refusal) => refusal.property);

  it.each(TYPES)('%s: refuses the measured shapes, and only while KMSKey stays', (type) => {
    // Measured: CloudFormation fails each, Cloud Control kept SseKms.
    expect(refusalsFor(type, ['EncryptionType'], { EncryptionType: 'SseKms', KMSKey: KEY })).toEqual([
      'EncryptionType',
    ]);
    expect(refusalsFor(type, ['KMSEncrypted'], { KMSEncrypted: true, KMSKey: KEY })).toEqual(['KMSEncrypted']);
    expect(refusalsFor(type, ['EncryptionType', 'KMSEncrypted'], kms)).toEqual(['EncryptionType', 'KMSEncrypted']);
    // Measured: the other spelling kept, both engines keep SseKms.
    expect(refusalsFor(type, ['EncryptionType'], kms)).toEqual([]);
    expect(refusalsFor(type, ['KMSEncrypted'], kms)).toEqual([]);
    // Measured: the trio in one deploy resets on both engines.
    expect(refusalsFor(type, ['EncryptionType', 'KMSEncrypted', 'KMSKey'], kms)).toEqual([]);
    expect(refusalsFor(type, ['EncryptionType', 'KMSKey'], { EncryptionType: 'SseKms', KMSKey: KEY })).toEqual([]);
    // Nothing recorded to remove, and an SSE-S3 share with no key.
    expect(refusalsFor(type, ['EncryptionType'], { KMSKey: KEY })).toEqual([]);
    expect(refusalsFor(type, ['EncryptionType'], { EncryptionType: 'SseS3' })).toEqual([]);
  });
});

describe('a file share KMSKey removal sends what CloudFormation resets (#8801)', () => {
  const sentFor = async (
    type: string,
    live: Record<string, unknown>,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>
  ): Promise<JsonPatchOp[] | undefined> => {
    let sent: JsonPatchOp[] | undefined;
    send.mockReset();
    send.mockImplementation(async (command: unknown) => {
      if (command instanceof GetResourceCommand) {
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      }
      if (command instanceof UpdateResourceCommand) {
        sent = JSON.parse(command.input.PatchDocument!) as JsonPatchOp[];
      }
      throw new Error('stop at the wire');
    });
    await new CloudControlProvider().update('S', 'p', type, desired, previous).catch(() => undefined);
    return sent;
  };
  const removals = (sent: JsonPatchOp[] | undefined): string[] =>
    (sent ?? []).filter((op) => op.op === 'remove').map((op) => op.path).sort();
  // The read model of an SSE-KMS share, whichever keys the record names.
  const live = { FileShareARN: 'p', ...base, ...kms };

  it.each(TYPES)('%s: clears every live spelling when the last one leaves with KMSKey', async (type) => {
    // KMSEncrypted left the template in an earlier deploy (both engines kept it).
    expect(
      removals(await sentFor(type, live, base, { ...base, EncryptionType: 'SseKms', KMSKey: KEY }))
    ).toEqual(['/EncryptionType', '/KMSEncrypted', '/KMSKey']);
    // A record written before #8801: EncryptionType already gone, AWS kept SseKms.
    expect(removals(await sentFor(type, live, base, { ...base, KMSKey: KEY }))).toEqual([
      '/EncryptionType',
      '/KMSEncrypted',
      '/KMSKey',
    ]);
    // The trio in one deploy: each key once.
    const trio = await sentFor(type, live, base, { ...base, ...kms });
    expect(removals(trio)).toEqual(['/EncryptionType', '/KMSEncrypted', '/KMSKey']);
    expect(new Set(trio?.map((op) => op.path)).size).toBe(trio?.length);
  });

  it.each(TYPES)('%s: leaves a declared encryption setting to the template', async (type) => {
    // Both engines refuse SseKms without a key: the template's patch goes as is.
    const desired = { ...base, EncryptionType: 'SseKms' };
    expect(removals(await sentFor(type, live, desired, { ...desired, KMSKey: KEY }))).toEqual(['/KMSKey']);
    const legacy = { ...base, KMSEncrypted: true };
    expect(removals(await sentFor(type, live, legacy, { ...legacy, KMSKey: KEY }))).toEqual(['/KMSKey']);
  });
});
