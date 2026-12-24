/**
 * Types whose schema lists the tag property as create-only although the service changes the tags in
 * place, with the shape of that property. Cloud Control refuses such a patch, so each type needs a
 * `SERVICE_TAG_TYPES` row.
 */
export const IN_PLACE_TAG_TYPES: ReadonlyMap<string, 'array' | 'object'> = new Map([
  ['AWS::MediaLive::CloudWatchAlarmTemplate', 'object'],
  ['AWS::MediaLive::CloudWatchAlarmTemplateGroup', 'object'],
  ['AWS::MediaLive::EventBridgeRuleTemplate', 'object'],
  ['AWS::MediaLive::EventBridgeRuleTemplateGroup', 'object'],
  ['AWS::MediaLive::SignalMap', 'object'],
  ['AWS::Omics::AnnotationStore', 'object'],
  ['AWS::Omics::VariantStore', 'object'],
  ['AWS::Route53RecoveryControl::ControlPanel', 'array'],
  ['AWS::S3::AccessGrant', 'array'],
  ['AWS::S3::AccessGrantsInstance', 'array'],
  ['AWS::S3::AccessGrantsLocation', 'array'],
  ['AWS::SageMaker::Project', 'array'],
]);

export function tagsChangeInPlace(resourceType: string, property: string): boolean {
  return property === 'Tags' && IN_PLACE_TAG_TYPES.has(resourceType);
}

/** The create-only paths without the tags of a type whose tags cdkd changes in place. */
export function withoutInPlaceTags(
  resourceType: string,
  paths: ReadonlyArray<readonly string[]>
): ReadonlyArray<readonly string[]> {
  return IN_PLACE_TAG_TYPES.has(resourceType) ? paths.filter((path) => path[0] !== 'Tags') : paths;
}
