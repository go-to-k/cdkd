/**
 * go-to-k/cdkd#9643: every recreate of a run is judged, then confirmed, before
 * its first stack starts.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const prompt = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn());
vi.mock('../../../src/deployment/recreate-targets.js', async (original) => ({
  ...(await original<typeof import('../../../src/deployment/recreate-targets.js')>()),
  probeAndRevalidateStateful: probe,
}));
vi.mock('../../../src/cli/commands/recreate-confirm-prompt.js', () => ({
  promptRecreateConfirm: prompt,
}));

import { planRecreateTargets } from '../../../src/cli/commands/deploy/recreate-plan.js';
import type { DeployCommandOptions } from '../../../src/cli/commands/deploy/types.js';
import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import type { AssemblyStack } from '../../../src/synthesis/assembly-reader.js';

const API = 'AWS::ApiGatewayV2::Api';
const TABLE = 'AWS::DynamoDB::Table';
type Row = { type: string; via?: 'sdk' | 'cc-api' };
type Stacks = Record<string, Record<string, Row>>;

const providerClasses = await loadProviderClasses();
const getState = vi.fn();

function planRaw(stacks: Stacks, options: Partial<DeployCommandOptions>) {
  getState.mockImplementation(async (name: string, region: string) => ({
    etag: 'e',
    state: {
      version: 11,
      stackName: name,
      region,
      outputs: {},
      lastModified: 0,
      resources: Object.fromEntries(
        Object.entries(stacks[name]!).map(([id, row]) => [
          id,
          {
            physicalId: `${name}-${id}`,
            resourceType: row.type,
            properties: {},
            provisionedBy: row.via ?? 'sdk',
          },
        ])
      ),
    },
  }));
  const targetStacks = Object.entries(stacks).map(
    ([stackName, rows]) =>
      ({
        stackName,
        template: {
          Resources: Object.fromEntries(
            Object.entries(rows).map(([id, row]) => [id, { Type: row.type, Properties: {} }])
          ),
        },
      }) as unknown as AssemblyStack
  );
  return planRecreateTargets({
    targetStacks,
    regionOf: () => 'us-east-1',
    labelOf: (stack) => stack.stackName,
    options: options as DeployCommandOptions,
    providerClasses,
    stateBackend: { getState, listStacks: async () => [] } as never,
    stateBucket: 'bucket',
    baseRegion: 'us-east-1',
    skipPrefix: false,
    refusalRecovery: { stateBucket: 'bucket', statePrefix: 'cdkd' } as never,
    inRunConsumers: () => ({ has: () => false, exempts: () => false, runsAfter: () => false }),
  });
}

function plan(stacks: Stacks, options: Partial<DeployCommandOptions>) {
  return planRaw(stacks, options).then(
    (planned) =>
      planned &&
      Object.fromEntries(
        [...planned].map(([stack, { targets: set }]) => [
          stack.stackName,
          { stackName: set.stackName, cc: [...set.viaCcApi], sdk: [...set.viaSdkProvider] },
        ])
      )
  );
}

beforeEach(() => {
  prompt.mockReset().mockResolvedValue(true);
  getState.mockReset();
  probe.mockReset().mockImplementation(async ({ validation }) => validation);
});

describe('planRecreateTargets', () => {
  it('gives each stack its own targets in both directions', async () => {
    const planned = await plan(
      {
        Producer: { A: { type: API }, B: { type: API, via: 'cc-api' }, Shared: { type: API } },
        Middle: { Other: { type: API } },
        Consumer: { C: { type: API, via: 'cc-api' }, Shared: { type: API } },
      },
      { recreateViaCcApi: ['A', 'Shared'], recreateViaSdkProvider: ['B', 'C'], yes: true }
    );
    expect(planned).toEqual({
      Producer: { stackName: 'Producer', cc: ['A', 'Shared'], sdk: ['B'] },
      Consumer: { stackName: 'Consumer', cc: ['Shared'], sdk: ['C'] },
    });
    expect(prompt.mock.calls.map(([input]) => input.stackName)).toEqual(['Producer', 'Consumer']);
  });

  it('reads no state for a stack that recreates nothing', async () => {
    await plan(
      { Producer: { A: { type: API } }, Consumer: { C: { type: API } } },
      { recreateViaCcApi: ['C'] }
    );
    expect(getState.mock.calls.map(([name]) => name)).toEqual(['Consumer']);
    getState.mockClear();
    expect(await plan({ Producer: { A: { type: API } } }, {})).toEqual({});
    expect(getState).not.toHaveBeenCalled();
  });

  it('refuses for a later stack before it asks about an earlier one', async () => {
    await expect(
      plan(
        { Producer: { A: { type: API } }, Consumer: { T: { type: TABLE } } },
        { recreateViaCcApi: ['A', 'T'], yes: true }
      )
    ).rejects.toThrow(/^Stack Consumer: [\s\S]*--force-stateful-recreation/);
    expect(prompt).not.toHaveBeenCalled();
  });

  it("judges the targets again at the stack's turn, without a second question", async () => {
    const stacks: Stacks = { Producer: { A: { type: API } } };
    const planned = await planRaw(stacks, { recreateViaCcApi: ['A'] });
    const { recheck } = [...planned!.values()][0]!;
    await expect(recheck()).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(prompt).toHaveBeenCalledTimes(1);

    probe.mockImplementationOnce(async ({ validation }) => ({
      ...validation,
      blockedStatefulTargets: [{ ...validation.targets[0], statefulReason: 'has data' }],
    }));
    await expect(recheck()).rejects.toMatchObject({ code: 'RECREATE_TARGETS_INVALID' });

    probe.mockImplementationOnce(async ({ validation }) => ({
      ...validation,
      targets: [{ ...validation.targets[0], probeUnresolved: true }],
    }));
    await expect(recheck()).rejects.toThrow(/A was empty when you confirmed/);

    const read = getState.getMockImplementation()!;
    for (const other of [{ physicalId: 'another-copy' }, { resourceType: 'AWS::ApiGatewayV2::Route' }]) {
      getState.mockImplementationOnce(async (name: string, region: string) => {
        const loaded = await read(name, region);
        Object.assign(loaded.state.resources.A, other);
        return loaded;
      });
      await expect(recheck()).rejects.toMatchObject({ code: 'RECREATE_TARGETS_INVALID' });
    }
    getState.mockImplementationOnce(async (name: string, region: string) => {
      const loaded = await read(name, region);
      loaded.state.resources.A.physicalId = 'another-copy';
      return loaded;
    });
    await expect(recheck()).rejects.toThrow(/another deploy replaced A after you confirmed/);
  });

  it('goes on with a probe the confirmed plan already showed as unresolved', async () => {
    probe.mockImplementation(async ({ validation }) => ({
      ...validation,
      targets: [{ ...validation.targets[0], probeUnresolved: true }],
    }));
    const planned = await planRaw({ Producer: { A: { type: API } } }, { recreateViaCcApi: ['A'] });
    await expect([...planned!.values()][0]!.recheck()).resolves.toBeUndefined();
  });

  it('stops the run at the first answer of no', async () => {
    prompt.mockResolvedValueOnce(false);
    expect(
      await plan(
        { Producer: { A: { type: API } }, Consumer: { C: { type: API } } },
        { recreateViaCcApi: ['A', 'C'] }
      )
    ).toBeUndefined();
    expect(prompt).toHaveBeenCalledTimes(1);
  });
});
