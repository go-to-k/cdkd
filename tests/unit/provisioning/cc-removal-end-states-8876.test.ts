/**
 * go-to-k/cdkd#8876: removals on the Cloud Control route that ended in a different state from
 * CloudFormation. Each `it` states what the request (or the plan) must be for the measured end
 * state; the create-only carry is generated over every type whose snapshot names a nested
 * create-only member.
 */
import { describe, expect, it } from 'vite-plus/test';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import {
  REMOVED_OBJECT_CARRY,
  carriedLivePaths,
  nestedCreateOnlyGaps,
  withCarriedCreateOnlyMembers,
  withMeasuredRemovedObjects,
  writesTopLevelObject,
} from '../../../src/provisioning/cc-nested-create-only-patch.js';
import {
  hasCcReadBackDefaultPaths,
  withCcReadBackDefaultRemovals,
} from '../../../src/provisioning/cc-read-back-default-paths.js';
import {
  CC_TOP_LEVEL_REMOVALS,
  ccKeptRemovalKeysToOmit,
  findCcTopLevelRemovalRefusals,
} from '../../../src/provisioning/cc-top-level-removals.js';
import {
  classifyCcRemovals,
  keptRemovalWarning,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

function setAt(root: Bag, path: readonly string[], value: unknown): void {
  let node = root;
  for (const segment of path.slice(0, -1)) node = (node[segment] ??= {}) as Bag;
  node[path[path.length - 1]!] = value;
}

const send = (type: string, patch: JsonPatchOp[], previous: Bag, live: Bag): JsonPatchOp[] => {
  const paths = CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? [];
  const written = withMeasuredRemovedObjects(patch, previous, type);
  if (!writesTopLevelObject(written)) return written;
  const gaps = nestedCreateOnlyGaps(written, paths);
  return withCarriedCreateOnlyMembers(written, gaps, live);
};

/** Every updatable top-level property holding a create-only member at a fixed path. */
const holders = [...CREATE_ONLY_PATHS_SNAPSHOT].flatMap(([type, paths]) => {
  const whole = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
  const byKey = new Map<string, Array<readonly string[]>>();
  for (const path of paths) {
    if (path.length < 2 || whole.has(path[0]!)) continue;
    byKey.set(path[0]!, [...(byKey.get(path[0]!) ?? []), path]);
  }
  return [...byKey]
    .filter(([, under]) => under.every((p) => !p.includes('*')))
    .filter(([key]) => !Object.hasOwn(REMOVED_OBJECT_CARRY[type] ?? {}, key))
    .map(([key, under]) => ({ type, key, under }));
});

describe('a removed object that holds create-only members (#8876)', () => {
  it('covers a population that is not empty', () => {
    expect(holders.length).toBeGreaterThanOrEqual(70);
    expect(holders.some((h) => h.type === 'AWS::MSK::Cluster' && h.key === 'EncryptionInfo')).toBe(
      true
    );
  });

  it.each(holders)('$type.$key keeps only what AWS filled in', ({ type, key, under }) => {
    const previous: Bag = { [key]: { Writable: 'old' } };
    const live: Bag = { [key]: { Writable: 'old' } };
    const leaves = under.filter((p) => !under.some((q) => q !== p && p.every((s, i) => q[i] === s)));
    for (const path of leaves) setAt(live, path, 'aws');
    const expected: Bag = {};
    for (const [, ...rest] of leaves) setAt(expected, rest, 'aws');
    const patch: JsonPatchOp[] = [{ op: 'remove', path: `/${key}` }];
    const sent = send(type, patch, previous, live);
    expect(sent).toEqual([{ op: 'replace', path: `/${key}`, value: expected }]);
    expect(carriedLivePaths(sent[0]!)?.length).toBeGreaterThanOrEqual(leaves.length);
    // Nothing filled in: the plain removal stays.
    expect(send(type, patch, previous, { [key]: { Writable: 'old' } })).toEqual(patch);
    // The template declared one: its removal replaces the resource, so cdkd carries nothing.
    const declared = structuredClone(previous);
    setAt(declared, leaves[0]!, 'mine');
    expect(send(type, patch, declared, live)).toEqual(patch);
  });

  it('carries the rest of a nested object the update drops', () => {
    const previous = {
      EncryptionInfo: { EncryptionInTransit: { ClientBroker: 'TLS_PLAINTEXT' }, Other: 1 },
    };
    const live = {
      EncryptionInfo: {
        EncryptionAtRest: { DataVolumeKMSKeyId: 'key' },
        EncryptionInTransit: { ClientBroker: 'TLS_PLAINTEXT', InCluster: true },
      },
    };
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/EncryptionInfo/EncryptionInTransit' }];
    expect(send('AWS::MSK::Cluster', patch, previous, live)).toEqual([
      { op: 'replace', path: '/EncryptionInfo/EncryptionInTransit', value: { InCluster: true } },
    ]);
  });

  it('asks for no read on a removal of anything else', () => {
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/EnhancedMonitoring' }];
    expect(writesTopLevelObject(withMeasuredRemovedObjects(patch, {}, 'AWS::MSK::Cluster'))).toBe(
      false
    );
  });
});

describe('AWS::Connect::User PhoneConfig (#8876)', () => {
  const type = 'AWS::Connect::User';
  const copies = {
    AfterContactWorkConfigs: [{ Channel: 'VOICE' }],
    AutoAcceptConfigs: [{ Channel: 'VOICE', AutoAccept: true }],
    PersistentConnectionConfigs: [{ Channel: 'VOICE' }],
    PhoneNumberConfigs: [{ Channel: 'VOICE' }],
  };
  const live = { Username: 'u', PhoneConfig: { PhoneType: 'SOFT_PHONE' }, ...copies };
  const removal: JsonPatchOp[] = [{ op: 'remove', path: '/PhoneConfig' }];
  const removed = (patch: JsonPatchOp[], desired: Bag): string[] =>
    withCcReadBackDefaultRemovals(type, patch, desired, live)
      .filter((op) => op.op === 'remove')
      .map((op) => op.path)
      .sort();

  it('drops the per-channel copies the handler would send over the removal', () => {
    expect(removed(removal, { Username: 'u' })).toEqual(
      [...Object.keys(copies).map((key) => `/${key}`), '/PhoneConfig'].sort()
    );
    expect(removed([{ op: 'remove', path: '/PhoneConfig/AutoAccept' }], {})).toContain(
      '/AutoAcceptConfigs'
    );
  });

  it('keeps a copy the template declares, and every copy on another update', () => {
    expect(removed(removal, { AutoAcceptConfigs: copies.AutoAcceptConfigs })).not.toContain(
      '/AutoAcceptConfigs'
    );
    expect(removed([{ op: 'replace', path: '/Username', value: 'v' }], {})).toEqual([]);
    expect(removed([{ op: 'replace', path: '/PhoneConfigOther', value: 'v' }], {})).toEqual([]);
  });
});

describe('AWS::EMRServerless::Application ImageConfiguration (#8876)', () => {
  it('leaves the removal out of the update, as CloudFormation keeps the image', () => {
    const type = 'AWS::EMRServerless::Application';
    const image = { ImageConfiguration: { ImageUri: 'repo:v1' } };
    expect([...ccKeptRemovalKeysToOmit(type, {}, image)]).toEqual(['ImageConfiguration']);
    expect([...ccKeptRemovalKeysToOmit(type, { ImageConfiguration: {} }, image)]).toEqual([]);
  });
});

describe('AWS::Kinesis::Stream StreamModeDetails (#8876)', () => {
  const type = 'AWS::Kinesis::Stream';
  const mode = (StreamMode: string) => ({ StreamModeDetails: { StreamMode } });
  const refused = (before: Bag, after: Bag, cc = true): string[] =>
    findCcTopLevelRemovalRefusals({
      routesToCloudControl: () => cc,
      stateResources: {
        R: { physicalId: 'p', resourceType: type, properties: before, attributes: {}, dependencies: [] },
      },
      changes: new Map([
        [
          'R',
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: type,
            currentProperties: before,
            desiredProperties: after,
            propertyChanges: [...new Set([...Object.keys(before), ...Object.keys(after)])].map(
              (path) => ({
                path,
                oldValue: before[path],
                newValue: after[path],
                requiresReplacement: false,
              })
            ),
          },
        ],
      ]) as never,
    }).map((r) => r.property);

  it('refuses it only from on-demand, without a shard count, through Cloud Control', () => {
    expect(refused(mode('ON_DEMAND'), {})).toEqual(['StreamModeDetails']);
    expect(refused(mode('ON_DEMAND'), { ShardCount: 4 })).toEqual([]);
    expect(refused(mode('PROVISIONED'), {})).toEqual([]);
    expect(refused(mode('ON_DEMAND'), mode('PROVISIONED'))).toEqual([]);
    expect(refused(mode('ON_DEMAND'), {}, false)).toEqual([]);
  });

  it('a rollback judges the mode the stream has now', () => {
    const keep = (from: Bag, restored: Bag): string[] =>
      classifyCcRemovals(type, restored, from, CC_TOP_LEVEL_REMOVALS, [], true).keep;
    expect(keep(mode('ON_DEMAND'), {})).toEqual(['StreamModeDetails']);
    expect(keep(mode('ON_DEMAND'), { ShardCount: 1 })).toEqual([]);
    expect(keep(mode('PROVISIONED'), {})).toEqual([]);
    expect(keptRemovalWarning('S', type, 'StreamModeDetails')).toContain(
      'a Cloud Control deploy of a template without StreamModeDetails is refused while it omits ShardCount too.'
    );
  });
});

