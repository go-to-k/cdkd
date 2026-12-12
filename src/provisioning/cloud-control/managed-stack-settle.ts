/**
 * go-to-k/cdkd#8173: a Cloud Control CREATE whose resource is backed by a
 * CloudFormation stack the SERVICE owns is confirmed against that stack
 * before it counts as created.
 *
 * Measured on `AWS::ElasticBeanstalk::Environment` (us-east-1, 2026-12-12),
 * with an operations role lacking `ec2:CreateTags`: Elastic Beanstalk's own
 * stack `awseb-<EnvironmentId>-stack` ended `CREATE_FAILED` (its security
 * group was refused), the environment went `Ready` / health `Grey` with no
 * instance, and the Cloud Control handler reported SUCCESS 65 s in. The same
 * template under CloudFormation failed the create (`HandlerErrorCode:
 * InvalidRequest`, "The stack ... associated with environment ... is in
 * CREATE_FAILED state. Rebuild or Terminate your environment") and its
 * rollback terminated the environment. Every later update of an environment
 * cdkd had recorded then failed with that message. In a healthy create the
 * stack was `CREATE_COMPLETE` 60 s BEFORE the handler's SUCCESS, so the read
 * costs a healthy deploy two reads and no wait.
 *
 * So after the handler's SUCCESS the stack is read: a settled stack accepts
 * the create; a failed one fails it as a FAILED create carrying the
 * identifier, so `cleanupFailedCreateRemnant` terminates the environment as
 * CloudFormation's rollback does; a stack still in progress is polled up to
 * a bound. A read cdkd cannot make (AccessDenied on
 * `elasticbeanstalk:DescribeEnvironments` / `cloudformation:DescribeStacks`,
 * a missing stack, any other error), the bound and a Ctrl-C all ACCEPT the
 * create with a warning: a verdict cdkd cannot read must never terminate an
 * environment that may be healthy.
 */
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { resolvedResourceTimeoutMs } from '../resource-timeout-registry.js';
import {
  enclosingDeadlineExpired,
  enclosingDeadlineRemainingMs,
} from '../../deployment/resource-deadline.js';
import { CloudControlOperationFailedError } from './shared.js';
import { maskCallerIdentity } from './caller-identity.js';
import { verbosePointerTail } from '../../utils/aws-failure-text.js';
import { waitUnlessInterrupted } from './handler-settle.js';

/** Where a type's service-owned stack is found, from the Cloud Control identifier. */
export interface ManagedStackLocator {
  /** The stack's name, or undefined when the service no longer lists the resource. */
  stackName(physicalId: string, region: string | undefined): Promise<string | undefined>;
  /** The read permissions {@link stackName} and the stack read need, for the warning. */
  readPermissions: readonly string[];
  /** The longest cdkd waits for a stack still in progress. */
  boundMs: number;
}

/**
 * Every Cloud Control type known to materialize a CloudFormation stack, and
 * what cdkd does about it: every type whose `handlers.create.permissions`
 * holds `cloudformation:CreateStack` / `CreateStackSet` /
 * `CreateStackInstances` / `CreateChangeSet` / `ExecuteChangeSet` (scanned
 * over all 1953 published schemas, us-east-1, 2026-12-12), plus the types
 * whose SERVICE ROLE creates the stack, which no schema shows (Elastic
 * Beanstalk, Cloud9, DataZone). `managed-stack-settle-8173.test.ts` holds the
 * first half to `tests/fixtures/cfn-create-handler-verbs.json`, which the
 * coverage refresh regenerates. Only `'confirm'`
 * rows are read after the create; every other row says why not
 * (`managed-stack-settle-8173.test.ts` keeps the table and
 * {@link MANAGED_STACK_LOCATORS} in step).
 */
export const MANAGED_STACK_CREATE_TYPES: Readonly<
  Record<string, { verdict: 'confirm' } | { verdict: 'not-confirmed'; why: string }>
