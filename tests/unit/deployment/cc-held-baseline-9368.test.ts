/** What AWS showed while the same value was deployed proves a Cloud Control value only once its reads held still. */
import { describe, it, expect } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { unsettledAfterUpdate } from '../../../src/deployment/unsettled-convergence.js';

const observed = { P: [{ N: 'AWS spells it so' }] };
const check = (live: unknown, heldNames?: string[], trusts = true): Promise<string[]> => {
  const provider = Object.create(CloudControlProvider.prototype) as CloudControlProvider;
  provider.readCurrentState = async () => ({ P: live });
  return unsettledAfterUpdate({
    provider,
    logicalId: 'R',
    physicalId: 'r',
    resourceType: 'AWS::Test::Unknown',
    recordedProperties: { P: [{ N: 'sent' }] },
    names: new Set(['P']),
    desired: { P: [{ N: 'sent' }] },
    baseline: { observed, trusts: () => trusts },
    heldNames,
  });
};

describe('the baseline of a Cloud Control resource (#9368)', () => {
  it.each([
    ['held still at the baseline', observed.P, ['P'], true, []],
    ['at the baseline, not held', observed.P, undefined, true, ['P']],
    ['at the baseline, another name held', observed.P, ['Q'], true, ['P']],
    ['held still at another value', [{ N: 'attempted' }], ['P'], true, ['P']],
    ['held at a baseline read for another value', observed.P, ['P'], false, ['P']],
  ])('%s', async (_what, live, heldNames, trusts, kept) => {
    expect(await check(live, heldNames as string[] | undefined, trusts as boolean)).toEqual(kept);
  });
});
