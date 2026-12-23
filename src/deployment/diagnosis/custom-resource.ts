import type { FilteredLogEvent } from '@aws-sdk/client-cloudwatch-logs';
import type { FailureToDiagnose } from './target.js';
import {
  type DiagnosisContext,
  type DiagnosisSection,
  isNotFound,
  lookupFailure,
  shownLines,
} from './context.js';
import { lambdaLogMessage, lastLines } from './log-text.js';

const CLOCK_SKEW_MS = 5_000;
const LATE_OUTPUT_MS = 60_000;
const MAX_LOG_PAGES = 10;
/** Lambda delivers a line, and creates a new function's log group, seconds after it is written. */
const DELIVERY_RETRY_MS = 2_500;
const MAX_DELIVERY_RETRIES = 4;

/** The CDK Provider framework's function only relays; these name the user's own handlers. */
const PROVIDER_FRAMEWORK_HANDLERS = [
  'USER_ON_EVENT_FUNCTION_ARN',
  'USER_IS_COMPLETE_FUNCTION_ARN',
] as const;

const functionNameOf = (arn: string): string => arn.split(':')[6]!;
const LAMBDA_ARN = /^arn:[^:]+:lambda:([^:]+):\d{12}:function:[A-Za-z0-9_-]+(?::[A-Za-z0-9$_-]+)?$/;

export async function investigateCustomResource(
  ctx: DiagnosisContext,
  failure: FailureToDiagnose,
  report: (section: DiagnosisSection) => void
): Promise<void> {
  if (failure.target.kind !== 'custom-resource') return;
  const { functionArn } = failure.target;
  if (LAMBDA_ARN.exec(functionArn)?.[1] !== ctx.region) return;

  const outer = await logGroupOf(ctx, functionArn);
  if (outer.problem !== undefined) {
    report({ source: `Lambda function ${functionNameOf(functionArn)}`, lines: [outer.problem] });
    return;
  }
  const stream = /CloudWatch Log Stream:\s*([^\s\]]+\])?([^\s]*)/.exec(failure.message ?? '');
  const streamName = stream === null ? undefined : `${stream[1] ?? ''}${stream[2] ?? ''}`;

  // Once a rollback has deleted the framework's function, only its error still names the handler.
  const named = /\bLogs: \/aws\/lambda\/([A-Za-z0-9_-]{1,64})(?![\w-])/.exec(
    failure.message ?? ''
  )?.[1];
  const handlers = new Set(outer.handlers);
  if (
    named !== undefined &&
    failure.stackFunctions?.includes(named) === true &&
    ![functionArn, ...handlers].some((a) => functionNameOf(a) === named)
  ) {
    handlers.add([...functionArn.split(':').slice(0, 6), named].join(':'));
  }

  const failedHandler = [...handlers].map(functionNameOf).find((name) => name === named);
  let handlerSpoke = false;
  const investigate = async (arn: string, found: ReturnType<typeof logGroupOf>): Promise<void> => {
    const group = await found;
    if (group.logGroup === undefined) return;
    const name = functionNameOf(arn);
    const relays = arn === functionArn && handlers.size > 0;
    // Only the function that failed is sure to have a log worth waiting for.
    const worthWaiting = (): boolean =>
      failedHandler === undefined ? !(relays && handlerSpoke) : name === failedHandler;
    const { lines, spoke } = await readFunctionLog(
      ctx,
      failure,
      { name, logGroup: group.logGroup, streamName: arn === functionArn ? streamName : undefined },
      worthWaiting
    );
    if (!relays && spoke) handlerSpoke = true;
    if (group.gone === true) lines.unshift('The function no longer exists.');
    // Each as it settles: the time limit must not drop one that is already read.
    report({
      source: `CloudWatch Logs ${group.logGroup} (function ${name})`,
      lines: lines.length > 0 ? lines : ['No log output from the time of the operation.'],
      ...(relays && { secondary: true as const }),
    });
  };
  await Promise.all([
    ...[...handlers].map((arn) => investigate(arn, logGroupOf(ctx, arn))),
    investigate(functionArn, Promise.resolve(outer)),
  ]);
}