> = {
  'AWS::ElasticBeanstalk::Environment': { verdict: 'confirm' },
  'AWS::SageMaker::Project': {
    verdict: 'not-confirmed',
    why:
      'the handler source (aws-cloudformation-resource-providers-sagemaker, CreateHandler ' +
      'stabilizedOnCreate) treats ProjectStatus CREATE_FAILED as settled and returns the model, ' +
      'so CloudFormation and Cloud Control receive the same verdict; not measured',
  },
  'AWS::ServiceCatalog::CloudFormationProvisionedProduct': {
    verdict: 'not-confirmed',
    why:
      'the provisioned stack IS the product (Outputs come from it), and its handler is not ' +
      'published; not measured',
  },
  'AWS::SSMQuickSetup::ConfigurationManager': {
    verdict: 'not-confirmed',
    why:
      'Quick Setup deploys StackSets / stacks itself and the handler holds cloudformation:Describe* and ' +
      'ListStackSetOperationResults, so it reads them; handler not published, not measured',
  },
  'AWS::Athena::DataCatalog': {
    verdict: 'not-confirmed',
    why:
      'only a FEDERATED catalog with a connector creates a stack (the Lambda connector); the handler ' +
      'holds cloudformation:DescribeStacks itself; handler not published, not measured',
  },
  'AWS::CloudFormation::Stack': {
    verdict: 'not-confirmed',
    why: 'the stack IS the resource: its handler reports the stack status itself',
  },
  'AWS::CloudFormation::StackSet': {
    verdict: 'not-confirmed',
    why: 'the stack set IS the resource: its handler waits on the stack set operation',
  },
  'AWS::CloudFormation::GeneratedTemplate': {
    verdict: 'not-confirmed',
    why: 'cloudformation:CreateGeneratedTemplate scans existing resources into a template; no stack is created',
  },
  'AWS::DataZone::Environment': {
    verdict: 'not-confirmed',
    why:
      "the blueprint's provisioning role creates the environment's stacks in DataZone's own flow, and " +
      'the handler waits on the environment status; its schema names no cloudformation action; not measured',
  },
  'AWS::CloudFormation::ChangeSet': {
    verdict: 'not-confirmed',
    why: 'creates a change set, not a running stack; no service-owned resource settles behind it',
  },
  'AWS::Cloud9::EnvironmentEC2': {
    verdict: 'not-confirmed',
    why:
      'Cloud9 creates an aws-cloud9-* stack through its service role (its schema names no ' +
      'cloudformation action, like Elastic Beanstalk); Cloud9 is closed to new accounts, so it cannot be measured',
  },
  'AWS::LaunchWizard::Deployment': {
    verdict: 'not-confirmed',
    why:
      'the handler holds cloudformation:DescribeStacks / DescribeStackEvents itself, so it reads ' +
      'its stacks; handler not published, not measured',
  },
};

/** CloudFormation stack statuses that accept the create. */
export const MANAGED_STACK_SETTLED_STATUSES: ReadonlySet<string> = new Set([
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
  'IMPORT_COMPLETE',
  // Measured (us-east-1, 2026-12-12): Elastic Beanstalk rolls its stack back
  // on a failed environment update and reverts the configuration, leaving a
  // working environment, and CloudFormation reports that update
  // UPDATE_COMPLETE. A stack here is usable, so it never fails the create.
  'UPDATE_ROLLBACK_COMPLETE',
]);

/** Statuses cdkd waits out. */
export const MANAGED_STACK_IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set([
  'CREATE_IN_PROGRESS',
  'UPDATE_IN_PROGRESS',
  'REVIEW_IN_PROGRESS',
  'IMPORT_IN_PROGRESS',
  'UPDATE_ROLLBACK_IN_PROGRESS',
  'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS',
]);

/**
 * Statuses that fail the create: the stack did not come up, or is going
 * away. CloudFormation's handler refuses every later operation on such an
 * environment ("Rebuild or Terminate your environment").
 */
