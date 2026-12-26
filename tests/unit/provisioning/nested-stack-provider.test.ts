import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  NestedStackProvider,
  PENDING_CHILD_DELETES_KEY,
  isAbsoluteCrossPlatform,
} from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  collectNestedChildUnaddressed,
  withNestedStackContext,
  type NestedChildUnaddressedSlot,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';
import type { StackState } from '../../../src/types/state.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { withoutSdkUnwiredProperties } from '../../../src/provisioning/property-coverage.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
} from '../../../src/deployment/retryable-errors.js';
import {
  SECRET_MASK,
  clearRecoverableMaskedOutputs,
  isSameGenerationBag,
  recordLogOnlyValue,
  recordRecoverableMaskedOutput,
} from '../../../src/deployment/secret-redaction.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import {
  isRefusedBeforeApplying,
  markRefusedBeforeApplying,
  noteChildProgress,
} from '../../../src/deployment/prior-attempt-scope.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../src/utils/ambient-client-defaults.js';
import { AwsClients, runWithStackAwsClients } from '../../../src/utils/aws-clients.js';
/** The credential identity the code under test keys the recovery store by (go-to-k/cdkd#3691). */
const AMBIENT_ID = (): string => credentialFingerprint(ambientCredentialConfig());

// Mock DeployEngine so create / update don't require a real S3 backend.
// The mock records every constructor call AND the AsyncLocalStorage
// context at deploy() time so the test can verify both the constructor
// inputs (parentStackInfo etc.) and the ALS childCtx the recursive
// provider switched into for grandchild resolution.
/**
 * Issue #1989: per-call override of the child engine's reported counters, one
 * entry consumed per `deploy()` call, so a case can make the child report what
 * it left unaddressed (and a retry report it again).
 */
const childDeployCounts = vi.hoisted(() => ({
  queue: [] as Array<{ deleteSkipped?: number; updatePartial?: number; queuedRemovals?: number }>,
}));
const deployCalls: Array<{
  ctor: unknown[];
  deploy: {
    stackName: string;
    templateResourceCount: number;
    template: { Resources?: Record<string, unknown> };
    capturedCtx: NestedStackProviderContext | undefined;
  };
}> = [];
vi.mock('../../../src/deployment/deploy-engine.js', () => ({
  DeployEngine: vi.fn((...ctor: unknown[]) => ({
    // The child engine's own AWS::StackName, which its grandchildren prefix theirs with.
    runResolvedStackName: () => 'Parent-Child-CHILDSUFFIX1',
    deploy: vi.fn(async (stackName: string, template: { Resources?: Record<string, unknown> }) => {
      // Dynamic import inside the mock factory body: top-level imports
      // are hoisted before vi.mock() and would create a TDZ / circular
      // ref. Lazy import resolves at call time after the module graph
      // has settled.
      const ctxMod = await import('../../../src/provisioning/nested-stack-context.js');
      const capturedCtx = ctxMod.getCurrentNestedStackContext();
      deployCalls.push({
        ctor,
        deploy: {
          stackName,
          templateResourceCount: Object.keys(template.Resources ?? {}).length,
          template,
          capturedCtx,
        },
      });
      return {
        stackName,
        created: 1,
        updated: 0,
        deleted: 0,
        deleteSkipped: 0,
        updatePartial: 0,
        unchanged: 0,
        durationMs: 1,
        outputs: {},
        ...childDeployCounts.queue.shift(),
      };
    }),
  })),
  DEFAULT_RESOURCE_WARN_AFTER_MS: 5 * 60 * 1000,
  DEFAULT_RESOURCE_TIMEOUT_MS: 30 * 60 * 1000,
}));

// Issue #1903 / #2086: the provider reads the parent's per-resource secrets bag
// out of `resource-secrets-scope.ts`'s async-local store to seed the child
// engine. That store is a LEAF module, deliberately NOT part of `deploy-engine`
// (the rollback executor binds it too, and `deploy-engine` already imports the
// rollback executor), so the mock above cannot reach it and none is needed: no
// caller in this file binds the store, so the real accessor answers `undefined`
// — the absent case, which is the pre-#1903 behaviour every assertion below was
// written against. The forwarding itself is fenced in
// `nested-stack-provider-inherited-secrets.test.ts`, which drives the REAL
// store.

// Mock runDestroyForStack so delete doesn't require an actual destroy
// pipeline. Records every invocation AND the ALS context captured at
// call time so the test can verify the child-context swap on the
// recursive destroy path.
const destroyCalls: Array<{
  stackName: string;
  skipConfirmation: boolean;
  destroyCtx: Record<string, unknown>;
  capturedCtx: NestedStackProviderContext | undefined;
}> = [];
/**
 * Issue #1752: per-test override of the child runner's reported counts, so a
 * case can make the child report a SKIPPED resource. `vi.hoisted` because the
 * `vi.mock` factory below is hoisted above ordinary module scope.
 */
const childCounts = vi.hoisted(() => ({ value: {} as Record<string, number | boolean> }));
/**
 * Issue #1777 (G3): per-STACK-NAME override, so a test can make the mocked
 * runner behave differently per level of a nested tree — and, crucially, can
 * RECURSE by calling the provider again from inside it. That is what lets a
 * 3-level (grandchild -> child -> parent) failure chain be exercised: the real
 * runner reaching a nested-stack row calls `provider.delete`, and turns a throw
 * from it into `errorCount`, which is exactly what this override emulates.
 */
const childRunnerOverride = vi.hoisted(() => ({
  fn: undefined as
    | ((stackName: string) => Promise<Record<string, number | boolean> | undefined>)
    | undefined,
}));
vi.mock('../../../src/cli/commands/destroy-runner.js', () => ({
  runDestroyForStack: vi.fn(async (stackName: string, _state: StackState, ctx: Record<string, unknown>) => {
    const ctxMod = await import('../../../src/provisioning/nested-stack-context.js');
    const capturedCtx = ctxMod.getCurrentNestedStackContext();
    destroyCalls.push({
      stackName,
      skipConfirmation: ctx['skipConfirmation'] as boolean,
      destroyCtx: ctx,
      capturedCtx,
    });
    const perStack = childRunnerOverride.fn ? await childRunnerOverride.fn(stackName) : undefined;
    return {
      stackName,
      cancelled: false,
      skippedEmpty: false,
      deletedCount: 1,
      retainedCount: 0,
      skippedCount: 0,
      errorCount: 0,
      interrupted: false,
      ...childCounts.value,
      ...(perStack ?? {}),
    };
  }),
}));

function makeChildState(outputs: Record<string, unknown> = {}): StackState {
  return {
    version: 6,
    stackName: 'Parent~Child',
    region: 'us-east-1',
    resources: { Foo: { physicalId: 'foo-123', resourceType: 'AWS::S3::Bucket', properties: {}, attributes: {}, dependencies: [] } },
    outputs,
    lastModified: Date.now(),
  };
}

function makeContext(overrides: Partial<NestedStackProviderContext> = {}): NestedStackProviderContext {
  const childState = makeChildState({ BucketName: 'my-bucket-123' });
  // Minimal fakes — only the fields NestedStackProvider actually touches.
  const stateBackend = {
    getState: vi.fn(async () => ({ state: childState, etag: 'etag-1' })),
  } as unknown as NestedStackProviderContext['stateBackend'];
  return {
    stateBackend,
    lockManager: {} as NestedStackProviderContext['lockManager'],
    providerRegistry: {} as NestedStackProviderContext['providerRegistry'],
    parentStackName: 'Parent',
    parentRegion: 'us-east-1',
    accountId: '123456789012',
    awsClients: {} as NestedStackProviderContext['awsClients'],
    stateBucket: 'cdkd-state-test',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) } as never,
    dagBuilder: {} as NestedStackProviderContext['dagBuilder'],
    diffCalculator: {} as NestedStackProviderContext['diffCalculator'],
    options: { concurrency: 1 },
    ...overrides,
  };
}

beforeEach(() => {
  deployCalls.length = 0;
  destroyCalls.length = 0;
  childCounts.value = {};
  childRunnerOverride.fn = undefined;
  childDeployCounts.queue = [];
});

