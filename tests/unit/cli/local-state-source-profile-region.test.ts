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
import { setActiveWorkloadAwsWiring, setAwsEmulatorServiceRouting } from 'cdk-local/internal';
import { loadStateForRoutedStacks } from '../../../src/cli/commands/local-start-api.js';
import { resolveInvokeTemplateEnv } from '../../../src/cli/commands/local-invoke/command.js';
import { applyPerContainerNames } from '../../../src/cli/commands/local-run-task/command.js';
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
  setActiveWorkloadAwsWiring(undefined);
  setAwsEmulatorServiceRouting(undefined);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The region each CloudFormation read was built for. */
function cfnRegions(): string[] {
  const regions: string[] = [];
  vi.spyOn(CfnLocalStateProvider.prototype, 'load').mockImplementation(async function (this: CfnLocalStateProvider) {
    regions.push((this as unknown as { region: string }).region);
    return undefined;
  });
  return regions;
}
const CFN_PROFILE = { fromState: false, fromCfnStack: true, profile: 'p', statePrefix: 'cdkd' };

describe('--from-cfn-stack with a profile-only region', () => {
  it('local invoke reads CloudFormation in the profile region (no AWS Emulator)', async () => {
    const regions = cfnRegions();
    const fn = {
      Type: 'AWS::Lambda::Function',
      Properties: { Runtime: 'nodejs20.x', Handler: 'index.handler', Environment: { Variables: { T: { Ref: 'Tbl' } } } },
    };
    const stack = { ...STACK, template: { Resources: { Fn: fn } } } as unknown as StackInfo;
    await resolveInvokeTemplateEnv({ logicalId: 'Fn', resource: fn, stack } as never, CFN_PROFILE as never);
    expect(regions).toEqual(['eu-west-2']);
  });

  it("local run-task's per-container reads (mixed mode) take the profile region", async () => {
    const regions = cfnRegions();
    const override = { endpoint: 'https://127.0.0.1:9381' };
    setActiveWorkloadAwsWiring({ mode: 'forward', mixed: { realServices: ['DYNAMODB'], emulatorClientOverride: override }, dispose: () => {} } as never);
    setAwsEmulatorServiceRouting({ realServices: ['DYNAMODB'], override, envOverrides: { web: { AWS_ENDPOINT_URL_DYNAMODB: 'real-aws' } } } as never);
    const base = { containers: [{ name: 'web', environment: {}, secrets: [] }] };
    await applyPerContainerNames(
      base as never,
      'Svc/Task',
      [],
      { stackName: 'Svc', region: undefined } as never,
      CFN_PROFILE as never,
      { stateResources: {}, pseudoParameters: {} } as never
    ).catch(() => undefined);
    expect(regions.length).toBeGreaterThan(0);
    expect(new Set(regions)).toEqual(new Set(['eu-west-2']));
  });

  it("local start-api reads CloudFormation in the --profile's configured region", async () => {
    const regions = cfnRegions();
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
