import { describe, it, expect } from 'vite-plus/test';
import {
  isFreshRoleRefusalError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import {
  FRESH_ROLE_REFUSAL_SHAPES,
  hasFreshRoleRefusalShape,
} from '../../../src/deployment/retryable-errors/fresh-role-patterns.js';

/**
 * Issue #8059: a service refusing a role created seconds earlier, matched by
 * the SHAPE of its sentence (`FRESH_ROLE_REFUSAL_SHAPES`) rather than one
 * literal per service. The measured refusals themselves are rows of the
 * fresh-role consumer ledger (`fresh-role-consumers-8049.test.ts`), which
 * drives each through `withRetry`; this file covers the class's input space
 * and what must stay outside it.
 */

const ARN = 'arn:aws:iam::111122223333:role/Stack-Role-1A2B3C4D';

/**
 * Refusals that name no seconds-old role and must stay terminal: each was
 * measured, or is the shape a permanent refusal takes, and none of them clears
 * with time.
 */
const PERMANENT_REFUSALS: readonly string[] = [
  // A key policy without the service principal: still refused with the key a
  // minute old (#8059, measured 2026-12-12).
  "Aurora DSQL doesn't have permission to use the KMS key in this Region. Add the DSQL service principal to the key policy of your customer managed key and try again. (Service: Dsql, Status Code: 403)",
  // The caller's own explicit Deny on assuming a role.
  `User: arn:aws:sts::111122223333:assumed-role/Deployer/s is not authorized to perform: sts:AssumeRole on resource: ${ARN} with an explicit deny in an identity-based policy`,
  'Launch Configuration creation not available in your account',
  'Amazon Kendra is no longer accepting new customers',
  'MalformedPolicyDocument: Has prohibited field Resource',
  "Access denied for operation 'AWS::Deadline::Fleet'.",
  'Role with name Stack-Role already exists.',
  'The role name must be 64 characters or fewer.',
  'Invalid parameter: Endpoint is not valid.',
  // An opaque Cloud Control failure (MediaPackage's fresh-role refusal, #8059):
  // the sentence carries nothing to tell a role from any other cause.
  "Error occurred during operation 'AWS::MediaPackage::PackagingGroup'.",
];

describe('fresh-role refusal shapes (#8059)', () => {
  it.each(PERMANENT_REFUSALS)('stays terminal: %s', (message) => {
    expect(hasFreshRoleRefusalShape(message)).toBe(false);
    expect(isRetryableTransientError(new Error(message), message)).toBe(false);
  });

  // The class over its input space, not the instances above: every negation a
  // service uses, every filler between `assume` and `role`, every way of
  // calling the role invalid.
  const NEGATIONS = [
    'Unable to',
    'unable to',
    'was unable to',
    'Cannot',
    'cannot',
    "can't",
    'Could not',
    "couldn't",
    'Failed to',
    'No permission to',
    'is not able to',
    'Error trying to',
    "doesn't have sufficient privileges to",
    'does not have permissions to',
    'has insufficient permissions to',
  ];
  const ROLE_PHRASES = [
    'invoke role',
    'use the passed role',
    'pass the execution role',
    'assume role',
    'assume the role',
    'assume the given role',
    'assume the provided execution role',
    'assume the configured ECS Infrastructure Role',
    'sts:AssumeRole',
    'AssumeRole',
  ];
  const INVALID_ROLES = [
    'The role',
    'The IAM role',
    'Operations role ARN',
    'Parameter: X.IamFleetRole',
    'ServiceRoleArn',
  ];
  const VERDICTS = [
    'is invalid',
    "isn't valid",
    'is not valid',
    'is not configured properly',
    'is unable to be assumed',
    "can't be assumed",
    'should be given assume role permissions',
    'does not have the correct trust policies',
    'does not have proper access to the input data',
  ];
  const PARTICIPLES = ['provided', 'given', 'specified', 'supplied', 'passed'];
  // Shape 3: reaching something through the role, or the role itself.
  const THROUGH = ['could not be accessed using the given role', 'Unable to access provided IAM Role', 'cannot be read with the specified role',
    // #8732 sweep: DataSync's two-word negation.
    'DataSync can not access the secret using the provided role'];
  const MISCONFIGURED = ['PodExecutionRole', 'ExecutionRole', 'Role'];

  const assumeCases = NEGATIONS.flatMap((neg) => ROLE_PHRASES.map((phrase) => `Service ${neg} ${phrase} ${ARN}.`));
  const invalidCases = INVALID_ROLES.flatMap((role) => [
    ...VERDICTS.map((verdict) => `${role} '${ARN}' ${verdict}.`),
    ...VERDICTS.map((verdict) => `${role} ${ARN} ${verdict}.`),
    ...VERDICTS.map((verdict) => `${role} ${verdict}.`),
    // #8732: RDS "IAM role provided is not valid".
    ...PARTICIPLES.flatMap((p) =>
      VERDICTS.flatMap((verdict) => [
        `${role} ${p} ${verdict}.`,
        `${role} ${p} '${ARN}' ${verdict}.`,
        `${role} ${p} ${ARN} ${verdict}.`,
      ])
    ),
  ]);
  const throughCases = THROUGH.map((t) => `The secret ${t}. (Service: X)`);
  const misconfiguredCases = MISCONFIGURED.map((r) => `Misconfigured ${r} Trust Policy; add the principal`);

  it('matches every negation x role phrase, and every role x invalid verdict', () => {
    expect(assumeCases.length + invalidCases.length).toBeGreaterThan(250);
    const missed = [...assumeCases, ...invalidCases, ...throughCases, ...misconfiguredCases].filter(
      (m) => !isFreshRoleRefusalError(m)
    );
    expect(missed).toEqual([]);
  });

  it('never matches the same sentences once they name no role, or the clause spans two sentences', () => {
    const roleless = [
      ...NEGATIONS.map((neg) => `Service ${neg} use the KMS key ${ARN}.`),
      ...VERDICTS.map((verdict) => `The parameter 'Endpoint' ${verdict}.`),
      // `role` and the verdict in different sentences.
      ...VERDICTS.map((verdict) => `Updated the role. The subnet ${verdict}.`),
      ...NEGATIONS.map((neg) => `Service ${neg} start. Assume role X next time.`),
      // A verb that merely STARTS like assume / use / pass (#8059 review).
      'Unable to update user role mapping',
      'Cannot delete the user role while it is attached',
      'Unable to reset password for role foo',
      // A verdict on another noun of the same sentence (#8059 review).
      ...VERDICTS.map((verdict) => `The task definition role ${ARN} is set, but the subnet subnet-123 ${verdict}.`),
      ...VERDICTS.map((verdict) => `RoleArn and SubnetIds provided; SecurityGroupIds sg-1 ${verdict}.`),
      // A participle then a verdict on another noun (#8732 review).
      ...VERDICTS.map((verdict) => `The role provided and the subnet subnet-123 ${verdict}.`),
    ];
    expect(roleless.filter((m) => hasFreshRoleRefusalShape(m))).toEqual([]);
  });

  it('an explicit Deny or an ExternalId mismatch is never retried, whatever the shape', () => {
    const denied = [...assumeCases, ...invalidCases, ...throughCases].flatMap((m) => [
      `${m} with an explicit deny in an identity-based policy`,
      `${m} because of an explicit deny`,
      `${m}: the role is explicitly denied`,
      `${m}: ExternalId does not match`,
    ]);
    expect(denied.filter((m) => isFreshRoleRefusalError(m))).toEqual([]);
    // The whole classifier on AWS's own spelling. (The table's older `execution
    // role` entry still admits a "because of an explicit deny" sentence: its
    // deny check reads only "with an explicit deny", outside this class.)
    const withDeny = denied.filter((m) => m.includes('with an explicit deny'));
    expect(withDeny.filter((m) => isRetryableTransientError(new Error(m), m))).toEqual([]);
  });

  it('keeps every shape bounded to one sentence', () => {
    for (const shape of FRESH_ROLE_REFUSAL_SHAPES) expect(shape.flags).toContain('i');
    // A shape with an unbounded gap (`.*`) could join a role in one sentence to
    // a verdict in another.
    for (const shape of FRESH_ROLE_REFUSAL_SHAPES) expect(shape.source).not.toMatch(/\.\*|\.\+/);
  });
});