describe('AWS::SSM::Document VersionName (#8876)', () => {
  const type = 'AWS::SSM::Document';
  const live = { Content: { description: 'a' }, VersionName: 'v1', Tags: [] };

  it('leaves the removal out, as CloudFormation keeps the name', () => {
    expect([...ccKeptRemovalKeysToOmit(type, {}, { VersionName: 'v1' })]).toEqual(['VersionName']);
  });

  it('drops the old name from a new version only, and reads the model only for that', () => {
    const content: JsonPatchOp[] = [{ op: 'replace', path: '/Content', value: { description: 'b' } }];
    const tags: JsonPatchOp[] = [{ op: 'add', path: '/Tags', value: [] }];
    expect(withCcReadBackDefaultRemovals(type, content, {}, live)).toEqual([
      ...content,
      { op: 'remove', path: '/VersionName' },
    ]);
    expect(withCcReadBackDefaultRemovals(type, content, { VersionName: 'v2' }, live)).toEqual(content);
    expect(withCcReadBackDefaultRemovals(type, tags, {}, live)).toEqual(tags);
    expect(hasCcReadBackDefaultPaths(type, tags)).toBe(false);
    expect(hasCcReadBackDefaultPaths(type, content)).toBe(true);
    expect(hasCcReadBackDefaultPaths(type, content, { VersionName: 'v2' })).toBe(false);
    expect(hasCcReadBackDefaultPaths('AWS::Connect::User', tags)).toBe(true);
  });
});
