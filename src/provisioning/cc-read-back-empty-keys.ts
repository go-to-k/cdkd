import type { JsonPatchOp } from './json-patch-generator.js';

/**
 * List a key only once its empty read-back is seen refused; undeclared empty lists and strings are
 * already removed for every type.
 */
export const CC_READ_BACK_EMPTY_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::DataSync::Task': ['Name', 'Schedule'],
  'AWS::ImageBuilder::ImagePipeline': ['ImageTags'],
  'AWS::ImageBuilder::InfrastructureConfiguration': ['ResourceTags'],
  'AWS::KinesisVideo::SignalingChannel': ['Tags'],
  'AWS::KinesisVideo::Stream': ['Tags'],
  'AWS::WAFv2::IPSet': ['Description'],
  'AWS::WAFv2::RegexPatternSet': ['Description'],
  'AWS::WAFv2::RuleGroup': ['Description'],
};

export function hasCcReadBackEmptyKeys(resourceType: string): boolean {
  return Object.prototype.hasOwnProperty.call(CC_READ_BACK_EMPTY_KEYS, resourceType);
}

function isEmptyValue(value: unknown): boolean {
  if (value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return value !== null && typeof value === 'object' && Object.keys(value as object).length === 0;
}

export function withCcReadBackEmptyKeyRemovals(
  resourceType: string,
  patch: JsonPatchOp[],
  desired: Record<string, unknown>,
  liveModel: Record<string, unknown> | undefined
): JsonPatchOp[] {
  const keys = hasCcReadBackEmptyKeys(resourceType) ? CC_READ_BACK_EMPTY_KEYS[resourceType]! : [];
  if (keys.length === 0 || patch.length === 0 || liveModel === undefined) return patch;
  let out = patch;
  const extra: JsonPatchOp[] = [];
  for (const key of keys) {
    const path = `/${escapeJsonPointer(key)}`;
    const existing = out.findIndex((op) => op.path === path);
    if (existing !== -1) {
      // Keep `""` over a live string: a `remove` would keep that string (UpdateTask ignores an
      // omitted Name), so a revert would falsely succeed.
      const op = out[existing]!;
      const live = liveModel[key];
      const keepsLiveString = op.value === '' && typeof live === 'string' && live !== '';
      if ((op.op === 'add' || op.op === 'replace') && isEmptyValue(op.value) && !keepsLiveString) {
        out = Object.prototype.hasOwnProperty.call(liveModel, key)
          ? out.map((o, i) => (i === existing ? { op: 'remove', path } : o))
          : out.filter((_, i) => i !== existing);
      }
      continue;
    }
    if (!isEmptyValue(liveModel[key])) continue;
    if (Object.prototype.hasOwnProperty.call(desired, key) && !isEmptyValue(desired[key])) {
      continue;
    }
    extra.push({ op: 'remove', path });
  }
  return extra.length === 0 && out === patch ? patch : [...out, ...extra];
}

function escapeJsonPointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}
