import { describe, expect, it } from 'vite-plus/test';
import { routeBaseline, writtenFsxRoutes } from '../../../src/provisioning/fsx-route-tables.js';
import type { ResourceState } from '../../../src/types/state.js';

describe.each(['OntapConfiguration', 'OpenZFSConfiguration'])('%s route observations', key => {
  const a = 'rtb-aaa', b = 'rtb-bbb', c = 'rtb-ccc', d = 'rtb-ddd';
  const bag = (ids?: string[]) => ({ [key]: { ...(ids && { RouteTableIds: ids }) } });
  const state = (owned: string[], seen: string[], omitted = false): ResourceState => ({
    physicalId: 'fs-0123456789abcdef0', resourceType: 'AWS::FSx::FileSystem', provisionedBy: 'sdk',
    properties: bag(omitted ? undefined : owned), ...(omitted && { retainedFsxRouteTableIds: owned }),
    observedProperties: bag(seen), attributes: {}, dependencies: [],
  });

  it.each([true, false])('keeps accepted removals for unmodified associations (omitted %s)', omitted => {
    const prior = state([a], [], omitted);
    const next = state([a,b], [b]);
    expect(routeBaseline(next, bag([b,c]), prior)?.(bag([b,c]))).toEqual(bag([b]));
    expect(routeBaseline(prior, bag([]), prior)?.(bag([]))).toEqual(bag([]));
  });

  it('replays a pending change while preserving a default and an accepted addition', () => {
    const restored = state([a], [a,d]);
    const pending = { ...state([b], [b,c]), unsettledProperties: [key] };
    const read = bag([a,c,d,'rtb-eee']);
    expect(routeBaseline(restored, read, pending, restored)?.(read)).toEqual(bag([a,c,d]));
  });

  it.each([
    { active: false, value: [c], expected: [a,b] },
    { active: true, value: 7, expected: [a,b] },
    { active: true, value: [c], expected: [a,b,c] },
  ])('uses only valid pending names (active $active, value $value)', ({ active, value, expected }) => {
    const prior = { ...state([a], [a]), unsettledProperties: active ? [key] : [],
      unsettledItems: { [key + '.RouteTableIds']: value } as ResourceState['unsettledItems'] };
    expect(writtenFsxRoutes(prior, state([b], [b]), bag([a,b,c,d]))).toEqual(bag(expected));
  });
});
