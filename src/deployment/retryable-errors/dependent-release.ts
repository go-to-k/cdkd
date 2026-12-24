/**
 * Anchor on the whole sentence: the bare phrases are terminal elsewhere, and DynamoDB index-busy
 * delete relies on no match.
 */
export const DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS: readonly RegExp[] = [
  /Trust store with ARN '[^']+' is currently associated/,
  /Certificate arn:\S+ (?:in account \d+ )?is in use/,
  /Certificate: \S+ is currently in use by arn:[\w-]+:elasticloadbalancing:/,
  /TargetGroup has targets registered with it\./,
];
