import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { getLogger } from '../utils/logger.js';
import { parseJsonNamingNoBody } from '../utils/json-parse-failure.js';
import { safeMsg } from '../utils/display-safe.js';
import { isAwsEmulatorRegistryMiss, scheduleDescribeType } from './describe-type.js';
import { hasOwnKey } from '../utils/own-keys.js';
import { PROPERTY_SHAPES } from './property-shape.generated.js';
import { IN_PLACE_TAG_TYPES, tagsChangeInPlace } from './in-place-tag-types.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from './create-only-snapshot.generated.js';
import {
  applyStackTags,
  nonEmptyStackTags,
  stackTagCandidateTypes,
  type StackTagTarget,
} from './stack-tags.js';
import type { CloudFormationTemplate } from '../types/resource.js';

const targetCache = new Map<string, Promise<StackTagTarget>>();

/** GlobalTable's schema reads as untaggable, yet CloudFormation tags every replica. */
const FIXED_TARGETS: ReadonlyMap<string, StackTagTarget> = new Map<string, StackTagTarget>([
  ['AWS::DynamoDB::GlobalTable', { kind: 'replicas' }],
]);

export function clearStackTagTargetCache(): void {
  targetCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deref(schema: Record<string, unknown>, node: unknown): unknown {
  if (!isRecord(node)) return node;
  const ref = node['$ref'];
  if (typeof ref !== 'string') return node;
  const match = /^#\/definitions\/([^/]+)$/.exec(ref);
  const definitions = schema['definitions'];
  if (!match || !isRecord(definitions)) return undefined;
  return hasOwnKey(definitions, match[1]!) ? definitions[match[1]!] : undefined;
}

const EXTRA_REQUIRED_ENTRY_MEMBERS: Readonly<Record<string, readonly string[]>> = {
  'AWS::AutoScaling::AutoScalingGroup': ['PropagateAtLaunch'],
};

export function stackTagTargetFromSchema(resourceType: string, schema: unknown): StackTagTarget {
  if (!isRecord(schema)) return { kind: 'unknown', reason: 'its registry schema is not an object' };
  const tagging = schema['tagging'];
  if (tagging !== undefined && !isRecord(tagging)) {
    return { kind: 'unknown', reason: "its registry schema's tagging block is malformed" };
  }
  if (tagging?.['taggable'] === false) return { kind: 'skip' };
  // CloudFormation applies no stack tag to a `tagUpdatable: false` type, even at create.
  if (tagging?.['tagUpdatable'] === false) return { kind: 'skip' };
  const pointer = tagging?.['tagProperty'] ?? '/properties/Tags';
  const match = typeof pointer === 'string' ? /^\/properties\/([^/]+)$/.exec(pointer) : null;
  if (!match) {
    return { kind: 'unknown', reason: 'its tag property is not a top-level property' };
  }
  const property = match[1]!;
  const createOnly = schema['createOnlyProperties'];
  if (
    Array.isArray(createOnly) &&
    createOnly.includes(`/properties/${property}`) &&
    !tagsChangeInPlace(resourceType, property)
  ) {
    if (tagging?.['tagUpdatable'] !== true) return { kind: 'skip' };
    return {
      kind: 'unknown',
      reason:
        `its ${property} can be set only when a resource is created, and a later stack-tag change would replace it. ` +
        `CloudFormation tags it; to tag it here, declare ${property} on the resource`,
    };
  }
  const properties = isRecord(schema['properties']) ? schema['properties'] : {};
  const definition = hasOwnKey(properties, property)
    ? deref(schema, properties[property])
    : undefined;
  if (definition === undefined) {
    return tagging === undefined
      ? { kind: 'skip' }
      : {
          kind: 'unknown',
          reason: `its registry schema does not define its tag property ${property}`,
        };
  }
  if (!isRecord(definition)) {
    return { kind: 'unknown', reason: `its tag property ${property} has an unreadable schema` };
  }
  if (definition['type'] === 'object') {
    const members = definition['properties'];
    if (isRecord(members) && Object.keys(members).length > 0) {
      return { kind: 'unknown', reason: `its tag property ${property} is not a key-value map` };
    }
    return { kind: 'apply', property, shape: 'object' };
  }
  if (definition['type'] === 'array') {
    const item = deref(schema, definition['items']);
    const members = isRecord(item) && isRecord(item['properties']) ? item['properties'] : {};
    if (!hasOwnKey(members, 'Key') || !hasOwnKey(members, 'Value')) {
      return { kind: 'unknown', reason: `its tag property ${property} is not a Key/Value list` };
    }
    const allowed = new Set([
      'Key',
      'Value',
      ...(EXTRA_REQUIRED_ENTRY_MEMBERS[resourceType] ?? []),
    ]);
    const required = isRecord(item) && Array.isArray(item['required']) ? item['required'] : [];
    if (required.some((member) => typeof member !== 'string' || !allowed.has(member))) {
      return {
        kind: 'unknown',
        reason: `its tag entries require members other than Key and Value`,
      };
    }
    return { kind: 'apply', property, shape: 'array' };
  }
  return { kind: 'unknown', reason: `its tag property ${property} is neither a list nor a map` };
}

function fallbackTarget(resourceType: string, error: unknown): StackTagTarget {
  const inPlace = IN_PLACE_TAG_TYPES.get(resourceType);
  if (inPlace !== undefined) return { kind: 'apply', property: 'Tags', shape: inPlace };
  // The shape table has no tagging flags: tagging a create-only `Tags` here would replace the
  // resource.
  const createOnly =
    CREATE_ONLY_PATHS_SNAPSHOT.get(resourceType)?.some(
      (path) => path.length === 1 && path[0] === 'Tags'
    ) === true;
  const row = createOnly ? undefined : PROPERTY_SHAPES.get(resourceType);
  if (row !== undefined) {
    try {
      const shape = (JSON.parse(row) as Record<string, unknown>)['Tags'];
      if (shape === 'array' || shape === 'object') {
        return { kind: 'apply', property: 'Tags', shape };
      }
    } catch {
      // A generated row that does not parse: no fallback.
    }
  }
  if (isAwsEmulatorRegistryMiss(error)) {
    return {
      kind: 'unknown',
      reason: "AWS Emulator's CloudFormation registry has no full schema for it",
    };
  }
  return {
    kind: 'unknown',
    reason:
      `its registry schema could not be read (cloudformation:DescribeType: ${describeAwsFailure(error).detail}). ` +
      'Grant cloudformation:DescribeType so cdkd can tell how it takes tags',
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

export async function applyStackTagsToTemplate(
  template: CloudFormationTemplate,
  stackTags: Readonly<Record<string, string>> | undefined,
  warn: (line: string) => void
): Promise<CloudFormationTemplate> {
  const tags = nonEmptyStackTags(stackTags);
  if (tags === undefined) return template;
  try {
    const types = stackTagCandidateTypes(template);
    const targets = new Map(
      await Promise.all(types.map(async (type) => [type, await getStackTagTarget(type)] as const))
    );
    const result = applyStackTags(
      template,
      tags,
      (type) => targets.get(type) ?? { kind: 'unknown', reason: 'it was not looked up' }
    );
    for (const line of result.warnings) warn(line);
    return result.template;
  } catch (error) {
    // Must never reject: a caller may start this before the lock and never await it.
    warn(
      `Stack tags were not applied to this stack's resources: ${describeAwsFailure(error).detail}.`
    );
    return template;
  }
}
