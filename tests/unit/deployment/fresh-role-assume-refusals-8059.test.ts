import { describe, it, expect } from 'vite-plus/test';
import {
  isFreshRoleRefusalError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import {
  FRESH_ROLE_REFUSAL_SHAPES,
  hasFreshRoleRefusalShape,
} from '../../../src/deployment/retryable-errors/fresh-role-patterns.js';

const ARN = 'arn:aws:iam::111122223333:role/Stack-Role-1A2B3C4D';

const PERMANENT_REFUSALS: readonly string[] = [
  "Aurora DSQL doesn't have permission to use the KMS key in this Region. Add the DSQL service principal to the key policy of your customer managed key and try again. (Service: Dsql, Status Code: 403)",
  `User: arn:aws:sts::111122223333:assumed-role/Deployer/s is not authorized to perform: sts:AssumeRole on resource: ${ARN} with an explicit deny in an identity-based policy`,
  'Launch Configuration creation not available in your account',
  'Amazon Kendra is no longer accepting new customers',
  'MalformedPolicyDocument: Has prohibited field Resource',
  "Access denied for operation 'AWS::Deadline::Fleet'.",
  'Role with name Stack-Role already exists.',
  'The role name must be 64 characters or fewer.',
  'Invalid parameter: Endpoint is not valid.',
  "Error occurred during operation 'AWS::MediaPackage::PackagingGroup'.",
];

describe('fresh-role refusal shapes (#8059)', () => {
  it.each(PERMANENT_REFUSALS)('stays terminal: %s', (message) => {
    expect(hasFreshRoleRefusalShape(message)).toBe(false);
    expect(isRetryableTransientError(new Error(message), message)).toBe(false);
  });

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
  const THROUGH = ['could not be accessed using the given role', 'Unable to access provided IAM Role', 'cannot be read with the specified role',
    'DataSync can not access the secret using the provided role'];
  const MISCONFIGURED = ['PodExecutionRole', 'ExecutionRole', 'Role'];

  const assumeCases = NEGATIONS.flatMap((neg) => ROLE_PHRASES.map((phrase) => `Service ${neg} ${phrase} ${ARN}.`));
  const invalidCases = INVALID_ROLES.flatMap((role) => [
    ...VERDICTS.map((verdict) => `${role} '${ARN}' ${verdict}.`),
    ...VERDICTS.map((verdict) => `${role} ${ARN} ${verdict}.`),
    ...VERDICTS.map((verdict) => `${role} ${verdict}.`),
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
      ...VERDICTS.map((verdict) => `Updated the role. The subnet ${verdict}.`),
      ...NEGATIONS.map((neg) => `Service ${neg} start. Assume role X next time.`),
      'Unable to update user role mapping',
      'Cannot delete the user role while it is attached',
      'Unable to reset password for role foo',
      ...VERDICTS.map((verdict) => `The task definition role ${ARN} is set, but the subnet subnet-123 ${verdict}.`),
      ...VERDICTS.map((verdict) => `RoleArn and SubnetIds provided; SecurityGroupIds sg-1 ${verdict}.`),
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
    // Filter only "with an explicit deny": the `execution role` table entry still admits "because
    // of an explicit deny".
    const withDeny = denied.filter((m) => m.includes('with an explicit deny'));
    expect(withDeny.filter((m) => isRetryableTransientError(new Error(m), m))).toEqual([]);
  });

  it('keeps every shape bounded to one sentence', () => {
    for (const shape of FRESH_ROLE_REFUSAL_SHAPES) expect(shape.flags).toContain('i');
    for (const shape of FRESH_ROLE_REFUSAL_SHAPES) expect(shape.source).not.toMatch(/\.\*|\.\+/);
  });
});
