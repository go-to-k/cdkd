/**
 * Providers that write a policy after create retry only these: replaying create() would collide
 * with their own resource.
 */
export const RESOURCE_POLICY_PRINCIPAL_PATTERNS: readonly string[] = [
  'This resource policy contains an unsupported principal',
  "failed to satisfy constraint: 'Principal not found'",
  'Provided principal is not valid',
  'Policy contains invalid Principal block',
  'Policy contains an invalid principal',
  'Invalid principal in policy document',
];

export const TEST_DELIVERY_ROLE_PATTERNS: readonly string[] = [
  'Unable to publish test message to notification target',
];

export const FRESH_ROLE_REFUSAL_SHAPES: readonly RegExp[] = [
  /\b(?:unable|cannot|can ?not|can't|could ?not|couldn't|failed|no permission|not able|error trying|exception in|permission denied|must be allowed|insufficient \w+|(?:doesn't|does not|don't|do not) have (?:the |sufficient |enough )?(?:privileges|permissions?))\b[^.\n]{0,20}?\b(?:to )?(?:sts:)?(?:assum(?:e|ing)|invoke|use|pass)(?=role|\b)\s?(?:(?:the|an?|this|that)\s+)?(?:[\w-]+\s+){0,4}?role\b/i,
  // Only an ARN, quoted name or participle may sit between, so a verdict on another noun never
  // matches.
  /role(?:\s*arn)?(?:\s+(?:provided|given|specified|supplied|passed))?\b:?\s*(?:'[^'\n]{1,200}'\s*|arn:[^\s'"]{1,200}\s*)?(?:is invalid|isn't valid|is not valid|is not configured properly|(?:is )?(?:unable to|could not|can ?not|can't) be assumed|should be given (?:sts:)?assume\s?role permissions|(?:does not|doesn't) have the correct trust polic(?:y|ies)|(?:does not|doesn't) have (?:the )?(?:proper |sufficient |required )?(?:access|permissions?) to (?:it\b|(?:the )?(?:input|output|data)))/i,
  /\bmisconfigured \w*role trust policy\b/i,
  /\b(?:could not|can ?not|can't|unable to)\b[^.\n]{0,80}?\b(?:(?:using|with|through) the|access(?: the)?) (?:given|provided|specified|configured|passed) (?:IAM )?role\b/i,
];

export const FRESH_ROLE_UNNAMED_REFUSALS: readonly string[] = [
  "The S3 URI that you provided can't be accessed. Make sure that you have read permission",
  'Unable to create new S3 endpoint config - unable to get location of bucket',
  'Unable to validate provided Kinesis Data Stream',
  'Insufficient privileges for accessing data in S3',
  'Insufficient privileges for put metric to cloudwatch',
  // Lake Formation, for about 9 s after an IAM role is created.
  'Invalid principal, arn: arn:',
  // Capitalized on purpose: the table's lowercase `not authorized to perform` misses it.
  'Not authorized to perform ',
];

export function hasFreshRoleRefusalShape(message: string): boolean {
  if (isNeverClearingRoleRefusal(message)) return false;
  return (
    FRESH_ROLE_REFUSAL_SHAPES.some((shape) => shape.test(message)) ||
    FRESH_ROLE_UNNAMED_REFUSALS.some((anchor) => message.includes(anchor))
  );
}

/** Explicit Deny and ExternalId mismatch never clear with time. */
export function isNeverClearingRoleRefusal(message: string): boolean {
  return /\bexplicit(?:ly)?\s+den(?:y|ied)\b/i.test(message) || /\bExternalId\b/i.test(message);
}
