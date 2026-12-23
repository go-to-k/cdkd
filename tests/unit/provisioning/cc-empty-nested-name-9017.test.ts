import { afterEach, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  fallbackNamePathFor,
  fallbackNameRuleTypes,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';

// go-to-k/cdkd#9017: whoever calls it (a deploy, a rollback, a stack without an instance id), the
// Cloud Control route sends an empty nested name as an omitted one.
afterEach(() => {
  vi.restoreAllMocks();
});

const nested = fallbackNameRuleTypes().filter((type) => fallbackNamePathFor(type)!.length > 1);

it.each(nested)('%s: create and update leave an empty name out', async (type) => {
  const [block, leaf] = fallbackNamePathFor(type)! as [string, string];
  const empty = { [block]: { [leaf]: '', Description: 'new' } };
  const omitted = { [block]: { Description: 'new' } };
  const provider = new CloudControlProvider();
  const created = vi
    .spyOn(provider, 'createInIdLogScope')
    .mockResolvedValue({ physicalId: 'x', attributes: {} });
  const updated = vi
    .spyOn(provider, 'updateOnce')
    .mockResolvedValue({ physicalId: 'x', wasReplaced: false, attributes: {} });
  const legacy = { stackName: 'App', stackInstanceId: undefined, nameGenerations: undefined };
  await withStackScope(legacy, async () => {
    await provider.create('R', type, empty);
    await provider.update('R', 'x', type, empty, { [block]: { [leaf]: '', Description: 'old' } });
  });
  expect(created.mock.calls[0]![2]).toEqual(omitted);
  expect(updated.mock.calls[0]!.slice(3, 5)).toEqual([omitted, { [block]: { Description: 'old' } }]);
  // The caller's bag, which the record keeps, is untouched.
  expect(empty[block]).toHaveProperty(leaf, '');
});
