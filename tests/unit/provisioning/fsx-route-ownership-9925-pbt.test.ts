/**
 * specs/tla/fsx-route-ownership/CdkdFsxRouteOwnership.tla (#9925)
 * OmissionKeepsRoutes (:144) -> no update on omission.
 * UnrelatedSurvives (:145) -> no request removes the operator's association.
 * RetryConverges (:146) -> either outcome converges (interrupted revert in fsx-interrupted-revert-9925).
 * RollbackRestores (:147) -> rollback restores the managed set.
 * DefaultsAllowRetry (:160) -> fsx-retry-defaults-9925 checks the live default and real removals.
 * SiblingSettles (:154) -> fsx-disabled-retention-9925 covers omitted zero and changed days.
 * UnknownBlocks (:149) -> an ambiguous legacy record cannot authorize a removal.
 */
import { expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { DescribeFileSystemsCommand, UpdateFileSystemCommand } from '@aws-sdk/client-fsx';
import { FSxFileSystemProvider } from '../../../src/provisioning/providers/fsx-filesystem-provider.js';
import { fsxRouteContext } from '../../../src/provisioning/fsx-route-tables.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ credentialConfig: {}, config: { region: async () => 'us-east-1' } }),
}));
const send = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-fsx', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-fsx')>()),
  FSxClient: vi.fn(function () { return {send}; }),
}));

const seed = Number(process.env.CDKD_PBT_SEED ?? 9925);
const numRuns = Number(process.env.CDKD_PBT_RUNS ?? 100);
const SHRINK_BUDGET_MS = 60_000;
const ids = fc.subarray(['rtb-a','rtb-b','rtb-c','rtb-d']);
const outside = 'rtb-eeee';

it('reconciles only retained associations on retry and rollback', async () => {
  const shapes = new Set<string>();
  await fc.assert(fc.asyncProperty(
    fc.constantFrom('OntapConfiguration','OpenZFSConfiguration'), ids, ids, ids, fc.boolean(),
    async (key, initial, requested, target, applied) => {
      shapes.add(key + String(applied));
      if (target.length === 0) shapes.add('clear');
      const type = 'AWS::FSx::FileSystem';
      const id = 'fs-0123456789abcdef0';
      const props = (routes?: string[]) => ({
        FileSystemType: key.replace('Configuration','').toUpperCase(),
        [key]: {DeploymentType: 'MULTI_AZ_1', ...(routes && { RouteTableIds: routes })},
      });
      const provider = new FSxFileSystemProvider({pollIntervalMs: 0, maxWaitMs: 1000});
      let live = new Set([...initial, outside]);
      let writes = 0;
      send.mockImplementation(async command => {
        if (command instanceof DescribeFileSystemsCommand)
          return {FileSystems: [{FileSystemId: id, Lifecycle:'AVAILABLE', ...props([...live])}]};
        if (!(command instanceof UpdateFileSystemCommand)) throw new Error(command.constructor.name);
        writes++;
        const delta = command.input[key as 'OntapConfiguration' | 'OpenZFSConfiguration']!;
        for (const remove of delta.RemoveRouteTableIds ?? []) {
          expect(remove).not.toBe(outside);
          expect(live.delete(remove)).toBe(true);
        }
        for (const add of delta.AddRouteTableIds ?? []) {
          expect(live.has(add)).toBe(false);
          live.add(add);
        }
        return {};
      });
      const omitted = await provider.update('Fs', id, type, props(), props(initial), {
        fsxRoutes: fsxRouteContext({ properties: props(initial) }),
      });
      expect(writes).toBe(0);
      expect(omitted.retainedFsxRouteTableIds).toEqual(initial);
      const legacy = {properties: props()};
      await expect(provider.update('Fs', id, type, props(target), props(), {
        fsxRoutes: fsxRouteContext(legacy),
      })).rejects.toThrow(/RouteTableIds/);
      expect(writes).toBe(0);
      const retained = {...legacy, ...omitted};
      if (applied) live = new Set([...requested, outside]);
      await provider.update('Fs', id, type, props(target), props(), {
        fsxRoutes: fsxRouteContext(retained, [props(requested)]),
      });
      expect(live).toEqual(new Set([...target, outside]));
      await provider.update('Fs', id, type, props(), props(target), {
        replayingState: true, fsxRoutes: fsxRouteContext(retained),
      });
      expect(live).toEqual(new Set([...initial, outside]));
    }
  ), { seed, numRuns, timeout: 3000 });
  if (seed === 9925 && numRuns >= 100) expect(shapes.size).toBe(5);
}, SHRINK_BUDGET_MS);
