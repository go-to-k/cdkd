import { readFileSync } from 'node:fs';
import type { NestedStackOrigin } from 'cdk-local/internal';
import { isAbsolute, join } from 'node:path';
import type {
  AssemblyManifest,
  ArtifactManifest,
  StackArtifactProperties,
  AssetManifestArtifactProperties,
  ArtifactEnvironment,
} from '../types/assembly.js';
import { parseEnvironment } from '../types/assembly.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { getLogger } from '../utils/logger.js';
import {
  displayIdent,
  displaySafe,
  displayStackName,
  safeMsg,
  STACK_REF_MAX_CODE_POINTS,
} from '../utils/display-safe.js';
import {
  describeFileReadFailure,
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { defineOwnKey, nullPrototypeRecord } from '../utils/own-keys.js';
import { CdkdError, SynthesisError } from '../utils/error-handler.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  jsonParseFailureStandIn,
  utf8ByteLength,
} from '../utils/json-parse-failure.js';
import {
  readMergedStackMetadata,
  stackMessagesFromMetadata,
  type StackMessage,
} from './stack-messages.js';
import {
  legacyAssetEntriesFromMetadata,
  type LegacyStackAssets,
} from '../assets/legacy-synthesizer-assets.js';
import { renderStagePath, stageLoadError, stageScopedError } from './failed-stages.js';

export interface StackInfo {
  stackName: string;

  displayName: string;

  stagePath?: string | undefined;

  /** The Stages around `stagePath`, outermost first. */
  outerStagePaths?: readonly string[] | undefined;

  artifactId: string;

  template: CloudFormationTemplate;

  assetManifestPath?: string | undefined;

  legacyAssets?: LegacyStackAssets | undefined;

  /**
   * A Stage's assets are staged in the app outdir: resolve paths against the manifest's directory,
   * but contain them within this one.
   */
  assetOutdir?: string | undefined;

  /** For display only: two stacks can share a `stackName` in two Regions. */
  dependencyNames: string[];

  region?: string | undefined;

  account?: string | undefined;

  terminationProtection?: boolean | undefined;

  tags?: Record<string, string> | undefined;

  nestedTemplates?: Record<string, string> | undefined;

  nestedStack?: NestedStackOrigin | undefined;

  messages?: StackMessage[];

  lookupRoleArn?: string | undefined;
}

/** A stack as the cloud assembly declares it; the `cdkd local` engine's stacks have no ids. */
export interface AssemblyStack extends StackInfo {
  /** Artifact ids, unique in the stack's own assembly (`stagePath`). */
  dependencyIds: string[];
}

export interface AssemblyContents {
  stacks: AssemblyStack[];
}

/**
 * Return only cdkd-controlled text: fs error messages embed the path and V8's SyntaxError echoes
 * file bytes.
 */
function manifestReadFailureText(error: unknown): string {
  const cause = error instanceof CdkdError ? error.cause : error;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && code.length > 0) return displaySafe(code);
  if (cause instanceof SyntaxError) return 'invalid JSON';
  return 'unreadable';
}

/**
 * Render every assembly-chosen value through displaySafe/displayIdent: a hostile assembly can
 * forge output.
 */
export class AssemblyReader {
  private logger = getLogger().child('AssemblyReader');

  readManifest(assemblyDir: string): AssemblyManifest {
    const manifestPath = join(assemblyDir, 'manifest.json');

    let content: string | undefined;
    try {
      content = readFileSync(manifestPath, 'utf-8');
      const manifest = JSON.parse(content) as AssemblyManifest;
      this.logger.debug(`Loaded manifest: version=${displaySafe(manifest.version)}`);
      return manifest;
    } catch (error) {
      // V8's SyntaxError quotes the manifest: its text goes to debug only, and the cause stand-in
      // must stay a SyntaxError.
      if (error instanceof SyntaxError && content !== undefined) {
        const bytes = utf8ByteLength(content);
        this.logger.debug(
          safeMsg`Cloud assembly manifest ${manifestPath} failed to parse: ${parseFailureDebugDetail(error)}`
        );
        throw new SynthesisError(
          `Failed to read cloud assembly manifest from ${displaySafe(manifestPath)}: ` +
            `${describeJsonParseFailure(error, bytes)}`,
          jsonParseFailureStandIn(error, bytes)
        );
      }
      throw new SynthesisError(
        `Failed to read cloud assembly manifest from ${displaySafe(manifestPath)}: ${displaySafe(describeAwsFailure(error).detail)}`,
        error instanceof Error ? error : undefined
      );
    }
  }

  readAssembly(
    assemblyDir: string,
    manifest: AssemblyManifest,
    assetOutdir: string = assemblyDir
  ): AssemblyContents {
    return { stacks: this.collectStacks(assemblyDir, manifest, assetOutdir) };
  }

  getAllStacks(
    assemblyDir: string,
    manifest: AssemblyManifest,
    assetOutdir: string = assemblyDir
  ): AssemblyStack[] {
    return this.readAssembly(assemblyDir, manifest, assetOutdir).stacks;
  }

