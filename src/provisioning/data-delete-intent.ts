import { coerceCfnBoolean } from './config-shape.js';

export const S3_AUTO_DELETE_OBJECTS_TAG = 'aws-cdk:auto-delete-objects';

export const ECR_AUTO_DELETE_IMAGES_TAG = 'aws-cdk:auto-delete-images';

export function hasCdkAutoDeleteTag(
  properties: Record<string, unknown> | undefined,
  tagKey: string
): boolean {
  const tags = properties?.['Tags'];
  if (!Array.isArray(tags)) return false;
  return tags.some((tag) => {
    if (typeof tag !== 'object' || tag === null) return false;
    const entry = tag as { Key?: unknown; Value?: unknown };
    // Exact, never case-folded: CDK's auto-delete handler empties only on 'true'.
    return entry.Key === tagKey && (entry.Value === true || entry.Value === 'true');
  });
}

export function isTruthyCfnBoolean(value: unknown): boolean {
  return coerceCfnBoolean(value) === true;
}
