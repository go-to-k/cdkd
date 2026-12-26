import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isAbsoluteAssetPath,
  listNestedTemplateRows,
} from '../../../utils/nested-template-cycle.js';
import {
  describeFileReadFailure,
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../../../utils/assembly-path.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { getLogger } from '../../../utils/logger.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { LockManager } from '../../../state/lock-manager.js';
import { carriesDynamicReference } from '../../../deployment/intrinsic-function-resolver.js';
import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { composedOfTemplateText } from '../../../deployment/secret-redaction/public-provenance.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import type { StackState } from '../../../types/state.js';
import { stackInstanceIdCarriedFrom } from '../../../types/state.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackInfo } from '../../../synthesis/assembly-reader.js';
import { hasReadableResources, isReadableBag } from '../../../state/malformed-resources-bag.js';
import { saveScrubbedState } from './save-state.js';
import type { ScrubStackResult } from './stack-result.js';

export const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

export interface NestedChildScrubInput {
  parameters: Record<string, string>;
  /** Keys are secret plaintext: never enumerate or log them. */
  inheritedSecrets: RecordedSecretValues;
  noEchoParameters?: readonly string[];
  /** Parameters the parent fills with template text alone. */
  publicParameters?: readonly string[];
  /**
   * Not a migration needle: a plaintext stored under an `Fn::If` parameter may be the other
   * branch's literal.
   */
  noEchoConditionalParameters?: readonly string[];
}

/** Whether a parameter is known to hold no secret of a parent stack. */
export function publicParameterTest(
  template: CloudFormationTemplate,
  input: NestedChildScrubInput | undefined
): (name: string) => boolean {
  const declared: Record<string, unknown> = template.Parameters ?? {};
  return (name) =>
    Object.hasOwn(declared, name) &&
    !declaresNoEcho(declared[name]) &&
    (input === undefined ||
      !Object.hasOwn(input.parameters, name) ||
      input.publicParameters?.includes(name) === true);
}

/** Names of a nested stack row's parameters built from template text and public parameters. */
export function publicRowParameters(
  rowProperties: unknown,
  isPublic: (name: string) => boolean
): string[] {
  const passed = (rowProperties as { Parameters?: unknown } | undefined)?.Parameters;
  if (passed === null || typeof passed !== 'object' || Array.isArray(passed)) return [];
  return Object.entries(passed).flatMap(([name, value]) =>
    composedOfTemplateText(value, undefined, isPublic) ? [name] : []
  );
}

export interface NestedChildScrubTarget {
  logicalId: string;
  stackName: string;
  input?: NestedChildScrubInput;
  /** Raise as a refusal only if the child has a state record. */
  refusal?: string;
}

export interface ScrubWorkItem {
  stackName: string;
  region: string;
  load: () => { stack: StackInfo; nestedChild?: NestedChildScrubTarget };
  parentRow?: { stackName: string; logicalId: string };
}

function readNestedChildTemplate(templatePath: string): {
  template: CloudFormationTemplate;
  nestedTemplates: Record<string, string>;
} {
  let template: CloudFormationTemplate;
  try {
    template = JSON.parse(fs.readFileSync(templatePath, 'utf-8')) as CloudFormationTemplate;
  } catch (err) {
    throw new Error(
      `Failed to read nested template at ${displayAssemblyPath(templatePath)}: ${describeFileReadFailure(err, templatePath)}`
    );
  }
  const dir = path.dirname(templatePath);
  const nestedTemplates = nullPrototypeRecord<string>();
  for (const { logicalId, assetPath } of listNestedTemplateRows(template)) {
    if (isAbsoluteAssetPath(assetPath)) {
      throw new Error(
        `Nested stack ${displayIdent(logicalId)} has Metadata['aws:asset:path']=` +
          `${displayAssemblyPath(assetPath)}, which is absolute. CDK emits relative asset ` +
          `paths for nested templates. Refusing to load.`
      );
    }
    const resolved = resolveAssemblyPath(dir, assetPath);
    if (!resolved.contained) {
      throw new Error(
        `Nested stack ${displayIdent(logicalId)} has Metadata['aws:asset:path']=` +
          `${displayAssemblyPath(assetPath)}, which ${renderAssemblyPathEscape(resolved, dir)}`
      );
    }
    nestedTemplates[logicalId] = resolved.path;
  }
  return { template, nestedTemplates };
}

export function nestedChildWorkItem(
  parent: StackInfo,
  region: string,
  child: NestedChildScrubTarget
): ScrubWorkItem {
  return {
    stackName: child.stackName,
    region,
    ...(child.input && { parentRow: { stackName: parent.stackName, logicalId: child.logicalId } }),
    load: () => {
      const templatePath = parent.nestedTemplates?.[child.logicalId];
      if (child.refusal !== undefined || templatePath === undefined) {
        const nestedChild: NestedChildScrubTarget =
          child.refusal !== undefined
            ? child
            : {
                logicalId: child.logicalId,
                stackName: child.stackName,
                refusal: nestedChildRefusal(
                  child.stackName,
                  'the synth output names no template file for its row ' +
                    "(Metadata['aws:asset:path']), so scrub has no template to learn its " +
                    'secrets from',
                  `Re-synthesize with a CDK version that emits it, then re-run ${cdkdRemedy('cdkd scrub')}.`
                ),
              };
        return {
          stack: {
            stackName: child.stackName,
            displayName: child.stackName,
            artifactId: parent.artifactId,
            template: {} as CloudFormationTemplate,
            dependencyNames: [],
            region,
          },
          nestedChild,
        };
      }
      const { template, nestedTemplates } = readNestedChildTemplate(templatePath);
      return {
        stack: {
          stackName: child.stackName,
          displayName: child.stackName,
          artifactId: parent.artifactId,
          template,
          dependencyNames: [],
          region,
          ...(Object.keys(nestedTemplates).length > 0 && { nestedTemplates }),
        },
        nestedChild: child,
      };
    },
  };
}

/** Rewrite only on an exact match with a child output; write under the parent's lock. */
export async function repairParentOutputAttributes(
  parentRow: { stackName: string; logicalId: string },
  region: string,
  stateBackend: S3StateBackend,
  lockManager: LockManager,
  child: Pick<
    ScrubStackResult,
    'outputs' | 'resolveRecordedExpressions' | 'holdsRecordedPlaintext'
  >,
  dryRun: boolean,
  logger: ReturnType<typeof getLogger>
): Promise<{ changed: number; unmatched: string[] }> {
  const none = { changed: 0, unmatched: [] as string[] };
  const childOutputs = child.outputs;
  if (childOutputs === undefined || !isReadableBag(childOutputs)) return none;
  const plan = async (): Promise<
    | {
        state: StackState;
        etag: string;
        migrationPending?: boolean | undefined;
        attributes: Record<string, unknown>;
        changed: number;
        unmatched: string[];
      }
    | undefined
  > => {
    const loaded = await stateBackend.getState(parentRow.stackName, region);
    if (!loaded || !hasReadableResources(loaded.state)) return undefined;
    const row = loaded.state.resources[parentRow.logicalId];
    const rowAttributes = row?.attributes;
    if (!row || row.resourceType !== NESTED_STACK_TYPE || !isReadableBag(rowAttributes)) {
      return undefined;
    }
    const attributes: Record<string, unknown> = { ...rowAttributes };
    let changed = 0;
    const unmatched: string[] = [];
    for (const [attributeName, stored] of Object.entries(
      rowAttributes as Record<string, unknown>
    )) {
      if (!attributeName.startsWith('Outputs.')) continue;
      const outputKey = attributeName.slice('Outputs.'.length);
      const expected = Object.hasOwn(childOutputs, outputKey) ? childOutputs[outputKey] : undefined;
      // Skip equal values: an unresolvable expression would otherwise "repair" a clean attribute
      // onto itself.
      if (expected !== undefined && JSON.stringify(stored) === JSON.stringify(expected)) continue;
      if (carriesDynamicReference(expected)) {
        const resolved = child.resolveRecordedExpressions(expected);
        if (JSON.stringify(resolved) === JSON.stringify(stored)) {
          attributes[attributeName] = expected;
          changed++;
          continue;
        }
      }
      if (child.holdsRecordedPlaintext(stored)) unmatched.push(attributeName);
    }
    return changed > 0 || unmatched.length > 0
      ? {
          state: loaded.state,
          etag: loaded.etag,
          migrationPending: loaded.migrationPending,
          attributes,
          changed,
          unmatched,
        }
      : undefined;
  };
  const preview = await plan();
  if (!preview) return none;
  if (dryRun || preview.changed === 0) {
    return { changed: preview.changed, unmatched: preview.unmatched };
  }
  await lockManager.acquireLockWithRetry(parentRow.stackName, region, undefined, 'scrub');
  try {
    const locked = await plan();
    if (!locked) return none;
    if (locked.changed > 0) {
      const row = locked.state.resources[parentRow.logicalId]!;
      await saveScrubbedState(
        stateBackend,
        parentRow.stackName,
        region,
        {
          ...locked.state,
          ...stackInstanceIdCarriedFrom(locked.state),
          resources: {
            ...locked.state.resources,
            [parentRow.logicalId]: { ...row, attributes: locked.attributes },
          },
          lastModified: Date.now(),
        },
        locked
      );
    }
    return { changed: locked.changed, unmatched: locked.unmatched };
  } finally {
    await lockManager.releaseLock(parentRow.stackName, region).catch((err: unknown) => {
      logger.warn(
        safeMsg`Failed to release lock for ${displayStackName(parentRow.stackName)}: ${describeAwsFailure(err).detail}`
      );
    });
  }
}

export function nestedStackPatternHint(patterns: readonly string[]): string {
  const parents = patterns
    .map((p) => p.slice(0, p.indexOf('~')))
    .filter((parent) => parent.length > 0)
    .map((parent) => displayStackName(parent));
  return (
    `A nested stack is scrubbed with its parent: name ` +
    `${parents.length > 0 ? parents.join(', ') : 'its parent stack'} instead, which also ` +
    `scrubs every stack nested under it.`
  );
}

export function unreachedNestedRecords(
  refs: ReadonlyArray<{ stackName: string; region?: string }>,
  stackName: string,
  region: string,
  reached: readonly NestedChildScrubTarget[],
  cause: string,
  remedy: string
): NestedChildScrubTarget[] {
  const prefix = `${stackName}~`;
  const reachedIds = new Set(reached.map((child) => child.logicalId));
  const out: NestedChildScrubTarget[] = [];
  for (const ref of refs) {
    if (ref.region !== region || !ref.stackName.startsWith(prefix)) continue;
    const rest = ref.stackName.slice(prefix.length);
    const firstId = rest.split('~')[0] ?? '';
    if (reachedIds.has(firstId)) continue;
    out.push({
      logicalId: rest,
      stackName: ref.stackName,
      refusal: nestedChildRefusal(ref.stackName, cause, remedy),
    });
  }
  const names = new Set(out.map((t) => t.stackName));
  return out
    .filter((t) => {
      const segments = t.stackName.split('~');
      for (let n = segments.length - 1; n > stackName.split('~').length; n--) {
        if (names.has(segments.slice(0, n).join('~'))) return false;
      }
      return true;
    })
    .sort((a, b) => a.stackName.localeCompare(b.stackName));
}

export function nestedChildRefusal(childStackName: string, cause: string, remedy: string): string {
  return (
    `Nested stack ${displayStackName(childStackName)} has a state record, but ${cause}. ` +
    `Its record was NOT examined and may still hold plaintext. ${remedy}`
  );
}

/** Coercion must match `NestedStackProvider.extractParameters`. */
export function nestedChildParameters(resolved: unknown): Record<string, string> | undefined {
  if (resolved === undefined || resolved === null || Array.isArray(resolved)) return {};
  if (typeof resolved !== 'object') return {};
  const scalar = (v: unknown): v is string | number | boolean =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  const out = nullPrototypeRecord<string>();
  for (const [name, value] of Object.entries(resolved as Record<string, unknown>)) {
    if (scalar(value)) out[name] = String(value);
    else if (Array.isArray(value) && value.every(scalar)) out[name] = value.map(String).join(',');
    else return undefined;
  }
  return out;
}