export const MANAGED_STACK_FAILED_STATUSES: ReadonlySet<string> = new Set([
  'CREATE_FAILED',
  'ROLLBACK_IN_PROGRESS',
  'ROLLBACK_FAILED',
  'ROLLBACK_COMPLETE',
  'DELETE_IN_PROGRESS',
  'DELETE_FAILED',
  'DELETE_COMPLETE',
  'UPDATE_FAILED',
  'UPDATE_ROLLBACK_FAILED',
  'IMPORT_ROLLBACK_IN_PROGRESS',
  'IMPORT_ROLLBACK_FAILED',
  'IMPORT_ROLLBACK_COMPLETE',
]);

export type ManagedStackVerdict = 'settled' | 'in-progress' | 'failed' | 'unknown';

/** How cdkd reads `status`; a status AWS adds later is `'unknown'` (accepted with a warning). */
export function classifyManagedStackStatus(status: string): ManagedStackVerdict {
  if (MANAGED_STACK_SETTLED_STATUSES.has(status)) return 'settled';
  if (MANAGED_STACK_IN_PROGRESS_STATUSES.has(status)) return 'in-progress';
  if (MANAGED_STACK_FAILED_STATUSES.has(status)) return 'failed';
  return 'unknown';
}

/** One read of the stack. `failedResourceReasons`: the reasons of its failed resources, when failed. */
export interface ManagedStackRead {
  status: string;
  reason?: string;
  /** The logical ids of the stack's failed resources (cdkd's text: names, not reasons). */
  failedResources: string[];
  failedResourceReasons: string[];
}

/** The reads the confirmation makes; injectable for tests. */
export interface ManagedStackReader {
  readStack(stackName: string, region: string | undefined): Promise<ManagedStackRead | undefined>;
}

/** The Elastic Beanstalk client is loaded on demand: no command but this create pays for it. */
async function elasticBeanstalkEnvironmentStackName(
  environmentName: string,
  region: string | undefined
): Promise<string | undefined> {
  const { ElasticBeanstalkClient, DescribeEnvironmentsCommand } =
    await import('@aws-sdk/client-elastic-beanstalk');
  const client = new ElasticBeanstalkClient({
    ...ambientClientDefaults(),
    ...(region !== undefined && { region }),
  });
  try {
    const response = await client.send(
      new DescribeEnvironmentsCommand({
        EnvironmentNames: [environmentName],
        IncludeDeleted: false,
      })
    );
    const environmentId = response.Environments?.find(
      (environment) => environment.EnvironmentName === environmentName
    )?.EnvironmentId;
    return environmentId === undefined ? undefined : `awseb-${environmentId}-stack`;
  } finally {
    client.destroy();
  }
}

/** The `'confirm'` rows of {@link MANAGED_STACK_CREATE_TYPES}. */
export const MANAGED_STACK_LOCATORS: ReadonlyMap<string, ManagedStackLocator> = new Map([
  [
    'AWS::ElasticBeanstalk::Environment',
    {
      stackName: elasticBeanstalkEnvironmentStackName,
      readPermissions: ['elasticbeanstalk:DescribeEnvironments', 'cloudformation:DescribeStacks'],
      // Ten minutes: a healthy launch's stack completed before the handler's
      // SUCCESS (measured), so this bound is reached only by a stack still
      // creating long after Elastic Beanstalk called the environment Ready.
      boundMs: 600_000,
    },
  ],
]);

