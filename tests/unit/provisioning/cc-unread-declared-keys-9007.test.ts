/**
 * go-to-k/cdkd#9007: Cloud Control applies a patch to a read model that can lack a declared
 * property, so the handler acts without it. A measured key goes out with the update that turns its
 * feature on; any other key cdkd proved omitted is named in a warning, decided from the model this
 * update read, never re-sent and never with its value.
 */
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  retryDebugLogs,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import {
  CC_READ_MODEL_OMITTED_LEFT_OUT,
  isUnusedFeatureSetting,
} from '../../../src/provisioning/cc-read-model-omitted-enablers.js';
import {
  unreadDeclaredKeys,
  unreadKeyIsAccountedFor,
} from '../../../src/provisioning/cc-unread-declared-keys.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';
import { withoutLiveHeldRemovals } from '../../../src/provisioning/cc-live-held-removals.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import {
  TOP_LEVEL_DEFAULTS,
  TOP_LEVEL_PROPERTIES,
} from '../../../src/provisioning/top-level-required.generated.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import type { ResourceState } from '../../../src/types/state.js';

const RS = 'AWS::Redshift::Cluster';
const TAGS: JsonPatchOp = { op: 'add', path: '/Tags', value: [{ Key: 'a', Value: '2' }] };
const DESIRED = {
  ClusterIdentifier: 'c',
  DestinationRegion: 'us-east-2',
  SnapshotCopyGrantName: 'grant',
  SnapshotCopyRetentionPeriod: 3,
  SnapshotCopyManual: true,
};

