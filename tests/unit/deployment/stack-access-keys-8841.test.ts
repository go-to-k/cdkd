/**
 * go-to-k/cdkd#8841, #8902: an IAM user delete deletes its remaining access keys, as
 * CloudFormation's handler does, except a key a cdkd state in the bucket records (or when the bucket
 * cannot be read): that refuses it before any strip. A key the stack keeps for readers is deleted
 * only by its own delete under the stack's explicit destroy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  CreateAccessKeyCommand,
  DeleteAccessKeyCommand,
  GetAccessKeyLastUsedCommand,
  GetUserCommand,
  ListAccessKeysCommand,
  ListGroupsForUserCommand,
  NoSuchEntityException,
} from '@aws-sdk/client-iam';

const sends = vi.hoisted(() => ({ iam: vi.fn(), cc: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    iam: { send: sends.iam, config: { region: () => Promise.resolve('us-east-1') } },
    cloudControl: { send: sends.cc, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

import {
  ACCESS_KEY_HELD_SKIP_REASON,
  ACCESS_KEY_REFUSED_SKIP_REASON,
  accessKeyDeleteRefusal,
  bucketKeyRecords,
  noteHeldAccessKey,
  keepRetainedAccessKeys,
  type KeyRecordsReader,
  recordStackAccessKeys,
  userAccessKeysRefusal,
  stackRecordsAccessKey,
  withStackAccessKeys,
} from '../../../src/deployment/stack-access-keys.js';
import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import { describeAwsFailure } from '../../../src/utils/aws-failure-text.js';
import { RECORDED_IDENTITY_REREAD_DELAY_MS } from '../../../src/provisioning/recorded-identity.js';
import { IAMUserGroupProvider } from '../../../src/provisioning/providers/iam-user-group-provider.js';
import { IAMAccessKeyProvider } from '../../../src/provisioning/providers/iam-access-key-provider.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { StackState } from '../../../src/types/state.js';
import type { KeyRecordsScan } from '../../../src/deployment/access-key-records.js';

const HELD = { outcome: 'skipped', reason: ACCESS_KEY_HELD_SKIP_REASON };
const REFUSED = { outcome: 'skipped', reason: ACCESS_KEY_REFUSED_SKIP_REASON };
const key = (id: string) => ({ physicalId: id, resourceType: 'AWS::IAM::AccessKey', properties: { UserName: 'Owner' } });
const STATE = {
  resources: { Key: key('AKIAOWNEXAMPLE'), User: { physicalId: 'Owner', resourceType: 'AWS::IAM::User', properties: {} } },
  supersededResources: [
    { logicalId: 'Key', supersededAt: 1, state: key('AKIAOLDEXAMPLE') },
    { logicalId: 'Key', supersededAt: 2, state: key('AKIAHELDEXAMPLE'), heldForCredentialReaders: { holders: [] } },
  ],
} as unknown as StackState;

/** IAM with `pages` of key listings for user Owner; records every call. */
function iam(pages: Array<{ ids: string[]; truncated?: boolean; marker?: string }> | Error): string[] {
  const calls: string[] = [];
  let page = 0;
  sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
    const name = command.constructor.name;
    calls.push(name === 'DeleteAccessKeyCommand' ? `${name}:${String(command.input?.['AccessKeyId'])}` : name);
    if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
    if (command instanceof ListAccessKeysCommand) {
      if (pages instanceof Error) throw pages;
      // The delete lists the keys again just before stripping them: the pages repeat.
      const p = pages[page++ % pages.length]!;
      return {
        AccessKeyMetadata: p.ids.map((id) => ({ AccessKeyId: id })),
        IsTruncated: p.truncated === true,
        ...(p.marker !== undefined && { Marker: p.marker }),
      };
    }
    if (name.startsWith('List')) return {};
    return {};
  });
  return calls;
}

const NAMED = 'AWS::IAM::AccessKey';
const OTHER = { key: 'cdkd/Other/us-east-1/state.json', prefix: 'cdkd', stackName: 'Other', region: 'us-east-1', ownPrefix: true };
/** A bucket where stack Other records `hits`; records each id set it is asked about. */
function bucket(
  hits: Array<{ keyId: string; kind: 'current' | 'replaced' | 'kept' }> = [],
  unreadable?: KeyRecordsScan['unreadable']
): KeyRecordsReader & { asked: string[][] } {
  const asked: string[][] = [];
  const read = async (ids: ReadonlySet<string>, options?: { fresh?: boolean }): Promise<KeyRecordsScan> => {
    asked.push(options?.fresh === true ? [...ids, 'fresh'] : [...ids]);
    return {
      records: hits
        .filter((h) => ids.has(h.keyId))
        .map((h) => ({ ...h, ref: OTHER, logicalId: 'TheirKey', record: key(h.keyId) })),
      ...(unreadable !== undefined && { unreadable }),
    };
  };
  return Object.assign(read, { asked });
}

const deleteUser = (
  explicitDestroy = false,
  state: StackState | undefined = STATE,
  records: KeyRecordsReader | undefined = bucket()
) =>
  withStackAccessKeys(
    explicitDestroy,
    () => {
      recordStackAccessKeys(state);
      return new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User');
    },
    records
  );

beforeEach(() => {
  sends.cc.mockRejectedValue(new Error('no Cloud Control call expected'));
});

