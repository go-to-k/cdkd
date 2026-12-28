import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { parseJsonNamingNoBody } from '../utils/json-parse-failure.js';
import { safeMsg } from '../utils/display-safe.js';
import { isAwsEmulatorRegistryMiss, scheduleDescribeType } from './describe-type.js';
import { describeTypeRemedy } from './describe-type-remedy.js';
import { ownValue } from '../utils/own-keys.js';
import { stackTagTargetFromSchema } from './stack-tag-schema.js';
import {
  applyStackTags,
  nonEmptyStackTags,
  recordedStackTagTarget,
  stackTagCandidateTypes,
  type StackTagTarget,
} from './stack-tags.js';
import type { CloudFormationTemplate } from '../types/resource.js';

const targetCache = new Map<string, Promise<StackTagTarget>>();

/** GlobalTable's schema reads as untaggable, yet CloudFormation tags every replica. */
const FIXED_TARGETS: ReadonlyMap<string, StackTagTarget> = new Map<string, StackTagTarget>([
  ['AWS::DynamoDB::GlobalTable', { kind: 'replicas' }],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function clearStackTagTargetCache(): void {
  targetCache.clear();
}

let snapshotTargets: Promise<ReadonlyMap<string, StackTagTarget>> | undefined;

function loadSnapshotTargets(): Promise<ReadonlyMap<string, StackTagTarget>> {
  snapshotTargets ??= import('./stack-tag-snapshot.generated.js').then(({ STACK_TAG_TARGETS }) => {
    const targets = new Map<string, StackTagTarget>();
    let target: StackTagTarget | undefined;
    for (const line of STACK_TAG_TARGETS.split('\n')) {
      if (line.startsWith('{')) target = JSON.parse(line) as StackTagTarget;
      else if (line !== '' && target !== undefined) targets.set(line, target);
    }
    return targets;
  });
  return snapshotTargets;
}

async function fallbackTarget(resourceType: string, error: unknown): Promise<StackTagTarget> {
  const detail = describeAwsFailure(error).detail;
  const target = (await loadSnapshotTargets()).get(resourceType);
  if (target !== undefined) {
    getLogger()
      .child('StackTags')
      .debug(
        safeMsg`${resourceType}: cloudformation:DescribeType failed (${detail}); cdkd's bundled schema snapshot answers how it takes stack tags`
      );
    return target;
  }
  const kept = 'A resource whose record holds one of the current stack tags keeps them';
  return {
    kind: 'unknown',
    fromRecord: '*Tags',
    reason: isAwsEmulatorRegistryMiss(error)
      ? `neither AWS Emulator's CloudFormation registry nor cdkd's bundled schema snapshot has a full schema for it. ${kept}`
      : `its registry schema could not be read (cloudformation:DescribeType: ${detail}), and cdkd's ` +
        'bundled schema snapshot does not have the type. ' +
        `${describeTypeRemedy(error, 'so cdkd can tell how it takes tags')}. ${kept}`,
  };
}

export function getStackTagTarget(resourceType: string): Promise<StackTagTarget> {
  const fixed = FIXED_TARGETS.get(resourceType);
  if (fixed !== undefined) return Promise.resolve(fixed);
  const cached = targetCache.get(resourceType);
  if (cached) return cached;
  const entry = scheduleDescribeType(resourceType)
    .promise.then((response) => {
      const schema = response.Schema;
      if (schema === undefined) {
        throw new Error('the DescribeType response carries no Schema');
      }
      const parsed = parseJsonNamingNoBody(schema, 'the DescribeType schema', (line) =>
        getLogger()
          .child('StackTags')
          .debug(safeMsg`${resourceType}: ${line}`)
      );
      return stackTagTargetFromSchema(resourceType, parsed);
    })
    .catch((error: unknown) => {
      if (targetCache.get(resourceType) === entry) targetCache.delete(resourceType);
      return fallbackTarget(resourceType, error);
    });
  targetCache.set(resourceType, entry);
  return entry;
}

/** `recorded` is the `resources` of the stack's state; it keeps the tags a failed lookup would drop. */
export type SettleStackTags = (recorded: unknown) => Promise<CloudFormationTemplate>;

/** Starts the lookups at once, so a caller can start them before it holds the state. */
export function prepareStackTags(
  template: CloudFormationTemplate,
  stackTags: Readonly<Record<string, string>> | undefined,
  warn: (line: string) => void
): SettleStackTags {
  const tags = nonEmptyStackTags(stackTags);
  if (tags === undefined) return () => Promise.resolve(template);
  // Must never reject: a caller may start this before the lock and never await it.
  const lookups = lookUpTargets(template).then(
    (targets) => ({ targets }),
    (error: unknown) => ({ error })
  );
  return async (recorded) => {
    try {
      const looked = await lookups;
      if ('error' in looked) throw looked.error;
      const result = applyStackTags(template, tags, (type, logicalId) => {
        const target = looked.targets.get(type) ?? {
          kind: 'unknown',
          reason: 'it was not looked up',
        };
        if (!('fromRecord' in target) || target.fromRecord === undefined) return target;
        const record = isRecord(recorded) ? ownValue(recorded, logicalId) : undefined;
        if (!isRecord(record) || record['resourceType'] !== type) return target;
        const declared = template.Resources[logicalId]?.Properties;
        return (
          recordedStackTagTarget(declared, record['properties'], tags, target.fromRecord) ?? target
        );
      });
      for (const line of result.warnings) warn(line);
      return result.template;
    } catch (error) {
      warn(
        `Stack tags were not applied to this stack's resources: ${describeAwsFailure(error).detail}.`
      );
      return template;
    }
  };
}

async function lookUpTargets(
  template: CloudFormationTemplate
): Promise<ReadonlyMap<string, StackTagTarget>> {
  return new Map(
    await Promise.all(
      stackTagCandidateTypes(template).map(
        async (type) => [type, await getStackTagTarget(type)] as const
      )
    )
  );
}

export function applyStackTagsToTemplate(
  template: CloudFormationTemplate,
  stackTags: Readonly<Record<string, string>> | undefined,
  warn: (line: string) => void,
  recorded?: unknown
): Promise<CloudFormationTemplate> {
  return prepareStackTags(template, stackTags, warn)(recorded);
}
