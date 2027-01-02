import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import {
  FSxFileSystemProvider,
  VARIANT_MUTABLE_SUBPROPS,
} from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { recordObservedContext } from '../../../src/deployment/deploy-engine/update-in-place/unsettled-marks.js';
import type { ResourceState } from '../../../src/types/state.js';
import { newFsxRoutes, routeBaseline } from '../../../src/provisioning/fsx-route-tables.js';
import { deployOnce } from '../deployment/_held-reference-harness.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '1'.repeat(12) }) },
    credentialConfig: {},
    config: { region: async () => 'us-east-1' },
  }),
}));
vi.mock('@aws-sdk/client-cloudformation', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-cloudformation')>()),
  CloudFormationClient: vi.fn(function () {
    return { send: vi.fn().mockRejectedValue(new Error('no schema lookup')) };
  }),
}));

const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-fsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(function () {
    return { send };
  }),
}));

const physicalId = 'fs-0123456789abcdef0';
const resourceType = 'AWS::FSx::FileSystem';
const provider = () => new FSxFileSystemProvider({ pollIntervalMs: 0, maxWaitMs: 1000 });
function record(
  properties: Record<string, unknown>,
  observedProperties?: Record<string, unknown>
): ResourceState {
  return {
    physicalId,
    resourceType,
    provisionedBy: 'sdk',
    properties,
    observedProperties,
    attributes: {},
    dependencies: [],
  };
}
const updates = () =>
  send.mock.calls
    .map(([cmd]) => cmd)
    .filter((cmd) => cmd instanceof UpdateFileSystemCommand)
    .map((cmd) => cmd.input);
beforeEach(() => {
  send.mockReset().mockImplementation(async (command) => {
    if (command instanceof UpdateFileSystemCommand) return {};
    if (command instanceof DescribeFileSystemsCommand)
      return {
        FileSystems: [
          { FileSystemId: physicalId, Lifecycle: 'AVAILABLE', AdministrativeActions: [] },
        ],
      };
    throw new Error(command.constructor.name);
  });
});

const routeKeys = Object.keys(VARIANT_MUTABLE_SUBPROPS).filter((key) =>
  VARIANT_MUTABLE_SUBPROPS[key]!.has('RouteTableIds')
);
const a = 'rtb-aaaa';
const b = 'rtb-bbbb';
const properties = (key: string, fields: Record<string, unknown>) => ({
  FileSystemType: key.replace('Configuration', '').toUpperCase(),
  [key]: { DeploymentType: 'MULTI_AZ_1', ...fields },
});