describe('the stack scope', () => {
  it('holds a held row or a noted key; records any key; none without a scope', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      expect(accessKeyDeleteRefusal('AKIAOWNEXAMPLE', 'Owner')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAOLDEXAMPLE', 'Owner')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')?.message).toContain(
        'aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE'
      );
      expect(stackRecordsAccessKey('AKIAOLDEXAMPLE')).toBe(true);
      expect(stackRecordsAccessKey('AKIAFOREIGNEXAMPLE')).toBe(false);
      noteHeldAccessKey('AKIANEWEXAMPLE');
      expect(accessKeyDeleteRefusal('AKIANEWEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
    });
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(STATE);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
    });
    expect(accessKeyDeleteRefusal('AKIAOWNEXAMPLE', 'Owner')?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
    expect(stackRecordsAccessKey('AKIAOWNEXAMPLE')).toBe(false);
  });

  it('a nested scope sees only its own stack', async () => {
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(STATE);
      await withStackAccessKeys(false, async () => {
        expect(stackRecordsAccessKey('AKIAOWNEXAMPLE')).toBe(false);
        expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
      });
    });
  });

  it('a record dropped since the scope began is read live', async () => {
    const state = structuredClone(STATE) as unknown as { supersededResources: unknown[] };
    await withStackAccessKeys(false, async () => {
      recordStackAccessKeys(state as unknown as StackState);
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeDefined();
      state.supersededResources.pop();
      expect(accessKeyDeleteRefusal('AKIAHELDEXAMPLE', 'Owner')).toBeUndefined();
    });
  });

  it('a user refusal is the intended hold only when every recorded key is one this stack keeps', async () => {
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await userAccessKeysRefusal('Owner', [])).toBeUndefined();
        expect(await userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE'])).toBeUndefined();
        expect((await userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE']))?.reason).toBe(ACCESS_KEY_HELD_SKIP_REASON);
        expect((await userAccessKeysRefusal('Owner', ['AKIAHELDEXAMPLE', 'AKIAOOBEXAMPLE']))?.reason).toBe(
          ACCESS_KEY_HELD_SKIP_REASON
        );
        for (const ids of [['AKIAOWNEXAMPLE'], ['AKIAOLDEXAMPLE'], ['AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE']]) {
          expect((await userAccessKeysRefusal('Owner', ids))?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
        }
        const message = (await userAccessKeysRefusal('Owner', ['AKIAOWNEXAMPLE', 'AKIAHELDEXAMPLE', 'AKIAOOBEXAMPLE']))
          ?.message;
        expect(message).toContain('AKIAOWNEXAMPLE (this stack records it)');
        expect(message).toContain('AKIAHELDEXAMPLE (this stack keeps it for resources that may still use it)');
        expect(message).toContain("CloudFormation deletes a user's remaining access keys");
        expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAOWNEXAMPLE');
        expect(message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAHELDEXAMPLE');
        expect(message).not.toContain('AKIAOOBEXAMPLE');
      },
      bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }])
    );
  });

  it.each([
    ['current', "it is TheirKey of stack Other (us-east-1)"],
    ['kept', "stack Other (us-east-1) keeps it for resources that may still read it"],
    ['replaced', "it is a replaced copy stack Other (us-east-1) deletes at its next deploy"],
  ] as const)("another stack's %s record refuses, naming it", async (kind, why) => {
    const refusal = await withStackAccessKeys(
      false,
      () => userAccessKeysRefusal('Owner', ['AKIAFOREIGNEXAMPLE']),
      bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind }])
    );
    expect(refusal?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
    expect(refusal?.message).toContain(`AKIAFOREIGNEXAMPLE (${why})`);
  });

  it('an unreadable bucket, a failed read or no reader refuses an unrecorded key', async () => {
    const stuck = { key: 'other/Broken/us-east-1/state.json', prefix: 'other', stackName: 'Broken', region: 'us-east-1', ownPrefix: false };
    const cases: Array<[KeyRecordsReader | undefined, string]> = [
      [bucket([], { stacks: [stuck], detail: 'AccessDenied' }), 'cdkd state show'],
      [bucket([], { stacks: [], detail: 'AccessDenied' }), 'the state bucket listing'],
      [() => Promise.reject(new Error('throttled')), 'throttled'],
      [undefined, 'cannot tell whether a cdkd state records them'],
    ];
    for (const [reader, needle] of cases) {
      const refusal = await withStackAccessKeys(
        false,
        () => userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE']),
        reader
      );
      expect(refusal?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
      expect(refusal?.message).toContain(needle);
      expect(refusal?.message).toContain('aws iam delete-access-key --user-name Owner --access-key-id AKIAOOBEXAMPLE');
    }
    expect((await userAccessKeysRefusal('Owner', ['AKIAOOBEXAMPLE']))?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
  });

  it('a nested scope inherits the reader', async () => {
    const reader = bucket([{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }]);
    await withStackAccessKeys(
      false,
      async () => {
        await withStackAccessKeys(false, async () => {
          expect((await userAccessKeysRefusal('Owner', ['AKIAFOREIGNEXAMPLE']))?.reason).toBe(
            ACCESS_KEY_REFUSED_SKIP_REASON
          );
        });
      },
      reader
    );
    expect(reader.asked).toEqual([['AKIAFOREIGNEXAMPLE']]);
  });

  it('the bucket reader counts a state it cannot fully read as unreadable, never as recording nothing', async () => {
    const SECRET_BYTES = '{"resources": {"K": {"resourceType": "AWS::IAM::AccessKey", "secret": "s3cr3tv4lue"';
    const bodies: Record<string, string | null> = {
      'cdkd/Torn/us-east-1/state.json': SECRET_BYTES,
      'cdkd/Gone/us-east-1/state.json': null,
      'cdkd/Odd/us-east-1/state.json': JSON.stringify({ resources: { K: { physicalId: 'AKIAX' } }, note: NAMED }),
      'cdkd/Row/us-east-1/state.json': JSON.stringify({ supersededResources: ['junk'], note: NAMED }),
      // Text that never names the type records no access key, whatever its shape.
      'cdkd/Keyless/us-east-1/state.json': '{oops',
      'cdkd/Fine/us-east-1/state.json': JSON.stringify({ resources: { Q: { resourceType: 'AWS::SQS::Queue', physicalId: 'q' } } }),
    };
    const backend = { config: { prefix: 'cdkd' }, listRawKeys: async () => Object.keys(bodies), getRawObject: async (k: string) => bodies[k]! };
    const scan = await bucketKeyRecords(backend)(new Set(['AKIAHELDEXAMPLE']));
    expect(scan.unreadable?.stacks.map((r) => r.stackName).sort()).toEqual(['Gone', 'Odd', 'Row', 'Torn']);
    expect(scan.unreadable?.detail).toContain('not valid JSON');
    expect(JSON.stringify(scan)).not.toContain('s3cr3tv4lue');
  });

  it('the bucket reader matches a kept row by type and id alone, and reads the bucket once per operation', async () => {
    let reads = 0;
    const bare = { resources: {}, supersededResources: [{ state: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAHELDEXAMPLE' }, heldForCredentialReaders: {} }] };
    const backend = {
      config: { prefix: 'cdkd' },
      listRawKeys: async () => (reads++, ['cdkd/Other/us-east-1/state.json']),
      getRawObject: async () => JSON.stringify(bare),
    };
    const reader = bucketKeyRecords(backend);
    expect((await reader(new Set(['AKIAHELDEXAMPLE']))).records.map((r) => r.kind)).toEqual(['kept']);
    await reader(new Set(['AKIAOTHER']));
    expect(reads).toBe(1);
    await reader(new Set(['AKIAOTHER']), { fresh: true });
    expect(reads).toBe(2);
  });

  it('the bucket reader asks for the whole listing, so a partial page refuses', async () => {
    const asked: unknown[] = [];
    const backend = {
      config: { prefix: 'cdkd' },
      listRawKeys: async (_p: string, complete?: boolean) => (asked.push(complete), []),
      getRawObject: async () => '{}',
    };
    await bucketKeyRecords(backend)(new Set(['AKIAOTHER']));
    expect(asked).toEqual([true]);
  });

  it("the bucket reader reads every state at any prefix depth, the operating stack's own included", async () => {
    const backend = {
      config: { prefix: 'cdkd' },
      listRawKeys: async () => ['cdkd/Self/us-east-1/state.json', 'team/dev/Other/us-east-1/state.json'],
      getRawObject: async (k: string) => JSON.stringify(k.startsWith('cdkd/') ? STATE : { resources: { K: key('AKIAFOREIGNEXAMPLE') } }),
    };
    const scan = await bucketKeyRecords(backend)(new Set(['AKIAOWNEXAMPLE', 'AKIAHELDEXAMPLE', 'AKIAFOREIGNEXAMPLE']));
    expect(scan.records.map((r) => [r.keyId, r.kind, r.ref.stackName, r.ref.prefix])).toEqual([
      ['AKIAOWNEXAMPLE', 'current', 'Self', 'cdkd'],
      ['AKIAHELDEXAMPLE', 'kept', 'Self', 'cdkd'],
      ['AKIAFOREIGNEXAMPLE', 'current', 'Other', 'team/dev'],
    ]);
  });
});

describe('the bucket reader: Retain records and shapes it cannot read', () => {
  /** The body with the type's name in its text, so the scan must parse it. */
  const named = (body: unknown): unknown =>
    typeof body === 'string' ? `${body} ${NAMED}` : Array.isArray(body) ? [...body, NAMED] : { ...(body as object), note: NAMED };
  /** A body whose text never names the type, which the scan reads as recording no key. */
  const keyless = async (key: string, body: unknown) => {
    if (JSON.stringify(body).includes(NAMED)) return;
    expect((await reader({ [key]: body })(new Set(['AKIAOTHER']))).unreadable).toBeUndefined();
  };
  const reader = (bodies: Record<string, unknown>) =>
    bucketKeyRecords({
      config: { prefix: 'cdkd' },
      listRawKeys: async () => [...Object.keys(bodies), 'cdkd/Other/us-east-1/lock.json'],
      getRawObject: async (k: string) => (typeof bodies[k] === 'string' ? (bodies[k] as string) : JSON.stringify(bodies[k])),
    });

  it("names a key a rollback's Retain orphan or a destroy's retained.json holds", async () => {
    const scan = await reader({
      'cdkd/A/us-east-1/state.json': { resources: {}, orphans: [{ logicalId: 'K', state: key('AKIAORPHANEXAMPLE') }] },
      'cdkd/B/us-east-1/retained.json': {
        retainedVersion: 1,
        resources: [{ logicalId: 'K2', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIARETAINEDEXAMPLE' }],
      },
    })(new Set(['AKIAORPHANEXAMPLE', 'AKIARETAINEDEXAMPLE', 'AKIAOTHER']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records.map((r) => [r.keyId, r.kind, r.ref.stackName, r.logicalId])).toEqual([
      ['AKIAORPHANEXAMPLE', 'retained', 'A', 'K'],
      ['AKIARETAINEDEXAMPLE', 'retained', 'B', 'K2'],
    ]);
  });

  it.each([
    ['no resources', { supersededResources: [] }],
    ['an array root', [{ resources: {} }]],
    ['an array of resources', { resources: [key('AKIAX')] }],
    ['an array of replaced copies', { resources: {}, supersededResources: {} }],
    ['an orphan list that is no list', { resources: {}, orphans: {} }],
    ['an orphan with no record', { resources: {}, orphans: [{ logicalId: 'K' }] }],
    ['an empty type', { resources: { K: { resourceType: '', physicalId: 'AKIAX' } } }],
    ['an empty key id', { resources: { K: { resourceType: 'AWS::IAM::AccessKey', physicalId: '' } } }],
    ['a blank type', { resources: { K: { resourceType: ' ', physicalId: 'AKIAOTHER' } } }],
    ['a key id with a trailing space', { resources: { K: { resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOTHER ' } } }],
    ['a blank key id', { resources: {}, orphans: [{ logicalId: 'K', state: { resourceType: 'AWS::IAM::AccessKey', physicalId: '  ' } }] }],
  ])('a state with %s is unreadable, never empty', async (_l, body) => {
    const scan = await reader({ 'cdkd/A/us-east-1/state.json': named(body) })(new Set(['AKIAOTHER']));
    expect(scan.unreadable?.stacks.map((r) => r.stackName)).toEqual(['A']);
    await keyless('cdkd/A/us-east-1/state.json', body);
  });

  it.each([
    ['an unknown version', { retainedVersion: 2, resources: [] }],
    ['an entry with an empty id', { retainedVersion: 1, resources: [{ resourceType: 'AWS::IAM::AccessKey', physicalId: '' }] }],
    ['an entry with no type', { retainedVersion: 1, resources: [{ physicalId: 'AKIAX' }] }],
    ['an entry with a padded type', { retainedVersion: 1, resources: [{ resourceType: 'AWS::IAM::AccessKey ', physicalId: 'AKIAX' }] }],
    ['an array root', [{ retainedVersion: 1, resources: [] }]],
  ])('a retained.json with %s is unreadable', async (_l, body) => {
    const scan = await reader({ 'cdkd/A/us-east-1/retained.json': named(body) })(new Set(['AKIAOTHER']));
    expect(scan.unreadable?.stacks.map((r) => [r.stackName, r.retained])).toEqual([['A', true]]);
    await keyless('cdkd/A/us-east-1/retained.json', body);
  });

  // Codex M87: a Retain op of a failed create in any stack's journal is a record; one AWS gave no
  // id is skipped; a malformed journal is unreadable, never empty.
  it("names a key a journal's Retain failed create keeps, in any stack", async () => {
    const op = (physicalId: unknown, deletionPolicy = 'Retain') => ({
      logicalId: 'K3',
      changeType: 'CREATE',
      resourceType: 'AWS::IAM::AccessKey',
      deletionPolicy,
      ...(physicalId !== undefined && { physicalId }),
    });
    const scan = await reader({
      'cdkd/C/us-east-1/rollback-journal.json': {
        journalVersion: 1,
        segments: [
          { timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [op('AKIAJOURNALEXAMPLE'), op(undefined)] },
          { timestamp: 2, reason: 'no-rollback-failure', initialDeploy: false, operations: [], failedOperations: [op('AKIAOTHER', 'Delete')] },
        ],
      },
    })(new Set(['AKIAJOURNALEXAMPLE', 'AKIAOTHER']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records.map((r) => [r.keyId, r.kind, r.ref.stackName, r.ref.journal, r.logicalId])).toEqual([
      ['AKIAJOURNALEXAMPLE', 'retained', 'C', true, 'K3'],
    ]);
  });

  it.each([
    ['no segment list', { segments: {} }],
    ['a segment that is no object', { segments: [null] }],
    ['a failed-op list that is no list', { segments: [{ failedOperations: {} }] }],
    ['an op with a blank key id', { segments: [{ failedOperations: [{ resourceType: 'AWS::IAM::AccessKey', physicalId: ' ' }] }] }],
    ['not JSON', '{oops'],
    ['an unknown version', { journalVersion: 99, segments: [] }],
    ['a segment with no operations', { journalVersion: 1, segments: [{ timestamp: 1, reason: 'no-rollback-failure', initialDeploy: false }] }],
    [
      'a Retain policy the parser refuses',
      {
        journalVersion: 1,
        segments: [
          {
            timestamp: 1,
            reason: 'no-rollback-failure',
            initialDeploy: false,
            operations: [],
            failedOperations: [{ logicalId: 'K', changeType: 'CREATE', resourceType: 'AWS::IAM::AccessKey', physicalId: 'AKIAOTHER', deletionPolicy: 'Retain ' }],
          },
        ],
      },
    ],
  ])('a journal with %s is unreadable', async (_l, body) => {
    const scan = await reader({ 'cdkd/A/us-east-1/rollback-journal.json': named(body) })(new Set(['AKIAOTHER']));
    expect(scan.unreadable?.stacks.map((r) => [r.stackName, r.journal])).toEqual([['A', true]]);
    await keyless('cdkd/A/us-east-1/rollback-journal.json', body);
  });

  it('a failed first read is read again at the next ask; a complete one is not', async () => {
    let lists = 0;
    let fail = true;
    const read = bucketKeyRecords({
      config: { prefix: 'cdkd' },
      listRawKeys: async () => {
        lists++;
        if (fail) throw new Error('SlowDown');
        return [];
      },
      getRawObject: async () => null,
    });
    expect((await read(new Set(['AKIAX']))).unreadable).toBeDefined();
    fail = false;
    expect((await read(new Set(['AKIAX']))).unreadable).toBeUndefined();
    await read(new Set(['AKIAX']));
    expect(lists).toBe(2);
  });

  /**
   * A bucket where other sessions act right after each listing: `afterList` gets the listed prefix,
   * how many times it was listed, and the live files to change.
   */
  const churningBucket = (
    initial: Record<string, unknown>,
    afterList: (prefix: string, n: number, files: Map<string, unknown>) => void,
    beforeList: (prefix: string, files: Map<string, unknown>) => void = () => {}
  ) => {
    const files = new Map(Object.entries(initial));
    const listed: string[] = [];
    return {
      listed,
      reader: bucketKeyRecords({
        config: { prefix: 'cdkd' },
        listRawKeys: async (prefix: string) => {
          listed.push(prefix);
          beforeList(prefix, files);
          const keys = [...files.keys()].filter((k) => k.startsWith(prefix));
          afterList(prefix, listed.filter((p) => p === prefix).length, files);
          return keys;
        },
        getRawObject: async (k: string) => (files.has(k) ? JSON.stringify(files.get(k)) : null),
      }),
    };
  };
  const RECORDING_STATE = { resources: { K: key('AKIAMOVEDEXAMPLE') } };
  const RETAINED_BODY = {
    retainedVersion: 1,
    resources: [{ logicalId: 'K', resourceType: NAMED, physicalId: 'AKIAMOVEDEXAMPLE' }],
  };
  /** Stack A's destroy after the first bucket listing: its kept key moves to retained.json. */
  const destroyA = (prefix: string, n: number, files: Map<string, unknown>) => {
    if (prefix !== '' || n !== 1) return;
    files.set('cdkd/A/us-east-1/retained.json', RETAINED_BODY);
    files.delete('cdkd/A/us-east-1/state.json');
  };

  it('a stack destroyed after the listing is listed again alone: its key, moved to retained.json, still refuses', async () => {
    // B is another session's stack whose files come and go on every bucket listing.
    const bucketAt = churningBucket(
      { 'cdkd/A/us-east-1/state.json': RECORDING_STATE, 'cdkd/B/us-east-1/state.json': { resources: {} } },
      (prefix, n, files) => {
        destroyA(prefix, n, files);
        if (prefix === '') files.delete('cdkd/B/us-east-1/state.json');
        files.set(`cdkd/C${n}/us-east-1/state.json`, { resources: {} });
      }
    );
    const scan = await bucketAt.reader(new Set(['AKIAMOVEDEXAMPLE']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records.map((r) => [r.keyId, r.ref.stackName, r.ref.retained])).toEqual([
      ['AKIAMOVEDEXAMPLE', 'A', true],
    ]);
    expect(bucketAt.listed).toEqual(['', 'cdkd/A/', 'cdkd/B/']);

    const calls = iam([{ ids: ['AKIAMOVEDEXAMPLE'] }]);
    const racing = churningBucket({ 'cdkd/A/us-east-1/state.json': RECORDING_STATE }, destroyA);
    expect(await deleteUser(false, { resources: {} } as unknown as StackState, racing.reader)).toEqual(REFUSED);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(calls).not.toContain('DeleteUserCommand');
  });

  it('a recording state simply gone at the re-listing lets the user delete go on', async () => {
    const calls = iam([{ ids: ['AKIAMOVEDEXAMPLE'] }]);
    const racing = churningBucket({ 'cdkd/A/us-east-1/state.json': RECORDING_STATE }, (prefix, _n, files) => {
      if (prefix === '') files.delete('cdkd/A/us-east-1/state.json');
    });
    expect(await deleteUser(false, { resources: {} } as unknown as StackState, racing.reader)).toBeUndefined();
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAMOVEDEXAMPLE');
    expect(calls.at(-1)).toBe('DeleteUserCommand');
  });

  it("a stack's files that keep vanishing past its bound still refuse, naming the vanished file", async () => {
    // Re-written before each listing, deleted right after it.
    const flapping = churningBucket(
      {},
      (_prefix, _n, files) => files.delete('cdkd/A/us-east-1/state.json'),
      (_prefix, files) => files.set('cdkd/A/us-east-1/state.json', RECORDING_STATE)
    );
    const flapScan = await flapping.reader(new Set(['AKIAMOVEDEXAMPLE']));
    expect(flapScan.unreadable?.stacks.map((r) => r.stackName)).toEqual(['A']);
    expect(flapScan.unreadable?.detail).toContain('it disappeared after the bucket listing');
    expect(flapping.listed).toEqual(['', ...Array(5).fill('cdkd/A/')]);
  });

  it('a legacy-layout state migrated after the listing is found under its new key', async () => {
    const racing = churningBucket({ 'cdkd/A/state.json': RECORDING_STATE }, (prefix, n, files) => {
      if (prefix !== '' || n !== 1) return;
      files.set('cdkd/A/us-east-1/state.json', RECORDING_STATE);
      files.delete('cdkd/A/state.json');
    });
    const scan = await racing.reader(new Set(['AKIAMOVEDEXAMPLE']));
    expect(scan.unreadable).toBeUndefined();
    expect(scan.records.map((r) => [r.ref.stackName, r.ref.region])).toEqual([['A', 'us-east-1']]);
    expect(racing.listed).toEqual(['', 'cdkd/A/']);
  });

  /** The vanished file's stack keeps its key in retained.json beside it, after the first listing. */
  const moveToRetained = (from: string, to: string) => (prefix: string, n: number, files: Map<string, unknown>) => {
    if (prefix !== '' || n !== 1) return;
    files.set(to, RETAINED_BODY);
    files.delete(from);
  };
  const OTHER_KEY_STATE = { resources: { K: key('AKIAOTHEREXAMPLE0') } };
  const ids = new Set(['AKIAMOVEDEXAMPLE', 'AKIAOTHEREXAMPLE0']);
  const found = (scan: KeyRecordsScan) =>
    scan.records.map((r) => `${r.keyId} ${r.ref.key}`).sort();

  it.each([
    ['an empty state prefix', '/A/us-east-1/state.json', '/A/us-east-1/retained.json', '/A/'],
    ['a deeper state prefix', 'org/team/cdkd/A/us-east-1/state.json', 'org/team/cdkd/A/us-east-1/retained.json', 'org/team/cdkd/A/'],
    ['an EU Sovereign Cloud region', 'cdkd/A/eusc-de-east-1/state.json', 'cdkd/A/eusc-de-east-1/retained.json', 'cdkd/A/'],
    ['a nested child beside its parent', 'cdkd/A~X/us-east-1/state.json', 'cdkd/A~X/us-east-1/retained.json', 'cdkd/A~X/'],
  ])('re-lists the directory of the raw key under %s and finds the moved key', async (_l, from, to, dir) => {
    const bucket = churningBucket(
      { [from]: RECORDING_STATE, 'cdkd/A/us-east-1/state.json': OTHER_KEY_STATE },
      moveToRetained(from, to)
    );
    const scan = await bucket.reader(ids);
    expect(scan.unreadable).toBeUndefined();
    expect(found(scan)).toEqual([`AKIAMOVEDEXAMPLE ${to}`, 'AKIAOTHEREXAMPLE0 cdkd/A/us-east-1/state.json'].sort());
    expect(bucket.listed).toEqual(['', dir]);
  });

  it('a legacy stack named like a region re-lists its parent, reading each file there once', async () => {
    const bucket = churningBucket(
      { 'team/us-east-1/state.json': RECORDING_STATE, 'team/B/us-east-1/state.json': OTHER_KEY_STATE },
      moveToRetained('team/us-east-1/state.json', 'team/us-east-1/us-east-1/retained.json')
    );
    const scan = await bucket.reader(ids);
    expect(scan.unreadable).toBeUndefined();
    expect(found(scan)).toEqual(
      ['AKIAMOVEDEXAMPLE team/us-east-1/us-east-1/retained.json', 'AKIAOTHEREXAMPLE0 team/B/us-east-1/state.json'].sort()
    );
    expect(bucket.listed).toEqual(['', 'team/']);
  });

  it('a listing whose files all read lists once', async () => {
    const racing = churningBucket({ 'cdkd/A/us-east-1/state.json': RECORDING_STATE }, () => {});
    expect((await racing.reader(new Set(['AKIAMOVEDEXAMPLE']))).records).toHaveLength(1);
    expect(racing.listed).toEqual(['']);
  });
});

describe('a key the operation itself keeps', () => {
  it('a key a Retain arm left in AWS is neither stripped with its user nor deleted by another record', async () => {
    const calls = iam([{ ids: ['AKIAKEPTEXAMPLE'] }]);
    const result = await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        void keepRetainedAccessKeys('AWS::IAM::AccessKey', 'Key', 'AKIAKEPTEXAMPLE');
        return {
          user: await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User'),
          key: accessKeyDeleteRefusal('AKIAKEPTEXAMPLE', 'Owner', 'Key'),
        };
      },
      bucket()
    );
    expect(result.user).toEqual(REFUSED);
    expect(result.key?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    // A nested stack's Retain counts for its parent's later steps too.
    await withStackAccessKeys(false, async () => {
      await withStackAccessKeys(false, () => void keepRetainedAccessKeys('AWS::IAM::AccessKey', 'Key', 'AKIANESTEDEXAMPLE'));
      expect(accessKeyDeleteRefusal('AKIANESTEDEXAMPLE', 'Owner', 'Key')).toBeDefined();
    });
  });

  it("refuses deleting a key another record of the stack holds, and deletes a record's only key", () => {
    const dup = {
      resources: { A: key('AKIADUPEXAMPLE'), B: key('AKIADUPEXAMPLE'), C: key('AKIASOLEEXAMPLE') },
      supersededResources: [{ logicalId: 'D', supersededAt: 1, state: key('AKIAOLDCOPYEXAMPLE') }],
      orphans: [{ logicalId: 'E', orphanedAt: 1, state: key('AKIAORPHANEXAMPLE') }],
    };
    withStackAccessKeys(true, () => {
      // Recorded twice, as the operation's loaded and written copies are.
      recordStackAccessKeys(dup);
      recordStackAccessKeys(structuredClone(dup));
      const refused = accessKeyDeleteRefusal('AKIADUPEXAMPLE', 'Owner', 'B');
      expect(refused?.reason).toBe(ACCESS_KEY_REFUSED_SKIP_REASON);
      expect(refused?.message).toContain('cdkd state orphan');
      expect(accessKeyDeleteRefusal('AKIASOLEEXAMPLE', 'Owner', 'C')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAOLDCOPYEXAMPLE', 'Owner', 'D')).toBeUndefined();
      expect(accessKeyDeleteRefusal('AKIAOLDCOPYEXAMPLE', 'Owner', 'X')).toBeDefined();
      expect(accessKeyDeleteRefusal('AKIAORPHANEXAMPLE', 'Owner', 'E')).toBeDefined();
    });
  });
});

describe('the IAM user delete (SDK)', () => {
  it.each([
    ["the stack's own key", 'AKIAOWNEXAMPLE', REFUSED, false, []],
    ["the stack's replaced copy", 'AKIAOLDEXAMPLE', REFUSED, false, []],
    ['a kept key', 'AKIAHELDEXAMPLE', HELD, false, []],
    ["a kept key, on the stack's explicit destroy", 'AKIAHELDEXAMPLE', HELD, true, []],
    ["another stack's key", 'AKIAFOREIGNEXAMPLE', REFUSED, false, [{ keyId: 'AKIAFOREIGNEXAMPLE', kind: 'current' }]],
  ] as const)('%s refuses the delete before any strip, deleting no key', async (_l, id, skipped, destroy, hits) => {
    const calls = iam([{ ids: [id] }]);
    expect(await deleteUser(destroy, STATE, bucket([...hits]))).toEqual(skipped);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a key no cdkd state records is deleted, then the user, as CloudFormation does', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE'] }]);
    const reader = bucket();
    expect(await deleteUser(false, STATE, reader)).toBeUndefined();
    // Checked before anything is stripped, then again from a fresh bucket read just before the keys go.
    expect(reader.asked).toEqual([
      ['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE'],
      ['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE', 'fresh'],
    ]);
    // The name is confirmed to hold the same user after each long read, before anything is stripped.
    expect(calls.slice(0, 3)).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'GetUserCommand']);
    const firstKey = calls.indexOf('DeleteAccessKeyCommand:AKIAOOBEXAMPLE');
    // As before #8902: the keys go after the strips that can fail, right before the boundary and the user.
    for (const earlier of ['ListGroupsForUserCommand', 'ListAttachedUserPoliciesCommand', 'ListUserPoliciesCommand', 'DeleteLoginProfileCommand']) {
      expect(calls.indexOf(earlier)).toBeLessThan(firstKey);
    }
    expect(calls.slice(firstKey - 2, firstKey)).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
    expect(calls.slice(firstKey)).toEqual([
      'DeleteAccessKeyCommand:AKIAOOBEXAMPLE',
      'DeleteAccessKeyCommand:AKIAOOB2EXAMPLE',
      'GetUserCommand',
      'DeleteUserPermissionsBoundaryCommand',
      'DeleteUserCommand',
    ]);
  });

  it('only keys in both listings go: one created or gone since the first listing is left alone', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE', 'AKIAOOB2EXAMPLE'] }, { ids: ['AKIAOOBEXAMPLE', 'AKIANEWEXAMPLE'] }]);
    expect(await deleteUser()).toBeUndefined();
    expect(calls.filter((c) => c.startsWith('DeleteAccessKey'))).toEqual(['DeleteAccessKeyCommand:AKIAOOBEXAMPLE']);
  });

  it('a failing strip before the keys leaves every key in place', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    const answer = sends.iam.getMockImplementation()!;
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof ListGroupsForUserCommand) {
        calls.push('ListGroupsForUserCommand');
        throw new Error('AccessDenied');
      }
      return answer(command);
    });
    await expect(deleteUser()).rejects.toThrow(/AccessDenied/);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
  });

  it('a key a state records by the time the keys go is kept: the bucket is read again first', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    let reads = 0;
    const late: KeyRecordsReader = async (ids) => ({
      records:
        reads++ === 0
          ? []
          : [...ids].map((keyId) => ({ keyId, kind: 'current' as const, ref: OTHER, logicalId: 'TheirKey', record: key(keyId) })),
    });
    expect(await deleteUser(false, STATE, late)).toEqual(REFUSED);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(calls).not.toContain('DeleteUserCommand');
  });

  it('the user name taken by another user during the delete stops it before the next destructive call', async () => {
    const swapAt = { 'after the bucket scan': 1, 'before the keys': 2, 'at a key delete': 3 } as const;
    for (const at of Object.keys(swapAt) as Array<keyof typeof swapAt>) {
      const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
      const answer = sends.iam.getMockImplementation()!;
      let getUsers = 0;
      sends.iam.mockImplementation(async (command: object) => {
        if (command instanceof GetUserCommand) {
          calls.push('GetUserCommand');
          const swapped = getUsers++ >= swapAt[at];
          return { User: { UserName: 'Owner', UserId: swapped ? 'AIDA2' : 'AIDA1' } };
        }
        if (command instanceof DeleteAccessKeyCommand) {
          calls.push('DeleteAccessKeyCommand');
          throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        }
        return answer(command);
      });
      await expect(deleteUser(), at).rejects.toThrow(/now names another user/);
      expect(calls, at).not.toContain('DeleteUserCommand');
      expect(calls, at).not.toContain('DeleteUserPermissionsBoundaryCommand');
      if (at !== 'at a key delete') expect(calls, at).not.toContain('DeleteAccessKeyCommand');
      if (at === 'after the bucket scan') {
        expect(calls, at).not.toContain('ListGroupsForUserCommand');
        expect(calls, at).not.toContain('DeleteLoginProfileCommand');
      }
    }
  });

  it('a key gone from the second listing still confirms the user before the boundary and the user go', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }, { ids: [] }]);
    const answer = sends.iam.getMockImplementation()!;
    let getUsers = 0;
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof GetUserCommand) {
        calls.push('GetUserCommand');
        return { User: { UserName: 'Owner', UserId: getUsers++ >= 3 ? 'AIDA2' : 'AIDA1' } };
      }
      return answer(command);
    });
    await expect(deleteUser()).rejects.toThrow(/now names another user/);
    expect(calls).not.toContain('DeleteUserPermissionsBoundaryCommand');
    expect(calls).not.toContain('DeleteUserCommand');
  });

  it('a user with keys IAM returns no UserId for is refused before anything is stripped', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    const answer = sends.iam.getMockImplementation()!;
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof GetUserCommand) {
        calls.push('GetUserCommand');
        return { User: { UserName: 'Owner' } };
      }
      return answer(command);
    });
    await expect(deleteUser()).rejects.toThrow(/cannot confirm which IAM user/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'GetUserCommand']);
  });

  it('a stale first read the identity check re-reads past is not what later reads are compared with', async () => {
    for (const later of ['AIDA1', 'AIDA2'] as const) {
      const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
      const answer = sends.iam.getMockImplementation()!;
      let getUsers = 0;
      sends.iam.mockImplementation(async (command: object) => {
        if (command instanceof GetUserCommand) {
          calls.push('GetUserCommand');
          const n = getUsers++;
          return { User: { UserName: 'Owner', UserId: n === 0 ? 'AIDA2' : n === 1 ? 'AIDA1' : later } };
        }
        return answer(command);
      });
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      try {
        const run = withStackAccessKeys(false, () => {
          recordStackAccessKeys(STATE);
          return new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User', undefined, {
            recordedAttributes: { UserId: 'AIDA1' },
          });
        }, bucket());
        const settled = run.then(() => undefined, (error: unknown) => error);
        await vi.advanceTimersByTimeAsync(RECORDED_IDENTITY_REREAD_DELAY_MS);
        const error = await settled;
        if (later === 'AIDA1') {
          expect(error, later).toBeUndefined();
          expect(calls, later).toContain('DeleteUserCommand');
        } else {
          expect(String(error), later).toMatch(/now names another user/);
          expect(calls, later).not.toContain('ListGroupsForUserCommand');
          expect(calls, later).not.toContain('DeleteUserCommand');
        }
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it('no destructive call starts once the resource deadline passed during the bucket scan', async () => {
    const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    const slow: KeyRecordsReader = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return { records: [] };
    };
    let inner!: Promise<unknown>;
    await withResourceDeadline(
      () => {
        inner = deleteUser(false, STATE, slow).then(
          () => 'deleted',
          (e: unknown) => e
        );
        return inner;
      },
      { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
    ).catch(() => undefined);
    expect(isResourceDeadlineStop(await inner)).toBe(true);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a listed key IAM reports gone at its delete is skipped; any other failure stops the delete', async () => {
    for (const [failure, outcome] of [
      [new NoSuchEntityException({ message: 'gone', $metadata: {} }), 'deleted'],
      [new Error('AccessDenied'), 'failed'],
    ] as const) {
      const calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
      const answer = sends.iam.getMockImplementation()!;
      sends.iam.mockImplementation(async (command: object) => {
        const reply = await answer(command);
        if (command instanceof DeleteAccessKeyCommand) throw failure;
        return reply;
      });
      if (outcome === 'deleted') {
        expect(await deleteUser()).toBeUndefined();
        expect(calls.at(-1)).toBe('DeleteUserCommand');
      } else {
        await expect(deleteUser()).rejects.toThrow(/AccessDenied/);
        expect(calls).not.toContain('DeleteUserCommand');
      }
    }
  });

  it('with no key the user goes, after its policies, groups and login profile', async () => {
    const calls = iam([{ ids: [] }]);
    const reader = bucket();
    expect(await deleteUser(false, STATE, reader)).toBeUndefined();
    expect(reader.asked).toEqual([]);
    expect(calls.at(-1)).toBe('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(calls.indexOf('ListAccessKeysCommand')).toBeLessThan(calls.indexOf('DeleteLoginProfileCommand'));
  });

  it('with no scope a key still refuses, and no key lets the user go', async () => {
    let calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toEqual(REFUSED);
    expect(calls).not.toContain('DeleteUserCommand');
    calls = iam([{ ids: [] }]);
    expect(await new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User')).toBeUndefined();
    expect(calls).toContain('DeleteUserCommand');
  });

  it('a recorded key on a later page refuses; a truncated page with no marker or a failed listing refuses before any strip', async () => {
    let calls = iam([{ ids: [], truncated: true, marker: 'm' }, { ids: ['AKIAHELDEXAMPLE'] }]);
    expect(await deleteUser()).toEqual(HELD);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'ListAccessKeysCommand']);
    calls = iam([{ ids: [], truncated: true }]);
    await expect(deleteUser()).rejects.toThrow(/truncated/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
    calls = iam(new Error('AccessDenied'));
    await expect(deleteUser()).rejects.toThrow();
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });

  it('a NoSuchEntity on a later page aborts before any strip; only a first-page one reads as gone', async () => {
    const calls: string[] = [];
    let page = 0;
    sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
      calls.push(command.constructor.name);
      if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
      if (command instanceof ListAccessKeysCommand) {
        if (page++ === 0) return { AccessKeyMetadata: [], IsTruncated: true, Marker: 'm' };
        throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
      }
      return {};
    });
    const error = await deleteUser().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(String(error)).toMatch(/NoSuch/);
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand', 'ListAccessKeysCommand']);
    const msg = describeAwsFailure(error).detail;
    expect(msg).toMatch(/NoSuchEntity/);
    expect(isAlreadyDeletedFailure(error, msg, ['Owner'])).toBe(false);
  });

  it('a user IAM reports gone between the reads ends the delete as gone, sending nothing more', async () => {
    const calls = iam(new NoSuchEntityException({ message: 'gone', $metadata: {} }));
    await expect(deleteUser()).resolves.toBeUndefined();
    expect(calls).toEqual(['GetUserCommand', 'ListAccessKeysCommand']);
  });
});

