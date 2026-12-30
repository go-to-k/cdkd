import {
  DescribeExecutionCommand,
  ListExecutionsCommand,
  SFNClient,
  StartExecutionCommand,
  StopExecutionCommand,
} from '@aws-sdk/client-sfn';
import { ambientClientDefaults } from '../../../utils/ambient-client-defaults.js';

/** Local and Step Functions clocks may differ. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** `input` holds the handler's properties and a bearer URL: never log it. */
export interface WaiterExecution {
  readonly executionArn: string;
  readonly input: Record<string, unknown>;
}

export function waiterClient(stateMachineArn: string): SFNClient {
  const region = stateMachineArn.split(':')[3];
  return new SFNClient({ ...ambientClientDefaults(), ...(region ? { region } : {}) });
}

function parseInput(input: string | undefined): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(input ?? '');
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** One state machine serves every custom resource of its provider: match on the request id. */
export async function findWaiterExecution(
  client: SFNClient,
  stateMachineArn: string,
  requestId: string,
  sentAt: number,
  throwIfStopped: () => void
): Promise<WaiterExecution | undefined> {
  let nextToken: string | undefined;
  do {
    throwIfStopped();
    const page = await client.send(
      new ListExecutionsCommand({ stateMachineArn, ...(nextToken && { nextToken }) })
    );
    for (const execution of page.executions ?? []) {
      // Newest first.
      if ((execution.startDate?.getTime() ?? Infinity) < sentAt - CLOCK_SKEW_MS) return undefined;
      if (execution.executionArn === undefined) continue;
      throwIfStopped();
      const detail = await client.send(
        new DescribeExecutionCommand({ executionArn: execution.executionArn })
      );
      const input = parseInput(detail.input);
      if (input?.['RequestId'] === requestId) {
        return { executionArn: execution.executionArn, input };
      }
    }
    nextToken = page.nextToken;
  } while (nextToken !== undefined);
  return undefined;
}

export async function hasAnswered(client: SFNClient, execution: WaiterExecution): Promise<boolean> {
  const detail = await client.send(
    new DescribeExecutionCommand({ executionArn: execution.executionArn })
  );
  return detail.status === 'SUCCEEDED';
}

export async function startWaiterExecution(
  client: SFNClient,
  stateMachineArn: string,
  name: string,
  input: Record<string, unknown>
): Promise<WaiterExecution> {
  const started = await client.send(
    new StartExecutionCommand({ stateMachineArn, name, input: JSON.stringify(input) })
  );
  if (started.executionArn === undefined) {
    throw new Error('Step Functions returned no execution ARN');
  }
  return { executionArn: started.executionArn, input };
}

export async function stopWaiterExecution(
  client: SFNClient,
  execution: WaiterExecution,
  cause: string
): Promise<void> {
  await client.send(new StopExecutionCommand({ executionArn: execution.executionArn, cause }));
}