  private collectStacks(
    assemblyDir: string,
    manifest: AssemblyManifest,
    assetOutdir: string,
    stagePaths: readonly string[] = []
  ): AssemblyStack[] {
    if (!manifest.artifacts) {
      this.logger.warn('No artifacts found in manifest');
      return [];
    }

    const assetManifestMap = this.buildAssetManifestMap(assemblyDir, manifest);

    const stacks: AssemblyStack[] = [];

    for (const [artifactId, artifact] of Object.entries(manifest.artifacts)) {
      if (artifact.type === 'aws:cloudformation:stack') {
        const stackInfo = this.extractStackInfo(
          assemblyDir,
          artifactId,
          artifact,
          manifest,
          assetManifestMap,
          assetOutdir
        );
        if (stagePaths.length > 0) stackInfo.stagePath = stagePaths.at(-1);
        if (stagePaths.length > 1) stackInfo.outerStagePaths = stagePaths.slice(0, -1);
        stacks.push(stackInfo);
      } else if (artifact.type === 'cdk:cloud-assembly') {
        const props = artifact.properties as
          | { directoryName?: string; displayName?: unknown }
          | undefined;
        if (props?.directoryName) {
          const resolved = resolveAssemblyPath(assemblyDir, props.directoryName);
          if (!resolved.contained) {
            throw new SynthesisError(
              `Nested assembly ${renderStagePath(props.directoryName)} ` +
                `${renderAssemblyPathEscape(resolved, assemblyDir)}`
            );
          }
          const nestedDir = resolved.path;
          const stagePath =
            typeof props.displayName === 'string' && props.displayName.length > 0
              ? props.displayName
              : artifactId;

          // Fatal on purpose: tolerating it silently drops the Stage's stacks from every
          // selection.
          let nestedManifest: AssemblyManifest;
          try {
            nestedManifest = this.readManifest(nestedDir);
          } catch (error) {
            // Do not use the caught message: it embeds the path, including the assembly-chosen
            // `directoryName`.
            const reason =
              `${manifestReadFailureText(error)} reading ` +
              `${renderStagePath(props.directoryName)}/manifest.json`;
            throw stageLoadError(stagePath, reason);
          }

          try {
            stacks.push(
              ...this.collectStacks(nestedDir, nestedManifest, assetOutdir, [
                ...stagePaths,
                stagePath,
              ])
            );
          } catch (error) {
            throw stageScopedError(stagePath, error);
          }
        }
      }
    }

    this.logger.debug(`Found ${stacks.length} stack(s) in assembly`);
    return stacks;
  }

  getStack(assemblyDir: string, manifest: AssemblyManifest, stackName: string): AssemblyStack {
    const { stacks } = this.readAssembly(assemblyDir, manifest);
    const stack = stacks.find((s) => s.stackName === stackName);

    if (!stack) {
      throw new SynthesisError(
        `Stack ${displayStackName(stackName)} not found in assembly. ` +
          (stacks.length > 0
            ? `Available: ${stacks
                .map((s) => displayIdent(s.stackName, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }))
                .join(', ')}`
            : 'The assembly has no stacks')
      );
    }

    return stack;
  }

  getTemplate(
    assemblyDir: string,
    manifest: AssemblyManifest,
    stackName: string
  ): CloudFormationTemplate {
    return this.getStack(assemblyDir, manifest, stackName).template;
  }

  private buildAssetManifestMap(
    assemblyDir: string,
    manifest: AssemblyManifest
  ): Map<string, string> {
    const map = new Map<string, string>();

    if (!manifest.artifacts) return map;

    for (const [artifactId, artifact] of Object.entries(manifest.artifacts)) {
      if (artifact.type !== 'cdk:asset-manifest') continue;

      const props = artifact.properties as AssetManifestArtifactProperties | undefined;
      if (props?.file) {
        const resolved = resolveAssemblyPath(assemblyDir, props.file);
        if (!resolved.contained) {
          throw new SynthesisError(
            `Asset manifest artifact ${displayStackName(artifactId)} has ` +
              `file=${displayAssemblyPath(props.file)} which ` +
              `${renderAssemblyPathEscape(resolved, assemblyDir)}`
          );
        }
        map.set(artifactId, resolved.path);
      }
    }

    return map;
  }

