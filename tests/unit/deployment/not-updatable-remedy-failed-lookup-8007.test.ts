/**
 * go-to-k/cdkd#8007: a Cloud Control `NotUpdatable` refusal after this type's
 * create-only lookup FAILED names the failed lookup as the cause, not a missing
 * replacement rule — the diff classified the change from the bundled snapshot,
 * and a run whose lookup succeeds previews the replacement.
 */

import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudFormationSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import {
  clearCreateOnlyPropertiesCache,
  getCreateOnlyPropertyPaths,
} from '../../../src/provisioning/create-only-properties.js';
import { notUpdatableRemedy } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';

const TYPE = 'AWS::Events::EventBusPolicy';

const remedy = (): string =>
  notUpdatableRemedy({
    logicalId: 'BusPolicy',
    resourceType: TYPE,
    stackName: 'S',
    changedProperties: new Set(['StatementId']),
    record: { physicalId: 'p', resourceType: TYPE, properties: {} } as never,
    updateReplacePolicy: undefined,
    nestedChild: false,
  });

describe('NotUpdatable remedy after a failed create-only lookup (go-to-k/cdkd#8007)', () => {
  beforeEach(() => {
    mockCloudFormationSend.mockReset();
    clearCreateOnlyPropertiesCache();
  });

  it('asks for a missing replacement rule when the lookup succeeded', async () => {
    mockCloudFormationSend.mockResolvedValueOnce({
      Schema: JSON.stringify({ createOnlyProperties: ['/properties/EventBusName'] }),
    });
    await getCreateOnlyPropertyPaths(TYPE);

    const text = remedy();
    expect(text).toContain('cdkd has no replacement rule for this property yet');
    expect(text).not.toContain('could not read');
  });

  it('names the failed DescribeType lookup instead when it fell back', async () => {
    mockCloudFormationSend.mockRejectedValueOnce(new Error('Rate exceeded'));
    await getCreateOnlyPropertyPaths(TYPE);

    const text = remedy();
    expect(text).toContain(
      `cdkd could not read the ${TYPE} schema earlier in this run (cloudformation:DescribeType failed`
    );
    expect(text).toContain('Re-run once DescribeType succeeds');
    expect(text).not.toContain('cdkd has no replacement rule for this property yet');
    // The report link stays, behind the re-run: the rule may really be missing.
    expect(text).toContain('If that run still does not preview it, report it');
    expect(text).toContain('github.com/go-to-k/cdkd/issues/new');
    // The replacement command stays offered either way.
    expect(text).toContain('--replace-resource BusPolicy');
  });

  it('keeps naming the failed lookup after a later lookup of the type succeeds', async () => {
    mockCloudFormationSend.mockRejectedValueOnce(new Error('Rate exceeded'));
    await getCreateOnlyPropertyPaths(TYPE);
    // The update-time lookup (cloud-control/update.ts) succeeds once the
    // throttle clears (a failure is not cached, so this asks live); the diff
    // had already classified from the fallback.
    mockCloudFormationSend.mockResolvedValueOnce({
      Schema: JSON.stringify({ createOnlyProperties: ['/properties/EventBusName'] }),
    });
    await getCreateOnlyPropertyPaths(TYPE);
    expect(mockCloudFormationSend).toHaveBeenCalledTimes(2);
    expect(remedy()).toContain('earlier in this run');
  });
});