describe('the IAM user delete on the Cloud Control route', () => {
  it('goes to the SDK delete, which refuses a recorded key and deletes an unrecorded one with the user', async () => {
    let calls = iam([{ ids: ['AKIAOWNEXAMPLE'] }]);
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toEqual(REFUSED);
      },
      bucket()
    );
    expect(calls).not.toContain('DeleteUserCommand');
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    calls = iam([{ ids: ['AKIAOOBEXAMPLE'] }]);
    await withStackAccessKeys(
      false,
      async () => {
        recordStackAccessKeys(STATE);
        expect(await new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).toBeUndefined();
      },
      bucket()
    );
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOOBEXAMPLE');
    expect(calls.at(-1)).toBe('DeleteUserCommand');
    // The route's listing is the delete's first: only the strip lists again.
    expect(calls.filter((c) => c === 'ListAccessKeysCommand')).toHaveLength(2);
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it('keeps the Cloud Control delete for a user one full listing shows keyless', async () => {
    const calls = iam([{ ids: [] }]);
    // A refused request, so no unsettled delete of Owner leaks into later tests.
    sends.cc.mockRejectedValue(
      Object.assign(new Error('cloud control reached'), { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400, attempts: 1 } })
    );
    await expect(new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).rejects.toThrow();
    expect(calls).toEqual(['ListAccessKeysCommand']);
    expect(sends.cc).toHaveBeenCalled();
  });

  it('hands a user whose listing fails to the SDK delete, which deletes nothing', async () => {
    const calls = iam(new Error('Throttling'));
    await expect(new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})).rejects.toThrow();
    expect(calls).not.toContain('DeleteUserCommand');
    expect(sends.cc).not.toHaveBeenCalled();
  });
});

