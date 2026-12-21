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
import {
  CC_TOP_LEVEL_REMOVALS,
  findCcTopLevelRemovalRefusals,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { CC_PAIRED_SPELLING_WRITES } from '../../../src/provisioning/cc-paired-spelling-writes.js';
import { TOP_LEVEL_PROPERTIES } from '../../../src/provisioning/top-level-required.generated.js';
import {
  namedMemberRetryPatch,
  plainKeptRemoval,
} from '../../../src/provisioning/cc-named-member-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { UpdateContext } from '../../../src/types/resource/contexts.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

const send = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: vi.fn(async () => ({})) },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const log = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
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
  const refusalsFor = (
    type: string,
    removed: readonly string[],
    recorded: Record<string, unknown>
  ) =>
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
        S: {
          physicalId: 'p',
          resourceType: type,
          properties: { ...base, ...recorded },
        } as unknown as ResourceState,
      },
      routesToCloudControl: () => true,
    }).map((refusal) => refusal.property);

  it.each(TYPES)('%s: refuses the measured shapes, and only while KMSKey stays', (type) => {
    // Measured: CloudFormation fails each, Cloud Control kept SseKms.
    expect(
      refusalsFor(type, ['EncryptionType'], {
        EncryptionType: 'SseKms',
        KMSKey: KEY,
      })
    ).toEqual(['EncryptionType']);
    expect(
      refusalsFor(type, ['KMSEncrypted'], {
        KMSEncrypted: true,
        KMSKey: KEY,
      })
    ).toEqual(['KMSEncrypted']);
    expect(refusalsFor(type, ['EncryptionType', 'KMSEncrypted'], kms)).toEqual([
      'EncryptionType',
      'KMSEncrypted',
    ]);
    // Measured: the other spelling kept, both engines keep SseKms.
    expect(refusalsFor(type, ['EncryptionType'], kms)).toEqual([]);
    expect(refusalsFor(type, ['KMSEncrypted'], kms)).toEqual([]);
    // Measured: the trio in one deploy resets on both engines.
    expect(refusalsFor(type, ['EncryptionType', 'KMSEncrypted', 'KMSKey'], kms)).toEqual([]);
    expect(
      refusalsFor(type, ['EncryptionType', 'KMSKey'], {
        EncryptionType: 'SseKms',
        KMSKey: KEY,
      })
    ).toEqual([]);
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
    previous: Record<string, unknown>,
    context?: UpdateContext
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
    await new CloudControlProvider()
      .update('S', 'p', type, desired, previous, context)
      .catch(() => undefined);
    return sent;
  };
  const removals = (sent: JsonPatchOp[] | undefined): string[] =>
    (sent ?? [])
      .filter((op) => op.op === 'remove')
      .map((op) => op.path)
      .sort();
  // The read model of an SSE-KMS share, whichever keys the record names.
  const live = { FileShareARN: 'p', ...base, ...kms };

  it.each(TYPES)(
    '%s: clears every live spelling when the last one leaves with KMSKey',
    async (type) => {
      // KMSEncrypted left the template in an earlier deploy (both engines kept it).
      expect(
        removals(
          await sentFor(type, live, base, {
            ...base,
            EncryptionType: 'SseKms',
            KMSKey: KEY,
          })
        )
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
    }
  );

  it.each(TYPES)(
    "%s: turning SSE-KMS on drops the read model's stale KMSEncrypted",
    async (type) => {
      // Measured: refused through Cloud Control ("... but KMSEncrypted is set to
      // false") without the remove; completed with it, as under CloudFormation.
      const s3 = {
        FileShareARN: 'p',
        ...base,
        EncryptionType: 'SseS3',
        KMSEncrypted: false,
      };
      const on = { ...base, EncryptionType: 'SseKms', KMSKey: KEY };
      const sent = await sentFor(type, s3, on, base);
      expect(sent?.find((op) => op.path === '/KMSEncrypted')).toEqual({
        op: 'remove',
        path: '/KMSEncrypted',
      });
      expect(sent?.find((op) => op.path === '/EncryptionType')?.value).toBe('SseKms');
      // A declared KMSEncrypted is the template's, and a read model without it has nothing to drop.
      const declared = await sentFor(type, s3, { ...on, KMSEncrypted: true }, base);
      expect(declared?.find((op) => op.path === '/KMSEncrypted')).toEqual({
        op: 'add',
        path: '/KMSEncrypted',
        value: true,
      });
      const without = await sentFor(
        type,
        { FileShareARN: 'p', ...base, EncryptionType: 'SseS3' },
        on,
        base
      );
      expect(without?.some((op) => op.path === '/KMSEncrypted')).toBe(false);
    }
  );

  it.each(TYPES)(
    "%s: turning SSE-KMS on by KMSEncrypted drops the read model's SseS3",
    async (type) => {
      // Measured: refused through Cloud Control (the read model's SseS3 beside
      // KMSKey) and completed under CloudFormation and with the remove.
      const s3 = {
        FileShareARN: 'p',
        ...base,
        EncryptionType: 'SseS3',
        KMSEncrypted: false,
      };
      const on = { ...base, KMSEncrypted: true, KMSKey: KEY };
      const sent = await sentFor(type, s3, on, base);
      expect(sent?.find((op) => op.path === '/EncryptionType')).toEqual({
        op: 'remove',
        path: '/EncryptionType',
      });
      expect(sent?.find((op) => op.path === '/KMSEncrypted')?.value).toBe(true);
      // A declared EncryptionType is the template's.
      const declared = await sentFor(type, s3, { ...on, EncryptionType: 'SseKms' }, base);
      expect(declared?.find((op) => op.path === '/EncryptionType')).toEqual({
        op: 'add',
        path: '/EncryptionType',
        value: 'SseKms',
      });
    }
  );

  it.each(TYPES)(
    '%s: a rollback writing KMSKey back restores its SSE-KMS spelling',
    async (type) => {
      // A record from before #8801 holds KMSKey alone while AWS held SSE-KMS;
      // the failed deploy reset the share to SSE-S3. Putting KMSKey back alone
      // is refused ("KMSKey is set, but EncryptionType is set to SseS3").
      const s3 = {
        FileShareARN: 'p',
        ...base,
        EncryptionType: 'SseS3',
        KMSEncrypted: false,
      };
      const restored = { ...base, KMSKey: KEY };
      const replay = (snapshot: Record<string, unknown> | undefined): UpdateContext =>
        ({
          replayingState: true,
          restoredObservedProperties: snapshot,
        }) as UpdateContext;
      const sent = await sentFor(type, s3, restored, base, replay({ ...base, ...kms }));
      const byPath = Object.fromEntries((sent ?? []).map((op) => [op.path, op]));
      expect(byPath['/KMSKey']?.value).toBe(KEY);
      expect(byPath['/EncryptionType']).toEqual({
        op: 'add',
        path: '/EncryptionType',
        value: 'SseKms',
      });
      expect(byPath['/KMSEncrypted']).toEqual({
        op: 'add',
        path: '/KMSEncrypted',
        value: true,
      });
      // Only KMSEncrypted in the snapshot: restored, and the read model's SseS3 dropped.
      const legacy = await sentFor(
        type,
        s3,
        restored,
        base,
        replay({ ...base, KMSEncrypted: true, KMSKey: KEY })
      );
      expect(legacy?.find((op) => op.path === '/KMSEncrypted')?.value).toBe(true);
      expect(legacy?.find((op) => op.path === '/EncryptionType')).toEqual({
        op: 'remove',
        path: '/EncryptionType',
      });
      // The failed deploy declared SSE-S3 itself: its removals give way to the snapshot.
      const declaredS3 = await sentFor(
        type,
        s3,
        restored,
        { ...base, EncryptionType: 'SseS3', KMSEncrypted: false },
        replay({ ...base, ...kms })
      );
      expect(declaredS3?.filter((op) => op.path !== '/KMSKey')).toEqual([
        { op: 'add', path: '/EncryptionType', value: 'SseKms' },
        { op: 'add', path: '/KMSEncrypted', value: true },
      ]);
      // DsseKms: EncryptionType alone (KMSEncrypted beside it is unmeasured),
      // and the read model's KMSEncrypted goes.
      const dsse = await sentFor(
        type,
        s3,
        restored,
        base,
        replay({ ...base, EncryptionType: 'DsseKms', KMSEncrypted: true, KMSKey: KEY })
      );
      expect(dsse?.find((op) => op.path === '/EncryptionType')?.value).toBe('DsseKms');
      expect(dsse?.find((op) => op.path === '/KMSEncrypted')).toEqual({
        op: 'remove',
        path: '/KMSEncrypted',
      });
      // A masked or SSE-S3 snapshot value, no snapshot, or no replay: nothing restored.
      for (const context of [
        replay({ ...base, EncryptionType: '***', KMSEncrypted: false }),
        replay(undefined),
        { restoredObservedProperties: { ...base, ...kms } } as UpdateContext,
      ]) {
        const plain = await sentFor(type, s3, restored, base, context);
        expect(plain?.map((op) => op.path)).toEqual(['/KMSKey']);
      }
    }
  );

  it.each(TYPES)('%s: leaves a declared encryption setting to the template', async (type) => {
    // Both engines refuse SseKms without a key: the template's patch goes as is.
    const desired = { ...base, EncryptionType: 'SseKms' };
    expect(removals(await sentFor(type, live, desired, { ...desired, KMSKey: KEY }))).toEqual([
      '/KMSKey',
    ]);
    const legacy = { ...base, KMSEncrypted: true };
    expect(removals(await sentFor(type, live, legacy, { ...legacy, KMSKey: KEY }))).toEqual([
      '/KMSKey',
    ]);
  });
});

