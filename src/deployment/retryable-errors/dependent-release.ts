/** A VPC Lattice target group refuses its delete until its targets have drained. */
export const LATTICE_TARGETS_HELD = /TargetGroup has targets registered with it\./;

/**
 * A listener lets go of these long after its delete returns: seconds on an Application Load
 * Balancer, up to 5 minutes on a Network Load Balancer.
 */
export const SLOW_RELEASE_ERROR_MESSAGE_PATTERNS: readonly RegExp[] = [
  /Trust store with ARN '[^']+' is currently associated/,
  /Certificate arn:\S+ (?:in account \d+ )?is in use/,
  /Certificate: \S+ is currently in use by arn:[\w-]+:elasticloadbalancing:/,
];

/**
 * Anchor on the whole sentence: the bare phrases are terminal elsewhere, and DynamoDB index-busy
 * delete relies on no match.
 */
export const DEPENDENT_RELEASE_ERROR_MESSAGE_PATTERNS: readonly RegExp[] = [
  ...SLOW_RELEASE_ERROR_MESSAGE_PATTERNS,
  /Cannot delete system with associated services: /,
  LATTICE_TARGETS_HELD,
];
