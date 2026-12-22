/**
 * Services can report create SUCCESS while their own CFn stack failed. Unreadable verdicts ACCEPT:
 * never terminate a possibly healthy resource.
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

export interface ManagedStackLocator {
  stackName(physicalId: string, region: string | undefined): Promise<string | undefined>;
  readPermissions: readonly string[];
  boundMs: number;
}

/**
 * Every type that creates a CFn stack (by handler permissions or service role) needs a row;
 * 'confirm' rows need a locator.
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

export const MANAGED_STACK_SETTLED_STATUSES: ReadonlySet<string> = new Set([
  'CREATE_COMPLETE',
  'UPDATE_COMPLETE',
  'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS',
  'IMPORT_COMPLETE',
  // UPDATE_ROLLBACK_COMPLETE is a usable stack (Elastic Beanstalk reverts failed updates).
  'UPDATE_ROLLBACK_COMPLETE',
]);

export const MANAGED_STACK_IN_PROGRESS_STATUSES: ReadonlySet<string> = new Set([
  'CREATE_IN_PROGRESS',
  'UPDATE_IN_PROGRESS',
  'REVIEW_IN_PROGRESS',
  'IMPORT_IN_PROGRESS',
  'UPDATE_ROLLBACK_IN_PROGRESS',
  'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS',
]);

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

export function classifyManagedStackStatus(status: string): ManagedStackVerdict {
  if (MANAGED_STACK_SETTLED_STATUSES.has(status)) return 'settled';
  if (MANAGED_STACK_IN_PROGRESS_STATUSES.has(status)) return 'in-progress';
  if (MANAGED_STACK_FAILED_STATUSES.has(status)) return 'failed';
  return 'unknown';
}

export interface ManagedStackRead {
  status: string;
  reason?: string;
  failedResources: string[];
  failedResourceReasons: string[];
}

export interface ManagedStackReader {
  readStack(stackName: string, region: string | undefined): Promise<ManagedStackRead | undefined>;
}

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

export const MANAGED_STACK_LOCATORS: ReadonlyMap<string, ManagedStackLocator> = new Map([
  [
    'AWS::ElasticBeanstalk::Environment',
    {
      stackName: elasticBeanstalkEnvironmentStackName,
      readPermissions: ['elasticbeanstalk:DescribeEnvironments', 'cloudformation:DescribeStacks'],
      boundMs: 600_000,
    },
  ],
]);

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
        try {
          const events = await client.send(
            new DescribeStackEventsCommand({ StackName: stackName })
          );
          for (const event of events.StackEvents ?? []) {
            if (
              event.LogicalResourceId === event.StackName ||
              event.ResourceStatus?.endsWith('_FAILED') !== true ||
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
  region: () => Promise<string | undefined>;
  warn: (message: string) => void;
  debug: (message: string) => void;
  sleep: (ms: number) => Promise<void>;
  locators?: ReadonlyMap<string, ManagedStackLocator>;
  reader?: ManagedStackReader;
  now?: () => number;
}

export const MANAGED_STACK_POLL_MS = 10_000;

function errorText(error: unknown): string {
  const err = error as { name?: string; message?: string } | undefined;
  return maskCallerIdentity(`${err?.name ?? 'Error'}: ${err?.message ?? String(error)}`);
}

export const MANAGED_STACK_REASON_MAX_CHARS = 400;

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
  // Never read past the per-resource deadline: a late verdict would remove a resource already
  // reported on.
  const boundMs = Math.min(
    explicit === undefined ? locator.boundMs : Math.min(locator.boundMs, Math.floor(explicit / 2)),
    enclosingDeadlineRemainingMs()
  );
  const started = now();
  for (;;) {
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
      // AWS reasons go to debug, never the thrown message: they can quote ARNs and account ids.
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
