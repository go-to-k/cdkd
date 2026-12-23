import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { declaredCreateKey } from '../../../src/provisioning/cloud-control/create-held-key.js';
import { readOnlyIdentifierPaths } from '../../../src/provisioning/cloud-control/declared-read-only.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { UNREVIEWED_HELD_KEY_TYPES } from '../../../src/provisioning/unreviewed-safety.generated.js';
import {
  deployStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { isRefusedBeforeApplying } from '../../../src/deployment/prior-attempt-scope.js';
import { isMarkedNonRetryable, isNameCollisionErrorFrom } from '../../../src/deployment/retryable-errors.js';
import type { ResourceState } from '../../../src/types/state.js';

const send = vi.fn();
const log = vi.fn();
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudControl: { send } }),
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ child: () => ({ debug: log, info: log, warn: log, error: log }) }),
}));
vi.mock('../../../src/provisioning/read-only-properties.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/read-only-properties.js')>()),
  getTopLevelDeployAttributeNames: async () => new Set<string>(),
}));

const type = 'AWS::Logs::LogGroup';
const key = 'secret-name-8310';
function record(resourceType = type, physicalId = key): ResourceState {
  return { resourceType, physicalId, properties: {} };
}

function reply(status: 'SUCCESS' | 'FAILED', identifier = key): void {
  send.mockResolvedValueOnce({ ProgressEvent: { RequestToken: 'request-token' } });
  send.mockResolvedValueOnce({
    ProgressEvent: {
      Operation: 'CREATE',
      OperationStatus: status,
      Identifier: identifier,
      ...(status === 'FAILED' && { ErrorCode: 'InternalFailure', StatusMessage: 'failed' }),
    },
  });
}

