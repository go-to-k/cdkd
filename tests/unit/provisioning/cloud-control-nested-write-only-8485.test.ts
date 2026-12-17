import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    // DescribeType for write-only property resolution on the update path.
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

/**
 * go-to-k/cdkd#8485 at the wire: an UNCHANGED key that is write-only only
 * through a nested member, and whose value holds none, stays out of a
 * Tags-only Cloud Control patch once the record's snapshot shows the read
 * model returns it. Every other case re-adds it, as #809 does.
 */

type PatchOp = { op: string; path: string; value?: unknown };
type Bag = Record<string, unknown>;

// The S3 bucket's shape under a type with no kept-when-omitted row: since
// #8485 measured `AWS::S3::Bucket`, its row omits the key whatever this file's
// conditions (cloud-control-nested-write-only-rows-8485.test.ts).
const TYPE = 'AWS::S3Express::DirectoryBucket';
const SCHEMA = JSON.stringify({
  writeOnlyProperties: [
    '/properties/LifecycleConfiguration/Rules/*/ExpiredObjectDeleteMarker',
    '/properties/LifecycleConfiguration/Rules/*/NoncurrentVersionExpirationInDays',
    '/properties/AccessControl',
  ],
});
const TAGS_A = [{ Key: 'k', Value: 'a' }];
const TAGS_B = [{ Key: 'k', Value: 'b' }];
const RULES = { Rules: [{ Id: 'r', Status: 'Enabled', ExpirationInDays: 30 }] };
const MARKER_RULES = { Rules: [{ Id: 'r', Status: 'Enabled', ExpiredObjectDeleteMarker: true }] };
// The read model's own spelling: it need not equal the template's.
const OBSERVED = { LifecycleConfiguration: { Rules: [{ Id: 'r', Status: 'Enabled', ExpirationInDays: 30, Prefix: '' }] } };

function patches(): PatchOp[][] {
  return mockCloudControlSend.mock.calls
    .map((c) => c[0] as { constructor: { name: string }; input: { PatchDocument?: string } })
    .filter((c) => c.constructor.name === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as PatchOp[]);
}

describe('a key write-only only through a nested member it does not hold (go-to-k/cdkd#8485)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    clearWriteOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: SCHEMA });
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'UpdateResourceCommand') return Promise.resolve({ ProgressEvent: { RequestToken: 't' } });
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'b-1' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  });

  const update = (desired: Bag, previous: Bag, context?: Bag) =>
    provider.update('Bucket', 'b-1', TYPE, desired, previous, context as never);

  it('a Tags-only deploy leaves the unchanged LifecycleConfiguration out', async () => {
    await update(
      { LifecycleConfiguration: RULES, Tags: TAGS_B },
      { LifecycleConfiguration: RULES, Tags: TAGS_A },
      { observedBeforeUpdate: OBSERVED }
    );
    expect(patches()).toEqual([[{ op: 'add', path: '/Tags', value: TAGS_B }]]);
  });

  it('re-adds it without a snapshot (a rollback replay, an older record)', async () => {
    await update({ LifecycleConfiguration: RULES, Tags: TAGS_B }, { LifecycleConfiguration: RULES, Tags: TAGS_A });
    expect(patches()[0]).toContainEqual({ op: 'add', path: '/LifecycleConfiguration', value: RULES });
  });

  it('re-adds it when the snapshot lacks it, or the record proves the read model omits it', async () => {
    await update(
      { LifecycleConfiguration: RULES, Tags: TAGS_B },
      { LifecycleConfiguration: RULES, Tags: TAGS_A },
      { observedBeforeUpdate: { Tags: TAGS_A } }
    );
    await update(
      { LifecycleConfiguration: RULES, Tags: TAGS_B },
      { LifecycleConfiguration: RULES, Tags: TAGS_A },
      { observedBeforeUpdate: OBSERVED, readModelOmittedKeys: ['LifecycleConfiguration'] }
    );
    for (const patch of patches()) {
      expect(patch).toContainEqual({ op: 'add', path: '/LifecycleConfiguration', value: RULES });
    }
    expect(patches()).toHaveLength(2);
  });

  it('re-adds a value holding a nested write-only member: the read lacks it', async () => {
    await update(
      { LifecycleConfiguration: MARKER_RULES, Tags: TAGS_B },
      { LifecycleConfiguration: MARKER_RULES, Tags: TAGS_A },
      { observedBeforeUpdate: OBSERVED }
    );
    expect(patches()[0]).toContainEqual({ op: 'add', path: '/LifecycleConfiguration', value: MARKER_RULES });
  });

  it('a changed value goes out whole, as before', async () => {
    const changed = { Rules: [{ Id: 'r', Status: 'Enabled', ExpirationInDays: 60 }] };
    await update(
      { LifecycleConfiguration: changed, Tags: TAGS_A },
      { LifecycleConfiguration: RULES, Tags: TAGS_A },
      { observedBeforeUpdate: OBSERVED }
    );
    expect(patches()).toEqual([[{ op: 'add', path: '/LifecycleConfiguration', value: changed }]]);
  });

  it('a top-level write-only key is still re-added', async () => {
    await update(
      { AccessControl: 'Private', Tags: TAGS_B },
      { AccessControl: 'Private', Tags: TAGS_A },
      { observedBeforeUpdate: { AccessControl: 'Private' } }
    );
    expect(patches()[0]).toContainEqual({ op: 'add', path: '/AccessControl', value: 'Private' });
  });
});