describe('the access key delete', () => {
  it.each([
    ['SDK', () => new IAMAccessKeyProvider()],
    ['Cloud Control', () => new CloudControlProvider()],
  ])('%s: a kept key is skipped outside the explicit destroy', async (_l, make) => {
    iam([]);
    const result = await withStackAccessKeys(false, () => {
      recordStackAccessKeys(STATE);
      return make().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
    });
    expect(result).toEqual(HELD);
    expect(sends.iam).not.toHaveBeenCalledWith(expect.any(DeleteAccessKeyCommand));
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it("the explicit destroy deletes it; any operation deletes a key it does not hold", async () => {
    let calls = iam([]);
    await withStackAccessKeys(true, () => {
      recordStackAccessKeys(STATE);
      return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      });
    });
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAHELDEXAMPLE');
    calls = iam([]);
    await withStackAccessKeys(false, () => {
      recordStackAccessKeys(STATE);
      return new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      });
    });
    expect(calls).toContain('DeleteAccessKeyCommand:AKIAOWNEXAMPLE');
  });

  it("the explicit destroy deletes a kept key under its current owner; an unproven not-found keeps the record", async () => {
    const run = async (lastUsed: string | Error, deleteAnswer: Error | undefined) => {
      const calls: string[] = [];
      sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
        calls.push(`${command.constructor.name}:${String(command.input?.['UserName'] ?? '')}`);
        if (command instanceof GetAccessKeyLastUsedCommand) {
          if (lastUsed instanceof Error) throw lastUsed;
          return { UserName: lastUsed };
        }
        if (command instanceof DeleteAccessKeyCommand && deleteAnswer !== undefined) throw deleteAnswer;
        if (command instanceof GetUserCommand) throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        if (command instanceof ListAccessKeysCommand) throw new NoSuchEntityException({ message: 'gone', $metadata: {} });
        return {};
      });
      const result = await withStackAccessKeys(true, () => {
        recordStackAccessKeys(STATE);
        return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      });
      return { result, calls };
    };
    const denied = Object.assign(new Error('denied'), { name: 'AccessDenied' });
    const notFound = new NoSuchEntityException({ message: 'no key', $metadata: {} });
    let out = await run('renamed', undefined);
    expect(out.result).toBeUndefined();
    expect(out.calls).toContain('DeleteAccessKeyCommand:renamed');
    out = await run(new NoSuchEntityException({ message: 'gone', $metadata: {} }), undefined);
    expect(out.result).toBeUndefined();
    expect(out.calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    out = await run(denied, notFound);
    expect(out.result).toEqual(HELD);
    expect(out.calls).toContain('DeleteAccessKeyCommand:Owner');
    // Renamed between the owner read and the delete: the not-found re-reads the owner.
    let reads = 0;
    const calls: string[] = [];
    sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
      calls.push(`${command.constructor.name}:${String(command.input?.['UserName'] ?? '')}`);
      if (command instanceof GetAccessKeyLastUsedCommand) return { UserName: reads++ === 0 ? 'Owner' : 'renamed' };
      if (command instanceof DeleteAccessKeyCommand && command.input?.['UserName'] === 'Owner') throw notFound;
      return {};
    });
    const del = () =>
      withStackAccessKeys(true, () => {
        recordStackAccessKeys(STATE);
        return new IAMAccessKeyProvider().delete('Key', 'AKIAHELDEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      });
    expect(await del()).toBeUndefined();
    expect(calls).toContain('DeleteAccessKeyCommand:renamed');
    // The owner read names the same user whose delete answered not-found: nothing proves it gone.
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof GetAccessKeyLastUsedCommand) return { UserName: 'Owner' };
      if (command instanceof DeleteAccessKeyCommand) throw notFound;
      return {};
    });
    calls.length = 0;
    sends.iam.mockImplementation(async (command: { input?: Record<string, unknown> }) => {
      calls.push(command.constructor.name);
      if (command instanceof GetAccessKeyLastUsedCommand) return { UserName: 'Owner' };
      if (command instanceof DeleteAccessKeyCommand) throw notFound;
      return {};
    });
    expect(await del()).toEqual(HELD);
    expect(calls.filter((c) => c === 'DeleteAccessKeyCommand')).toHaveLength(1);
    // A key the stack does not keep keeps main's reading of its not-found.
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof DeleteAccessKeyCommand) throw notFound;
      return {};
    });
    expect(
      await withStackAccessKeys(true, () => {
        recordStackAccessKeys(STATE);
        return new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      })
    ).toBeUndefined();
  });

  it('an access key delete refuses a key another logical id of the stack records, on both routes', async () => {
    const calls = iam([]);
    const dup = { resources: { A: key('AKIADUPEXAMPLE'), B: key('AKIADUPEXAMPLE') } };
    await withStackAccessKeys(true, async () => {
      recordStackAccessKeys(dup);
      for (const p of [new IAMAccessKeyProvider(), new CloudControlProvider()]) {
        expect(await p.delete('B', 'AKIADUPEXAMPLE', 'AWS::IAM::AccessKey', { UserName: 'Owner' })).toEqual(REFUSED);
      }
    });
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(sends.cc).not.toHaveBeenCalled();
  });

  it('an access key delete with no scope refuses, on both routes', async () => {
    const calls = iam([]);
    expect(
      await new IAMAccessKeyProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      })
    ).toEqual(REFUSED);
    expect(
      await new CloudControlProvider().delete('Key', 'AKIAOWNEXAMPLE', 'AWS::IAM::AccessKey', {
        UserName: 'Owner',
      })
    ).toEqual(REFUSED);
    expect(calls.some((c) => c.startsWith('DeleteAccessKey'))).toBe(false);
    expect(sends.cc).not.toHaveBeenCalled();
  });
});