/**
 * The named-member re-send (#8165) never lifts to a top-level key whose
 * removal row is not a plain kept one. AWS naming such a key directly crashed
 * it (a TypeError instead of AWS's refusal) once #8801's rows made a Storage
 * Gateway share's EncryptionType one. Generated over every measured row.
 */
describe('a refusal naming a measured top-level key never breaks the re-send (#8801)', () => {
  const rows = [...CC_TOP_LEVEL_REMOVALS].flatMap(([type, props]) =>
    Object.entries(props).map(([key, row]) => ({ type, key, row }))
  );

  it('covers the population (a floor, so a lost table fails)', () => {
    expect(rows.length).toBeGreaterThan(1000);
    expect(rows.filter(({ row }) => !plainKeptRemoval(row)).length).toBeGreaterThan(500);
  });

  it('leaves every non-liftable named key for AWS refusal to propagate', () => {
    const wrong: string[] = [];
    for (const { type, key, row } of rows) {
      const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Other' }];
      const live = { Other: 'o', [key]: 'v' };
      let out: JsonPatchOp[] | undefined;
      try {
        out = namedMemberRetryPatch(
          patch,
          {},
          live,
          `${key} is set to v but Other is missing`,
          () => true,
          type
        );
      } catch (error) {
        wrong.push(`${type}.${key}: threw ${String(error)}`);
        continue;
      }
      const lifted = out?.some((op) => op.path === `/${key}`) === true;
      if (lifted && !plainKeptRemoval(row)) wrong.push(`${type}.${key}: lifted`);
    }
    expect(wrong).toEqual([]);
  });

  it.each(TYPES)('%s: a KMSKey removal beside a kept KMSEncrypted surfaces AWS refusal', (type) => {
    const live = { FileShareARN: 'p', ...base, ...kms };
    const message = 'EncryptionType is set to SseKms or DsseKms but KMSKey is missing.';
    const out = namedMemberRetryPatch(
      [{ op: 'remove', path: '/KMSKey' }],
      { ...base, KMSEncrypted: true },
      live,
      message,
      () => true,
      type
    );
    expect(out).toBeUndefined();
  });
});

describe('paired-spelling write rows name real, distinct keys (#8801)', () => {
  it.each([...CC_PAIRED_SPELLING_WRITES])('%s', (type, row) => {
    const known = new Set(TOP_LEVEL_PROPERTIES.get(type));
    for (const [written, paired] of Object.entries(row)) {
      expect(known.has(written), written).toBe(true);
      expect(paired.filter((key) => !known.has(key) || key === written)).toEqual([]);
    }
  });
});