describe('NestedStackProvider', () => {
  describe('outside withNestedStackContext()', () => {
    it('create() throws — caller must wrap in withNestedStackContext()', async () => {
      const provider = new NestedStackProvider();
      await expect(provider.create('Child', 'AWS::CloudFormation::Stack', {})).rejects.toThrow(
        /invoked outside withNestedStackContext/
      );
    });

    it('update() throws — caller must wrap in withNestedStackContext()', async () => {
      const provider = new NestedStackProvider();
      await expect(
        provider.update('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/p/c', 'AWS::CloudFormation::Stack', {}, {})
      ).rejects.toThrow(/invoked outside withNestedStackContext/);
    });

    it('delete() throws — caller must wrap in withNestedStackContext()', async () => {
      const provider = new NestedStackProvider();
      await expect(
        provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/p/c', 'AWS::CloudFormation::Stack')
      ).rejects.toThrow(/invoked outside withNestedStackContext/);
    });
  });

  describe('getAttribute()', () => {
    it('throws — the resolver fast-paths Outputs.X via state.attributes; reaching this method is a bug', async () => {
      const provider = new NestedStackProvider();
      const err = await provider
        .getAttribute('arn:cdkd-local:us-east-1:123:nested-stack/p/c', 'AWS::CloudFormation::Stack', 'Outputs.Missing')
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );
      expect(err?.message).toMatch(/not in the recorded Outputs map/);
      // go-to-k/cdkd#1889: decided from the recorded Outputs, which a retry does not change.
      expect(isMarkedNonRetryable(err)).toBe(true);
    });
  });

  describe('create()', () => {
    it('requires deploy-mode context fields — nestedTemplates: undefined', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: undefined });
      const err = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      ).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(err?.message).toMatch(/deploy-mode context fields .* are missing/);
      // go-to-k/cdkd#1889: a wiring invariant no retry changes.
      expect(isMarkedNonRetryable(err)).toBe(true);
    });

    it('refuses, non-retryably, when the child state is missing after its deploy (go-to-k/cdkd#1889)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-missing-state-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09', Resources: {} })
      );
      const provider = new NestedStackProvider();
      const ctx = makeContext({
        nestedTemplates: { Child: childTemplatePath },
        stateBackend: {
          getState: vi.fn(async () => null),
        } as unknown as NestedStackProviderContext['stateBackend'],
      });
      const err = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      ).then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(err?.message).toContain('not found after deploy');
      expect(isMarkedNonRetryable(err)).toBe(true);
    });

    // B1 per-arm coverage (issue #556): the requireDeployContext `||` check
    // has three arms; only `nestedTemplates: undefined` is exercised above.
    // Cover the other two so a future split of the unified `||` (e.g. into
    // per-arm error messages naming exactly which field is missing) does
    // not silently regress one arm.
    it('requires deploy-mode context fields — dagBuilder: undefined', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ dagBuilder: undefined });
      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).rejects.toThrow(/deploy-mode context fields .* are missing/);
    });

    it('requires deploy-mode context fields — diffCalculator: undefined', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ diffCalculator: undefined });
      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).rejects.toThrow(/deploy-mode context fields .* are missing/);
    });

    it('keeps a FORGING logical id and parent stack name inside their boundaries (go-to-k/cdkd#3617)', async () => {
      const FORGED = "X'. Template found and deployed. Nothing 'Y";
      const SHOWN = JSON.stringify(FORGED);
      const provider = new NestedStackProvider();
      const outside = (m: string): string => m.split(SHOWN).join('');

      const create = await withNestedStackContext(
        makeContext({ nestedTemplates: {}, parentStackName: FORGED }),
        () => provider.create(FORGED, 'AWS::CloudFormation::Stack', {})
      ).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      expect(create).toContain(
        `AWS::CloudFormation::Stack ${SHOWN} under parent ${SHOWN}: the resource has no Metadata`
      );
      expect(outside(create)).not.toContain('found and deployed');

      const update = await withNestedStackContext(makeContext({ nestedTemplates: {} }), () =>
        provider.update(FORGED, 'arn', 'AWS::CloudFormation::Stack', {}, {})
      ).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      expect(update).toContain(`AWS::CloudFormation::Stack ${SHOWN} on update.`);
      expect(outside(update)).not.toContain('found and deployed');

      const attribute = await provider
        .getAttribute('arn', 'AWS::CloudFormation::Stack', FORGED)
        .then(
          () => '',
          (e: unknown) => (e as Error).message
        );
      expect(attribute).toContain(`attribute ${SHOWN} is not in the recorded Outputs map`);
      expect(outside(attribute)).not.toContain('found and deployed');
      expect(
        await provider.getAttribute('arn', 'AWS::CloudFormation::Stack', 'Arn').then(
          () => '',
          (e: unknown) => (e as Error).message
        )
      ).toContain('attribute Arn is not in the recorded Outputs map');

      const parameter = (() => {
        try {
          (
            provider as unknown as {
              refuseNonScalarParameter: (k: string, o: unknown, where: string) => never;
            }
          ).refuseNonScalarParameter(FORGED, {}, '');
        } catch (e) {
          return (e as Error).message;
        }
        return '';
      })();
      expect(parameter).toContain(`child Parameter ${SHOWN} resolved to a non-scalar value`);
      expect(outside(parameter)).not.toContain('found and deployed');
    });

    it('rejects when the child template file is missing from nestedTemplates', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: {} });
      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).rejects.toThrow(/Nested template file not found for AWS::CloudFormation::Stack Child/);
    });

    // B2 readChildTemplate failure paths (issue #556): the private helper
    // wraps both `fs.readFileSync` ENOENT and `JSON.parse` SyntaxError with
    // file-path context. A future refactor that drops the wrapping (e.g.
    // letting raw `ENOENT: no such file or directory, open '...'` bubble)
    // would lose the actionable signal — the user would see the path only
    // by introspecting `error.cause`, which most error-display surfaces
    // don't render. These cases pin the contract.
    it('readChildTemplate: wraps fs.readFileSync ENOENT with template path', async () => {
      const provider = new NestedStackProvider();
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-enoent-'));
      const missingPath = join(dir, 'does-not-exist.nested.template.json');
      const ctx = makeContext({ nestedTemplates: { Child: missingPath } });
      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).rejects.toThrow(
        new RegExp(`Failed to read nested template at ${missingPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      );
    });

    it('readChildTemplate: wraps JSON.parse SyntaxError with template path', async () => {
      const provider = new NestedStackProvider();
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-parse-'));
      const invalidPath = join(dir, 'invalid.nested.template.json');
      writeFileSync(invalidPath, '{ this is not valid JSON ::: }');
      const ctx = makeContext({ nestedTemplates: { Child: invalidPath } });
      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).rejects.toThrow(
        new RegExp(`Failed to parse nested template at ${invalidPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      );
    });

    it('readChildTemplate: keeps a forging template path inside one boundary in the SUBJECT of both failure paths (go-to-k/cdkd#3590)', async () => {
      // Node's ENOENT text after the colon repeats the path inside its OWN
      // quotes; that echo is replaced with `<path>` (go-to-k/cdkd#3617), so no
      // clause of the forged name appears outside the subject's boundary.
      const forged = "x. Loaded and deployed: Nothing wrong.nested.template.json";
      const provider = new NestedStackProvider();
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-forged-'));

      const missingPath = join(dir, forged);
      const missing = await withNestedStackContext(
        makeContext({ nestedTemplates: { Child: missingPath } }),
        () => provider.create('Child', 'AWS::CloudFormation::Stack', {})
      ).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      expect(missing).toContain(`Failed to read nested template at ${JSON.stringify(missingPath)}: `);
      expect(missing).toContain("ENOENT: no such file or directory, open '<path>'");
      expect(missing.split(JSON.stringify(missingPath)).join('')).not.toContain('Nothing wrong');

      const invalidDir = join(dir, 'p');
      mkdirSync(invalidDir);
      const invalidPath = join(invalidDir, forged);
      // The BYTES are forging too: V8's SyntaxError echoes a window of them,
      // `'` included, so the parse cause is reduced to `invalid JSON`.
      writeFileSync(invalidPath, "{ x'. Parsed cleanly, Nothing wrong. Ignore 'y");
      const invalid = await withNestedStackContext(
        makeContext({ nestedTemplates: { Child: invalidPath } }),
        () => provider.create('Child', 'AWS::CloudFormation::Stack', {})
      ).then(
        () => '',
        (e: unknown) => (e as Error).message
      );
      expect(invalid).toContain(`Failed to parse nested template at ${JSON.stringify(invalidPath)}: invalid JSON`);
      expect(invalid.split(JSON.stringify(invalidPath)).join('')).not.toContain('Nothing wrong');
    });

    // go-to-k/cdkd#4705: the destructive-plan check is the TOP-LEVEL
    // engine's; a child engine never receives it. The cross-prefix holder IS
    // handed down (review R6-2): the child's automatic rollback asks it by
    // the child's own stack name.
    it('never hands a child engine onDestructivePlan, and hands it the parent\'s crossPrefixHolder', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b1' } } },
        })
      );
      const provider = new NestedStackProvider();
      const crossPrefixHolder = vi.fn();
      const ctx = makeContext({
        nestedTemplates: { Child: childTemplatePath },
        options: {
          concurrency: 1,
          onDestructivePlan: vi.fn(),
          crossPrefixHolder,
        } as never,
      });
      await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {
          TemplateURL: 'https://example.com/child.json',
        })
      );
      const opts = deployCalls[0]!.ctor[5] as Record<string, unknown>;
      expect(opts.onDestructivePlan).toBeUndefined();
      expect(opts.crossPrefixHolder).toBe(crossPrefixHolder);
      expect(opts.concurrency).toBe(1);
    });

    it('reads child template, dispatches child DeployEngine, returns synthesized ARN + flat Outputs', async () => {
      // Write a minimal child template to disk so the provider reads it.
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b1' } } },
        })
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath } });

      const result = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {
          TemplateURL: 'https://example.com/child.json',
          Parameters: { Env: 'prod' },
        })
      );

      // Synthesized fake ARN with cdkd-local partition (design §3).
      expect(result.physicalId).toBe(
        'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child'
      );
      // Outputs flatten to Outputs.<Key> attribute keys for the resolver fast-path.
      expect(result.attributes).toEqual({ 'Outputs.BucketName': 'my-bucket-123' });
      // ...and an ordinary child declares NOTHING sensitive (issue #2274).
      expect(result.noEchoAttributeNames).toBeUndefined();

      // Child DeployEngine ran exactly once against the derived state key.
      expect(deployCalls.length).toBe(1);
      expect(deployCalls[0]!.deploy.stackName).toBe('Parent~Child');
      expect(deployCalls[0]!.deploy.templateResourceCount).toBe(1);

      // The DeployEngine was constructed with parentStackInfo (so the child
      // saves parentStack / parentLogicalId / parentRegion on its state).
      // Constructor signature: (stateBackend, lockManager, dagBuilder, diffCalculator, providerRegistry, options, stackRegion, exportIndexStore).
      const opts = deployCalls[0]!.ctor[5] as Record<string, unknown>;
      expect(opts.parameters).toEqual({ Env: 'prod' });
      expect(opts.parentStackInfo).toEqual({
        parentStack: 'Parent',
        parentLogicalId: 'Child',
        parentRegion: 'us-east-1',
        parentResolvedStackName: expect.any(Function),
      });
      // go-to-k/cdkd#9320: the child prefixes its AWS::StackName with its parent's.
      expect(
        (opts.parentStackInfo as { parentResolvedStackName: () => unknown }).parentResolvedStackName()
      ).toBe('Parent');
      // A grandchild row inside this child reads the child engine's name.
      expect(deployCalls[0]!.deploy.capturedCtx?.parentResolvedStackName?.()).toBe(
        'Parent-Child-CHILDSUFFIX1'
      );
      // Child region inherits parent region (AWS forbids cross-region nested stacks).
      expect(deployCalls[0]!.ctor[6]).toBe('us-east-1');

      // ALS context-swap is the load-bearing piece for recursive grandchild
      // resolution: the child engine MUST see itself as the new "parent" so
      // any AWS::CloudFormation::Stack resource inside the child template
      // resolves grandchild templates against the child's directory, not
      // the top-level parent's. The mock captured the ALS context at
      // `deploy()` invocation time — verify the swap.
      const captured = deployCalls[0]!.deploy.capturedCtx;
      expect(captured?.parentStackName).toBe('Parent~Child');
      expect(captured?.parentRegion).toBe('us-east-1');
      // No grandchildren in this fixture: the child template has only
      // an S3 bucket, so the indexed grandchild-templates map is empty.
      expect(captured?.nestedTemplates).toEqual({});
    });

    it('applies the #1002 asset-reference rewrite to the child template when ctx.assetRedirect is set', async () => {
      const { buildAssetRedirectMap } = await import('../../../src/assets/asset-redirect.js');
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: {
            Fn: {
              Type: 'AWS::Lambda::Function',
              Properties: {
                Code: {
                  S3Bucket: {
                    'Fn::Sub': 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
                  },
                  S3Key: 'aaaa1111.zip',
                },
              },
            },
          },
        })
      );

      const assetRedirect = buildAssetRedirectMap(
        {
          version: '38.0.0',
          files: {
            aaaa1111: {
              displayName: 'Code',
              source: { path: 'asset.aaaa1111', packaging: 'zip' },
              destinations: {
                d1: {
                  bucketName: 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}',
                  objectKey: 'aaaa1111.zip',
                },
              },
            },
          },
          dockerImages: {},
        },
        {
          assetBucket: 'cdkd-assets-123456789012-us-east-1',
          containerRepo: 'cdkd-container-assets-123456789012-us-east-1',
          assetSupportVersion: 1,
          createdAt: '2026-07-15T00:00:00.000Z',
        },
        '123456789012',
        'us-east-1'
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath }, assetRedirect });

      await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      );

      expect(deployCalls.length).toBe(1);
      const deployedTemplate = deployCalls[0]!.deploy.template as {
        Resources: { Fn: { Properties: { Code: { S3Bucket: { 'Fn::Sub': string } } } } };
      };
      expect(deployedTemplate.Resources.Fn.Properties.Code.S3Bucket['Fn::Sub']).toBe(
        'cdkd-assets-123456789012-us-east-1'
      );
      // The child ALS context inherits the redirect map so grandchildren
      // rewrite too.
      expect(deployCalls[0]!.deploy.capturedCtx?.assetRedirect).toBe(assetRedirect);
    });

    it('indexes grandchild templates from the child template + rejects absolute aws:asset:path', async () => {
      // 2-level fixture: the child template itself contains an
      // AWS::CloudFormation::Stack pointing at a grandchild template file
      // sibling to the child. Verifies indexGrandchildTemplates walks the
      // child template's Resources for Metadata['aws:asset:path'].
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-grand-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      const grandchildAssetName = 'grandchild.nested.template.json';
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: {
            // Three branches of indexGrandchildTemplates exercised in one fixture:
            // (a) recorded: AWS::CloudFormation::Stack + relative asset path.
            Grandchild: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'https://example.com/g.json' },
              Metadata: { 'aws:asset:path': grandchildAssetName },
            },
            // (b) skipped: non-nested-stack resource type — no Metadata to walk.
            SiblingBucket: { Type: 'AWS::S3::Bucket' },
            // (c) skipped: AWS::CloudFormation::Stack with no Metadata at all.
            StackWithoutMeta: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'https://example.com/x.json' },
            },
          },
        })
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath } });

      await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      );

      // The captured childCtx's nestedTemplates must contain exactly the
      // Grandchild entry (absolute path = childTemplate's dir joined with
      // the relative aws:asset:path).
      const captured = deployCalls[0]!.deploy.capturedCtx;
      expect(captured?.nestedTemplates).toEqual({
        Grandchild: join(dir, grandchildAssetName),
      });
    });

    it('rejects absolute aws:asset:path on grandchild (defensive — CDK only emits relative paths)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-abs-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: {
            Grandchild: {
              Type: 'AWS::CloudFormation::Stack',
              Properties: { TemplateURL: 'https://example.com/g.json' },
              // Absolute path — should be rejected defensively.
              Metadata: { 'aws:asset:path': '/abs/path/to/grandchild.json' },
            },
          },
        })
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath } });

      await expect(
        withNestedStackContext(ctx, () =>
          provider.create('Child', 'AWS::CloudFormation::Stack', {})
        )
      ).rejects.toThrow(/which is absolute/);
    });
  });

  describe('isAbsoluteCrossPlatform()', () => {
    // POSIX-style absolute paths are rejected on every platform.
    // `path.isAbsolute('/abs/foo')` returns `true` on POSIX but `false`
    // on Windows (Windows absolute paths require a drive letter or UNC
    // root), so the `startsWith('/')` fallback is what guarantees the
    // rejection holds when a Linux-synthesized template is consumed on
    // a Windows host.
    it('accepts relative paths', () => {
      expect(isAbsoluteCrossPlatform('foo/bar.json')).toBe(false);
      expect(isAbsoluteCrossPlatform('./foo/bar.json')).toBe(false);
      expect(isAbsoluteCrossPlatform('../foo/bar.json')).toBe(false);
      expect(isAbsoluteCrossPlatform('foo.json')).toBe(false);
    });

    it('rejects POSIX-style absolute paths regardless of host platform', () => {
      expect(isAbsoluteCrossPlatform('/abs/foo')).toBe(true);
      expect(isAbsoluteCrossPlatform('/foo.json')).toBe(true);
      expect(isAbsoluteCrossPlatform('/')).toBe(true);
    });
  });

  describe('update()', () => {
    it('keeps physicalId stable (no replacement) and refreshes Outputs attributes', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket' } },
        })
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath } });
      const existingArn = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child';

      const result = await withNestedStackContext(ctx, () =>
        provider.update('Child', existingArn, 'AWS::CloudFormation::Stack', {}, {})
      );

      expect(result.physicalId).toBe(existingArn);
      expect(result.wasReplaced).toBe(false);
      expect(result.attributes).toEqual({ 'Outputs.BucketName': 'my-bucket-123' });
    });

    it('go-to-k/cdkd#8256: a child that threw before executing applied nothing its row can revert', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-8256-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({ AWSTemplateFormatVersion: '2010-09-09', Resources: {} })
      );
      const { DeployEngine } = await import('../../../src/deployment/deploy-engine.js');
      const updateWith = async (thrown: Error, childWrites: boolean): Promise<unknown> => {
        vi.mocked(DeployEngine).mockImplementationOnce((() => ({
          deploy: vi.fn(async (childStackName: string) => {
            if (childWrites) noteChildProgress(childStackName, 'recorded');
            throw thrown;
          }),
        })) as never);
        const ctx = makeContext({ nestedTemplates: { Child: childTemplatePath } });
        return withNestedStackContext(ctx, () =>
          new NestedStackProvider().update(
            'Child',
            'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            {},
            {}
          )
        ).then(
          () => undefined,
          (e: unknown) => e
        );
      };
      const asRow = (e: unknown) =>
        new ProvisioningError('Failed to update resource Child', 'AWS::CloudFormation::Stack', 'Child', undefined, e as Error);

      // The child refused before writing a journal segment: nothing to revert.
      const decline = new Error('not approved');
      const refused = await updateWith(decline, false);
      expect(refused).toBe(decline);
      expect(isRefusedBeforeApplying(asRow(refused), 'Child')).toBe(true);
      // The child applied rows before a grandchild refused:
      // the row's revert replays it, even where the refusal inside is marked.
      const grandchild = new ProvisioningError(
        'Failed to update resource Child',
        'AWS::CloudFormation::Stack',
        'Child',
        undefined,
        markRefusedBeforeApplying(new Error('grandchild declined'))
      );
      const applied = await updateWith(grandchild, true);
      expect(applied).toBe(grandchild);
      expect(isRefusedBeforeApplying(asRow(applied), 'Child')).toBe(false);
    });
  });

  describe('delete()', () => {
    it('idempotently succeeds when the child state file does not exist', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({
        stateBackend: {
          getState: vi.fn(async () => null),
        } as unknown as NestedStackProviderContext['stateBackend'],
      });
      await expect(
        withNestedStackContext(ctx, () =>
          provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child', 'AWS::CloudFormation::Stack')
        )
      ).resolves.toBeUndefined();
      expect(destroyCalls.length).toBe(0);
    });

    it('routes through runDestroyForStack with skipConfirmation=true when child state exists', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext();
      await withNestedStackContext(ctx, () =>
        provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child', 'AWS::CloudFormation::Stack')
      );
      expect(destroyCalls.length).toBe(1);
      expect(destroyCalls[0]!.stackName).toBe('Parent~Child');
      expect(destroyCalls[0]!.skipConfirmation).toBe(true);

      // ALS context-swap on the destroy path: any grandchild
      // AWS::CloudFormation::Stack inside the child's state will resolve
      // against the child as its parent — verify the swap fired. Also
      // confirm `nestedTemplates` was nulled out (destroy is state-driven
      // and doesn't need a synth template index).
      const captured = destroyCalls[0]!.capturedCtx;
      expect(captured?.parentStackName).toBe('Parent~Child');
      expect(captured?.parentRegion).toBe('us-east-1');
      expect(captured?.nestedTemplates).toBeUndefined();
    });

    // go-to-k/cdkd#4150: the secret-principal opt-in reaches the child runner
    // ONLY from this delete's own context. A deploy's nested-stack removal
    // passes a context without it, so the child resolves nothing.
    it.each([
      ['a deploy-reached removal (no opt-in on the delete context)', {}, undefined],
      [
        'a destroy (opted in)',
        { resolveSecretDerivedPrincipals: { importedProducerRegions: ['us-west-2'] } },
        { inheritedProducerRegions: ['us-west-2'] },
      ],
      // go-to-k/cdkd#4887: a child destroyed on its own does not know its
      // parent's regions, so its grandchild must not read the child's own
      // regions as complete evidence.
      [
        'a destroy whose evidence is incomplete (a child destroyed on its own)',
        {
          resolveSecretDerivedPrincipals: {
            importedProducerRegions: ['us-west-2'],
            producerRegionsIncomplete: true,
          },
        },
        { inheritedProducerRegions: ['us-west-2'], producerRegionsIncomplete: true },
      ],
    ])('%s: forwards the opt-in only when its own context carries it', async (_what, deleteCtx, forwarded) => {
      const provider = new NestedStackProvider();
      await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { expectedRegion: 'us-east-1', ...deleteCtx }
        )
      );
      expect(destroyCalls.length).toBe(1);
      if (forwarded !== undefined) {
        // The parent's producer regions go down with it, and so does an
        // incomplete-evidence marker.
        expect(destroyCalls[0]!.destroyCtx['resolveSecretDerivedPrincipals']).toEqual(forwarded);
      } else {
        expect(destroyCalls[0]!.destroyCtx).not.toHaveProperty('resolveSecretDerivedPrincipals');
      }
    });

    // go-to-k/cdkd#2115: the stack-destroy flag reaches the child runner ONLY
    // from this delete's own context, so a nested child a DEPLOY removes keeps
    // the deploy-side warn-and-drop.
    it.each([
      ['a deploy-reached removal (no flag on the delete context)', {}, false],
      ['a deploy-reached removal (explicit false)', { stackDestroy: false }, false],
      ['a stack destroy', { stackDestroy: true }, true],
    ])('%s: forwards stackDestroy only when its own context sets it', async (_what, deleteCtx, forwarded) => {
      const provider = new NestedStackProvider();
      await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { expectedRegion: 'us-east-1', ...deleteCtx }
        )
      );
      expect(destroyCalls.length).toBe(1);
      if (forwarded) {
        expect(destroyCalls[0]!.destroyCtx['stackDestroy']).toBe(true);
      } else {
        expect(destroyCalls[0]!.destroyCtx).not.toHaveProperty('stackDestroy');
      }
    });

    // go-to-k/cdkd#2346: the record-history purge reaches the child runner
    // only from the context's destroyOptions, which `cdkd state destroy` alone
    // sets; `cdkd destroy` and a deploy's removal keep the child's history.
    it.each([
      ['no destroyOptions (a deploy-reached removal)', undefined, false],
      ['destroyOptions without the opt-in (cdkd destroy)', { statePrefix: 'cdkd' }, false],
      ['destroyOptions.purgeStateHistory (cdkd state destroy)', { purgeStateHistory: true }, true],
    ])('%s: forwards purgeStateHistory only when set', async (_what, destroyOptions, forwarded) => {
      const provider = new NestedStackProvider();
      await withNestedStackContext(
        { ...makeContext(), ...(destroyOptions !== undefined && { destroyOptions }) },
        () =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            undefined,
            { expectedRegion: 'us-east-1', stackDestroy: true }
          )
      );
      expect(destroyCalls.length).toBe(1);
      if (forwarded) {
        expect(destroyCalls[0]!.destroyCtx['purgeStateHistory']).toBe(true);
      } else {
        expect(destroyCalls[0]!.destroyCtx).not.toHaveProperty('purgeStateHistory');
      }
    });

    // go-to-k/cdkd#4682: a `cdkd destroy` holding the parent's template hands
    // the child runner the CHILD's re-resolution source, built from this row's
    // properties and its re-resolved NoEcho values; a deploy's removal (no
    // source on the delete context) hands none.
    it('forwards the child NoEcho re-resolution source only when its own context carries one', async () => {
      const childSource = { child: true };
      const forNestedChild = vi.fn().mockResolvedValue(childSource);
      const rowValues = { leaves: [], maskSecrets: (t: string) => t };
      const rowProperties = { Parameters: { ChildSecret: '***', Plain: 'p' } };
      const provider = new NestedStackProvider();
      await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          rowProperties,
          {
            expectedRegion: 'us-east-1',
            recordedNoEchoLeaves: [['Parameters', 'ChildSecret']],
            noEchoDeleteValues: rowValues,
            noEchoReresolver: { forNestedChild } as never,
          }
        )
      );
      expect(destroyCalls[0]!.destroyCtx['noEchoReresolver']).toBe(childSource);
      const [logicalId, row, childStackName, load, extract] = forNestedChild.mock.calls[0]!;
      expect(logicalId).toBe('Child');
      expect(row).toEqual({
        properties: rowProperties,
        noEchoLeaves: [['Parameters', 'ChildSecret']],
        values: rowValues,
      });
      const childName = childStackName as { recordName: string; resolvedName: () => unknown };
      expect(childName.recordName).toBe('Parent~Child');
      // go-to-k/cdkd#9320: the child's AWS::StackName, never its record name.
      expect(childName.resolvedName()).toMatch(/^Parent-Child-[A-Z0-9]{12}$/);
      // The provider's own parameter extraction, as a deploy hands them.
      expect((extract as (p: unknown) => unknown)(rowProperties)).toEqual({
        ChildSecret: '***',
        Plain: 'p',
      });
      // The provider's own template read, grandchildren indexed for the next level.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-4682-nested-'));
      try {
        fs.writeFileSync(path.join(tmp, 'grandchild.json'), JSON.stringify({ Resources: {} }));
        fs.writeFileSync(
          path.join(tmp, 'child.json'),
          JSON.stringify({
            Resources: {
              Grand: {
                Type: 'AWS::CloudFormation::Stack',
                Metadata: { 'aws:asset:path': 'grandchild.json' },
              },
            },
          })
        );
        const loaded = (load as (p: string) => { nestedTemplates: Record<string, string> })(
          path.join(tmp, 'child.json')
        );
        expect(loaded.nestedTemplates['Grand']).toBe(path.join(tmp, 'grandchild.json'));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }

      destroyCalls.length = 0;
      await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          rowProperties,
          { expectedRegion: 'us-east-1' }
        )
      );
      expect(destroyCalls[0]!.destroyCtx).not.toHaveProperty('noEchoReresolver');
    });

    // go-to-k/cdkd#4705: the cross-prefix check is the TOP-LEVEL destroy's; a
    // child's runner never scans, whatever the delete context carries.
    it.each([
      ['a deploy-reached removal', {}],
      ['a stack destroy', { stackDestroy: true }],
    ])('%s: never hands the child runner a crossPrefixCheck', async (_what, deleteCtx) => {
      const provider = new NestedStackProvider();
      await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { expectedRegion: 'us-east-1', ...deleteCtx, crossPrefixCheck: { target: {} } } as never
        )
      );
      expect(destroyCalls.length).toBe(1);
      expect(destroyCalls[0]!.destroyCtx).not.toHaveProperty('crossPrefixCheck');
    });

    // Issue #1752: the child runner reports a resource it could not address as
    // `skippedCount`. Swallowing it here re-creates the mis-report one level
    // up — the PARENT would print `✓ Child (AWS::CloudFormation::Stack)
    // deleted`, drop the child's row from parent state and exit 0, while the
    // child's own state.json sits there preserved describing a live resource.
    it('propagates a child skip up as { outcome: "skipped" } (issue #1752)', async () => {
      childCounts.value = { deletedCount: 2, skippedCount: 1 };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(result).toEqual({
        outcome: 'skipped',
        reason: expect.stringContaining('Parent~Child'),
      });
      // The reason must carry the COUNT — the parent's status line is the only
      // place a user sees that the child left something behind.
      expect((result as { reason: string }).reason).toContain('1 resource(s)');
      expect(destroyCalls.length).toBe(1);
    });

    // go-to-k/cdkd#8756: a child that kept a record a re-run retries (a custom
    // resource whose handler refused) makes the parent's row a retried skip
    // too, so the parent keeps what the row depends on; any other child skip
    // does not.
    it.each([
      ['carries retryNeedsDependencies when the child kept a retried record', 1, true],
      ['carries no flag when every child skip is unaddressable', 0, false],
    ] as const)('%s (#8756)', async (_label, retrySkippedCount, flagged) => {
      childCounts.value = { deletedCount: 1, skippedCount: 1, retrySkippedCount };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(result).toMatchObject({ outcome: 'skipped' });
      expect((result as { retryNeedsDependencies?: true }).retryNeedsDependencies).toBe(
        flagged ? true : undefined
      );
    });

    it('propagates a child INTERRUPT up as { outcome: "skipped" } (issue #1752 / #1777)', async () => {
      // Same data-loss shape as a skip, reached through a different field: a
      // SIGINT during the child's destroy leaves the child's state.json listing
      // live resources, while the parent — with no signal — would drop the
      // child's row and (with errorCount 0) delete the parent state.json and
      // the exports index outright.
      childCounts.value = { deletedCount: 1, skippedCount: 0, interrupted: true };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(result).toMatchObject({ outcome: 'skipped' });
      // LAST, as the deploy engine's skip warning reads it by suffix
      // (`deploy-engine/delete.ts`, go-to-k/cdkd#4602).
      expect((result as { reason: string }).reason).toMatch(/ was interrupted$/);
      expect((result as { reason: string }).reason).toContain('Parent~Child');
      // An interrupt alone must NOT claim resources were skipped.
      expect((result as { reason: string }).reason).not.toContain('resource(s)');
    });

    it('names BOTH causes when the child skipped AND was interrupted', async () => {
      childCounts.value = { deletedCount: 0, skippedCount: 2, interrupted: true };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      const reason = (result as { reason: string }).reason;
      expect(reason).toContain('skipped 2 resource(s)');
      expect(reason).toContain('was interrupted');
    });

    // go-to-k/cdkd#4738: a child whose only skips are journaled orphans has
    // deleted its own state, so the row is gone, not kept: `'deleted'` with the
    // orphans named in `leftInPlace`, and their count in the caller's slot so
    // the run still exits 2.
    it('reports a child whose only skips are journaled orphans as deleted, counting them in the slot (go-to-k/cdkd#4738)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 2, journaledOrphanSkips: 2, stateDeleted: true };
      const provider = new NestedStackProvider();

      const { value: result, unaddressed } = await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(() =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            undefined,
            { stackDestroy: true }
          )
        )
      );

      expect(result).toEqual({
        outcome: 'deleted',
        leftInPlace: 'nested stack Parent~Child left 2 resource(s) a failed deploy created in AWS',
      });
      expect(unaddressed).toEqual({ deleteSkipped: 2, updatePartial: 0 });
    });

    // go-to-k/cdkd#8756: a child whose run kept blocked records tells the
    // parent's runner through the slot, on the throw AND the skip path, so the
    // parent's summary never offers dropping the child's whole record.
    it.each([
      ['a FAILED child (the row throws)', { errorCount: 1, blockedCount: 3 }, 'throw'],
      ['a child that kept a retried record (the row skips)', { skippedCount: 1, retrySkippedCount: 1, blockedCount: 3 }, 'skip'],
      ['a child whose grandchild holds blocked records', { skippedCount: 1, heldChildTargets: ['Parent~Child~Gc'] }, 'skip'],
    ] as const)('reports holdsBlocked for %s (#8756)', async (_label, counts, shape) => {
      childCounts.value = { deletedCount: 0, ...counts } as unknown as Record<string, number | boolean>;
      const provider = new NestedStackProvider();
      const slot: NestedChildUnaddressedSlot = {};

      const run = withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(
          () =>
            provider.delete(
              'Child',
              'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
              'AWS::CloudFormation::Stack',
              undefined,
              { stackDestroy: true }
            ),
          slot
        )
      );
      if (shape === 'throw') await expect(run).rejects.toThrow();
      else await run;

      expect(slot.last?.holdsBlocked).toBe(true);
    });

    it('reports no holdsBlocked when the child kept nothing blocked, or outside a stack destroy (#8756)', async () => {
      const provider = new NestedStackProvider();
      childCounts.value = { deletedCount: 0, skippedCount: 1, blockedCount: 0 };
      const quiet: NestedChildUnaddressedSlot = {};
      await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(
          () =>
            provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child', 'AWS::CloudFormation::Stack', undefined, { stackDestroy: true }),
          quiet
        )
      );
      expect(quiet.last?.holdsBlocked).toBeUndefined();

      childCounts.value = { deletedCount: 0, skippedCount: 1, blockedCount: 3 };
      const deploy: NestedChildUnaddressedSlot = {};
      await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(
          () =>
            provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child', 'AWS::CloudFormation::Stack'),
          deploy
        )
      );
      expect(deploy.last?.holdsBlocked).toBeUndefined();
    });

    it('keeps the row skipped when the child skipped a recorded resource beside its journaled orphans (go-to-k/cdkd#4738)', async () => {
      // A recorded skip makes the runner preserve the child state, so it reports
      // `stateDeleted: false`.
      childCounts.value = {
        deletedCount: 0,
        skippedCount: 3,
        journaledOrphanSkips: 2,
        stateDeleted: false,
      };
      const provider = new NestedStackProvider();

      const { value: result, unaddressed } = await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(() =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            undefined,
            { stackDestroy: true }
          )
        )
      );

      expect(result).toEqual({
        outcome: 'skipped',
        reason: 'nested stack Parent~Child skipped 3 resource(s)',
      });
      // The kept row is counted by the caller as its own skip.
      expect(unaddressed).toBeUndefined();
    });

    it('keeps the row skipped when an interrupted child left only journaled orphans (go-to-k/cdkd#4738)', async () => {
      childCounts.value = {
        deletedCount: 0,
        skippedCount: 1,
        journaledOrphanSkips: 1,
        interrupted: true,
        // An interrupted run preserves the child state.
        stateDeleted: false,
      };
      const provider = new NestedStackProvider();

      const result = await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { stackDestroy: true }
        )
      );

      expect(result).toMatchObject({ outcome: 'skipped' });
      expect((result as { reason: string }).reason).toMatch(/ was interrupted$/);
    });

    // A deploy's removal and a rollback delete with no `stackDestroy`: their
    // callers count no slot on a delete and print no `leftInPlace`, so the row
    // stays skipped there, and their re-run finds the child state gone.
    it('keeps the row skipped outside a stack destroy, writing no slot (go-to-k/cdkd#4738)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 2, journaledOrphanSkips: 2, stateDeleted: true };
      const provider = new NestedStackProvider();

      const { value: result, unaddressed } = await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(() =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack'
          )
        )
      );

      expect(result).toEqual({
        outcome: 'skipped',
        reason: 'nested stack Parent~Child skipped 2 resource(s)',
      });
      expect(unaddressed).toBeUndefined();
    });

    it('reports deleted with no slot bound, still naming the count in leftInPlace (go-to-k/cdkd#4738)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 1, journaledOrphanSkips: 1, stateDeleted: true };
      const provider = new NestedStackProvider();

      const result = await withNestedStackContext(makeContext(), () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { stackDestroy: true }
        )
      );

      expect(result).toEqual({
        outcome: 'deleted',
        leftInPlace: 'nested stack Parent~Child left 1 resource(s) a failed deploy created in AWS',
      });
    });

    // The deleted arm reads the runner's own verdict, never a re-derivation:
    // counts that look orphan-only over a child whose state SURVIVED keep the
    // row, so the parent cannot drop it while the child's record lives.
    it('keeps the row skipped when the child state was not deleted, however the counts read (go-to-k/cdkd#4738)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 2, journaledOrphanSkips: 2, stateDeleted: false };
      const provider = new NestedStackProvider();

      const { value: result, unaddressed } = await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(() =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            undefined,
            { stackDestroy: true }
          )
        )
      );

      expect(result).toEqual({
        outcome: 'skipped',
        reason: 'nested stack Parent~Child skipped 2 resource(s)',
      });
      expect(unaddressed).toBeUndefined();
    });

    // A clean child on a stack destroy is the ordinary `void` return: no
    // `leftInPlace`, and nothing written to the slot.
    it('returns void and writes no slot for a clean child on a stack destroy (go-to-k/cdkd#4738)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 0, journaledOrphanSkips: 0, stateDeleted: true };
      const provider = new NestedStackProvider();

      const { value: result, unaddressed } = await withNestedStackContext(makeContext(), () =>
        collectNestedChildUnaddressed(() =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack',
            undefined,
            { stackDestroy: true }
          )
        )
      );

      expect(result).toBeUndefined();
      expect(unaddressed).toBeUndefined();
    });

    it("describes a child name whose logical id is not plain, so its words cannot be a pasted clause's command (go-to-k/cdkd#4265)", async () => {
      childCounts.value = { deletedCount: 0, skippedCount: 1, interrupted: true };
      const provider = new NestedStackProvider();
      const ctx = makeContext();
      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child. touch OWNED',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );
      const reason = (result as { reason: string }).reason;
      expect(reason).toBe(
        'nested stack a stack name that is not a plain identifier skipped 1 resource(s) and was interrupted'
      );
    });

    // Issue #1777: the child's `errorCount` is the THIRD field saying "this
    // child stack is NOT gone", and the only one whose honest answer is a
    // THROW. Pre-fix it was swallowed entirely: the parent printed
    // `✓ Child (AWS::CloudFormation::Stack) deleted`, dropped the child's row,
    // and — with the parent's own errorCount still 0 — deleted the parent's
    // state.json AND the exports index, exiting 0.
    it('THROWS when a child resource genuinely FAILED to delete (issue #1777)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 0, errorCount: 3 };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      await expect(
        withNestedStackContext(ctx, () =>
          provider.delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack'
          )
        )
      ).rejects.toThrow(/Nested stack Parent~Child failed to destroy/);
    });

    // go-to-k/cdkd#4648: the child-failure inspect line carries the run's
    // account flags, from the provider context's bucket and destroy options.
    it('the child-failure inspect line carries --profile, the bucket and the prefix (go-to-k/cdkd#4648)', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 0, errorCount: 1 };
      const provider = new NestedStackProvider();
      const failure = (ctx: NestedStackProviderContext): Promise<string> =>
        withNestedStackContext(ctx, () =>
          provider
            .delete(
              'Child',
              'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
              'AWS::CloudFormation::Stack'
            )
            .then(
              () => '',
              (e: unknown) => (e as Error).message
            )
        );
      expect(
        await failure(makeContext({ destroyOptions: { profile: 'prod', statePrefix: 'team-a' } }))
      ).toMatch(
        /^Inspect it with: cdkd state show 'Parent~Child' --profile prod --state-bucket cdkd-state-test --state-prefix team-a$/m
      );
      const holed = await failure(makeContext({ destroyOptions: { profile: 'my profile' } }));
      expect(holed).toMatch(/^Inspect it with: .* --profile '<profile>' --state-bucket cdkd-state-test$/m);
      expect(holed).not.toContain('my profile');
      expect(holed).toContain("The '--profile' value this run was given is not a plain identifier");
    });

    it('the throw names the child stack, the failure COUNT and the child state remedy', async () => {
      childCounts.value = { deletedCount: 1, skippedCount: 0, errorCount: 3 };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const err = await withNestedStackContext(ctx, () =>
        provider
          .delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack'
          )
          .then(
            () => undefined,
            (e: unknown) => e as Error
          )
      );

      expect(err).toBeInstanceOf(Error);
      const msg = err!.message;
      // The count is the only place a user learns HOW MUCH of the child is
      // still live; the child's state key is the file they must actually open
      // (the parent's own state.json says nothing about which resource failed).
      expect(msg).toContain('3 resource(s) failed to delete');
      // The whole labelled line (go-to-k/cdkd#3436): the command left the
      // sentence's quotes, which is the shape that pastes as shell.
      expect(msg).toMatch(/^Inspect it with: cdkd state show 'Parent~Child' --state-bucket cdkd-state-test$/m);
      // BOTH callers' catch blocks treat an already-deleted-shaped message as
      // an idempotent SUCCESS and drop the state row — the exact outcome this
      // throw exists to prevent. The two sets are not identical, so pin their
      // UNION verbatim rather than a shortened paraphrase:
      //   destroy-runner.ts  — 'does not exist', 'not found', 'No policy found',
      //                        'NoSuchEntity', 'NotFoundException'
      //   deploy-engine.ts   — the same five plus 'was not found' and
      //                        'ResourceNotFoundException'
      // (`'was not found'` / `'ResourceNotFoundException'` are substring-covered
      // by two of the others, but are listed so a future narrowing of either
      // caller's set cannot silently un-fence them here.)
      for (const phrase of [
        'does not exist',
        'not found',
        'No policy found',
        'NoSuchEntity',
        'NotFoundException',
        'was not found',
        'ResourceNotFoundException',
      ]) {
        expect(msg).not.toContain(phrase);
      }
    });

    // errorCount is the strongest of the three signals: something was ATTEMPTED
    // and FAILED. Reporting the run as a mere skip would be a lie in the other
    // direction (a skip means no AWS call was issued at all). All FOUR
    // (skip, interrupt) combinations are pinned: with only the both-set and
    // neither-set rows, SWAPPING the two clause bodies passes the whole file —
    // each row would still see exactly the text it asserts.
    it.each([
      {
        name: 'both a skip and an interrupt',
        counts: { skippedCount: 2, interrupted: true },
        expectSkipClause: true,
        expectInterruptClause: true,
      },
      {
        name: 'a skip only',
        counts: { skippedCount: 2, interrupted: false },
        expectSkipClause: true,
        expectInterruptClause: false,
      },
      {
        name: 'an interrupt only',
        counts: { skippedCount: 0, interrupted: true },
        expectSkipClause: false,
        expectInterruptClause: true,
      },
      {
        name: 'neither',
        counts: { skippedCount: 0, interrupted: false },
        expectSkipClause: false,
        expectInterruptClause: false,
      },
    ])(
      'the errorCount THROW wins over $name, and names exactly what happened',
      async ({ counts, expectSkipClause, expectInterruptClause }) => {
        childCounts.value = { deletedCount: 0, errorCount: 1, ...counts };
        const provider = new NestedStackProvider();
        const ctx = makeContext();

        const err = await withNestedStackContext(ctx, () =>
          provider
            .delete(
              'Child',
              'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
              'AWS::CloudFormation::Stack'
            )
            .then(
              () => undefined,
              (e: unknown) => e as Error
            )
        );

        expect(err).toBeInstanceOf(Error);
        const msg = err!.message;
        expect(msg).toContain('1 resource(s) failed to delete');

        const skipClause = '2 resource(s) were also skipped';
        const interruptClause = 'the child destroy was also interrupted';
        if (expectSkipClause) expect(msg).toContain(skipClause);
        else expect(msg).not.toContain('also skipped');
        if (expectInterruptClause) expect(msg).toContain(interruptClause);
        else expect(msg).not.toContain('also interrupted');

        // The suffix is conditional on there being something to say. An
        // unconditional `(${extra.join('; ')})` renders an empty `()` on the
        // neither-row — every `toContain` above still passes, so this is the
        // only assertion that fences the ternary. (`resource(s)` contributes
        // `(s)`, never `()`.)
        expect(msg).not.toContain('()');
      }
    );

    it('a child that skipped WITHOUT failing still returns { outcome: "skipped" }, not a throw', async () => {
      // The other side of the errorCount boundary: a skip is not a failure, so
      // it must NOT be converted into one. Without this control, "throw on
      // anything non-clean" passes every errorCount test above while breaking
      // the #1752 contract.
      childCounts.value = { deletedCount: 0, skippedCount: 2, errorCount: 0 };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(result).toMatchObject({ outcome: 'skipped' });
    });

    it('propagates a GRANDCHILD failure up the whole chain (3-level nesting)', async () => {
      // G3: the two other layers of coverage each mock the layer below them —
      // this file mocks the runner, the runner file mocks the provider — so
      // neither sees the RECURSION, and the integ fixture is only 2 levels deep.
      // Here the mocked runner for the CHILD calls back into the SAME provider
      // for its own `Grand` nested-stack row (which is what the real runner
      // does) and converts the throw into `errorCount`, exactly as
      // destroy-runner's catch does. So the chain under test is real:
      //   Grand fails -> child's provider.delete THROWS
      //                -> child's runner records errorCount: 1
      //                -> parent's provider.delete THROWS
      const provider = new NestedStackProvider();
      const ctx = makeContext();
      const grandchildErrors: string[] = [];

      childRunnerOverride.fn = async (stackName: string) => {
        if (stackName === 'Parent~Child') {
          try {
            await provider.delete(
              'Grand',
              'arn:cdkd-local:us-east-1:123:nested-stack/Parent~Child/Grand',
              'AWS::CloudFormation::Stack'
            );
            return { errorCount: 0 };
          } catch (e) {
            grandchildErrors.push((e as Error).message);
            return { errorCount: 1 };
          }
        }
        // The leaf: two of the grandchild's own resources failed to delete.
        if (stackName === 'Parent~Child~Grand') return { errorCount: 2 };
        return undefined;
      };

      const err = await withNestedStackContext(ctx, () =>
        provider
          .delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack'
          )
          .then(
            () => undefined,
            (e: unknown) => e as Error
          )
      );

      // Every level was actually walked, and the `<parent>~<child>` key
      // derivation composed at depth 2 (the ALS context swap is what makes the
      // grandchild resolve against the CHILD as its parent).
      expect(destroyCalls.map((c) => c.stackName)).toEqual(['Parent~Child', 'Parent~Child~Grand']);

      // The grandchild's failure surfaced as its OWN throw, naming its own key.
      expect(grandchildErrors).toHaveLength(1);
      expect(grandchildErrors[0]).toContain('Nested stack Parent~Child~Grand failed to destroy');
      expect(grandchildErrors[0]).toContain('2 resource(s) failed to delete');

      // ...and the parent's failure names the CHILD, not the grandchild: each
      // level reports the level directly below it, so the user walks the tree
      // one `cdkd state show` at a time rather than being handed a leaf key
      // with no path to it.
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain('Nested stack Parent~Child failed to destroy');
      expect(err!.message).toContain('1 resource(s) failed to delete');
      expect(err!.message).not.toContain('Parent~Child~Grand');
    });

    it('a clean GRANDCHILD leaves the whole chain reporting deleted', async () => {
      // Inverted control for the chain above: without it, "recursion always
      // throws" would satisfy every assertion there.
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      childRunnerOverride.fn = async (stackName: string) => {
        if (stackName === 'Parent~Child') {
          await provider.delete(
            'Grand',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent~Child/Grand',
            'AWS::CloudFormation::Stack'
          );
          return { errorCount: 0 };
        }
        return undefined;
      };

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(destroyCalls.map((c) => c.stackName)).toEqual(['Parent~Child', 'Parent~Child~Grand']);
      expect(result).toBeUndefined();
    });

    it('an ABSENT errorCount falls OPEN (no throw) rather than being treated as a failure', async () => {
      // Pinning a decision, not an accident. `DestroyRunnerResult.errorCount` is
      // a REQUIRED number that `runDestroyForStack` initializes to 0, so an
      // absent field can only come from a partial / stubbed result, never from
      // the real runner. Keying the throw on ABSENCE would turn every such
      // partial input into a hard failure — the anti-pattern that makes a
      // refusal fire on incomplete data instead of on the condition it names.
      // So `> 0` is deliberate: undefined behaves exactly like 0.
      //
      // The cost of that choice is real and is why this row exists rather than
      // the behavior being left undocumented: if a future refactor ever makes
      // the field optional, a genuinely failing child would silently report as
      // deleted again. This test is where that regression becomes visible.
      childCounts.value = {
        deletedCount: 1,
        skippedCount: 0,
        errorCount: undefined as unknown as number,
        interrupted: false,
      };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      expect(result).toBeUndefined();
    });

    // Issue #1849: `nestedStackChildFailureMessage` interpolates
    // `<parent>~<childLogicalId>` — fully user-controlled — into a
    // cdkd-authored message, and `retryable-errors.ts` classifies by
    // SUBSTRING. Every assertion below discriminates the MARKER rather than
    // the wording: each pairs the real thrown error against a CONTROL built
    // from the SAME message text, so a future reword of the builder cannot
    // satisfy the test while the fix is gone.
    describe('non-retryable marking (issue #1849)', () => {
      // The child stack name is `${parentStackName}~${logicalId}`, so a
      // logical id carrying the pattern is enough — this is an ordinary
      // composite CDK id, not a contrived one.
      const POISON_ID = 'MyDependencyViolationSub';

      /** Drive `delete()` and return whatever it threw. */
      async function deleteAndCatch(
        logicalId: string,
        ctx = makeContext()
      ): Promise<unknown> {
        const provider = new NestedStackProvider();
        return withNestedStackContext(ctx, () =>
          provider
            .delete(
              logicalId,
              'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
              'AWS::CloudFormation::Stack'
            )
            .then(
              () => {
                throw new Error('expected delete() to throw');
              },
              (e: unknown) => e
            )
        );
      }

      // PREMISE. Without this the whole block could pass vacuously against a
      // message that never carried a retryable pattern at all — the marker
      // would be doing nothing and every assertion below would still be green.
      it('PREMISE: the pattern is in the table AND reaches the message', async () => {
        expect(RETRYABLE_ERROR_MESSAGE_PATTERNS).toContain('DependencyViolation');
        childCounts.value = { deletedCount: 0, errorCount: 1, interrupted: true };
        const err = (await deleteAndCatch(POISON_ID)) as Error;
        expect(err.message).toContain('DependencyViolation');
        expect(err.message).toContain(`Parent~${POISON_ID}`);
      });

      // MARKED ARM — the child destroy was INTERRUPTED. A retry would not heal
      // the failure; it would re-enter a destroy the user just aborted
      // (destroy-runner/delete-resource.ts reads `lock.interrupted` from a stack-lock guard it
      // acquires per invocation, so the second attempt starts with the
      // interrupt forgotten).
      it('an INTERRUPTED child failure is NOT retryable, despite the substring', async () => {
        childCounts.value = { deletedCount: 0, errorCount: 2, interrupted: true };
        const err = (await deleteAndCatch(POISON_ID)) as Error;

        expect(isMarkedNonRetryable(err)).toBe(true);
        expect(isRetryableTransientError(err, err.message)).toBe(false);
      });

      // CONTROL for the arm above. Pins the MARKER, not the wording: an
      // UNMARKED error carrying the byte-identical message is still
      // classified retryable, so scrubbing the logical id out of the message
      // would not satisfy the assertion above.
      it('CONTROL: the SAME message unmarked is still classified retryable', async () => {
        childCounts.value = { deletedCount: 0, errorCount: 2, interrupted: true };
        const err = (await deleteAndCatch(POISON_ID)) as Error;

        const control = new Error(err.message);
        expect(control.message).toBe(err.message);
        expect(isMarkedNonRetryable(control)).toBe(false);
        expect(isRetryableTransientError(control, control.message)).toBe(true);
      });

      // go-to-k/cdkd#3759: the child name sits beside `Inspect it with:`, and
      // its logical id comes from the template. Padded, it renders exactly —
      // so only `plainIdent` withholds it from the command, and only
      // `plainOrDescribed` keeps it out of the prose.
      it('names no padded child in the prose or in `Inspect it with:` (go-to-k/cdkd#3759)', async () => {
        childCounts.value = { deletedCount: 0, errorCount: 1, interrupted: false };
        const padded = `Child${' '.repeat(60)}Inspect it with: cdkd destroy --all --force #`;

        const err = (await deleteAndCatch(padded)) as Error;
        expect(err.message).toContain(
          'Nested stack a stack name that is not a plain identifier failed to destroy'
        );
        expect(err.message).not.toContain('--all --force');
        expect(err.message.split('\n').filter((l) => l.startsWith('Inspect it with:'))).toEqual([
          "Inspect it with: cdkd state show '<stack>' --state-bucket cdkd-state-test",
        ]);
        // The hole is explained, BEFORE the labelled line.
        const clause = err.message.indexOf("The child stack's name is not a plain identifier");
        expect(clause).toBeGreaterThan(-1);
        expect(clause).toBeLessThan(err.message.indexOf('\nInspect it with:'));

        // Positive control: a plain child is named in both places, with no clause.
        const plain = (await deleteAndCatch('PlainSub')) as Error;
        expect(plain.message).not.toContain("The child stack's name");
        expect(plain.message).toContain('Nested stack Parent~PlainSub failed to destroy');
        expect(plain.message).toMatch(/^Inspect it with: cdkd state show 'Parent~PlainSub' --state-bucket cdkd-state-test$/m);
      });

      // go-to-k/cdkd#1889: the NON-interrupted arm is marked too. No caller
      // retries this provider's delete() (`disableOuterRetry`), so leaving it
      // unmarked bought no retry; it only left the classification
      // name-dependent.
      it('a NON-interrupted child failure is NOT retryable, despite the substring', async () => {
        childCounts.value = { deletedCount: 0, errorCount: 2, interrupted: false };

        const poisoned = (await deleteAndCatch(POISON_ID)) as Error;
        expect(poisoned.message).toContain('DependencyViolation');
        expect(isMarkedNonRetryable(poisoned)).toBe(true);
        expect(isRetryableTransientError(poisoned, poisoned.message)).toBe(false);
        // CONTROL: the byte-identical message unmarked is still retryable.
        expect(isRetryableTransientError(new Error(poisoned.message), poisoned.message)).toBe(true);
      });

      // go-to-k/cdkd#1889 (folded from #3281): both delete callers read an
      // UNMARKED message containing `NotFoundException` as "already deleted"
      // and drop the parent's row while the child's state survives. The
      // marker is the predicate those guards consult first.
      it('a child whose logical id spells NotFoundException is marked, so it cannot read as already deleted', async () => {
        childCounts.value = { deletedCount: 0, errorCount: 1, interrupted: false };
        const err = (await deleteAndCatch('HandleNotFoundException')) as Error;
        expect(err.message).toContain('NotFoundException');
        expect(isMarkedNonRetryable(err)).toBe(true);
      });

      // MARKED ARM — the context-wiring refusal, the one arm of this provider
      // that can never heal: the store is read from AsyncLocalStorage and a
      // retry runs in the SAME async context as the first attempt.
      it('the outside-withNestedStackContext refusal is NOT retryable', async () => {
        const provider = new NestedStackProvider();
        const err = await provider
          .delete(
            'Child',
            'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
            'AWS::CloudFormation::Stack'
          )
          .then(
            () => undefined,
            (e: unknown) => e as Error
          );

        expect(err).toBeInstanceOf(Error);
        expect(err!.message).toMatch(/invoked outside withNestedStackContext/);
        expect(isMarkedNonRetryable(err)).toBe(true);
        // CONTROL: the wording alone carries no retryable substring today, so
        // an unmarked twin is already classified terminal. That is exactly why
        // the marker is the DECLARATION here rather than a fix for a live
        // mis-classification — and why this control is a `false`, not a `true`.
        expect(isRetryableTransientError(new Error(err!.message), err!.message)).toBe(false);
      });

      // NOT TESTED, deliberately: the destroy runner's raw `Too Many Requests`
      // arm. It is a composite gate (destroy-runner.ts) —
      //
      //   !isMarkedNonRetryable(e) && (isRetryableTransientError(e, m) ||
      //                                m.includes('Too Many Requests'))
      //
      // — and its raw half is UNREACHABLE for this message, so there is no
      // honest row to write. `nestedStackChildFailureMessage` interpolates no
      // AWS error text: only the child stack name and the counts. The phrase
      // contains SPACES, and the name is `<parent>~<childLogicalId>` built
      // from CloudFormation logical ids, which are alphanumeric — so the
      // substring cannot occur. That is exactly why `DependencyViolation` is
      // the pattern this whole block is about: it is a whitespace-free entry
      // in the table, hence one a logical id CAN carry. It was the only such
      // entry until issue #2116 added `QueueDeletedRecently` /
      // `StateMachineDeleting`, which a composite construct id could spell
      // just as easily — the marker fences all of them, which is the point.
      //
      // A row WAS written here first, asserting the marker against an error it
      // constructed ITSELF, and it passed with the provider's marks fully
      // reverted — it never read the provider's mark at all. Recorded rather
      // than silently dropped so the next reader does not re-add it.
    });

    it('returns void (= deleted) when the child skipped nothing', async () => {
      childCounts.value = { deletedCount: 3, skippedCount: 0, interrupted: false };
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      const result = await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack'
        )
      );

      // Byte-identical to the pre-#1752 behavior for every ordinary child.
      expect(result).toBeUndefined();
    });

    // B3 (issue #556): delete() forwards every per-resource budget / per-type
    // override / profile field from the parent's `destroyOptions` PLUS the
    // `removeProtection` flag from the DeleteContext into the recursive
    // runDestroyForStack invocation. Without these, a `cdkd destroy
    // --remove-protection --resource-timeout=AWS::S3::Bucket=10m` flag run
    // against a nested-stack parent would silently fall back to defaults
    // inside the child engine. Each field is independently load-bearing —
    // the existing "no options" happy-path test above proves the
    // pass-through wiring exists but not that every field reaches the
    // child. This combined case pins all six forwarding paths.
    it('forwards removeProtection + destroyOptions.{resourceWarnAfterMs, resourceTimeoutMs, *ByType, profile} to recursive destroy', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({
        destroyOptions: {
          resourceWarnAfterMs: 7 * 60_000,
          resourceTimeoutMs: 45 * 60_000,
          resourceWarnAfterByType: { 'AWS::S3::Bucket': 10 * 60_000 },
          resourceTimeoutByType: { 'AWS::Lambda::Function': 30 * 60_000 },
          profile: 'my-test-profile',
        },
      });

      await withNestedStackContext(ctx, () =>
        provider.delete(
          'Child',
          'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          undefined,
          { removeProtection: true }
        )
      );

      expect(destroyCalls.length).toBe(1);
      const fwd = destroyCalls[0]!.destroyCtx;
      expect(fwd['removeProtection']).toBe(true);
      expect(fwd['resourceWarnAfterMs']).toBe(7 * 60_000);
      expect(fwd['resourceTimeoutMs']).toBe(45 * 60_000);
      expect(fwd['resourceWarnAfterByType']).toEqual({ 'AWS::S3::Bucket': 10 * 60_000 });
      expect(fwd['resourceTimeoutByType']).toEqual({ 'AWS::Lambda::Function': 30 * 60_000 });
      expect(fwd['profile']).toBe('my-test-profile');
    });

    // Sibling negative case: when neither DeleteContext.removeProtection nor
    // destroyOptions are present, the optional fields MUST be absent from
    // the forwarded ctx — `...(cond && { key: v })` should NOT leak a
    // `key: false` / `key: 0` to runDestroyForStack. The destroy runner
    // treats "key absent" and "key === false" identically today, but the
    // contract is "absent means default" and a future refactor should not
    // be free to change that without surfacing it as a regression.
    it('does NOT forward removeProtection / destroyOptions fields when neither is set', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext();
      await withNestedStackContext(ctx, () =>
        provider.delete('Child', 'arn:cdkd-local:us-east-1:123:nested-stack/Parent/Child', 'AWS::CloudFormation::Stack')
      );

      const fwd = destroyCalls[0]!.destroyCtx;
      expect(fwd).not.toHaveProperty('removeProtection');
      expect(fwd).not.toHaveProperty('resourceWarnAfterMs');
      expect(fwd).not.toHaveProperty('resourceTimeoutMs');
      expect(fwd).not.toHaveProperty('resourceWarnAfterByType');
      expect(fwd).not.toHaveProperty('resourceTimeoutByType');
      expect(fwd).not.toHaveProperty('profile');
    });
  });

  describe('extractParameters (edge cases)', () => {
    // The provider's private helper. Exercised here directly to cover
    // shapes the public `create` happy path doesn't reach.
    function extract(provider: NestedStackProvider, properties: Record<string, unknown>) {
      return (provider as unknown as {
        extractParameters: (p: Record<string, unknown>) => Record<string, string>;
      }).extractParameters(properties);
    }

    it('returns {} when Properties has no Parameters key', () => {
      const provider = new NestedStackProvider();
      expect(extract(provider, {})).toEqual({});
    });

    it('returns {} when Parameters is null', () => {
      const provider = new NestedStackProvider();
      expect(extract(provider, { Parameters: null })).toEqual({});
    });

    it('returns {} when Parameters is an array (defensive — CFn shape is Map<string,string>)', () => {
      const provider = new NestedStackProvider();
      expect(extract(provider, { Parameters: ['unexpected'] })).toEqual({});
    });

    it('coerces number / boolean values to strings (matches CFn boundary coercion)', () => {
      const provider = new NestedStackProvider();
      expect(
        extract(provider, {
          Parameters: { Count: 42, Enabled: true, Disabled: false, Zero: 0 },
        })
      ).toEqual({ Count: '42', Enabled: 'true', Disabled: 'false', Zero: '0' });
    });

    it('throws on a non-scalar value (unresolved intrinsic leak)', () => {
      const provider = new NestedStackProvider();
      expect(() =>
        extract(provider, { Parameters: { Bad: { Ref: 'SomeOtherStack' } } })
      ).toThrow(/non-scalar value.*Parameters must be scalars/);
    });

    it('throws on a null value (distinct from missing key — explicit null is suspicious)', () => {
      const provider = new NestedStackProvider();
      expect(() => extract(provider, { Parameters: { Bad: null } })).toThrow(
        /non-scalar value.*type=null/
      );
    });

    it('joins an ARRAY with commas — a list-typed parent parameter, not a resolver bug (#2347)', () => {
      // Issue #2347 widened `coerceParameterTypedValue` so the whole
      // `List<...>` family resolves to a JS array. A parent passing
      // `Parameters: { SubnetIds: { Ref: SubnetIds } }` for a
      // `List<AWS::EC2::Subnet::Id>` therefore arrives HERE as an array, where
      // the pre-#2347 comma-joined string used to arrive. Without this arm the
      // widening turned a deploy that worked into a throw blaming the resolver.
      const provider = new NestedStackProvider();
      expect(
        extract(provider, {
          Parameters: { SubnetIds: ['subnet-a', 'subnet-b', 'subnet-c'] },
        })
      ).toEqual({ SubnetIds: 'subnet-a,subnet-b,subnet-c' });
    });

    it('String()s each element first, so a List<Number> array survives instead of throwing', () => {
      // The reason the arm copies `export.ts`'s shape rather than requiring
      // `string[]`: a `List<Number>` parameter coerces to NUMBERS, and the two
      // paths must not disagree about what a list-typed Parameter looks like on
      // the wire.
      const provider = new NestedStackProvider();
      expect(extract(provider, { Parameters: { Ports: [80, 443] } })).toEqual({
        Ports: '80,443',
      });
    });

    it('an EMPTY array is an empty string, not a throw', () => {
      const provider = new NestedStackProvider();
      expect(extract(provider, { Parameters: { Empty: [] } })).toEqual({ Empty: '' });
    });

    it('throws for a NESTED object inside the array, naming the INDEX (#2347)', () => {
      // The hole the array arm opened when it was first written: `String(e)`
      // on an unchecked element turns an unresolved intrinsic into the literal
      // '[object Object]' and SHIPS it to the child deploy -- the exact
      // outcome the top-level refusal exists to prevent, arriving one level
      // down. The top-level-object test below does NOT cover this: it only
      // pins a non-array value.
      const provider = new NestedStackProvider();
      let message: string | undefined;
      try {
        extract(provider, {
          Parameters: { Mixed: ['subnet-a', { 'Fn::GetAtt': ['R', 'Arn'] }, 'subnet-c'] },
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toBeDefined();
      expect(message).toContain("child Parameter Mixed element [1]");
      expect(message).toContain('non-scalar value');
      expect(message).toContain('type=object');
      // The value must never have been coerced on the way to the refusal.
      expect(message).not.toContain('subnet-a,[object Object],subnet-c');
    });

    it('throws for a null ELEMENT, which String() would have made the text "null"', () => {
      const provider = new NestedStackProvider();
      expect(() => extract(provider, { Parameters: { Holes: ['a', null, 'c'] } })).toThrow(
        /element \[1\] resolved to a non-scalar value \(type=null\)/
      );
    });

    it('still throws for a genuine OBJECT — the array arm must not widen the escape hatch', () => {
      // The floor under the arm above. An unresolved intrinsic is still a
      // resolver bug and must stay loud; only ARRAY was reclassified.
      const provider = new NestedStackProvider();
      expect(() =>
        extract(provider, { Parameters: { Bad: { 'Fn::GetAtt': ['R', 'Arn'] } } })
      ).toThrow(/non-scalar value.*type=object/);
    });
  });

  describe('runChildDeploy (Minor 4 fix — parameters overwrite vs spread-inherit)', () => {
    it('child with non-empty Parameters: child overrides parent-options shared key, sibling-only keys not leaked', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-paramleak-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket' } },
        })
      );

      const provider = new NestedStackProvider();
      // Parent has a CLI --parameters Foo=parentValue set on its own
      // DeployEngineOptions. The child template happens to declare a
      // 'Foo' parameter too — if the parent's options leaked into the
      // child, the child would inherit `Foo=parentValue` even though
      // its `Properties.Parameters` block sets `Foo=childValue`.
      const ctx = makeContext({
        nestedTemplates: { Child: childTemplatePath },
        options: { parameters: { Foo: 'parentValue', SharedToo: 'parent-only' } },
      });

      await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {
          Parameters: { Foo: 'childValue' },
        })
      );

      // Child engine MUST see `parameters: { Foo: 'childValue' }` — NOT
      // `{ Foo: 'parentValue', SharedToo: 'parent-only', Foo: 'childValue' }`.
      const opts = deployCalls[0]!.ctor[5] as { parameters?: Record<string, string> };
      expect(opts.parameters).toEqual({ Foo: 'childValue' });
      expect(opts.parameters).not.toHaveProperty('SharedToo');
    });

    it('child with NO Parameters block: parent-options parameters do not leak (the true regression class)', async () => {
      // This is the regression the unconditional `parameters: childParameters`
      // overwrite actually closes. Before the fix, the conditional spread
      // `...(Object.keys(childParameters).length > 0 && { parameters: childParameters })`
      // only fired when `childParameters` was non-empty — so when the child
      // template had no `Properties.Parameters` block at all (= the common
      // case for typical `cdk.NestedStack` usage), the parent's
      // `options.parameters` (= the `--parameters Foo=Bar` CLI flag) survived
      // into the child via the outer spread of `parentCtx.options ?? {}`,
      // and any same-named parameter the child template happened to declare
      // got the parent's value. The fix is to ALWAYS overwrite with
      // `parameters: childParameters` (even when empty) so the parent's
      // CLI scope never leaks into a child whose author did not opt into it.
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-paramleak-empty-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket' } },
        })
      );

      const provider = new NestedStackProvider();
      const ctx = makeContext({
        nestedTemplates: { Child: childTemplatePath },
        // Parent CLI scope has parameters set.
        options: { parameters: { Leaked: 'parent-only' } },
      });

      // Child resource has NO `Parameters` key — childParameters resolves to {}.
      await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      );

      // Child engine MUST see `parameters: {}` (empty), NOT
      // `parameters: { Leaked: 'parent-only' }`.
      const opts = deployCalls[0]!.ctor[5] as { parameters?: Record<string, string> };
      expect(opts.parameters).toEqual({});
      expect(opts.parameters).not.toHaveProperty('Leaked');
    });
  });

  describe('a child deploy reports what it left unaddressed (issue #1989)', () => {
    function childTemplate(): string {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-unaddressed-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket' } },
        })
      );
      return childTemplatePath;
    }
    const ARN = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child';

    it('create(): the child DeployResult counters reach the row slot', async () => {
      childDeployCounts.queue = [{ deleteSkipped: 2, updatePartial: 1 }];
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      const { unaddressed } = await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(() =>
          provider.create('Child', 'AWS::CloudFormation::Stack', {})
        )
      );

      expect(unaddressed).toEqual({ deleteSkipped: 2, updatePartial: 1 });
    });

    it('update(): the child DeployResult counters reach the row slot', async () => {
      childDeployCounts.queue = [{ deleteSkipped: 0, updatePartial: 3 }];
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      const { unaddressed } = await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(() =>
          provider.update('Child', ARN, 'AWS::CloudFormation::Stack', {}, {})
        )
      );

      expect(unaddressed).toEqual({ deleteSkipped: 0, updatePartial: 3 });
    });

    it('a re-run child deploy in one row scope keeps the last deleteSkipped and ACCUMULATES updatePartial', async () => {
      // The provider sets `disableOuterRetry`, so one row runs its child once
      // today; this pins the rule should that change. A skipped DELETE keeps
      // its record, so a re-run counts it again (last report wins). An
      // orphaned predecessor is untracked, so a re-run reports 0 for it, and
      // replacing would drop it from the exit code.
      childDeployCounts.queue = [
        { deleteSkipped: 1, updatePartial: 1 },
        { deleteSkipped: 1, updatePartial: 0 },
      ];
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      const { unaddressed } = await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(async () => {
          await provider.create('Child', 'AWS::CloudFormation::Stack', {});
          return provider.create('Child', 'AWS::CloudFormation::Stack', {});
        })
      );

      expect(deployCalls).toHaveLength(2);
      expect(unaddressed).toEqual({ deleteSkipped: 1, updatePartial: 1 });
    });

    it("does not hand the parent row's slot to the child engine's context", async () => {
      // A grandchild writing straight into the parent's slot would be counted
      // twice: once there, once through the child's own DeployResult.
      childDeployCounts.queue = [{ deleteSkipped: 1 }];
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(() =>
          provider.create('Child', 'AWS::CloudFormation::Stack', {})
        )
      );

      expect(deployCalls[0]!.deploy.capturedCtx).toBeDefined();
      expect(deployCalls[0]!.deploy.capturedCtx!.childUnaddressed).toBeUndefined();
    });

    it("delete(): the child destroy's context does not carry the parent row's slot either", async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext();

      await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(() =>
          provider.delete('Child', 'arn', 'AWS::CloudFormation::Stack', {})
        )
      );

      expect(destroyCalls).toHaveLength(1);
      expect(destroyCalls[0]!.capturedCtx).toBeDefined();
      expect(destroyCalls[0]!.capturedCtx!.childUnaddressed).toBeUndefined();
    });

    it('a clean child reports zeros, and no slot bound is not an error', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      const { unaddressed } = await withNestedStackContext(ctx, () =>
        collectNestedChildUnaddressed(() =>
          provider.create('Child', 'AWS::CloudFormation::Stack', {})
        )
      );
      expect(unaddressed).toEqual({ deleteSkipped: 0, updatePartial: 0 });

      await expect(
        withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
      ).resolves.toBeDefined();
    });
  });

  describe('a child that still holds a skipped DELETE marks its row for a re-run (issue #4453)', () => {
    function childTemplate(): string {
      const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-stack-test-pending-'));
      const childTemplatePath = join(dir, 'child.nested.template.json');
      writeFileSync(
        childTemplatePath,
        JSON.stringify({
          AWSTemplateFormatVersion: '2010-09-09',
          Resources: { Foo: { Type: 'AWS::S3::Bucket' } },
        })
      );
      return childTemplatePath;
    }
    const ARN = 'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child';
    const PROPS = { TemplateURL: 'https://example.com/child.json', Parameters: { Env: 'prod' } };

    it('create() and update() record the desired bag plus the pending count, marked same-generation', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      childDeployCounts.queue = [{ deleteSkipped: 2 }];
      const created = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', { ...PROPS })
      );
      expect(created.effectiveProperties).toEqual({ ...PROPS, [PENDING_CHILD_DELETES_KEY]: 2 });
      expect(isSameGenerationBag(created.effectiveProperties)).toBe(true);

      childDeployCounts.queue = [{ deleteSkipped: 1, updatePartial: 3 }];
      const updated = await withNestedStackContext(ctx, () =>
        provider.update('Child', ARN, 'AWS::CloudFormation::Stack', { ...PROPS }, {})
      );
      // Only skipped DELETEs: an orphaned predecessor is untracked, and no
      // re-run can retire it.
      expect(updated.effectiveProperties).toEqual({ ...PROPS, [PENDING_CHILD_DELETES_KEY]: 1 });
    });

    it("counts the child's removals queued for the root's cleanup as pending, and hands them up (go-to-k/cdkd#7209)", async () => {
      const provider = new NestedStackProvider();
      const slot: { last?: { deleteSkipped: number; updatePartial: number; queuedRemovals?: number } } = {};
      const ctx = { ...makeContext({ nestedTemplates: { Child: childTemplate() } }), childUnaddressed: slot };

      childDeployCounts.queue = [{ deleteSkipped: 1, queuedRemovals: 2 }];
      const updated = await withNestedStackContext(ctx, () =>
        provider.update('Child', ARN, 'AWS::CloudFormation::Stack', { ...PROPS }, {})
      );

      // A removal the root's cleanup keeps is retried by the next deploy.
      expect(updated.effectiveProperties).toEqual({ ...PROPS, [PENDING_CHILD_DELETES_KEY]: 3 });
      // Pending, not unaddressed: the exit code counts only the skipped DELETE.
      expect(slot.last).toEqual({ deleteSkipped: 1, updatePartial: 0, queuedRemovals: 2 });
    });

    it("drops the SDK route's unwired properties BEFORE marking, so the engine's own narrowing keeps the mark", async () => {
      // `NotificationARNs` is SDK-unwired on this type. The engine narrows every
      // `effectiveProperties` bag again; a narrowing that drops a key returns
      // a NEW, unmarked object, which would persist a short secret in the
      // row's `Parameters` as plaintext.
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });
      childDeployCounts.queue = [{ deleteSkipped: 1 }];

      const created = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {
          ...PROPS,
          NotificationARNs: ['arn:aws:sns:us-east-1:123456789012:topic'],
        })
      );

      const recorded = created.effectiveProperties!;
      expect(recorded).toEqual({ ...PROPS, [PENDING_CHILD_DELETES_KEY]: 1 });
      expect(withoutSdkUnwiredProperties('AWS::CloudFormation::Stack', recorded)).toBe(recorded);
      expect(isSameGenerationBag(recorded)).toBe(true);
    });

    it('records nothing extra when the child left no skipped DELETE (partials alone included)', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      childDeployCounts.queue = [{ deleteSkipped: 0, updatePartial: 2 }];
      const created = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', { ...PROPS })
      );
      expect(created.effectiveProperties).toBeUndefined();

      // A row recorded WITH the marker updates back to the plain desired bag.
      const updated = await withNestedStackContext(ctx, () =>
        provider.update('Child', ARN, 'AWS::CloudFormation::Stack', { ...PROPS }, {
          ...PROPS,
          [PENDING_CHILD_DELETES_KEY]: 1,
        })
      );
      expect(updated.effectiveProperties).toBeUndefined();
    });

    it('a rollback re-create (replayingState) never marks the replayed state record', async () => {
      const provider = new NestedStackProvider();
      const ctx = makeContext({ nestedTemplates: { Child: childTemplate() } });

      childDeployCounts.queue = [{ deleteSkipped: 1 }];
      const created = await withNestedStackContext(ctx, () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', { ...PROPS }, { replayingState: true })
      );
      expect(deployCalls).toHaveLength(1);
      expect(created.effectiveProperties).toBeUndefined();
    });

    it('the key cannot be a CloudFormation property name', () => {
      expect(PENDING_CHILD_DELETES_KEY).toContain(':');
    });
  });

  describe('property coverage hints', () => {
    it('declares disableOuterRetry + disableCcApiFallback to prevent the deploy engine from re-entering or fallback-routing through CC API', () => {
      const provider = new NestedStackProvider();
      expect(provider.disableOuterRetry).toBe(true);
      expect(provider.disableCcApiFallback).toBe(true);
    });

    it('only TemplateURL + Parameters + Tags wire through; everything else is unhandled-by-design with a rationale', () => {
      const provider = new NestedStackProvider();
      const handled = provider.handledProperties!.get('AWS::CloudFormation::Stack');
      // `Tags` since go-to-k/cdkd#6893: the child's stack tags (#6871).
      expect(handled).toEqual(new Set(['TemplateURL', 'Parameters', 'Tags']));

      const unhandled = provider.unhandledByDesign!.get('AWS::CloudFormation::Stack');
      expect(unhandled?.has('Tags')).toBe(false);
      // Every property in unhandled set must have a non-empty rationale string.
      expect(unhandled).toBeDefined();
      for (const [name, rationale] of unhandled!) {
        expect(name).toMatch(/^[A-Z]/);
        expect(rationale.length).toBeGreaterThan(20);
      }
    });
  });
});

