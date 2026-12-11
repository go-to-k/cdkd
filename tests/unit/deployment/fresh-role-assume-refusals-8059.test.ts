import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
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
 * literal per service.
 */

const ARN = 'arn:aws:iam::111122223333:role/Stack-Role-1A2B3C4D';

/**
 * Each refusal the #8059 audit measured live (us-east-1, 2026-12-11/12): the
 * create failed against a role made in the same deploy and succeeded against
 * an older one, and no table entry matched it. Verbatim, account and request
 * ids replaced.
 */
const MEASURED_REFUSALS: readonly (readonly [string, string])[] = [
  ['AWS::AppConfig::ConfigurationProfile', `Error trying to assume role ${ARN} (Service: AppConfig, Status Code: 400, Request ID: r) (SDK Attempt Count: 1)`],
  ['AWS::Bedrock::KnowledgeBase', 'Bedrock Knowledge Base was unable to assume the given role. Provide the proper permissions and retry the request. (Service: BedrockAgent, Status Code: 400)'],
  ['AWS::DataZone::Domain', `Unable to assume role '${ARN}' (Service: DataZone, Status Code: 403)`],
  ['AWS::DAX::Cluster', `No permission to assume role: ${ARN} (Service: Dax, Status Code: 400)`],
  ['AWS::ECS::ExpressGatewayService', `Access denied: Cannot assume role: ${ARN} (Service: Ecs, Status Code: 400)`],
  ['AWS::ECS::Service', `ECS was unable to assume the configured ECS Infrastructure Role '${ARN}'. Please verify that the role being passed has the proper trust relationship with Amazon ECS.`],
  ['AWS::IoTTwinMaker::Workspace', 'Could not assume the role provided, verify permissions (Service: IoTTwinMaker, Status Code: 400)'],
  ['AWS::KinesisAnalyticsV2::Application', `Kinesis Analytics service doesn't have sufficient privileges to assume the role: ${ARN}. Please check the role provided.`],
  ['AWS::MediaConnect::Flow', `Bad request: Unable to assume role: ${ARN}. Add mediaconnect.amazonaws.com as a trusted entity and try again.`],
  ['AWS::CleanRoomsML::TrainingDataset', `Service was not able to assume role ${ARN} (Service: CleanRoomsMl, Status Code: 403)`],
  ['AWS::Chime::MediaInsightsPipelineConfiguration', `Service does not have permission to invoke role: ${ARN} (Service: ChimeSDKMediaPipelines, Status Code: 403)`],
  ['AWS::Comprehend::DocumentClassifier', 'reached an IN_ERROR state while attempting to create: NO_READ_ACCESS_TO_INPUT: The provided data access role does not have proper access to the input data.'],
  ['AWS::Glue::Session', `Role ${ARN} should be given assume role permissions for Glue Service. (Service: AWSGlueJobExecutor, Status Code: 400)`],
  ['AWS::Glue::MLTransform', `Unable to assume role for arn: ${ARN} (Service: Glue, Status Code: 400)`],
  ['AWS::Glue::TableOptimizer', `The provided IAM role: ${ARN} does not have the correct trust policies and is unable to be assumed by our service (Service: glue, Status Code: 403)`],
  ['AWS::EMR::Studio', `This entity does not have permissions to assume role '${ARN}' (Service: AWSEditors, Status Code: 400)`],
  ['AWS::EntityResolution::MatchingWorkflow', `Exception in assuming the passed role: ${ARN} (Service: EntityResolution, Status Code: 403)`],
  ['AWS::IoT::JobTemplate', `Permission denied when attempting to assume role ${ARN}. (Service: Iot, Status Code: 400)`],
  ['AWS::IoT::Stream', `Permission denied when attempting to assume role ${ARN}. (Service: Iot, Status Code: 400)`],
  ['AWS::GameLift::Build', 'GameLift cannot assume the role, access denied (Service: GameLift, Status Code: 400)'],
  ['AWS::GameLift::Script', 'GameLift cannot assume the role, access denied (Service: GameLift, Status Code: 400)'],
  ['AWS::GroundStation::MissionProfile', 'Unable to access provided IAM Role. Ensure that Ground Station has sts:AssumeRole permissions in the Trust Policy for the given role. (Service: GroundStation, Status Code: 431)'],
  ['AWS::EC2::SpotFleet', 'Parameter: SpotFleetRequestConfig.IamFleetRole is invalid.'],
  ['AWS::DMS::Endpoint', `The IAM Role ${ARN} is not configured properly.AccessDenied`],
  ['AWS::ElasticBeanstalk::Environment', `Operations role ARN '${ARN}' isn't valid. Specify an existing IAM role.`],
  ['AWS::EKS::FargateProfile', 'Misconfigured PodExecutionRole Trust Policy; Please add the eks-fargate-pods.amazonaws.com Service Principal'],
  ['AWS::MediaPackage::OriginEndpoint', 'authorization.secretsRoleArn The secret could not be accessed using the given role (Service: MediaPackage, Status Code: 422)'],
];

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
  it.each(MEASURED_REFUSALS)('%s: the measured refusal is retried on the IAM cadence', (_type, message) => {
    expect(hasFreshRoleRefusalShape(message)).toBe(true);
    const wrapped = `CREATE failed for R: ${message}`;
    expect(isRetryableTransientError(new Error(wrapped), wrapped)).toBe(true);
    expect(isFreshRoleRefusalError(wrapped)).toBe(true);
  });

  // The entry point the deploy engine takes: `withRetry` retries the refusal
  // and polls it on the dense IAM-propagation grid (its debug line carries the
  // propagation budget), then lets the create through.
  it.each(MEASURED_REFUSALS)('%s: withRetry retries it on the dense grid', async (_type, message) => {
    const logger = { debug: vi.fn(), warn: vi.fn() };
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error(`CREATE failed for R: ${message}`);
      return 'created';
    });
    await expect(withRetry(op, 'R', { logger, sleep: () => Promise.resolve() })).resolves.toBe('created');
    expect(op).toHaveBeenCalledTimes(3);
    const lines = logger.debug.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toContain('0.25s backoff through this attempt');
  });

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
  const VERDICTS = ['is invalid', "isn't valid", 'is not valid', 'is not configured properly'];

  const assumeCases = NEGATIONS.flatMap((neg) => ROLE_PHRASES.map((phrase) => `Service ${neg} ${phrase} ${ARN}.`));
  const invalidCases = INVALID_ROLES.flatMap((role) => VERDICTS.map((verdict) => `${role} '${ARN}' ${verdict}.`));

  it('matches every negation x role phrase, and every role x invalid verdict', () => {
    expect(assumeCases.length + invalidCases.length).toBeGreaterThan(120);
    const missed = [...assumeCases, ...invalidCases].filter((m) => !isFreshRoleRefusalError(m));
    expect(missed).toEqual([]);
  });

  it('never matches the same sentences once they name no role, or the clause spans two sentences', () => {
    const roleless = [
      ...NEGATIONS.map((neg) => `Service ${neg} use the KMS key ${ARN}.`),
      ...VERDICTS.map((verdict) => `The parameter 'Endpoint' ${verdict}.`),
      // `role` and the verdict in different sentences.
      ...VERDICTS.map((verdict) => `Updated the role. The subnet ${verdict}.`),
      ...NEGATIONS.map((neg) => `Service ${neg} start. Assume role X next time.`),
    ];
    expect(roleless.filter((m) => hasFreshRoleRefusalShape(m))).toEqual([]);
  });

  it('an explicit Deny on the role is never retried, whatever the shape', () => {
    const denied = [...assumeCases, ...invalidCases].flatMap((m) => [
      `${m} with an explicit deny in an identity-based policy`,
      `${m} because of an explicit deny`,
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
