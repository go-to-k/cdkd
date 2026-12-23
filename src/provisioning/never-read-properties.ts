/**
 * Properties a template can declare that no SDK read returns, so a comparison against the template
 * always finds them missing. List none whose content AWS returns under another name: ignoring it
 * would hide a change. `audit:drift-readback-coverage` holds the reason for each. No imports.
 */
export const NEVER_READ_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  'AWS::AutoScaling::AutoScalingGroup': ['SkipZonalShiftValidation'],
  'AWS::CloudFormation::WaitCondition': ['Count', 'Handle', 'Timeout'],
  'AWS::Connect::Instance': ['DirectoryId'],
  'AWS::EFS::FileSystem': ['BypassPolicyLockoutSafetyCheck'],
  'AWS::Events::EventBus': ['EventSourceName'],
  'AWS::Glue::Trigger': ['StartOnCreation'],
  'AWS::Lambda::Url': ['Qualifier'],
  'AWS::Route53::RecordSet': ['Comment', 'HostedZoneName'],
  'AWS::Route53::RecordSetGroup': ['Comment'],
  'AWS::S3Express::DirectoryBucket': ['LocationName'],
};

/**
 * Members a Cloud Control read never fills in, though the schema does not call them write-only. Add
 * a row only from a measurement that AWS holds the member, or takes it and keeps nothing.
 */
export const CC_NEVER_READ_PROPERTIES: Readonly<
  Record<
    string,
    { readonly keys: readonly string[]; readonly when?: Readonly<Record<string, string>> }
  >
> = {
  // AWS stores no tag on a Lambda function association.
  'AWS::Connect::IntegrationAssociation': {
    keys: ['Tags'],
    when: { IntegrationType: 'LAMBDA_FUNCTION' },
  },
  'AWS::GlobalAccelerator::CrossAccountAttachment': { keys: ['Tags'] },
  'AWS::IAM::VirtualMFADevice': { keys: ['Tags', 'Users'] },
};

export function neverReadKeysMissingFrom(
  resourceType: string,
  aws: Readonly<Record<string, unknown>>
): string[] {
  const lacks = (key: string): boolean => {
    const value = aws[key];
    return value === undefined || (Array.isArray(value) && value.length === 0);
  };
  const cc = Object.hasOwn(CC_NEVER_READ_PROPERTIES, resourceType)
    ? CC_NEVER_READ_PROPERTIES[resourceType]!
    : { keys: [] };
  const applies = Object.entries(cc.when ?? {}).every(([key, value]) => aws[key] === value);
  const sdk = Object.hasOwn(NEVER_READ_PROPERTIES, resourceType)
    ? NEVER_READ_PROPERTIES[resourceType]!
    : [];
  return [...sdk, ...(applies ? cc.keys : [])].filter(lacks);
}