/** The CloudFormation client is loaded on demand, in the create's region. */
export const cloudFormationStackReader: ManagedStackReader = {
  async readStack(stackName, region) {
    const { CloudFormationClient, DescribeStacksCommand, DescribeStackEventsCommand } =
      await import('@aws-sdk/client-cloudformation');
    const client = new CloudFormationClient({
      ...ambientClientDefaults(),
      ...(region !== undefined && { region }),
    });
    try {
      const stack = (await client.send(new DescribeStacksCommand({ StackName: stackName })))
        .Stacks?.[0];
      if (stack?.StackStatus === undefined) return undefined;
      const read: ManagedStackRead = {
        status: stack.StackStatus,
        ...(stack.StackStatusReason !== undefined && { reason: stack.StackStatusReason }),
        failedResources: [],
        failedResourceReasons: [],
      };
      if (classifyManagedStackStatus(read.status) === 'failed') {
        // The newest page holds the failure; the reasons name what to fix
        // (the measured one: the operations role's missing ec2:CreateTags).
        // A failed read of the events keeps the verdict, without the reasons.
        try {
          const events = await client.send(
            new DescribeStackEventsCommand({ StackName: stackName })
          );
          for (const event of events.StackEvents ?? []) {
            if (
              event.LogicalResourceId === event.StackName ||
              event.ResourceStatus?.endsWith('_FAILED') !== true ||
              // A sibling CloudFormation cancelled because another failed.
              /^Resource (creation|update) cancelled\.?$/i.test(event.ResourceStatusReason ?? '')
            ) {
              continue;
            }
            if (
              event.LogicalResourceId !== undefined &&
              !read.failedResources.includes(event.LogicalResourceId)
            ) {
              read.failedResources.push(event.LogicalResourceId);
            }
            if (
              event.ResourceStatusReason !== undefined &&
              !read.failedResourceReasons.includes(event.ResourceStatusReason)
            ) {
              read.failedResourceReasons.push(event.ResourceStatusReason);
            }
          }
        } catch {
          // reasons are diagnostics only
        }
      }
      return read;
    } finally {
      client.destroy();
    }
  },
};

export interface ManagedStackConfirmInput {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  /** The create's region; resolved only for a type that has a locator. */
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
  debug: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Defaults to {@link MANAGED_STACK_LOCATORS} / {@link cloudFormationStackReader}. */
  locators?: ReadonlyMap<string, ManagedStackLocator>;
  reader?: ManagedStackReader;
  now?: () => number;
}

/** The pause between reads of a stack still in progress. */
export const MANAGED_STACK_POLL_MS = 10_000;

function errorText(error: unknown): string {
  const err = error as { name?: string; message?: string } | undefined;
  return maskCallerIdentity(`${err?.name ?? 'Error'}: ${err?.message ?? String(error)}`);
}

/** The longest a failed resource's reason runs in the error. */
export const MANAGED_STACK_REASON_MAX_CHARS = 400;

/**
 * A stack event's reason, masked and short: an EC2 denial carries an
 * "Encoded authorization failure message" blob of about a kilobyte (measured)
 * that names nothing a user acts on.
 */
function conciseReason(text: string): string {
  const reason = maskCallerIdentity(text)
    .replace(/\s*Encoded authorization failure message:\s*\S+/g, '')
    .trim();
  return reason.length > MANAGED_STACK_REASON_MAX_CHARS
    ? `${reason.slice(0, MANAGED_STACK_REASON_MAX_CHARS)}...`
    : reason;
}

function isAccessDenied(error: unknown): boolean {
  const name = (error as { name?: string } | undefined)?.name ?? '';
  const message = (error as { message?: string } | undefined)?.message ?? '';
  return /AccessDenied|UnauthorizedOperation|not authorized/i.test(`${name} ${message}`);
}

/**
 * After a Cloud Control CREATE of a {@link MANAGED_STACK_LOCATORS} type
 * reported SUCCESS: throw a FAILED-create error carrying the identifier when
 * the service's stack failed, and return otherwise (see the module comment).
 * Any other type returns at once, with no read.
 */