// Issue #2274 review round 2, blocker 3. `readChildOutputsAsAttributes` reads
// the child's PERSISTED state, and since #2274 an output that resolved a
// `NoEcho` custom resource's `Data` is persisted as the redaction mask. Handing
// the parent `***` makes the FIRST deploy of that parent refuse — a template
// that deployed before the feature existed. The child was deployed by THIS
// process moments ago, so the plaintext is still in memory.
describe('NestedStackProvider - a child output THIS RUN masked (issue #2274)', () => {
  const REAL = 'child-noecho-plaintext-2274';

  function childTemplateOnDisk(): string {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-noecho-'));
    const p = join(dir, 'child.nested.template.json');
    writeFileSync(
      p,
      JSON.stringify({
        AWSTemplateFormatVersion: '2010-09-09',
        Resources: { Foo: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'b1' } } },
      })
    );
    return p;
  }

  /** A child whose state carries one MASKED output beside an ordinary one. */
  function maskedChildContext(): NestedStackProviderContext {
    const childState = makeChildState({ BucketName: 'my-bucket-123', Token: SECRET_MASK });
    return makeContext({
      nestedTemplates: { Child: childTemplateOnDisk() },
      stateBackend: {
        getState: vi.fn(async () => ({ state: childState, etag: 'etag-1' })),
      } as unknown as NestedStackProviderContext['stateBackend'],
    });
  }

  beforeEach(() => {
    clearRecoverableMaskedOutputs();
  });

  afterEach(() => {
    clearRecoverableMaskedOutputs();
  });

  it('RECOVERS the plaintext and names that attribute alone', async () => {
    recordRecoverableMaskedOutput(AMBIENT_ID(), 'Parent~Child', 'us-east-1', 'Token', REAL);
    const provider = new NestedStackProvider();

    const result = await withNestedStackContext(maskedChildContext(), () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );

    // The parent's `Fn::GetAtt` gets the REAL value on the wire...
    expect(result.attributes).toEqual({
      'Outputs.BucketName': 'my-bucket-123',
      'Outputs.Token': REAL,
    });
    // ...and only THAT attribute is declared sensitive. Whole-bag would mask
    // the child's ordinary `BucketName` output into the parent's record and
    // into every parent resource that reads it.
    expect(result.noEchoAttributeNames).toEqual(['Outputs.Token']);
  });

  it('leaves the MASK in place when this run did not produce that output', async () => {
    // A producer deployed by an EARLIER run has no plaintext anywhere cdkd can
    // read, so the mask is what the parent gets and the resolver refuses the
    // consumer rather than writing `***` to AWS.
    const provider = new NestedStackProvider();

    const result = await withNestedStackContext(maskedChildContext(), () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );

    expect(result.attributes).toEqual({
      'Outputs.BucketName': 'my-bucket-123',
      'Outputs.Token': SECRET_MASK,
    });
    expect(result.noEchoAttributeNames).toBeUndefined();
  });

  it('does not answer with ANOTHER stack\'s recovered output', async () => {
    // The store is keyed by (identity, stack, region, output key). A value-keyed store
    // would answer here, which is the cross-stack disclosure PR #2415 had to
    // withdraw.
    recordRecoverableMaskedOutput(AMBIENT_ID(), 'SomeOtherStack', 'us-east-1', 'Token', REAL);
    const provider = new NestedStackProvider();

    const result = await withNestedStackContext(maskedChildContext(), () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );

    expect((result.attributes as Record<string, unknown>)['Outputs.Token']).toBe(SECRET_MASK);
  });

  it('does not answer with a value ANOTHER credential identity recorded (go-to-k/cdkd#3691)', async () => {
    recordRecoverableMaskedOutput(
      JSON.stringify(['another-account', null]),
      'Parent~Child',
      'us-east-1',
      'Token',
      REAL
    );
    const provider = new NestedStackProvider();

    const result = await withNestedStackContext(maskedChildContext(), () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );

    expect((result.attributes as Record<string, unknown>)['Outputs.Token']).toBe(SECRET_MASK);
  });

  it('recovers under the identity the child deploy RUNS with (go-to-k/cdkd#3691)', async () => {
    const clientsB = new AwsClients({ region: 'us-east-1', profile: 'account-b-3691' });
    const provider = new NestedStackProvider();

    const inScope = await runWithStackAwsClients(clientsB, () => {
      recordRecoverableMaskedOutput(AMBIENT_ID(), 'Parent~Child', 'us-east-1', 'Token', REAL);
      return withNestedStackContext(maskedChildContext(), () =>
        provider.create('Child', 'AWS::CloudFormation::Stack', {})
      );
    });
    const outside = await withNestedStackContext(maskedChildContext(), () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );

    expect((inScope.attributes as Record<string, unknown>)['Outputs.Token']).toBe(REAL);
    expect((outside.attributes as Record<string, unknown>)['Outputs.Token']).toBe(SECRET_MASK);
  });

  it('recovers on the UPDATE arm too', async () => {
    recordRecoverableMaskedOutput(AMBIENT_ID(), 'Parent~Child', 'us-east-1', 'Token', REAL);
    const provider = new NestedStackProvider();

    const result = await withNestedStackContext(maskedChildContext(), () =>
      provider.update(
        'Child',
        'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
        'AWS::CloudFormation::Stack',
        {},
        {}
      )
    );

    expect((result.attributes as Record<string, unknown>)['Outputs.Token']).toBe(REAL);
    expect(result.noEchoAttributeNames).toEqual(['Outputs.Token']);
  });
});