async function logGroupOf(
  ctx: DiagnosisContext,
  functionArn: string
): Promise<{ logGroup?: string; handlers: string[]; gone?: boolean; problem?: string }> {
  const conventional = `/aws/lambda/${functionNameOf(functionArn)}`;
  const { GetFunctionConfigurationCommand } = await import('@aws-sdk/client-lambda');
  try {
    const client = await ctx.clients.lambda();
    const found = await client.send(
      new GetFunctionConfigurationCommand({ FunctionName: functionArn }),
      { abortSignal: ctx.signal }
    );
    const variables = found.Environment?.Variables ?? {};
    const handlers = PROVIDER_FRAMEWORK_HANDLERS.flatMap((key) => {
      const arn = variables[key];
      return arn !== undefined && LAMBDA_ARN.exec(arn)?.[1] === ctx.region ? [arn] : [];
    });
    return {
      logGroup: found.LoggingConfig?.LogGroup ?? conventional,
      handlers: [...new Set(handlers)].filter((arn) => arn !== functionArn),
    };
  } catch (error) {
    // A deleted function usually leaves its log group. Any other failure may be another account's
    // function, whose name could match an unrelated log group here.
    if (isNotFound(error)) return { logGroup: conventional, handlers: [], gone: true };
    return {
      handlers: [],
      problem: lookupFailure('the function', 'lambda:GetFunctionConfiguration', error),
    };
  }
}

async function readFunctionLog(
  ctx: DiagnosisContext,
  failure: FailureToDiagnose,
  of: { name: string; logGroup: string; streamName: string | undefined },
  worthWaiting: () => boolean
): Promise<{ lines: string[]; spoke: boolean }> {
  const { logGroup, streamName } = of;
  const { FilterLogEventsCommand } = await import('@aws-sdk/client-cloudwatch-logs');
  const read = async (stream: string | undefined): Promise<string[]> => {
    const client = await ctx.clients.logs();
    const events: FilteredLogEvent[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_LOG_PAGES; page++) {
      const answer = await client.send(
        new FilterLogEventsCommand({
          logGroupName: logGroup,
          startTime: failure.startedAt - CLOCK_SKEW_MS,
          endTime: failure.failedAt + LATE_OUTPUT_MS,
          ...(stream !== undefined && { logStreamNames: [stream] }),
          ...(nextToken !== undefined && { nextToken }),
        }),
        { abortSignal: ctx.signal }
      );
      events.push(...(answer.events ?? []));
      nextToken = answer.nextToken;
      if (nextToken === undefined) break;
    }
    // Anything may write to a custom group; Lambda's stream names there carry the function's name.
    const own = events.filter((event) => {
      const owner = /^[\d/]+\/([^/[]+)\[/.exec(event.logStreamName ?? '')?.[1];
      return owner === of.name || (owner === undefined && logGroup === `/aws/lambda/${of.name}`);
    });
    const lines = own.flatMap((event) => {
      const message = lambdaLogMessage(event.message ?? '');
      return message === undefined ? [] : shownLines(ctx, message);
    });
    if (nextToken !== undefined) lines.push('... (later lines not read: the log is too long)');
    return lines;
  };
  const orMissing = (error: unknown): undefined => {
    if (isNotFound(error)) return undefined;
    throw error;
  };
  try {
    let lines = streamName === undefined ? [] : await read(streamName).catch(orMissing);
    if (!lines?.length) lines = await read(undefined).catch(orMissing);
    const recent = Date.now() - failure.failedAt < 30_000;
    for (let retry = 0; recent && !lines?.length && retry < MAX_DELIVERY_RETRIES; retry++) {
      if (!worthWaiting()) break;
      await ctx.sleep(DELIVERY_RETRY_MS);
      lines = await read(undefined).catch(orMissing);
    }
    return lines === undefined
      ? { lines: ['The log group does not exist.'], spoke: false }
      : { lines: lastLines(lines), spoke: lines.length > 0 };
  } catch (error) {
    const problem = lookupFailure('the function log', 'logs:FilterLogEvents', error);
    return { lines: [problem], spoke: false };
  }
}