describe('FSx nested settings after omission', () => {
  it('covers both file system variants with route lists', () => {
    expect(routeKeys.sort()).toEqual(['OntapConfiguration', 'OpenZFSConfiguration']);
  });
  for (const key of routeKeys) {
    const props = (ids?: string[]) => properties(key, ids ? { RouteTableIds: ids } : {});
    it.each([[], [a], [b], [a, b]].map((ids) => ({ ids })))(
      'uses a retained $ids baseline for every explicit ' + key + ' list',
      async ({ ids }) => {
        const previous = { ...record(props(), props([...ids, "rtb-cccc"])), retainedFsxRouteTableIds: ids };
        const ctx = recordObservedContext(new Set(), previous);
        for (const next of [undefined, [], [a], [b], [b, a]]) {
          send.mockClear();
          await provider().update(
            'Fs',
            physicalId,
            resourceType,
            props(next),
            previous.properties!,
            ctx
          );
          const add = next?.filter((id) => !ids.includes(id)) ?? [];
          const remove = next ? ids.filter((id) => !next.includes(id)) : [];
          const delta = {
            ...(add.length && { AddRouteTableIds: add }),
            ...(remove.length && { RemoveRouteTableIds: remove }),
          };
          expect(updates()).toEqual(
            Object.keys(delta).length ? [{ FileSystemId: physicalId, [key]: delta }] : []
          );
          if (updates().length === 0) expect(send).not.toHaveBeenCalled();
          else expect(send.mock.calls.map(([cmd]) => cmd.constructor)).toEqual([
            UpdateFileSystemCommand, DescribeFileSystemsCommand,
          ]);
        }
      }
    );

    it.each([
      { live: [a], desired: [b], add: [b], remove: [a] },
      { live: [b], desired: [b], add: [], remove: [] },
      { live: [a], desired: [], add: [], remove: [a] },
      { live: [b], desired: [], add: [], remove: [b] },
      { live: [a, b], desired: [a], add: [], remove: [b] },
      { live: [b], desired: [a], add: [a], remove: [b] },
      { live: [a], desired: undefined, add: [], remove: [] },
    ])('reconciles retained ' + key + ' routes after an uncertain write ($live to $desired)', async ({
      live, desired, add, remove,
    }) => {
      const prior = { ...record(props(), props([a])), retainedFsxRouteTableIds: [a] };
      const failed = {
        logicalId: 'Fs',
        resourceType,
        physicalId,
        changeType: 'UPDATE',
        provisionedBy: 'sdk',
        previousState: prior,
        acceptedWrite: true,
        attemptedProperties: props([b]),
      };
      const unrelated = 'rtb-cccc';
      send.mockImplementation(async (cmd) => {
        if (cmd instanceof UpdateFileSystemCommand) return {};
        if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
        expect(cmd.input.FileSystemIds).toEqual([physicalId]);
        const ids = updates().length ? desired! : live;
        return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE',
          ...props([...ids, unrelated]) }] };
      });
      const run = await deployOnce({
        resources: { Fs: prior },
        template: { Resources: { Fs: { Type: resourceType, Properties: props(desired) } } },
        journalSegments: [{ operations: [], failedOperations: [failed] }],
        provider: provider(),
      });
      expect(run.thrown).toBeUndefined();
      const delta = {
        ...(add.length && { AddRouteTableIds: add }),
        ...(remove.length && { RemoveRouteTableIds: remove }),
      };
      expect(updates()).toEqual(
        add.length || remove.length ? [{ FileSystemId: physicalId, [key]: delta }] : []
      );
    });

    it.each([
      { before: [a], live: [b], saved: [b] },
      { before: [a], live: [b, 'rtb-cccc'], saved: [b] },
      { before: [a], live: [], saved: [] },
      { before: [a], live: [a], saved: [a] },
      { before: [a], live: undefined, saved: [] },
      { before: undefined, live: [b], saved: [b] },
    ])(
      'settles a pending ' + key + ' write before saving an omission for the next clear ($before to $live)', async ({before, live, saved}) => {
      const prior = { ...record(props(), props(before)), retainedFsxRouteTableIds: before ?? [] };
      let reads = 0;
      send.mockImplementation(async (cmd) => {
        if (cmd instanceof UpdateFileSystemCommand) return {};
        if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
        const pending = ++reads <= 2;
        return { FileSystems: [{
          FileSystemId: physicalId,
          Lifecycle: 'AVAILABLE',
          ...props(pending ? before : updates().length ? [] : live),
          AdministrativeActions: [{
            AdministrativeActionType: 'FILE_SYSTEM_UPDATE',
            Status: pending ? 'PENDING' : 'COMPLETED',
          }],
        }] };
      });
      const retry = await deployOnce({
        resources: { Fs: prior },
        template: { Resources: { Fs: { Type: resourceType, Properties: props() } } },
        journalSegments: [{ operations: [], failedOperations: [{
          logicalId: 'Fs', resourceType, physicalId, changeType: 'UPDATE', provisionedBy: 'sdk',
          previousState: prior, acceptedWrite: true, attemptedProperties: props(live === undefined ? [] : [b]),
        }] }],
        provider: provider(),
      });
      expect(retry.thrown).toBeUndefined();
      expect(reads).toBeGreaterThanOrEqual(3);
      expect(updates()).toEqual([]);
      expect(retry.after.resources.Fs?.retainedFsxRouteTableIds).toEqual(saved);
      const observed = retry.after.resources.Fs?.observedProperties?.[key];
      expect(observed).toMatchObject({ RouteTableIds: saved });
      const clear = await deployOnce({
        resources: retry.after.resources,
        template: { Resources: { Fs: { Type: resourceType, Properties: props([]) } } },
        provider: provider(),
      });
      expect(clear.thrown).toBeUndefined();
      expect(updates()).toEqual(saved.length ? [{ FileSystemId: physicalId, [key]: { RemoveRouteTableIds: saved } }] : []);
    });

    it('keeps the AWS default for a new ' + key + ' file system without claiming it', () => {
      const initial = { ...record(props(), props([a])), ...newFsxRoutes(props()) };
      expect(initial.retainedFsxRouteTableIds).toEqual([]);
      expect(newFsxRoutes(props([a]))).toEqual({});
      expect(routeBaseline(initial, props([a]))).toBeUndefined();
      const next = record(props([b]));
      expect(routeBaseline(next, props([a,b,'rtb-cccc']), initial)?.(props([a,b,'rtb-cccc']))).toEqual(props([b,a]));
      expect(routeBaseline(next, props([a]), { ...initial, physicalId: 'fs-old' })).toBeUndefined();
    });

    it.each([[], [b]].flatMap(desired => [true, false].map(known => ({ desired, known }))))(
      'settles a completed omission after an earlier accepted write (known $known) before $desired on ' + key,
      async ({ desired, known }) => {
        const prior = { ...record(props()), observedCaptureMissed: true as const, ...(known && { retainedFsxRouteTableIds: [a] }) };
        const op = { logicalId: 'Fs', resourceType, physicalId, changeType: 'UPDATE', provisionedBy: 'sdk' };
        send.mockImplementation(async (cmd) => {
          if (cmd instanceof UpdateFileSystemCommand) return {};
          if (!(cmd instanceof DescribeFileSystemsCommand)) throw new Error(cmd.constructor.name);
          return { FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE',
            ...props([...(updates().length ? desired : [a]), 'rtb-cccc']) }] };
        });
        const edit = await deployOnce({
          resources: { Fs: prior },
          template: { Resources: { Fs: { Type: resourceType, Properties: props(desired) } } },
          journalSegments: [
            { timestamp: 1, operations: [{ ...op, previousState: record(props(), props([a])), properties: props([b]) }] },
            { timestamp: 2, operations: [], failedOperations: [{
              ...op, previousState: record(props([b])), attemptedProperties: props([a]), acceptedWrite: true,
            }] },
            { timestamp: 3, operations: [{ ...op, previousState: record(props([b])), properties: props() }] },
          ],
          provider: provider(),
        });
        if (!known) {
          expect(edit.thrown).toBeDefined();
          expect(updates()).toEqual([]);
          return;
        }
        expect(edit.thrown).toBeUndefined();
        expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: {
          RemoveRouteTableIds: [a], ...(desired.length && { AddRouteTableIds: desired }),
        } }]);
      }
    );


    it('records a managed ' + key + ' omission independently of a missing capture', async () => {
      const retained = await deployOnce({
        resources: { Fs: record(props([a]), props([a, 'rtb-cccc'])) },
        template: { Resources: { Fs: { Type: resourceType, Properties: props() } } },
        provider: provider(),
      });
      expect(retained.thrown).toBeUndefined();
      expect(updates()).toEqual([]);
      const cur = retained.after.resources.Fs!;
      expect(cur.retainedFsxRouteTableIds).toEqual([a]);
      expect(cur.properties).toEqual(props());
      const { observedProperties: _ignored, ...without } = cur;
      const edit = await deployOnce({
        resources: { Fs: { ...without, observedCaptureMissed: true } },
        template: { Resources: { Fs: { Type: resourceType, Properties: props([b]) } } },
        provider: provider(),
      });
      expect(edit.thrown).toBeUndefined();
      expect(updates()).toEqual([{ FileSystemId: physicalId, [key]: { AddRouteTableIds: [b], RemoveRouteTableIds: [a] } }]);
      expect(edit.after.resources.Fs?.retainedFsxRouteTableIds).toBeUndefined();
    });

    it.each([[], [a], [a, b]].map(ids => ({ids})))(
      'lets a legacy record adopt the complete ' + key + ' list in one read ($ids)', async ({ids}) => {
        const prior = record(props(), props([b]));
        send.mockResolvedValue({FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props(ids) }]});
        const result = await provider().update('Fs',physicalId,resourceType,props(ids),props(),recordObservedContext(new Set(),prior));
        expect(send).toHaveBeenCalledTimes(1);
        expect(updates()).toEqual([]);
        expect(result.retainedFsxRouteTableIds).toBeUndefined();
      }
    );

    it.each([
      { response: [{FileSystemId: 'fs-elsewhere'}] },
      { response: [{FileSystemId: physicalId}, {FileSystemId: physicalId}] },
      { response: [{FileSystemId: physicalId, [key]: {} }] },
      { response: [{FileSystemId: physicalId, [key]: {RouteTableIds: ['***']} }] },
    ])('rejects an ambiguous ' + key + ' read before writing ($response)', async ({ response }) => {
      const prior = record(props(), props([a]));
      send.mockResolvedValue({ FileSystems: response.map(fs => ({ Lifecycle: 'AVAILABLE', ...props([]), ...fs })) });
      await expect(provider().update('Fs', physicalId, resourceType, props([b]), props(), recordObservedContext(new Set(), prior))).rejects.toThrow();
      expect(updates()).toEqual([]);
    });

    it('does not copy a masked ' + key + ' association into state', async () => {
      const prior = record(props([a]));
      for (const current of [prior, {...prior, noEchoLeaves: [[key,'RouteTableIds','0']]}, {...prior, awsReadRecordedKeys: [key]}]) {
        const ctx = recordObservedContext(new Set(), current);
        const res = await provider().update('Fs',physicalId,resourceType, props(), current.properties, {
          ...ctx, ...(current === prior && { maskSecrets: (value: string) => value.replaceAll(a, '***') }),
        });
        expect(res.retainedFsxRouteTableIds).toBeUndefined();
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('masks a refusal during legacy ' + key + ' reconciliation', async () => {
      send.mockRejectedValue(new Error('denied sensitive-value'));
      const prior = record(props());
      const error = await provider().update('Fs',physicalId,resourceType,props([b]),props(), {
        ...recordObservedContext(new Set(), prior),
        maskSecrets: (text: string) => text.replaceAll('sensitive-value','***'),
      }).catch((caught: unknown) => caught);
      expect(String(error)).toContain('denied');
      expect(String(error)).not.toContain('sensitive-value');
      expect(updates()).toEqual([]);
    });

    it('restores retained ' + key + ' associations without taking an outside addition', async () => {
      const prior = { ...record(props(), props([a,'rtb-cccc'])), retainedFsxRouteTableIds: [a] };
      await provider().update('Fs',physicalId,resourceType, props(), props([b]), {
        ...recordObservedContext(new Set(),prior), replayingState: true,
      });
      expect(updates()).toEqual([{FileSystemId: physicalId, [key]: {AddRouteTableIds: [a], RemoveRouteTableIds: [b]}}]);
    });

    it.each([undefined, [], [a], ['***'], [a, 'rtb-cccc']].map((visible) => ({visible})))(
      'never removes ' + key + ' associations from legacy observations ($visible)', async ({visible}) => {
        const prior = record(props(), props(visible));
        send.mockResolvedValue({FileSystems: [{ FileSystemId: physicalId, Lifecycle: 'AVAILABLE', ...props([a,'rtb-cccc']) }]});
        await expect(provider().update('Fs',physicalId,resourceType,props([b]),props(),recordObservedContext(new Set(),prior))).rejects.toThrow(/RouteTableIds/);
        expect(updates()).toEqual([]);
      }
    );
  }
});