describe('one process, two stacks: a user delete and a key create for the same IAM user (Codex M111)', () => {
  const answer = (order: string[], listed: () => string[]) =>
    sends.iam.mockImplementation(async (command: object) => {
      order.push(command.constructor.name);
      if (command instanceof GetUserCommand) return { User: { UserName: 'Owner', UserId: 'AIDA1' } };
      if (command instanceof ListAccessKeysCommand) {
        return { AccessKeyMetadata: listed().map((id) => ({ AccessKeyId: id })), IsTruncated: false };
      }
      if (command instanceof CreateAccessKeyCommand) {
        return { AccessKey: { AccessKeyId: 'AKIARACEEXAMPLE', SecretAccessKey: 'not-a-real-secret' } };
      }
      return {};
    });

  it("a key create waits until the Cloud Control user delete that listed the user keyless is done", async () => {
    const order: string[] = [];
    answer(order, () => []);
    let finish!: () => void;
    const handler = new Promise<void>((resolve) => (finish = resolve));
    sends.cc.mockImplementation(async () => {
      order.push('cc');
      await handler;
      return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'SUCCESS' } };
    });
    const userStack = withStackAccessKeys(false, () =>
      new CloudControlProvider().delete('User', 'Owner', 'AWS::IAM::User', {})
    ).catch(() => undefined);
    await vi.waitFor(() => expect(order).toContain('cc'));
    const keyStack = withStackAccessKeys(false, () =>
      new IAMAccessKeyProvider().create('Key', 'AWS::IAM::AccessKey', { UserName: 'Owner' })
    ).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).not.toContain('CreateAccessKeyCommand');
    finish();
    await Promise.all([userStack, keyStack]);
    expect(order.lastIndexOf('cc')).toBeLessThan(order.indexOf('CreateAccessKeyCommand'));
  });

  it('a key create waits until the SDK user delete, from its listing to its end, is done', async () => {
    const order: string[] = [];
    answer(order, () => []);
    const respond = sends.iam.getMockImplementation()!;
    let finish!: () => void;
    const listing = new Promise<void>((resolve) => (finish = resolve));
    sends.iam.mockImplementation(async (command: object) => {
      if (command instanceof ListAccessKeysCommand && !order.includes('ListAccessKeysCommand')) {
        order.push('ListAccessKeysCommand');
        await listing;
        return { AccessKeyMetadata: [], IsTruncated: false };
      }
      return respond(command);
    });
    const userStack = withStackAccessKeys(
      false,
      () => new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User', {}),
      bucket()
    ).catch(() => undefined);
    await vi.waitFor(() => expect(order).toContain('ListAccessKeysCommand'));
    const keyStack = withStackAccessKeys(false, () =>
      new IAMAccessKeyProvider().create('Key', 'AWS::IAM::AccessKey', { UserName: 'Owner' })
    ).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).not.toContain('CreateAccessKeyCommand');
    finish();
    await Promise.all([userStack, keyStack]);
    expect(order.indexOf('DeleteUserCommand')).toBeLessThan(order.indexOf('CreateAccessKeyCommand'));
  });

  it("a user delete never strips a key this run created before its stack saved it", async () => {
    const order: string[] = [];
    let created = false;
    answer(order, () => (created ? ['AKIARACEEXAMPLE'] : []));
    await withStackAccessKeys(false, async () => {
      await new IAMAccessKeyProvider().create('Key', 'AWS::IAM::AccessKey', { UserName: 'Owner' });
      created = true;
    });
    const result = await withStackAccessKeys(
      false,
      () => new IAMUserGroupProvider().delete('User', 'Owner', 'AWS::IAM::User', {}),
      bucket()
    );
    expect(result).toEqual(expect.objectContaining({ outcome: 'skipped' }));
    expect(order).not.toContain('DeleteAccessKeyCommand');
    expect(order).not.toContain('DeleteUserCommand');
  });
});