export async function confirmManagedStackAfterCreate(
  input: ManagedStackConfirmInput
): Promise<void> {
  const locator = (input.locators ?? MANAGED_STACK_LOCATORS).get(input.resourceType);
  if (locator === undefined) return;
  const reader = input.reader ?? cloudFormationStackReader;
  const region = await input.region();
  const now = input.now ?? Date.now;
  const subject = `${input.logicalId} (${input.resourceType})`;
  // cfn-verdict: eb-environment-managed-stack-failed-create
  const cannotJudge = (what: string): void =>
    input.warn(
      `${subject}: Cloud Control reported the create successful, but cdkd could not read the ` +
        `CloudFormation stack the service manages for it (${what}), so it cannot tell whether that ` +
        `stack came up; CloudFormation fails the create when it did not. Recorded as created. ` +
        `Grant ${locator.readPermissions.join(' and ')} to let cdkd check it.`
    );

  let stackName: string | undefined;
  try {
    stackName = await locator.stackName(input.physicalId, region);
  } catch (error) {
    cannotJudge(
      isAccessDenied(error) && !/AccessDenied/i.test((error as { name?: string }).name ?? '')
        ? `access denied: ${errorText(error)}`
        : errorText(error)
    );
    return;
  }
  if (stackName === undefined) {
    cannotJudge(`the service no longer lists ${input.physicalId}`);
    return;
  }

  const explicit = resolvedResourceTimeoutMs(input.resourceType);
  // Never past the per-resource deadline around the create (--resource-timeout,
  // or its default): a verdict read after it would remove a resource the
  // engine already reported on.
  const boundMs = Math.min(
    explicit === undefined ? locator.boundMs : Math.min(locator.boundMs, Math.floor(explicit / 2)),
    enclosingDeadlineRemainingMs()
  );
  const started = now();
  for (;;) {
    // No read starts at or after the per-resource deadline: its verdict
    // would land after the engine reported on the resource.
    if (enclosingDeadlineExpired()) {
      cannotJudge(`the resource deadline passed before ${stackName} could be read`);
      return;
    }
    let read: ManagedStackRead | undefined;
    try {
      read = await reader.readStack(stackName, region);
    } catch (error) {
      cannotJudge(`${stackName}: ${errorText(error)}`);
      return;
    }
    if (read === undefined) {
      cannotJudge(`${stackName} was not found`);
      return;
    }
    const verdict = classifyManagedStackStatus(read.status);
    input.debug(`${subject}: managed stack ${stackName} is ${read.status}`);
    if (verdict === 'settled') return;
    if (verdict === 'unknown') {
      cannotJudge(`${stackName} reports status ${read.status}, which cdkd does not classify`);
      return;
    }
    if (verdict === 'failed') {
      // AWS's reasons go to debug, never into the thrown message
      // (go-to-k/cdkd#2319): an EC2 denial quotes role ARNs and the account.
      const reasons = [read.reason, ...read.failedResourceReasons]
        .filter((text): text is string => text !== undefined && text.trim() !== '')
        .map(conciseReason);
      if (reasons.length > 0) {
        input.debug(`${subject}: ${stackName} failure reasons: ${reasons.join(' | ')}`);
      }
      const failed =
        read.failedResources.length > 0 ? ` (failed: ${read.failedResources.join(', ')})` : '';
      // cfn-verdict: eb-environment-managed-stack-failed-create
      throw markNonRetryable(
        new CloudControlOperationFailedError(
          `CREATE failed for ${input.logicalId}: Cloud Control reported success, but the stack ` +
            `${stackName} that ${input.resourceType} ${input.physicalId} depends on is ` +
            `${read.status}${failed}. CloudFormation fails this create and rolls the resource back.` +
            (reasons.length > 0 ? verbosePointerTail() : ''),
          input.resourceType,
          input.logicalId,
          input.physicalId,
          'InvalidRequest',
          'CREATE'
        )
      );
    }
    if (now() - started >= boundMs) {
      cannotJudge(`${stackName} was still ${read.status} after ${Math.round(boundMs / 1000)}s`);
      return;
    }
    const completed = await waitUnlessInterrupted(
      input.sleep,
      Math.max(1, Math.min(MANAGED_STACK_POLL_MS, boundMs - (now() - started))),
      `waiting for ${stackName}`
    );
    if (!completed) {
      cannotJudge(`the wait for ${stackName}, ${read.status}, was interrupted`);
      return;
    }
  }
}
