import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { AppExecutor } from './app-executor.js';
import { AssemblyReader, type AssemblyStack, type StackInfo } from './assembly-reader.js';
import { rememberSynthesizedStacks, synthesizedStacks } from './synthesized-stacks.js';
import { ContextStore, isTransientContextValue } from './context-store.js';
import { failedLookupsError, type FailedLookup } from './failed-lookups.js';
import { ContextProviderRegistry } from './context-providers/index.js';
import { withoutStaleCcApiContext } from './context-providers/cc-api-provider.js';
import { includeAssetLookup } from './include-snippets.js';
import { containsMacro, enumerateMacros } from './macro-detector.js';
import { expandMacros, type ExpandMacrosOptions } from './macro-expander.js';
import {
  expandNestedTemplateMacros,
  macroCarryingNestedTemplates,
  nestedTemplateBytes,
} from './nested-macro-expansion.js';
import type { AssemblyManifest } from '../types/assembly.js';
import { loadCdkJson, loadUserCdkJson, resolveStateBucket } from '../cli/config-loader.js';
import { LEGACY_DEFAULT_REGION } from '../cli/region-options.js';
import { getLogger } from '../utils/logger.js';
import { SynthesisError } from '../utils/error-handler.js';
import { awsClientDefaults } from '../utils/aws-client-defaults.js';
import { ambientClientDefaults } from '../utils/ambient-client-defaults.js';
import {
  displayAwsMessage,
  displaySafe,
  displayStackName,
  safeMsg,
} from '../utils/display-safe.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { displayAssemblyPath } from '../utils/assembly-path.js';
import { plainOrDescribed } from '../utils/pasteable-command.js';
import { defineOwnKey, nullPrototypeRecord } from '../utils/own-keys.js';

/**
 * Render every manifest- or template-derived value through `displaySafe`, in logs and errors
 * alike; join lists after sanitizing each element.
 */

export function isPreSynthesizedAssembly(app: string): boolean {
  const appPath = resolve(app);
  return existsSync(appPath) && statSync(appPath).isDirectory();
}

export function synthesisStatusMessage(
  app: string | undefined,
  synthesizingMessage: string
): string {
  return app !== undefined && isPreSynthesizedAssembly(app)
    ? 'Reading cloud assembly...'
    : synthesizingMessage;
}

export interface SynthesisOptions {
  app: string;

  output?: string;

  profile?: string;

  region?: string;

  context?: Record<string, string>;

  stateBucket?: string;

  macroExpandS3ClientOpts?: ExpandMacrosOptions['s3ClientOpts'];

  deferMacroExpansion?: boolean;

  /**
   * Set only if the caller handles failed lookups itself (`list` deliberately ignores them);
   * unset, a lookup that stays failed throws here.
   */
  failedLookupsCheckedByCaller?: boolean;

  /** A `lookups` key in cdk.json is deliberately not read, matching the AWS CDK CLI. */
  lookups?: boolean;
}

export interface SynthesisResult {
  manifest: AssemblyManifest;

  assemblyDir: string;

  stacks: AssemblyStack[];

  failedLookups?: FailedLookup[];
}

export class Synthesizer {
  private logger = getLogger().child('Synthesizer');
  private appExecutor = new AppExecutor();
  private assemblyReader = new AssemblyReader();
  private contextStore = new ContextStore();