  private extractStackInfo(
    assemblyDir: string,
    artifactId: string,
    artifact: ArtifactManifest,
    manifest: AssemblyManifest,
    assetManifestMap: Map<string, string>,
    assetOutdir: string
  ): AssemblyStack {
    const props = artifact.properties as StackArtifactProperties | undefined;
    const stackName = props?.stackName || artifactId;

    const templateFile = props?.templateFile;
    if (!templateFile) {
      throw new SynthesisError(`Stack ${displayStackName(stackName)} has no templateFile property`);
    }

    const resolvedTemplate = resolveAssemblyPath(assemblyDir, templateFile);
    if (!resolvedTemplate.contained) {
      throw new SynthesisError(
        `Stack ${displayStackName(stackName)} has templateFile=${displayAssemblyPath(templateFile)} ` +
          `which ${renderAssemblyPathEscape(resolvedTemplate, assemblyDir)}`
      );
    }
    const templatePath = resolvedTemplate.path;
    let template: CloudFormationTemplate;
    try {
      const content = readFileSync(templatePath, 'utf-8');
      template = JSON.parse(content) as CloudFormationTemplate;
    } catch (error) {
      // No `cause`: Node's errno text repeats the path, which the `Caused by:` line would print
      // again.
      throw new SynthesisError(
        `Failed to read template ${displayAssemblyPath(templatePath)} for stack ` +
          `${displayStackName(stackName)}: ${describeFileReadFailure(error, templatePath)}`
      );
    }

    this.logger.debug(
      `Stack: ${displaySafe(stackName)}, Resources: ${Object.keys(template.Resources ?? {}).length}`
    );

    let assetManifestPath: string | undefined;
    if (artifact.dependencies) {
      for (const depId of artifact.dependencies) {
        if (assetManifestMap.has(depId)) {
          assetManifestPath = assetManifestMap.get(depId);
          this.logger.debug(
            `Found asset manifest for ${displaySafe(stackName)}: ${displaySafe(depId)}`
          );
          break;
        }
      }
    }

    const dependencyIds: string[] = [];
    const dependencyNames: string[] = [];
    if (artifact.dependencies && manifest.artifacts) {
      for (const depId of artifact.dependencies) {
        const depArtifact = manifest.artifacts[depId];
        if (depArtifact?.type === 'aws:cloudformation:stack' && depId !== artifactId) {
          const depProps = depArtifact.properties as StackArtifactProperties | undefined;
          dependencyIds.push(depId);
          dependencyNames.push(depProps?.stackName || depId);
        }
      }
    }

    if (dependencyIds.length > 0) {
      this.logger.debug(
        `Stack ${displayStackName(stackName)} depends on: ` +
          `[${dependencyIds.map((n) => displaySafe(n)).join(', ')}]`
      );
    }

    let env: ArtifactEnvironment | undefined;
    if (artifact.environment) {
      env = parseEnvironment(artifact.environment, stackName);
    }

    // Null prototype: a logical id such as `__proto__` or `toString` must not reach
    // Object.prototype.
    const nestedTemplates = nullPrototypeRecord<string>();
    for (const [logicalId, resource] of Object.entries(template.Resources ?? {})) {
      if (resource?.Type !== 'AWS::CloudFormation::Stack') continue;
      const meta = resource.Metadata as Record<string, unknown> | undefined;
      const assetPath = meta?.['aws:asset:path'];
      if (typeof assetPath !== 'string' || assetPath.length === 0) continue;
      if (
        isAbsolute(assetPath) ||
        /^[a-zA-Z]:[\\/]/.test(assetPath) ||
        assetPath.startsWith('\\\\')
      ) {
        throw new SynthesisError(
          `Stack ${displayStackName(stackName)} nested-stack ${displayIdent(logicalId)} has ` +
            `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which is absolute. ` +
            `CDK emits relative asset paths for nested templates; an absolute ` +
            `path indicates the synth output was hand-modified or generated by a ` +
            `non-CDK toolchain. Refusing to load.`
        );
      }
      const resolvedNested = resolveAssemblyPath(assemblyDir, assetPath);
      if (!resolvedNested.contained) {
        throw new SynthesisError(
          `Stack ${displayStackName(stackName)} nested-stack ${displayIdent(logicalId)} has ` +
            `Metadata['aws:asset:path']=${displayAssemblyPath(assetPath)} which ` +
            `${renderAssemblyPathEscape(resolvedNested, assemblyDir)}`
        );
      }
      nestedTemplates[logicalId] = resolvedNested.path;
    }

    const lookupRoleArn: unknown = props?.lookupRole?.arn;
    const metadata = readMergedStackMetadata(assemblyDir, artifact);
    const legacyAssetEntries = legacyAssetEntriesFromMetadata(metadata);

    return {
      stackName,
      displayName: artifact.displayName ?? stackName,
      artifactId,
      template,
      assetManifestPath,
      assetOutdir,
      dependencyIds,
      dependencyNames,
      region: env?.region !== 'unknown-region' ? env?.region : undefined,
      account: env?.account !== 'unknown-account' ? env?.account : undefined,
      ...(props?.terminationProtection !== undefined && {
        terminationProtection: props.terminationProtection,
      }),
      ...(Object.keys(nestedTemplates).length > 0 && { nestedTemplates }),
      ...stackTagsField(props?.tags),
      ...(typeof lookupRoleArn === 'string' && { lookupRoleArn }),
      ...(legacyAssetEntries.length > 0 && {
        legacyAssets: { entries: legacyAssetEntries, assemblyDir },
      }),
      messages: stackMessagesFromMetadata(metadata),
    };
  }

  hasAssets(stackInfo: StackInfo): boolean {
    return stackInfo.assetManifestPath !== undefined;
  }
}

function stackTagsField(tags: unknown): { tags?: Record<string, string> } {
  if (tags === null || typeof tags !== 'object' || Array.isArray(tags)) return {};
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(tags)) {
    if (typeof value === 'string') defineOwnKey(kept, key, value);
  }
  return Object.keys(kept).length > 0 ? { tags: kept } : {};
}
