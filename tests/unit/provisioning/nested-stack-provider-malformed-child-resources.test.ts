import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_RESOURCES_MALFORMED } from '../../../src/state/malformed-resources-bag.js';
import { CdkdError } from '../../../src/utils/error-handler.js';
import { runDestroyForStack } from '../../../src/cli/commands/destroy-runner.js';

vi.mock('../../../src/deployment/deploy-engine.js', () => ({
  DeployEngine: vi.fn(),
  DEFAULT_RESOURCE_WARN_AFTER_MS: 5 * 60 * 1000,
  DEFAULT_RESOURCE_TIMEOUT_MS: 30 * 60 * 1000,
}));
vi.mock('../../../src/cli/commands/destroy-runner.js', () => ({
  runDestroyForStack: vi.fn(async () => ({
    stackName: 'Parent~Child',
    cancelled: false,
    skippedEmpty: false,
    deletedCount: 0,
    retainedCount: 0,
    skippedCount: 0,
    guardIndeterminateCount: 0,
    errorCount: 0,
    interrupted: false,
  })),
}));

const REGION = 'us-east-1';

function childState(resources: unknown, opts: { omitResources?: boolean } = {}): StackState {
  const state: StackState = {
    version: 9,
    stackName: 'Parent~Child',
    region: REGION,
    resources: resources as StackState['resources'],
    outputs: {},
    lastModified: 1,
  };
  if (opts.omitResources) delete (state as Partial<StackState>).resources;
  return state;
}

let templateFile: string | undefined;
function templatePath(): string {
  if (templateFile) return templateFile;
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-3161-nested-'));
  templateFile = join(dir, 'child.nested.template.json');
  writeFileSync(
    templateFile,
    JSON.stringify({
      AWSTemplateFormatVersion: '2010-09-09',
      Resources: { Foo: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b1' } } },
    })
  );
  return templateFile;
}

function makeContext(
  state: StackState,
  destroyOptions?: NestedStackProviderContext['destroyOptions']
): NestedStackProviderContext {
  return {
    ...(destroyOptions !== undefined && { destroyOptions }),
    stateBackend: {
      getState: vi.fn(async () => ({ state, etag: 'e' })),
    } as unknown as NestedStackProviderContext['stateBackend'],
    lockManager: {} as NestedStackProviderContext['lockManager'],
    providerRegistry: {} as NestedStackProviderContext['providerRegistry'],
    parentStackName: 'Parent',
    parentRegion: REGION,
    accountId: '123456789012',
    awsClients: {} as NestedStackProviderContext['awsClients'],
    stateBucket: 'cdkd-state-test',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    dagBuilder: {} as NestedStackProviderContext['dagBuilder'],
    diffCalculator: {} as NestedStackProviderContext['diffCalculator'],
    options: { concurrency: 1 },
    nestedTemplates: { Child: templatePath() },
  };
}

const destroyChild = async (
  state: StackState,
  destroyOptions?: NestedStackProviderContext['destroyOptions']
): Promise<void> => {
  const provider = new NestedStackProvider();
  await withNestedStackContext(makeContext(state, destroyOptions), () =>
    provider.delete('Child', 'Parent~Child', 'AWS::CloudFormation::Stack')
  );
};

describe("NestedStackProvider.delete refuses a child's malformed resources (go-to-k/cdkd#3161)", () => {
  beforeEach(() => vi.clearAllMocks());

  const MALFORMED: Array<[string, unknown]> = [
    ['a list bag', []],
    ['a number bag', 5],
    ['a boolean bag', true],
    ['a string bag', 'ab'],
    ['a null bag', null],
  ];

  for (const [label, bag] of MALFORMED) {
    it(`refuses ${label} with the shared code, before the child destroy runs`, async () => {
      const err = (await destroyChild(childState(bag)).catch((e: unknown) => e)) as CdkdError;
      expect(err).toBeInstanceOf(CdkdError);
      expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
      expect(err.message).toContain(`has no readable 'resources' map`);
      expect(err.message).not.toContain('Cannot convert undefined or null to object');
      expect(
        runDestroyForStack,
        'the child destroy was entered before the refusal, so the count above it already ran'
      ).not.toHaveBeenCalled();
    });
  }

  it('refuses an ABSENT child resources bag', async () => {
    const err = (await destroyChild(childState(undefined, { omitResources: true })).catch(
      (e: unknown) => e
    )) as CdkdError;
    expect(err).toBeInstanceOf(CdkdError);
    expect(err.code).toBe(STATE_RESOURCES_MALFORMED);
    expect(runDestroyForStack).not.toHaveBeenCalled();
  });

  it("names the CHILD's stack, not the parent's", async () => {
    const err = (await destroyChild(childState([])).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain('Parent~Child');
    expect(
      err.message,
      'the refusal named the parent, so an operator inspects the wrong record'
    ).not.toMatch(/State for 'Parent'/);
  });

  it("qualifies the child's inspect line with the account the child's runner is handed (go-to-k/cdkd#3909)", async () => {
    const err = (await destroyChild(childState([]), {
      profile: 'prod',
      statePrefix: 'team-a',
    } as NestedStackProviderContext['destroyOptions']).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain(
      `--json --profile prod --state-bucket cdkd-state-test --state-prefix team-a`
    );
    const bare = (await destroyChild(childState([])).catch((e: unknown) => e)) as Error;
    expect(bare.message).toContain('--json --state-bucket cdkd-state-test\n');
    expect(bare.message).not.toContain('--profile');
  });

  it('lets a POPULATED child bag through to the child destroy', async () => {
    await destroyChild(
      childState({ Foo: { physicalId: 'foo-123', resourceType: 'AWS::S3::Bucket', properties: {} } })
    );
    expect(runDestroyForStack).toHaveBeenCalled();
  });

  it('lets a legitimately EMPTY child bag through to the child destroy', async () => {
    await destroyChild(childState({}));
    expect(runDestroyForStack).toHaveBeenCalled();
  });
});