  async synthesize(options: SynthesisOptions): Promise<SynthesisResult> {
    const appPath = resolve(options.app);
    const lookups = options.lookups ?? true;
    if (isPreSynthesizedAssembly(options.app)) {
      this.logger.debug(`Using pre-synthesized cloud assembly at ${appPath}`);
      const manifest = this.assemblyReader.readManifest(appPath);
      if (!lookups && manifest.missing && manifest.missing.length > 0) {
        throw lookupsDisabledError(new Set(manifest.missing.map((m) => m.key)));
      }
      const { stacks } = this.assemblyReader.readAssembly(appPath, manifest);
      if (!options.deferMacroExpansion) {
        await this.expandMacrosForStacks(stacks, options);
      }
      this.logger.debug(`Loaded ${stacks.length} stack(s) from pre-synthesized assembly`);
      rememberSynthesizedStacks(stacks);
      return { manifest, assemblyDir: appPath, stacks, failedLookups: [] };
    }

    const outputDir = resolve(options.output || 'cdk.out');

    mkdirSync(outputDir, { recursive: true });

    const userCdkJson = loadUserCdkJson();
    const userContext = (userCdkJson?.context as Record<string, unknown>) ?? {};
    const cdkJson = loadCdkJson();
    const cdkJsonContext = (cdkJson?.context as Record<string, unknown>) ?? {};
    const cliContext = (options.context as Record<string, unknown>) ?? {};

    const cdkDefaults: Record<string, unknown> = {
      'aws:cdk:enable-path-metadata': true,
      'aws:cdk:enable-asset-metadata': true,
      'aws:cdk:version-reporting': true,
      'aws:cdk:bundling-stacks': ['**'],
    };

    // Macro expansion gets `explicitRegion`: the stack's env region must beat the profile default,
    // so the SDK fallback applies last there.
    const explicitRegion =
      options.region || process.env['AWS_REGION'] || process.env['AWS_DEFAULT_REGION'];
    const region = explicitRegion || (await resolveSdkDefaultRegion(options.profile));
    let accountId: string | undefined;
    try {
      // STS answers from any region, and the SDK refuses to call it without one.
      const stsClient = new STSClient({
        ...ambientClientDefaults(),
        region: region || LEGACY_DEFAULT_REGION,
      });
      const identity = await stsClient.send(new GetCallerIdentityCommand({}));
      accountId = identity.Account;
      stsClient.destroy();
    } catch (error) {
      this.logger.debug(
        safeMsg`Could not resolve AWS account ID via STS: ${displayAwsMessage(describeAwsFailure(error).detail)}`
      );
    }

    let previousMissingKeys: Set<string> | undefined;
    // Unsaved lookup results (`$providerError`) must reach the app's next run, or the failure
    // vanishes behind a "missing key".
    const transientContext = nullPrototypeRecord();
    let failedLookups: FailedLookup[] = [];
    const contextProviderRegistry = new ContextProviderRegistry({
      ...(region && { region }),
      ...(options.profile && { profile: options.profile }),
      ...(accountId && { callerAccount: accountId }),
    });

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const cdkContextJson = withoutStaleCcApiContext(this.contextStore.load());

      const mergedContext: Record<string, unknown> = {
        ...cdkDefaults,
        ...userContext,
        ...cdkJsonContext,
        ...cdkContextJson,
        ...transientContext,
        ...cliContext,
      };

      this.logger.debug('Executing CDK app...');
      await this.appExecutor.execute({
        app: options.app,
        outputDir,
        context: mergedContext,
        ...(region && { region }),
        ...(options.region && { namedRegion: options.region }),
        ...(accountId && { accountId }),
      });

      const manifest = this.assemblyReader.readManifest(outputDir);

      // Same missing keys twice is not an error (as in the CDK CLI): some apps report a key on
      // every synth.
      if (manifest.missing && manifest.missing.length > 0) {
        const missingKeys = new Set(manifest.missing.map((m) => m.key));
        if (!lookups) throw lookupsDisabledError(missingKeys);
        if (!previousMissingKeys || !setsEqual(missingKeys, previousMissingKeys)) {
          previousMissingKeys = missingKeys;
          this.logger.debug(`Missing context: ${manifest.missing.length} value(s)`);
          this.logger.info('Resolving missing context...');
          const resolved = await contextProviderRegistry.resolve(manifest.missing);
          this.contextStore.save(resolved);
          for (const [key, value] of Object.entries(resolved)) {
            if (isTransientContextValue(value)) defineOwnKey(transientContext, key, value);
            else delete transientContext[key];
          }
          this.logger.debug('Re-synthesizing with resolved context...');
          continue;
        }
        failedLookups = [...missingKeys].flatMap((key) => {
          const error = providerErrorOf(transientContext[key]);
          return error === undefined ? [] : [{ key, error }];
        });
        if (failedLookups.length > 0 && !options.failedLookupsCheckedByCaller) {
          throw failedLookupsError(failedLookups);
        }
        this.logger.debug(
          safeMsg`Context resolution made no further progress; using this synthesis. Still missing: ${[...missingKeys].map((k) => displaySafe(k)).join(', ')}`
        );
      }

      const { stacks } = this.assemblyReader.readAssembly(outputDir, manifest);
      if (!options.deferMacroExpansion) {
        await this.expandMacrosForStacks(stacks, options, {
          region: explicitRegion,
          ...(accountId && { accountId }),
        });
      }
      this.logger.debug(`Synthesis complete: ${stacks.length} stack(s)`);
      rememberSynthesizedStacks(stacks);

      return { manifest, assemblyDir: outputDir, stacks, failedLookups };
    }
  }

  async listStacks(options: SynthesisOptions): Promise<string[]> {
    const result = await this.synthesize({ ...options, deferMacroExpansion: true });
    return result.stacks.map((s) => s.stackName);
  }

  async expandMacrosForStacks(
    stacks: StackInfo[],
    options: SynthesisOptions,
    resolved?: { region: string | undefined; accountId?: string | undefined }
  ): Promise<void> {
    const nestedWithMacros = new Map<StackInfo, string[]>();
    for (const s of stacks) {
      const nested = macroCarryingNestedTemplates(s);
      if (nested.length > 0) nestedWithMacros.set(s, nested);
    }
    const stacksWithMacros = stacks.filter(
      (s) => containsMacro(s.template) || nestedWithMacros.has(s)
    );
    if (stacksWithMacros.length === 0) return;

    const namedRegion =
      resolved?.region ||
      options.region ||
      process.env['AWS_REGION'] ||
      process.env['AWS_DEFAULT_REGION'];
    const region =
      namedRegion ||
      stacksWithMacros[0]?.region ||
      (await resolveSdkDefaultRegion(options.profile));
    if (!region) {
      throw new SynthesisError(
        `Stack(s) [${stacksWithMacros.map((s) => plainOrDescribed(s.stackName, 'stack name')).join(', ')}] ` +
          `use CloudFormation ` +
          `macros (Transform / Fn::Transform) but cdkd could not resolve an AWS region for the ` +
          `expansion round-trip. Set AWS_REGION, pass --region '<r>', or set env: { region: '<r>' } ` +
          `in your CDK Stack constructor.`
      );
    }
    // An env-agnostic stack deploys to the named or profile region, never a pinned sibling's.
    const agnosticRegion =
      namedRegion ||
      (stacksWithMacros.some((s) => !s.region) && stacksWithMacros[0]?.region
        ? (await resolveSdkDefaultRegion(options.profile)) || LEGACY_DEFAULT_REGION
        : region);

    let accountId = resolved?.accountId;
    const configuredBucket = resolveStateBucket(options.stateBucket);
    if (resolved === undefined && !configuredBucket) {
      try {
        const stsClient = new STSClient({ ...ambientClientDefaults(), region });
        const identity = await stsClient.send(new GetCallerIdentityCommand({}));
        accountId = identity.Account;
        stsClient.destroy();
      } catch {
        this.logger.debug('Could not resolve AWS account ID via STS (macro expansion)');
      }
    }

    let stateBucket: string | undefined;
    if (configuredBucket) {
      stateBucket = configuredBucket;
    } else if (accountId) {
      stateBucket = `cdkd-state-${accountId}`;
    } else {
      const oversize = stacksWithMacros.find(
        (s) =>
          (containsMacro(s.template) && JSON.stringify(s.template).length > 51_200) ||
          (nestedWithMacros.get(s) ?? []).some((p) => nestedTemplateBytes(p) > 51_200)
      );
      if (oversize) {
        const nestedOversize =
          containsMacro(oversize.template) && JSON.stringify(oversize.template).length > 51_200
            ? undefined
            : (nestedWithMacros.get(oversize) ?? []).find((p) => nestedTemplateBytes(p) > 51_200);
        throw new SynthesisError(
          `Stack ${plainOrDescribed(oversize.stackName, 'stack name')} uses CloudFormation macros AND ` +
            (nestedOversize === undefined
              ? `its serialized `
              : safeMsg`its nested template ${basename(nestedOversize)} serialized as a `) +
            `template exceeds the 51,200-byte inline TemplateBody limit, so cdkd must ` +
            `upload the template to S3 for the transient expansion changeset. cdkd could ` +
            `not resolve a state bucket: STS GetCallerIdentity failed AND --state-bucket ` +
            `was not provided. Pass --state-bucket '<name>' (cdkd uses the same bucket as ` +
            `cdkd deploy state storage; typically 'cdkd-state-<accountId>').`
        );
      }
      stateBucket = undefined;
    }

    for (const stack of stacksWithMacros) {
      // A transform writes the transient stack's region in as AWS::Region, and a stack's own
      // env.region is where it deploys, above --region and AWS_REGION.
      const expandOptions = {
        region: stack.region || agnosticRegion,
        ...(stateBucket !== undefined && { stateBucket }),
        ...(options.macroExpandS3ClientOpts && {
          s3ClientOpts: options.macroExpandS3ClientOpts,
        }),
        includeAsset: includeAssetLookup(new Set([stack, ...stacks, ...synthesizedStacks()])),
      };
      if (containsMacro(stack.template)) {
        const macros = enumerateMacros(stack.template);
        this.logger.info(
          `[macros] Expanding CloudFormation macros for stack ${displayStackName(stack.stackName)} ` +
            `via CFn round-trip (transforms: ${macros.map((m) => displaySafe(m)).join(', ')}; ` +
            `may take 30-60s)...`
        );
        const before = Date.now();
        const expanded = await expandMacros(stack.template, {
          ...expandOptions,
          stackName: stack.stackName,
        });
        stack.template = expanded;
        const elapsedSec = Math.round((Date.now() - before) / 1000);
        this.logger.info(
          `[macros]   ... done in ${elapsedSec}s ` +
            `(${Object.keys(expanded.Resources ?? {}).length} resources after expansion).`
        );
      }
      if (!nestedWithMacros.has(stack)) continue;
      await expandNestedTemplateMacros(stack, async (template, templatePath, passed, values) => {
        const macros = enumerateMacros(template);
        const name = displayAssemblyPath(basename(templatePath));
        const stackName = displayStackName(stack.stackName);
        const transforms = macros.map((m) => displaySafe(m)).join(', ');
        this.logger.info(
          safeMsg`[macros] Expanding CloudFormation macros for nested template ${name} of stack ${stackName} via CFn round-trip (transforms: ${transforms}; may take 30-60s)...`
        );
        const before = Date.now();
        const expanded = await expandMacros(template, {
          ...expandOptions,
          nested: passed,
          nestedValues: values,
        });
        const elapsedSec = Math.round((Date.now() - before) / 1000);
        const count = Object.keys(expanded.Resources ?? {}).length;
        this.logger.info(
          safeMsg`[macros]   ... done in ${elapsedSec}s (${count} resources after expansion).`
        );
        return expanded;
      });
    }
  }
}

async function resolveSdkDefaultRegion(profile?: string): Promise<string | undefined> {
  let client: STSClient | undefined;
  try {
    client = new STSClient({ ...awsClientDefaults({ profile }), ...(profile && { profile }) });
    const region = await client.config.region();
    return region || undefined;
  } catch {
    return undefined;
  } finally {
    client?.destroy?.();
  }
}

function setsEqual<T>(a: Set<T>, b: Set<T>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function lookupsDisabledError(missingKeys: ReadonlySet<string>): SynthesisError {
  return new SynthesisError(
    'Context lookups have been disabled. ' +
      "Make sure all necessary context is already in 'cdk.context.json' by running 'cdkd synth' on a machine with sufficient AWS credentials and committing the result. " +
      `Missing context keys: '${[...missingKeys].map((k) => displaySafe(k)).join(', ')}'`
  );
}

function providerErrorOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const error = (value as Record<string, unknown>)['$providerError'];
  return typeof error === 'string' ? error : undefined;
}