describe('Cloud Control creates on held keys (#8310)', () => {
  let provider: CloudControlProvider;
  beforeEach(() => {
    provider = new CloudControlProvider();
    vi.spyOn(provider, 'mergeSparseModelReadback').mockResolvedValue({});
    vi.spyOn(provider, 'enrichResourceAttributes').mockResolvedValue({});
    vi.spyOn(provider, 'delete').mockResolvedValue(undefined);
  });

  it.each([
    [{ segments: null }, 'rollback journal could not be read'],
    [{ state: { orphans: [null] as never } }, 'unreadable orphan records'],
  ] as const)('refuses before any write with incomplete history %j', async (history, message) => {
    const view = deployStackRecordsView({}, {}, new Set(), undefined, undefined, undefined, undefined, undefined, history);
    await withStackRecords(view, async () => {
      for (const properties of [{}, { LogGroupName: key }]) {
        expect(() => provider.refuseCreate('New', type, properties)).toThrow(message);
        const error: unknown = await provider.create('New', type, properties).catch((failure: unknown) => failure);
        expect(String(error)).toContain(message);
        expect(isRefusedBeforeApplying(error, 'New')).toBe(true);
        expect(isMarkedNonRetryable(error)).toBe(true);
      }
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('checks every unreviewed type on either outcome and every complete key before sending', async () => {
    let assigned = 0;
    // Each read is a minute later, so the spacing of a rate-limited type (#9027) never waits.
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => (clock += 100_000));
    onTestFinished(() => now.mockRestore());
    for (const [resourceType, fields] of UNREVIEWED_HELD_KEY_TYPES) {
      // Use a real zone/type boundary so the canonical DNS name can be
      // recovered from a returned ID as well as the declared fields.
      const parts = resourceType === 'AWS::Route53::RecordSet'
        ? [key + '.example', 'ZABC', 'A', 'Blue']
        : fields.map((_, index) => key + index);
      const id = parts.join('|') || key;
      const resources = { Held: record(resourceType, id) };
      const view = deployStackRecordsView(resources, resources, new Set(['Held']));
      await withStackRecords(view, async () => {
        if (fields.length) {
          const properties = Object.fromEntries(fields.map((name, i) => [name, parts[i]]));
          const byAws = readOnlyIdentifierPaths(resourceType);
          if (resourceType !== 'AWS::ApiGateway::Account' && fields.some((name) => byAws.includes(name))) {
            // The create leaves the declared value out, so it is no key; the returned one is.
            assigned++;
            expect(declaredCreateKey(resourceType, properties), resourceType).toBeUndefined();
            expect(() => provider.refuseCreate('New', resourceType, properties)).not.toThrow();
            reply('SUCCESS', id);
            await expect(provider.create('New', resourceType, properties), resourceType)
              .rejects.toThrow('Cloud Control reported success');
          } else {
            await expect(provider.create('New', resourceType, properties), resourceType)
              .rejects.toThrow('The create was not sent.');
          }
        }
        // Even an empty template identifies the regional singleton.
        if (resourceType === 'AWS::ApiGateway::Account') {
          await expect(provider.create('New', resourceType, {})).rejects.toThrow('Held holds');
          return;
        }
        for (const status of ['SUCCESS', 'FAILED'] as const) {
          reply(status, id);
          await expect(provider.create('New', resourceType, {}), resourceType)
            .rejects.toThrow('Held holds the same identifier');
        }
      });
    }
    expect(assigned).toBeGreaterThanOrEqual(50);
    expect(send).toHaveBeenCalledTimes(4 * (UNREVIEWED_HELD_KEY_TYPES.size - 1) + 2 * assigned);
    expect(provider.delete).not.toHaveBeenCalled();
    expect(provider.mergeSparseModelReadback).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(' ')).not.toContain(key);
  });

  it('creates two workspaces that declare the same placeholder Arn', async () => {
    const workspace = 'AWS::APS::Workspace';
    await withStackRecords(deployStackRecordsView({}, {}, new Set()), async () => {
      for (const id of ['One', 'Two']) {
        reply('SUCCESS', 'arn:' + id);
        await expect(provider.create(id, workspace, { Arn: 'placeholder', Alias: id }))
          .resolves.toMatchObject({ physicalId: 'arn:' + id });
      }
    });
  });

  it('refuses a simple record by its resolved zone with no SetIdentifier, even before delete', async () => {
    const rr = 'AWS::Route53::RecordSet';
    const records = { Old: { ...record(rr, 'Z|host.example.|A'), properties: {
      HostedZoneName: 'example.', Name: 'host.example.', Type: 'A',
    } } };
    const props = { HostedZoneId: 'Z', Name: 'HOST.example', Type: 'A' };
    await withStackRecords(deployStackRecordsView(records, records, new Set()), async () => {
      expect(() => provider.refuseCreate('New', rr, props)).toThrow('Old holds');
      await expect(provider.create('New', rr, props)).rejects.toThrow('Old holds');
      expect(send).not.toHaveBeenCalled();
      reply('FAILED', 'host.example.|Z|A');
      await expect(provider.create('New', rr, {})).rejects.toThrow('Old holds');
      expect(provider.delete).not.toHaveBeenCalled();
    });
  });

  it('escapes a zone-like substring before joining the fields, and checks raw replies too', async () => {
    const resourceType = 'AWS::Route53::RecordSet';
    const name = 'a|Z1|A|b.example.';
    const properties = { HostedZoneId: 'Z2', Name: name, Type: 'A', SetIdentifier: 'Blue|Z3|A|X' };
    const records = { Old: { ...record(resourceType, 'Z2|' + name + '|A'), properties } };
    expect(declaredCreateKey(resourceType, properties)).toBe('a\\174z1\\174a\\174b.example.|Z2|A|Blue|Z3|A|X');
    await withStackRecords(deployStackRecordsView(records, records, new Set()), async () => {
      expect(() => provider.refuseCreate('New', resourceType, properties)).toThrow('Old holds');
      await expect(provider.create('New', resourceType, properties)).rejects.toThrow('Old holds');
      expect(send).not.toHaveBeenCalled();
      for (const status of ['SUCCESS', 'FAILED'] as const) {
        reply(status, name + '|Z2|A|Blue|Z3|A|X');
        await expect(provider.create('New', resourceType, {})).rejects.toThrow('Old holds');
      }
      expect(provider.delete).not.toHaveBeenCalled();
    });
  });

  it('uses the SDK octal comparison for declarations, imported records and returned names', async () => {
    const rr = 'AWS::Route53::RecordSet';
    const escaped = 'a\\053b.example.';
    const properties = { HostedZoneName: 'example.', Name: 'A+B.example', Type: 'A' };
    const records = { Old: { ...record(rr, 'Z1|' + escaped + '|A'), properties } };
    expect(declaredCreateKey(rr, { HostedZoneId: 'Z1', Name: escaped, Type: 'A' })).toBe('a+b.example.|Z1|A|');
    await withStackRecords(deployStackRecordsView(records, records, new Set()), async () => {
      for (const Name of [escaped, 'a+b.example']) {
        const desired = { HostedZoneId: 'Z1', Name, Type: 'A' };
        expect(() => provider.refuseCreate('New', rr, desired)).toThrow('Old holds');
        await expect(provider.create('New', rr, desired)).rejects.toThrow('Old holds');
      }
      expect(send).not.toHaveBeenCalled();
      reply('FAILED', escaped + '|Z1|A');
      await expect(provider.create('New', rr, {})).rejects.toThrow('Old holds');
      expect(provider.delete).not.toHaveBeenCalled();
    });
  });

  it('blocks an explicit composite key in schema order, even for an unsettled record', async () => {
    const method = 'AWS::ApiGateway::Method';
    const records = { Existing: record(method, 'api|' + key + '|GET') };
    const view = deployStackRecordsView(records, records, new Set(), () => true);
    const result = withStackRecords(view, () => provider.create('New', method, {
      HttpMethod: 'GET', ResourceId: key, RestApiId: 'api',
    }));
    const error: unknown = await result.catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain('Existing holds the same identifier');
    expect(String(error)).not.toContain(key);
    expect(isRefusedBeforeApplying(error, 'New')).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['SUCCESS', 'FAILED'] as const)('does not claim a %s refusal preceded the send', async (status) => {
    reply(status);
    const view = replayStackRecordsView({ Original: record() });
    const error: unknown = await withStackRecords(view, () => provider.create('New', type, {}))
      .catch((failure: unknown) => failure);
    expect(String(error)).toContain('Original holds the same identifier');
    expect(String(error)).not.toContain(key);
    expect(isRefusedBeforeApplying(error, 'New')).toBe(false);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(provider.delete).not.toHaveBeenCalled();
  });

  it('protects a create-first replacement but allows its own confirmed delete-first recreate', async () => {
    const deleted = new Set<string>();
    const records = { Same: record() };
    const view = deployStackRecordsView(records, records, new Set(), () => true, undefined, undefined, undefined, deleted);
    const create = () => withStackRecords(view, () => provider.create('Same', type, { LogGroupName: key }));
    const error: unknown = await create().catch((failure: unknown) => failure);
    expect(String(error)).toContain('Same holds the same identifier');
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(isNameCollisionErrorFrom(error, 'Same')).toBe(true);
    expect(isNameCollisionErrorFrom(error, 'Different')).toBe(false);
    withStackRecords(view, () => provider.refuseCreate('Same', type, { LogGroupName: key }));
    expect(send).not.toHaveBeenCalled();
    deleted.add('Same');
    reply('SUCCESS');
    await expect(create()).resolves.toMatchObject({ physicalId: key });
  });

  it('never turns an ambiguous record key into authority for a delete-first retry', async () => {
    const rr = 'AWS::Route53::RecordSet';
    const ambiguous = { Name: 'n', HostedZoneId: 'Z2', Type: 'A', SetIdentifier: 'Blue|Z3|A|X' };
    const other = { Name: 'n.|z2|a|blue.', HostedZoneId: 'Z3', Type: 'A', SetIdentifier: 'X' };
    for (const [stored, desired] of [
      [record(rr, declaredCreateKey(rr, ambiguous)!), other],
      [record(rr, declaredCreateKey(rr, other)!), ambiguous],
      // The SDK's physical ID is unambiguous. Only the CC alias rebuilt
      // from the recorded weighted member has a second possible split.
      [{ ...record(rr, 'Z2|n.|A'), properties: ambiguous, provisionedBy: 'sdk' }, other],
    ] as const) {
      const records = { Same: stored };
      const view = deployStackRecordsView(records, records, new Set());
      const error: unknown = await withStackRecords(view, () => provider.create('Same', rr, desired))
        .catch((failure: unknown) => failure);
      expect(String(error)).toContain('possible copy of Same');
      expect(isNameCollisionErrorFrom(error, 'Same')).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('a second holder precludes delete-first even when the caller is listed first', async () => {
    const records = { Same: record(), Sibling: record() };
    await withStackRecords(deployStackRecordsView(records, records, new Set()), async () => {
      const props = { LogGroupName: key };
      const error: unknown = await provider.create('Same', type, props).catch((failure: unknown) => failure);
      expect(String(error)).toContain('Sibling holds');
      expect(isNameCollisionErrorFrom(error, 'Same')).toBe(false);
      expect(() => provider.refuseCreate('Same', type, props)).toThrow('Sibling holds');
      provider.refuseCreate('Same', type, { LogGroupName: 'available' });
      await expect(provider.create('Sibling', type, { LogGroupName: 'available' })).rejects.toThrow('Same holds');
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('a failed replacement can replay the deleted copy unless a sibling still holds it', async () => {
    const failed = [{ logicalId: 'Old', resourceType: type, physicalId: key, previousState: record(), oldDeletedBeforeCreate: true }];
    const moved = replayStackRecordsView({ Old: record(type, 'other') }, undefined, failed);
    await expect(withStackRecords(moved, () => provider.create('Old', type, { LogGroupName: 'other' })))
      .rejects.toThrow('Old holds the same identifier');
    const cases: Record<string, ResourceState>[] = [{ Old: record(), Sibling: record() }, { Old: record() }];
    for (const records of cases) {
      const view = replayStackRecordsView(records, undefined, failed);
      const create = () => withStackRecords(view, () => provider.create('Old', type, { LogGroupName: key }));
      if ('Sibling' in records) {
        await expect(create()).rejects.toThrow('Sibling holds the same identifier');
      } else {
        reply('SUCCESS');
        await expect(create()).resolves.toMatchObject({ physicalId: key });
      }
    }
  });

  it('a second create cannot take a key claimed by a concurrent create', async () => {
    const view = deployStackRecordsView({}, {}, new Set());
    reply('SUCCESS');
    const create = (id: string) => withStackRecords(view, () => provider.create(id, type, { LogGroupName: key }));
    const first = create('First');
    await expect(create('Second')).rejects.toThrow('First holds the same identifier');
    await expect(first).resolves.toMatchObject({ physicalId: key });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('keeps a key first seen in the response, and newly recorded SDK keys, in the same run', async () => {
    const view = deployStackRecordsView({}, {}, new Set());
    await withStackRecords(view, async () => {
      reply('SUCCESS');
      await expect(provider.create('First', type, {})).resolves.toMatchObject({ physicalId: key });
      await expect(provider.create('Second', type, { LogGroupName: key })).rejects.toThrow('First holds');
      view.ccCreateKeys!.record('Sdk', record(type, 'sdk-name'));
      await expect(provider.create('Third', type, { LogGroupName: 'sdk-name' })).rejects.toThrow('Sdk holds');
    });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('still cleans a failed unheld key, including beside the same id of a different type', async () => {
    const view = replayStackRecordsView({ Other: record('AWS::Synthetics::Canary'), Different: record(type, 'other') });
    reply('FAILED');
    await expect(withStackRecords(view, () => provider.create('New', type, {}))).rejects.toThrow('failed');
    expect(provider.delete).toHaveBeenCalledWith('New', key, type, undefined,
      expect.objectContaining({ remnantOfFailedCreate: true }));
  });

  it('leaves a classified type to its measured behavior', async () => {
    const classified = 'AWS::ApiGateway::GatewayResponse';
    const view = replayStackRecordsView({ Existing: record(classified) });
    reply('SUCCESS');
    await expect(withStackRecords(view, () => provider.create('New', classified, {})))
      .resolves.toMatchObject({ physicalId: key });
  });
});
