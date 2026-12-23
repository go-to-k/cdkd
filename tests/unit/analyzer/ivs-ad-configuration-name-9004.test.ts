import { describe, it, expect, vi } from 'vite-plus/test';

// AWS keeps an ad configuration's name when an update clears it, so clearing it is a replacement.

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async () => ({
  ...(await vi.importActual<typeof import('../../../src/provisioning/create-only-properties.js')>(
    '../../../src/provisioning/create-only-properties.js'
  )),
  getCreateOnlyPropertyPaths: async () => [],
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { resolvedCreateOnlyMove } from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { isStatefulRecreateTargetForReplace } from '../../../src/provisioning/stateful-types.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::IVS::AdConfiguration';
const ARN = 'arn:aws:ivs:us-east-1:123456789012:ad-configuration/abc';
const MediaTailorPlaybackConfigurations = [{ PlaybackConfigurationArn: 'arn:mt' }];
const REFERENCE = { 'Fn::GetAtt': ['Other', 'Name'] };

const bag = (Name: unknown): Record<string, unknown> => ({
  MediaTailorPlaybackConfigurations,
  ...(Name !== undefined && { Name }),
});

async function plan(before: unknown, after: unknown) {
  const state: StackState = {
    version: 1,
    stackName: 'Ivs9004',
    resources: {
      Ad: { physicalId: ARN, resourceType: TYPE, properties: bag(before), attributes: {} },
      Reader: {
        physicalId: 'reader',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Type: 'String', Value: ARN },
        attributes: {},
        dependencies: ['Ad'],
      },
    },
    outputs: {},
    lastModified: 0,
  };
  const template = {
    Resources: {
      Ad: { Type: TYPE, Properties: bag(after) },
      Reader: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: { Ref: 'Ad' } } },
    },
  };
  // Ref still answers the recorded ARN before the deploy.
  const resolve = async (value: unknown): Promise<unknown> =>
    JSON.parse(JSON.stringify(value).replaceAll('{"Ref":"Ad"}', JSON.stringify(ARN)));
  return new DiffCalculator().calculateDiff(state, template, resolve);
}

const nameReplaces = async (before: unknown, after: unknown): Promise<boolean> => {
  const ad = (await plan(before, after)).get('Ad');
  const change = ad?.propertyChanges?.find((c) => c.path === 'Name');
  expect(change).toBeDefined();
  return change?.requiresReplacement ?? false;
};

describe('AWS::IVS::AdConfiguration Name (go-to-k/cdkd#9004)', () => {
  // As CloudFormation does; the reference is judged once it resolves.
  it.each([
    ['removed', 'a', undefined, true],
    ['emptied', 'a', '', true],
    ['changed', 'a', 'b', false],
    ['added', undefined, 'a', false],
    ['an empty name removed', '', undefined, false],
    ['a reference in its place', 'a', REFERENCE, false],
    ['a recorded mask, which may hide an empty name, removed', '***', undefined, false],
    ['a recorded mask emptied', '***', '', false],
  ])('%s', async (_label, before, after, expected) => {
    expect(await nameReplaces(before, after)).toBe(expected);
  });

  it('plans the consumer of its Ref with the replacement, and leaves it alone on a rename', async () => {
    const reader = async (after: unknown) => (await plan('a', after)).get('Reader')?.changeType;
    expect(await reader(undefined)).toBe('UPDATE');
    expect(await reader('b')).toBe('NO_CHANGE');
  });

  it('judges a name that resolves to empty during the deploy', () => {
    const verdict = (desired: unknown) =>
      resolvedCreateOnlyMove({
        rules: new ReplacementRulesRegistry(),
        resourceType: TYPE,
        key: 'Name',
        current: 'a',
        desired,
        siblings: { oldProperties: bag('a'), newProperties: bag(desired) },
        createOnlyPaths: [],
        updatePolicy: undefined,
      }).verdict;
    expect(verdict('')).toBe('replace');
    expect(verdict('b')).toBe('keep');
  });

  it('needs no --force-stateful-recreation', () => {
    expect(isStatefulRecreateTargetForReplace(TYPE, bag('a'), undefined)).toBeNull();
  });
});
