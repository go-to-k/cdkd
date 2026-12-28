/**
 * go-to-k/cdkd#9582: after `cdkd drift --accept` takes AWS's removal of a declared property, the
 * baseline lacks the key. Drift then compares the key only through the record's
 * `acceptedRemovedKeys`, so setting it again outside cdkd is reported; a list stamped before the
 * template declared a key proves nothing and stays uncompared (#8224).
 */
import { describe, it, expect } from 'vite-plus/test';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import { unsetKeyRevertSplit } from '../../../src/cli/commands/drift/revert-unset-keys.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  listAcceptedDeclaredRemovals,
  stampCcUnsetKeysAtCapture,
  unsetKeysForRead,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/read-only-snapshot.generated.js';
import { readOnlyPathsFromSegments } from '../../../src/provisioning/read-only-paths.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::SNS::Topic';
const provider = new CloudControlProvider();
const DECLARED = { TopicName: 't', DisplayName: 'declared' };

/** A topic whose `DisplayName` removal `drift --accept` took. */
function accepted(): ResourceState {
  const record: ResourceState = {
    physicalId: 'arn:aws:sns:us-east-1:111111111111:t',
    resourceType: TYPE,
    properties: DECLARED,
    observedProperties: { TopicName: 't', DisplayName: 'declared' },
    provisionedBy: 'cc-api',
  };
  stampCcUnsetKeysAtCapture(record);
  const previous = record.observedProperties!;
  record.observedProperties = { TopicName: 't' };
  listAcceptedDeclaredRemovals(record, previous, new Set(['DisplayName']));
  return record;
}

async function reportedPaths(record: ResourceState, aws: Record<string, unknown>): Promise<string[]> {
  const changes = await computeDriftChanges({
    resource: record,
    logicalId: 'Topic',
    provider,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
    readOnlyPathsLookup: Promise.resolve(
      readOnlyPathsFromSegments(READ_ONLY_PATHS_SNAPSHOT.get(TYPE) ?? []).paths
    ),
  });
  return changes.map((change) => change.path);
}

describe('a declared property set again after drift --accept took its removal (#9582)', () => {
  it('records the accepted removal of a declared key only', () => {
    const record: ResourceState = {
      physicalId: 'p',
      resourceType: TYPE,
      properties: DECLARED,
      observedProperties: { TopicName: 't' },
    };
    listAcceptedDeclaredRemovals(record, {
      TopicName: 't',
      DisplayName: 'declared',
      KmsMasterKeyId: 'alias/aws/sns',
    }, new Set(['DisplayName', 'KmsMasterKeyId']));
    expect(record.acceptedRemovedKeys).toEqual(['DisplayName']);
  });

  it('records only a removal --accept took', () => {
    const record: ResourceState = {
      physicalId: 'p',
      resourceType: TYPE,
      properties: DECLARED,
      observedProperties: { TopicName: 't' },
    };
    listAcceptedDeclaredRemovals(record, { TopicName: 't', DisplayName: 'declared' }, new Set());
    expect(record.acceptedRemovedKeys).toBeUndefined();
  });

  it('records a removal --accept wrote as an own undefined', () => {
    const record: ResourceState = {
      physicalId: 'p',
      resourceType: TYPE,
      properties: DECLARED,
      observedProperties: { TopicName: 't', DisplayName: undefined },
    };
    listAcceptedDeclaredRemovals(record, { TopicName: 't', DisplayName: 'declared' }, new Set(['DisplayName']));
    expect(record.acceptedRemovedKeys).toEqual(['DisplayName']);
  });

  it('reports the key once AWS holds another value', async () => {
    expect(await reportedPaths(accepted(), { TopicName: 't', DisplayName: 'set-again' })).toEqual([
      'DisplayName',
    ]);
  });

  it('does not report the declared value, nor a key AWS still lacks', async () => {
    expect(await reportedPaths(accepted(), { TopicName: 't', DisplayName: 'declared' })).toEqual([]);
    expect(await reportedPaths(accepted(), { TopicName: 't' })).toEqual([]);
  });

  it('does not report the declared value in another spelling, nor one it cannot read', async () => {
    const spelled = accepted();
    spelled.properties = { ...DECLARED, DisplayName: 5 };
    expect(await reportedPaths(spelled, { TopicName: 't', DisplayName: '5' })).toEqual([]);
    const tagged = accepted();
    tagged.properties = { ...DECLARED, DisplayName: '{{resolve:ssm:/p}}' };
    expect(await reportedPaths(tagged, { TopicName: 't', DisplayName: 'x' })).toEqual([]);
    const masked = accepted();
    masked.properties = { ...DECLARED, DisplayName: '***' };
    expect(await reportedPaths(masked, { TopicName: 't', DisplayName: 'x' })).toEqual([]);
    const decorated = accepted();
    decorated.properties = { ...DECLARED, DisplayName: '*** banner ***' };
    // recordedSecrecyOf reads any `***` as a possible mask, so the value is left uncompared.
    expect(await reportedPaths(decorated, { TopicName: 't', DisplayName: 'x' })).toEqual([]);
  });

  it('does not report a value AWS spells its own way', async () => {
    const type = 'AWS::Batch::ComputeEnvironment';
    const record: ResourceState = {
      physicalId: 'ce',
      resourceType: type,
      properties: { Type: 'MANAGED', State: 'ENABLED' },
      observedProperties: { Type: 'MANAGED' },
      acceptedRemovedKeys: ['State'],
    };
    expect(unsetKeysForRead(type, record, { Type: 'MANAGED', State: 'enabled' }, { ccRead: true })).toEqual([]);
    expect(unsetKeysForRead(type, record, { Type: 'MANAGED', State: 'DISABLED' }, { ccRead: true })).toEqual(['State']);
  });

  it('forgets the removal once the baseline holds the key again', async () => {
    const record = accepted();
    const previous = record.observedProperties!;
    record.observedProperties = { TopicName: 't', DisplayName: 'set-again' };
    listAcceptedDeclaredRemovals(record, previous, new Set(['DisplayName']));
    expect(record.acceptedRemovedKeys).toBeUndefined();
  });

  it('keeps a list stamped before the template declared the key uncompared', async () => {
    const record = accepted();
    delete record.acceptedRemovedKeys;
    record.ccUnsetKeysAtCapture = [...record.ccUnsetKeysAtCapture!, 'DisplayName'];
    expect(await reportedPaths(record, { TopicName: 't', DisplayName: 'set-again' })).toEqual([]);
  });

  it('compares it on an SDK route whose read-back list omits the key, or has none', () => {
    const record = { ...accepted(), provisionedBy: 'sdk' as const };
    const aws = { TopicName: 't', DisplayName: 'set-again' };
    for (const keys of [['TopicName'], undefined]) {
      const read = { ccRead: false, provider: { getDriftReadbackKeys: () => keys as never } };
      expect(unsetKeysForRead(TYPE, record, aws, read)).toEqual(['DisplayName']);
    }
  });

  it('hands the key to the revert as an unset key, never ignoring it', () => {
    const record = accepted();
    const aws = { TopicName: 't', DisplayName: 'set-again' };
    const split = unsetKeyRevertSplit(
      TYPE,
      record,
      [{ path: 'DisplayName', stateValue: undefined, awsValue: 'set-again' }],
      aws
    );
    expect([...split.reset, ...split.refused]).toContain('DisplayName');
  });
});