async function update(args: {
  desired: Record<string, unknown>;
  live: Record<string, unknown> | undefined;
  patch?: JsonPatchOp[];
  proven?: string[];
  type?: string;
  readBack?: boolean;
}): Promise<{ sent: string[]; warned: string[] }> {
  const warned: string[] = [];
  let sent: string[] = [];
  await sendWithEmptyKeyRetry({
    patch: args.patch ?? [TAGS],
    desired: args.desired,
    resourceType: args.type ?? RS,
    removable: () => Promise.resolve(() => false),
    desiredIsReadBack: args.readBack === true,
    retryNamedUndeclaredMembers: args.readBack !== true,
    provenOmitted: args.proven,
    send: (patch) => {
      sent = patch.map((op) => op.path);
      return Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(args.live),
    ...retryDebugLogs('R', () => undefined, (line) => warned.push(line)),
  });
  return { sent, warned };
}

describe('Redshift snapshot copy grant (#9007)', () => {
  const OMITTED = [
    'DestinationRegion',
    'SnapshotCopyGrantName',
    'SnapshotCopyManual',
    'SnapshotCopyRetentionPeriod',
  ];

  it('goes out with the unrelated update that turns copying on, and nothing warns', async () => {
    const out = await update({ desired: DESIRED, live: { ClusterIdentifier: 'c' }, proven: OMITTED });
    expect(out.sent).toEqual([
      '/Tags',
      '/DestinationRegion',
      '/SnapshotCopyRetentionPeriod',
      '/SnapshotCopyGrantName',
    ]);
    expect(out.warned).toEqual([]);
  });

  it('goes out when the patch itself adds DestinationRegion back', async () => {
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/DestinationRegion', value: 'us-east-2' }];
    const out = await update({ desired: DESIRED, live: { ClusterIdentifier: 'c' }, patch });
    expect(out.sent).toEqual([
      '/DestinationRegion',
      '/SnapshotCopyRetentionPeriod',
      '/SnapshotCopyGrantName',
    ]);
    expect(out.warned).toEqual([]);
  });

  it('stays quiet once the live model holds the grant, however stale the record is', async () => {
    const { SnapshotCopyManual: _manual, ...live } = DESIRED;
    const out = await update({ desired: DESIRED, live, proven: OMITTED });
    expect(out).toEqual({ sent: ['/Tags'], warned: [] });
  });

  it.each([[{}], [{ SnapshotCopyGrantName: '' }]])(
    'warns, sending no grant, when the Region added back is the one a copy without it goes to (%j)',
    async (grant) => {
      const live = { DestinationRegion: 'us-east-2', ...grant };
      const patch: JsonPatchOp[] = [{ op: 'add', path: '/DestinationRegion', value: 'us-east-2' }];
      const out = await update({ desired: DESIRED, live, patch });
      expect(out.sent).toEqual(['/DestinationRegion']);
      expect(out.warned.join()).toContain('SnapshotCopyGrantName is declared but not in effect');
      const moved = await update({ desired: DESIRED, live: { ...live, DestinationRegion: 'x' }, patch });
      expect(moved.sent).toContain('/SnapshotCopyGrantName');
      expect(moved.warned).toEqual([]);
    }
  );

  it('names the grant, never a value, when the copy runs under another one', async () => {
    const live = { ...DESIRED, SnapshotCopyGrantName: 'held-7f3' };
    const desired = { ...DESIRED, SnapshotCopyGrantName: 'wanted-9c1' };
    const grantOp: JsonPatchOp = { op: 'add', path: '/SnapshotCopyGrantName', value: 'wanted-9c1' };
    for (const patch of [[TAGS], [grantOp]]) {
      const { sent, warned } = await update({ desired, live, patch, proven: OMITTED });
      expect(sent).toEqual(patch.map((op) => op.path));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('SnapshotCopyGrantName is declared but not in effect');
      expect(warned[0]).not.toContain('held-7f3');
      expect(warned[0]).not.toContain('wanted-9c1');
    }
  });

  it.each([[{}], [{ SnapshotCopyGrantName: 'other-grant' }]])(
    'sends the declared grant when the copy moves to another Region (%j)',
    async (grant) => {
      const patch: JsonPatchOp[] = [{ op: 'add', path: '/DestinationRegion', value: 'us-east-2' }];
      const live = { DestinationRegion: 'us-west-1', ...grant };
      const out = await update({ desired: DESIRED, live, patch });
      expect(out.sent).toContain('/SnapshotCopyGrantName');
      expect(out.warned).toEqual([]);
    }
  );

  it('takes a grant Redshift reports in lower case for the declared one', async () => {
    const desired = { ...DESIRED, SnapshotCopyGrantName: 'MyGrant' };
    const live = { ...DESIRED, SnapshotCopyGrantName: 'mygrant' };
    expect(await update({ desired, live, proven: OMITTED })).toEqual({ sent: ['/Tags'], warned: [] });
    const patch: JsonPatchOp[] = [{ op: 'add', path: '/DestinationRegion', value: 'us-east-2' }];
    const moved = await update({ desired, live: { ...live, DestinationRegion: 'us-west-1' }, patch });
    expect(moved).toEqual({ sent: ['/DestinationRegion'], warned: [] });
    const other = { ...live, SnapshotCopyGrantName: 'mygrant2' };
    expect((await update({ desired, live: other, proven: OMITTED })).warned).toHaveLength(1);
  });

  it('reads an empty live DestinationRegion as a copy that is off', async () => {
    const live = { DestinationRegion: '', SnapshotCopyGrantName: '' };
    const out = await update({ desired: DESIRED, live, proven: OMITTED });
    expect(out.sent).toEqual([
      '/Tags',
      '/DestinationRegion',
      '/SnapshotCopyRetentionPeriod',
      '/SnapshotCopyGrantName',
    ]);
    expect(out.warned).toEqual([]);
    const off = { ...DESIRED, DestinationRegion: '' };
    expect(await update({ desired: off, live, proven: OMITTED })).toEqual({ sent: ['/Tags'], warned: [] });
  });

  it('says nothing about the grant while the template leaves the copy off', async () => {
    const { DestinationRegion: _region, ...desired } = DESIRED;
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/DestinationRegion' }];
    const live = { DestinationRegion: 'us-east-2' };
    expect((await update({ desired, live, patch, proven: OMITTED })).warned).toEqual([]);
    expect((await update({ desired, live: {}, proven: OMITTED })).warned).toEqual([]);
  });

  it('names the steps when copying already runs without the declared grant', async () => {
    const live = { DestinationRegion: 'us-east-2', SnapshotCopyRetentionPeriod: 3 };
    const { sent, warned } = await update({ desired: DESIRED, live, proven: OMITTED });
    expect(sent).toEqual(['/Tags']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('SnapshotCopyGrantName is declared but not in effect');
    expect(warned[0]).toContain('remove only DestinationRegion from the template and deploy');
    const { SnapshotCopyGrantName: _grant, ...without } = DESIRED;
    expect((await update({ desired: without, live, proven: OMITTED })).warned).toEqual([]);
  });
});

describe('a declared key no measurement covers (#9007)', () => {
  const type = 'AWS::Athena::DataCatalog';
  const desired = { Name: 'c', ConnectionType: 'hunter2-secret' };
  const proven = ['ConnectionType'];

  it('is not re-sent; the warning names it and never its value', async () => {
    const { sent, warned } = await update({ type, desired, live: { Name: 'c' }, proven });
    expect(sent).toEqual(['/Tags']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('goes out without the declared ConnectionType');
    expect(warned[0]).toContain('check ConnectionType on the resource in AWS');
    expect(warned[0]).not.toContain('hunter2');
  });

  it.each([
    ['the live model holds it', { live: { Name: 'c', ConnectionType: 'x' }, proven }],
    ['no own write proved the omission', { live: { Name: 'c' } }],
    ['the model could not be read', { live: undefined, proven }],
    [
      'the patch writes it',
      { live: { Name: 'c' }, proven, patch: [{ op: 'add', path: '/ConnectionType', value: 'x' }] },
    ],
    ['the bag is a drift --revert read-back', { live: { Name: 'c' }, proven, readBack: true }],
  ] as const)('does not warn when %s', async (_name, args) => {
    const out = await update({
      type,
      desired,
      ...args,
      proven: 'proven' in args ? [...args.proven] : undefined,
      patch: 'patch' in args ? ([...args.patch] as JsonPatchOp[]) : undefined,
    });
    expect(out.warned).toEqual([]);
  });

  it('is quiet in every shape AWS was measured to never hold the key in, and warns outside it', async () => {
    let shapes = 0;
    for (const [t, rows] of CC_TOP_LEVEL_REMOVALS) {
      for (const [key, { onlyWhileValue: shape }] of Object.entries(rows)) {
        if (shape === undefined || unreadKeyIsAccountedFor(t, key, { [shape.property]: 'other' })) continue;
        shapes++;
        const args = { type: t, live: {}, proven: [key] };
        const inShape = [
          ...shape.values.map((value) => ({ [shape.property]: value })),
          ...(shape.orUndeclared ? [{}] : []),
        ];
        for (const sibling of inShape) {
          const { warned } = await update({ ...args, desired: { ...sibling, [key]: 'x' } });
          expect(warned, `${t}.${key}`).toEqual([]);
        }
        const outside = { [shape.property]: 'other', [key]: 'x' };
        expect((await update({ ...args, desired: outside })).warned.join(), `${t}.${key}`).toContain(key);
      }
    }
    expect(shapes).toBeGreaterThanOrEqual(3);
  });

  it('warns once per update() call, and not when the deadline stops the send', async () => {
    const proven = ['ConnectionType', 'Parameters'];
    const desired = { Name: 'c', ConnectionType: 'a', Parameters: { b: 'c' } };
    const warned: string[] = [];
    const owner = {};
    const send = (): Promise<string> =>
      sendWithEmptyKeyRetry({
        patch: [TAGS],
        desired,
        resourceType: type,
        removable: () => Promise.resolve(() => false),
        retryNamedUndeclaredMembers: true,
        provenOmitted: proven,
        send: () => Promise.resolve('ok'),
        readLiveModel: async () => {
          if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
          return { Name: 'c', ...shown };
        },
        ...retryDebugLogs('R', () => undefined, (line) => warned.push(line), owner),
      });
    let slow = 0;
    let shown = {};
    await send();
    await send();
    expect(warned).toHaveLength(1);
    // The re-run's read shows one of the keys: the other was named already.
    shown = { Parameters: { b: 'c' } };
    await send();
    expect(warned).toHaveLength(1);
    warned.length = 0;
    slow = 60;
    let inner: Promise<unknown> = Promise.resolve();
    const other = { ...retryDebugLogs('R2', () => undefined, (line) => warned.push(line)) };
    await expect(
      withResourceDeadline(
        () =>
          (inner = sendWithEmptyKeyRetry({
            patch: [TAGS],
            desired,
            resourceType: type,
            removable: () => Promise.resolve(() => false),
            retryNamedUndeclaredMembers: true,
            provenOmitted: proven,
            send: () => Promise.resolve('ok'),
            readLiveModel: () => new Promise((resolve) => setTimeout(() => resolve({ Name: 'c' }), slow)),
            ...other,
          })) as Promise<string>,
        { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('timed out') }
      )
    ).rejects.toThrow('timed out');
    await inner.catch(() => undefined);
    expect(warned).toEqual([]);
  });

  it('names a disabled setting only where the default is on', async () => {
    const [on] = [...TOP_LEVEL_DEFAULTS].flatMap(([t, defaults]) =>
      Object.keys(defaults)
        .filter((k) => defaults[k] === true && !unreadKeyIsAccountedFor(t, k, {}))
        .map((k) => [t, k] as const)
    );
    const [t, key] = on!;
    const args = { type: t, live: {}, proven: [key] };
    expect((await update({ ...args, desired: { [key]: false } })).warned.join()).toContain(key);
    expect((await update({ ...args, desired: { [key]: true } })).warned).toEqual([]);
    expect((await update({ type, live: {}, proven, desired: { ConnectionType: 'False' } })).warned).toEqual([]);
  });

  it('every row left out on purpose names a real property and never warns', () => {
    for (const [rowType, keys] of Object.entries(CC_READ_MODEL_OMITTED_LEFT_OUT)) {
      for (const key of keys) {
        expect(TOP_LEVEL_PROPERTIES.get(rowType), `${rowType}.${key}`).toContain(key);
        expect(unreadKeyIsAccountedFor(rowType, key, {}), `${rowType}.${key}`).toBe(true);
      }
    }
  });

  it('for any type and state: each proven, lost key is either sent or named, once', async () => {
    const types = [...TOP_LEVEL_PROPERTIES.keys()];
    let named = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...types).chain((t) =>
          fc.record({
            t: fc.constant(t),
            states: fc.array(
              fc.record({
                key: fc.constantFrom(...TOP_LEVEL_PROPERTIES.get(t)!, 'Zz'),
                declared: fc.boolean(),
                live: fc.boolean(),
                proven: fc.boolean(),
              }),
              { minLength: 1, maxLength: 8 }
            ),
          })
        ),
        async ({ t, states }) => {
          const byKey = new Map(states.map((s) => [s.key, s]));
          byKey.delete('Tags');
          const pick = (f: 'declared' | 'live'): Record<string, unknown> =>
            Object.fromEntries([...byKey].filter(([, s]) => s[f]).map(([k]) => [k, `v-${k}`]));
          const desired = pick('declared');
          const live = pick('live');
          const proven = [...byKey].filter(([, s]) => s.proven).map(([k]) => k);
          const { sent, warned } = await update({ type: t, desired, live, proven });
          const text = warned.join('\n');
          expect(text).not.toContain('v-');
          for (const [key, s] of byKey) {
            if (!s.declared || s.live || !s.proven || unreadKeyIsAccountedFor(t, key, desired)) continue;
            if (isUnusedFeatureSetting(t, key, desired)) continue;
            const isSent = sent.includes(`/${key}`);
            const isNamed = new RegExp(`\\b${key}\\b`).test(text);
            expect(isSent || isNamed, `${t}.${key}`).toBe(true);
            if (isNamed) named++;
          }
          const lost = unreadDeclaredKeys({
            resourceType: t,
            patch: sent.map((path): JsonPatchOp => ({ op: 'add', path, value: 1 })),
            desired,
            live,
            provenOmitted: proven,
          });
          for (const key of lost) expect(Object.hasOwn(live, key)).toBe(false);
        }
      ),
      { numRuns: 400 }
    );
    expect(named).toBeGreaterThan(20);
  });
});