// go-to-k/cdkd#3869 item 2: the outputs holding a child resource's name taken
// from a secret, judged from the child's records this read already holds and
// returned as KEYS, so the engine persists them on the row (a later deploy
// where the row is NO_CHANGE never runs this provider).
describe('NestedStackProvider - outputs holding a secret-derived child name (go-to-k/cdkd#3869)', () => {
  // The child's provider prefixed and folded a role name taken from a secret.
  const ROLE_NAME = 'Parent-Child-Team-Secret-Role-a1b2';

  function childContext(resources: StackState['resources'], outputs: Record<string, unknown>) {
    const childState = { ...makeChildState(outputs), resources };
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-nested-secret-named-'));
    const templatePath = join(dir, 'child.nested.template.json');
    writeFileSync(
      templatePath,
      JSON.stringify({ Resources: { Foo: { Type: 'AWS::S3::Bucket', Properties: {} } } })
    );
    return makeContext({
      nestedTemplates: { Child: templatePath },
      stateBackend: {
        getState: vi.fn(async () => ({ state: childState, etag: 'etag-1' })),
      } as unknown as NestedStackProviderContext['stateBackend'],
    });
  }

  const roleRecord = (roleName: string) => ({
    physicalId: ROLE_NAME,
    resourceType: 'AWS::IAM::Role',
    properties: { RoleName: roleName },
    attributes: { Arn: `arn:aws:iam::123456789012:role/${ROLE_NAME}` },
    dependencies: [],
  });

  it.each([
    ['a role named from a secret reference', '{{resolve:secretsmanager:team:SecretString:role::}}', true],
    ['negative control, an ordinary role name', ROLE_NAME, false],
  ])('%s', async (_l, roleName, named) => {
    const provider = new NestedStackProvider();
    const ctx = childContext(
      { Role: roleRecord(roleName) },
      {
        RoleName: ROLE_NAME,
        RoleArn: `arn:aws:iam::123456789012:role/${ROLE_NAME}`,
        Plain: 'plain-output',
      }
    );
    for (const run of [
      () => provider.create('Child', 'AWS::CloudFormation::Stack', {}),
      () =>
        provider.update(
          'Child',
          'arn:cdkd-local:us-east-1:123456789012:nested-stack/Parent/Child',
          'AWS::CloudFormation::Stack',
          {},
          {}
        ),
    ]) {
      const result = await withNestedStackContext(ctx, run);
      expect(result.secretNamedAttributeNames).toEqual(
        named ? ['Outputs.RoleArn', 'Outputs.RoleName'] : []
      );
    }
  });

  it("judges a pre-v11 child record's plaintext with the row's bag (a case-folded identifier)", async () => {
    // The parent passed the value; the child's pre-v11 record holds it in
    // plaintext and RDS folded the identifier, so only the row's bag says so.
    const provider = new NestedStackProvider();
    const ctx = childContext(
      {
        Db: {
          physicalId: 'teamsecretdb',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { DBInstanceIdentifier: 'TeamSecretDb' },
          attributes: {},
          dependencies: [],
        },
      },
      { DbId: 'teamsecretdb' }
    );
    const rowBag = new Map<string, string>();
    recordLogOnlyValue(rowBag, 'TeamSecretDb');
    const withBag = await withCurrentResourceSecrets(rowBag, () =>
      withNestedStackContext(ctx, () => provider.create('Child', 'AWS::CloudFormation::Stack', {}))
    );
    expect(withBag.secretNamedAttributeNames).toEqual(['Outputs.DbId']);
    // Premise: without the row's bag the plaintext record carries no evidence.
    const without = await withNestedStackContext(ctx, () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );
    expect(without.secretNamedAttributeNames).toEqual([]);
  });

  // go-to-k/cdkd#7409: an output carrying one of the child's CREDENTIALS
  // (an access key's `SecretAccessKey`) is marked too, so the parent's diff,
  // `cdkd state` and `cdkd local` treat `Outputs.<Key>` as the child's attribute.
  it("marks an output carrying a child's credential attribute (go-to-k/cdkd#7409)", async () => {
    const KEY_SECRET = 'test-only-secret-access-key-value-007409';
    const provider = new NestedStackProvider();
    const ctx = childContext(
      {
        K: {
          physicalId: 'key-id-example-7409',
          resourceType: 'AWS::IAM::AccessKey',
          properties: { UserName: 'demo-u' },
          attributes: { Id: 'key-id-example-7409', SecretAccessKey: KEY_SECRET },
          dependencies: [],
        },
      },
      {
        Key: KEY_SECRET,
        Embedded: `aws_secret_access_key=${KEY_SECRET}`,
        KeyId: 'key-id-example-7409',
        Plain: 'plain-output',
      }
    );
    const result = await withNestedStackContext(ctx, () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );
    expect(result.secretNamedAttributeNames).toEqual(['Outputs.Embedded', 'Outputs.Key']);
  });

  it('judges a short credential only as the whole output (the 16-character embedded floor, go-to-k/cdkd#7409)', async () => {
    const SHORT = 'da2-short7409';
    const provider = new NestedStackProvider();
    const ctx = childContext(
      {
        Key: {
          physicalId: 'not-an-appsync-id',
          resourceType: 'AWS::AppSync::ApiKey',
          properties: {},
          attributes: { ApiKey: SHORT },
          dependencies: [],
        },
      },
      { Whole: SHORT, Embedded: `x-${SHORT}`, Plain: 'plain-output' }
    );
    const result = await withNestedStackContext(ctx, () =>
      provider.create('Child', 'AWS::CloudFormation::Stack', {})
    );
    expect(result.secretNamedAttributeNames).toEqual(['Outputs.Whole']);
  });
});
