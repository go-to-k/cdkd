import { describe, expect, it } from 'vite-plus/test';
import { orderNamedConsumersFirst } from '../../../src/cli/commands/state/destroy-order.js';
import type { StackState } from '../../../src/types/state.js';

type Ref = { stackName: string; region?: string };

function backend(records: Record<string, Array<[string, string]>>): {
  stateBackend: { getState: never };
  regionFor: (stackName: string) => Promise<string>;
  reads: string[];
} {
  const reads: string[] = [];
  const getState = async (stackName: string, region: string) => {
    reads.push(`${stackName}@${region}`);
    const imports = records[`${stackName}@${region}`];
    if (imports === undefined) return null;
    const state: StackState = {
      version: 1,
      stackName,
      region,
      resources: {},
      outputs: {},
      lastModified: 0,
      imports: imports.map(([sourceStack, sourceRegion]) => ({ sourceStack, sourceRegion, exportName: 'e' })),
    };
    return { state, etag: '"e"' };
  };
  return { stateBackend: { getState: getState as never }, regionFor: async () => 'us-east-1', reads };
}

describe('orderNamedConsumersFirst (go-to-k/cdkd#9137)', () => {
  it('reads a region-less legacy record in the resolved region', async () => {
    const setup = backend({ 'Prod@us-east-1': [], 'Cons@us-east-1': [['Prod', 'us-east-1']] });
    const refs: Ref[] = [{ stackName: 'Prod' }, { stackName: 'Cons' }];
    expect(await orderNamedConsumersFirst(['Prod', 'Cons'], refs, undefined, setup)).toEqual(['Cons', 'Prod']);
  });

  it('under --stack-region, a record in another region adds no edge', async () => {
    const setup = backend({
      'A@r1': [['B', 'r1']],
      'B@r1': [],
      'A@r2': [],
      'B@r2': [['A', 'r2']],
    });
    const refs: Ref[] = [
      { stackName: 'A', region: 'r1' },
      { stackName: 'B', region: 'r1' },
      { stackName: 'A', region: 'r2' },
      { stackName: 'B', region: 'r2' },
    ];
    expect(await orderNamedConsumersFirst(['B', 'A'], refs, 'r1', setup)).toEqual(['A', 'B']);
    expect(setup.reads.sort()).toEqual(['A@r1', 'B@r1']);
  });

  it('an import of the producer in another region adds no edge', async () => {
    const setup = backend({ 'Prod@us-east-1': [], 'Cons@us-east-1': [['Prod', 'eu-west-1']] });
    const refs: Ref[] = [
      { stackName: 'Prod', region: 'us-east-1' },
      { stackName: 'Cons', region: 'us-east-1' },
    ];
    expect(await orderNamedConsumersFirst(['Prod', 'Cons'], refs, undefined, setup)).toEqual(['Prod', 'Cons']);
  });

  it('a cycle between named stacks keeps the typed order', async () => {
    const setup = backend({ 'A@us-east-1': [['B', 'us-east-1']], 'B@us-east-1': [['A', 'us-east-1']] });
    const refs: Ref[] = [
      { stackName: 'A', region: 'us-east-1' },
      { stackName: 'B', region: 'us-east-1' },
    ];
    expect(await orderNamedConsumersFirst(['B', 'A'], refs, undefined, setup)).toEqual(['B', 'A']);
  });

  it('a stack recorded in two regions without --stack-region keeps the typed order and reads nothing', async () => {
    const setup = backend({ 'Cons@r1': [['Prod', 'r1']] });
    const refs: Ref[] = [
      { stackName: 'Prod', region: 'r1' },
      { stackName: 'Prod', region: 'r2' },
      { stackName: 'Cons', region: 'r1' },
    ];
    expect(await orderNamedConsumersFirst(['Prod', 'Cons'], refs, undefined, setup)).toEqual(['Prod', 'Cons']);
    expect(setup.reads).toEqual([]);
  });

  it('malformed imports add no edge and do not throw', async () => {
    const refs: Ref[] = [
      { stackName: 'Prod', region: 'r1' },
      { stackName: 'Cons', region: 'r1' },
    ];
    for (const imports of [
      {},
      [null],
      [{ sourceRegion: 'r1' }],
      [{ sourceStack: 'Prod', sourceRegion: ['r1'] }],
      [{ sourceStack: 'Prod', sourceRegion: { toString: null } }],
    ]) {
      const setup = {
        stateBackend: {
          getState: (async (stackName: string) => ({
            state: { stackName, imports } as unknown as StackState,
            etag: '"e"',
          })) as never,
        },
        regionFor: async () => 'r1',
      };
      expect(await orderNamedConsumersFirst(['Prod', 'Cons'], refs, undefined, setup)).toEqual(['Prod', 'Cons']);
    }
  });

  it('a name typed twice is destroyed once, and one name reads nothing', async () => {
    const setup = backend({ 'Prod@us-east-1': [] });
    const refs: Ref[] = [{ stackName: 'Prod', region: 'us-east-1' }];
    expect(await orderNamedConsumersFirst(['Prod', 'Prod'], refs, undefined, setup)).toEqual(['Prod']);
    expect(setup.reads).toEqual([]);
  });
});
