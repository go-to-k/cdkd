import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#8009: `cdkd drift` skips a Cloud Control readback's schema
// read-only positions the template does not declare (#6485). When
// `cloudformation:DescribeType` failed, the lookup answered `undefined` and
// drift skipped nothing, so a read-only field AWS changed (a canary's `State`)
// was reported as drift. A failed lookup now answers from the bundled snapshot.

const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockCloudFormationSend } }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import {
  clearReadOnlyPropertiesCache,
  getReadOnlyPropertyPaths,
} from '../../../src/provisioning/read-only-properties.js';
import { readOnlyUncomparedDriftPaths } from '../../../src/cli/commands/drift/baseline-keys.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';

describe('drift read-only skip under a failed DescribeType lookup (go-to-k/cdkd#8009)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearReadOnlyPropertiesCache();
    describeTypeRetryDelays.sleep = async () => {};
    mockCloudFormationSend.mockRejectedValue(
      Object.assign(new Error('AccessDenied'), { $metadata: { httpStatusCode: 403 } })
    );
  });

  afterEach(() => {
    delete describeTypeRetryDelays.sleep;
  });

  const template = { Name: 'can', RuntimeVersion: 'syn-nodejs-puppeteer-9.1' };
  const baseline = { ...template, State: 'RUNNING', Code: { SourceLocationArn: 'arn:1' } };

  it('skips the undeclared read-only fields and still reports a declared one', async () => {
    const skip = readOnlyUncomparedDriftPaths(
      await getReadOnlyPropertyPaths('AWS::Synthetics::Canary'),
      template
    );
    expect(skip).toEqual(expect.arrayContaining(['State', 'Code.SourceLocationArn']));

    const aws = {
      ...template,
      RuntimeVersion: 'syn-nodejs-puppeteer-10.0',
      State: 'STOPPED',
      Code: { SourceLocationArn: 'arn:2' },
    };
    const paths = calculateResourceDrift(baseline, aws, { ignorePaths: skip }).map(
      (change) => change.path
    );
    expect(paths).toContain('RuntimeVersion');
    expect(paths).not.toContain('State');
    expect(paths.some((p) => p.startsWith('Code'))).toBe(false);
  });
});
