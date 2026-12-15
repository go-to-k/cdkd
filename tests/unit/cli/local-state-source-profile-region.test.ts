/**
 * go-to-k/cdkd#8374 review: `local start-api` (like `invoke` and `run-task`)
 * hands cdk-local `resolveCfnFallbackRegion`, as `invoke-agentcore` already
 * did. An env-agnostic stack under `--from-cfn-stack --profile p` now reads
 * CloudFormation in the profile's configured region, where it used to fail for
 * want of a region. That is a behaviour change outside AWS Emulator too.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CfnLocalStateProvider } from 'cdk-local';
import { loadStateForRoutedStacks } from '../../../src/cli/commands/local-start-api.js';
import type { StackInfo } from '../../../src/synthesis/assembly-reader.js';
import type { DiscoveredRoute } from '../../../src/local/route-discovery.js';

const STACK = {
  stackName: 'Api',
  displayName: 'Api',
  region: undefined,
  template: {
    Resources: {
      Fn1234: {
        Type: 'AWS::Lambda::Function',
        Properties: { Runtime: 'nodejs20.x', Handler: 'index.handler' },
        Metadata: { 'aws:cdk:path': 'Api/Fn/Resource' },
      },
    },
  },
} as unknown as StackInfo;

const saved: Record<string, string | undefined> = {};
let dir = '';
beforeEach(() => {
  for (const k of ['AWS_CONFIG_FILE', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE']) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  dir = mkdtempSync(join(tmpdir(), 'cdkd-8374-profile-'));
  writeFileSync(join(dir, 'config'), '[profile p]\nregion = eu-west-2\n');
  process.env['AWS_CONFIG_FILE'] = join(dir, 'config');
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('--from-cfn-stack with a profile-only region (no AWS Emulator)', () => {
  it("reads CloudFormation in the --profile's configured region", async () => {
    const regions: string[] = [];
    vi.spyOn(CfnLocalStateProvider.prototype, 'load').mockImplementation(async function (this: CfnLocalStateProvider) {
      regions.push((this as unknown as { region: string }).region);
      return undefined;
    });
    const route = { lambdaLogicalId: 'Fn1234', apiStackName: 'Api' } as unknown as DiscoveredRoute;
    await loadStateForRoutedStacks([STACK], [route], [], {
      fromState: false,
      fromCfnStack: true,
      profile: 'p',
      statePrefix: 'cdkd',
    } as never);
    expect(regions).toEqual(['eu-west-2']);
  });
});
