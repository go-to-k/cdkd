import { describe, it, expect, vi } from 'vite-plus/test';

// go-to-k/cdkd#9101: a query makes a thing group dynamic, and AWS turns neither kind into the
// other. CloudFormation replaces on both toggles and updates a changed query in place.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => ({
  ...(await vi.importActual<typeof import('../../../src/provisioning/create-only-properties.js')>(
    '../../../src/provisioning/create-only-properties.js'
  )),
  getCreateOnlyPropertyPaths: async () => [['ParentGroupName'], ['ThingGroupName']],
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::IoT::ThingGroup';
const bag = (QueryString: unknown, value = '1'): Record<string, unknown> => ({
  ThingGroupProperties: { AttributePayload: { Attributes: { a: value } } },
  ...(QueryString !== undefined && { QueryString }),
});

async function plan(before: Record<string, unknown>, after: Record<string, unknown>) {
  const state: StackState = {
    version: 1,
    stackName: 'Iot9101',
    resources: {
      Group: { physicalId: 'g', resourceType: TYPE, properties: before, attributes: {} },
      Reader: {
        physicalId: 'reader',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: 'g' },
        attributes: {},
        dependencies: ['Group'],
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const template = {
    Resources: {
      Group: { Type: TYPE, Properties: after },
      Reader: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Group' } } },
    },
  };
  // Ref still answers the recorded name before the deploy.
  const resolve = async (value: unknown): Promise<unknown> =>
    JSON.parse(JSON.stringify(value).replaceAll('{"Ref":"Group"}', '"g"'));
  return new DiffCalculator().calculateDiff(state, template, resolve);
}

describe('AWS::IoT::ThingGroup QueryString (go-to-k/cdkd#9101)', () => {
  it.each([
    ['added', undefined, 'attributes.a:1', true],
    ['added as a reference', undefined, { Ref: 'Query' }, true],
    ['removed', 'attributes.a:1', undefined, true],
    ['removed, recorded masked', '***', undefined, true],
    ['set to null', 'attributes.a:1', null, true],
    ['added over a recorded null', null, 'attributes.a:1', true],
    ['changed', 'attributes.a:1', 'attributes.a:2', false],
    ['changed to a reference', 'attributes.a:1', { Ref: 'Query' }, false],
  ])('%s', async (_label, before, after, expected) => {
    const group = (await plan(bag(before), bag(after))).get('Group');
    const change = group?.propertyChanges?.find((c) => c.path === 'QueryString');
    expect(change).toBeDefined();
    expect(change?.requiresReplacement ?? false).toBe(expected);
  });

  it('leaves another change of either kind in place', async () => {
    for (const query of [undefined, 'attributes.a:1']) {
      const group = (await plan(bag(query), bag(query, '2'))).get('Group');
      expect(group?.changeType).toBe('UPDATE');
      expect(group?.propertyChanges?.some((c) => c.requiresReplacement)).toBe(false);
    }
  });

  it('plans a reader of the group with the replacement only', async () => {
    const reader = async (before: unknown, after: unknown) =>
      (await plan(bag(before), bag(after))).get('Reader')?.changeType;
    expect(await reader('q:1', undefined)).toBe('UPDATE');
    expect(await reader(undefined, 'q:1')).toBe('UPDATE');
    expect(await reader('q:1', 'q:2')).toBe('NO_CHANGE');
  });
});
