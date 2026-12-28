import { tagsChangeInPlace } from './in-place-tag-types.ts';
import { hasOwnKey } from '../utils/own-keys.ts';
import type { StackTagTarget } from './stack-tags.js';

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