describe('a removal refused on a stale recorded omission (#9007)', () => {
  const records = { R: { physicalId: 'c', resourceType: RS } as unknown as ResourceState };
  const row = {
    logicalId: 'R',
    resourceType: RS,
    property: 'SnapshotCopyGrantName',
    readbackOmitted: true as const,
  };
  const other = { ...row, property: 'SnapshotCopyManual' };

  it('is dropped when the live model holds the key, reading the resource once', async () => {
    let reads = 0;
    const out = await withoutLiveHeldRemovals([row, other], records, () => {
      reads++;
      return Promise.resolve({ SnapshotCopyGrantName: 'grant' });
    });
    expect(out).toEqual([other]);
    expect(reads).toBe(1);
  });

  it('stays when the live value is empty, and hands the read a log that prints no id', async () => {
    const lines: string[] = [];
    const withheld: Array<boolean | undefined> = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)));
    for (const SnapshotCopyGrantName of ['', undefined]) {
      const out = await withoutLiveHeldRemovals([row], records, (_type, id, log) => {
        for (const level of ['debug', 'info', 'warn', 'error'] as const) log[level](id);
        withheld.push(log.withheld);
        return Promise.resolve({ SnapshotCopyGrantName });
      });
      expect(out).toEqual([row]);
    }
    expect(withheld).toEqual([true, true]);
    expect(lines).toEqual([]);
    vi.restoreAllMocks();
  });

  it('stays when the read fails, answers nothing, or throws at once', async () => {
    const reads = [
      () => Promise.reject(new Error('denied')),
      () => Promise.resolve(undefined),
      () => {
        throw new Error('no provider');
      },
    ];
    for (const read of reads) {
      expect(await withoutLiveHeldRemovals([row], records, read)).toEqual([row]);
    }
  });

  it('never reads for, nor drops, a write-only refusal or one CloudFormation fails', async () => {
    const mfa = {
      ...row,
      resourceType: 'AWS::IAM::VirtualMFADevice',
      property: 'Tags',
    };
    const { readbackOmitted: _omitted, ...writeOnly } = { ...row, property: 'MasterUserPassword' };
    const read = (): Promise<Record<string, unknown>> => {
      throw new Error('read');
    };
    const held = (): Promise<Record<string, unknown>> =>
      Promise.resolve({ Tags: [], MasterUserPassword: 'x' });
    expect(await withoutLiveHeldRemovals([writeOnly, mfa], records, read)).toEqual([writeOnly, mfa]);
    expect(await withoutLiveHeldRemovals([writeOnly, mfa], records, held)).toEqual([writeOnly, mfa]);
  });
});
