/**
 * Properties a template can declare that no SDK read returns, so a comparison against the template
 * always finds them missing. `audit:drift-readback-coverage` holds the reason for each. No imports.
 */
export const NEVER_READ_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  'AWS::AutoScaling::AutoScalingGroup': ['SkipZonalShiftValidation'],
  'AWS::Connect::Instance': ['DirectoryId'],
  'AWS::EFS::FileSystem': ['BypassPolicyLockoutSafetyCheck'],
  'AWS::Events::EventBus': ['EventSourceName'],
  'AWS::Glue::Trigger': ['StartOnCreation'],
  'AWS::Lambda::Url': ['Qualifier'],
  'AWS::Route53::RecordSet': ['Comment', 'HostedZoneName'],
  'AWS::Route53::RecordSetGroup': ['Comment'],
  'AWS::S3Express::DirectoryBucket': ['LocationName'],
  'AWS::StepFunctions::StateMachine': [
    'DefinitionS3Location',
    'DefinitionString',
    'DefinitionSubstitutions',
  ],
};

export function neverReadKeysMissingFrom(
  resourceType: string,
  aws: Readonly<Record<string, unknown>>
): string[] {
  const keys = Object.hasOwn(NEVER_READ_PROPERTIES, resourceType)
    ? NEVER_READ_PROPERTIES[resourceType]!
    : [];
  return keys.filter((key) => aws[key] === undefined);
}
