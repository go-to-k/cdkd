import {
  DescribeStateMachineCommand,
  ListExecutionsCommand,
  StateMachineDoesNotExist,
  StateMachineTypeNotSupported,
  type SFNClient,
} from '@aws-sdk/client-sfn';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { safeMsg } from '../../../utils/display-safe.js';

/**
 * Poll cadence and cap for the post-delete gone-wait of a state machine with a
 * running execution (issue #7420). Step Functions keeps such a state machine
 * `DELETING` until every execution ends, and CloudFormation's delete handler
 * waits that long. The cap bounds a destroy over a long-running workflow; it
 * sits under the 30-min per-resource deadline.
 */
export const SFN_DELETE_POLL_INTERVAL_MS = 5_000;
export const SFN_DELETE_MAX_WAIT_MS = 10 * 60 * 1000;

/** What the pre-delete execution check found. */
export type RunningExecutionCheck = 'running' | 'none' | 'unknown';

/**
 * Whether the state machine has a RUNNING execution, read before the delete
 * (issue #7420).
 *
 * WHY only then: with no execution a state machine still sits `DELETING` for
 * 7-55 s (measured, us-east-1), which the create-side name-cooldown retry
 * (#2116) already absorbs; waiting it out on every delete would slow every
 * destroy. A running execution holds it for as long as the execution runs, so
 * that is the case the wait is for.
 *
 * Three answers: a read that FAILS (throttle, a role without
 * `states:ListExecutions`) is `unknown`, never `none`, so the caller waits as
 * for a running one rather than deleting the role under a live execution.
 */
export async function checkRunningExecution(
  client: SFNClient,
  stateMachineArn: string,
  logger: { debug(message: string): void }
): Promise<RunningExecutionCheck> {
  try {
    const response = await client.send(
      new ListExecutionsCommand({ stateMachineArn, statusFilter: 'RUNNING', maxResults: 1 })
    );
    return (response.executions?.length ?? 0) > 0 ? 'running' : 'none';
  } catch (error) {
    // An EXPRESS state machine refuses `ListExecutions`, and its delete does
    // not wait for its executions, so there is nothing to wait out.
    if (
      error instanceof StateMachineDoesNotExist ||
      error instanceof StateMachineTypeNotSupported
    ) {
      return 'none';
    }
    logger.debug(
      safeMsg`Could not list running executions of ${stateMachineArn}: ${describeAwsFailure(error).detail}`
    );
    return 'unknown';
  }
}

/** The state machine's status for the gone-wait, or `undefined` once it is gone. */
export async function readStateMachineStatusForDelete(
  client: SFNClient,
  stateMachineArn: string
): Promise<string | undefined> {
  try {
    const response = await client.send(new DescribeStateMachineCommand({ stateMachineArn }));
    return response.status ?? 'UNKNOWN';
  } catch (error) {
    if (error instanceof StateMachineDoesNotExist) return undefined;
    throw error;
  }
}

/** What an early stop of the wait leaves behind, for its warning. */
export const SFN_DELETE_WAIT_CONSEQUENCE =
  'If it has running executions, Step Functions finishes the delete once they end. Until ' +
  'then a create of the same name fails with StateMachineDeleting, and the resources those ' +
  'executions use, such as its role, are deleted while they run. Stop them with ' +
  '`aws stepfunctions stop-execution` to finish sooner.';
