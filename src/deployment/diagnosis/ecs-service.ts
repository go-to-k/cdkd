import type { ContainerDefinition, Task } from '@aws-sdk/client-ecs';
import type { FailureToDiagnose } from './target.js';
import {
  type DiagnosisContext,
  type DiagnosisSection,
  isNotFound,
  lookupFailure,
  shownLines,
} from './context.js';
import { MAX_LOG_LINES, lastLines } from './log-text.js';

const MAX_SERVICE_EVENTS = 3;
const CLOCK_SKEW_MS = 5_000;
/** The scheduler can report a failure after cdkd has given up on it. */
const LATE_EVENT_MS = 60_000;
const PROBLEM_EVENT = /unable|fail|unhealthy|error|denied|not authorized|insufficient/i;
/** A resource's own name, such as `error-handler`, says nothing about the event. */
const NAMED = /\((?:service|deployment|task|task-set|instance|target-group) [^)]*\)/g;
const isProblem = (message: string): boolean => PROBLEM_EVENT.test(message.replace(NAMED, ''));
/** ECS's reason for a task it stopped on purpose, such as cdkd's own delete of a failed service. */
const SCALED_IN = /^Scaling activity initiated/;

export async function investigateEcsService(
  ctx: DiagnosisContext,
  failure: FailureToDiagnose,
  report: (section: DiagnosisSection) => void
): Promise<void> {
  if (failure.target.kind !== 'ecs-service') return;
  const { cluster, service } = failure.target;
  const since = failure.startedAt - CLOCK_SKEW_MS;
  const within =
    (lateMs: number) =>
    (at: Date | undefined): boolean =>
      at !== undefined && at.getTime() >= since && at.getTime() <= failure.failedAt + lateMs;

  const described =
    service === undefined
      ? {}
      : await describeService(ctx, cluster, service, within(LATE_EVENT_MS));
  if (described.problem !== undefined) {
    report({ source: 'ECS service', lines: [described.problem] });
  }
  if (described.events !== undefined && described.events.length > 0) {
    report({ source: 'ECS service events', lines: described.events });
  }

  const taskDefinition = failure.target.taskDefinition ?? described.taskDefinition;
  let tasks: Task[];
  try {
    tasks = await failedTasks(ctx, {
      cluster,
      service,
      taskDefinition,
      // A later one belongs to a re-run.
      during: within(0),
    });
  } catch (error) {
    report({
      source: 'ECS tasks',
      lines: [
        isNotFound(error)
          ? 'The cluster no longer exists.'
          : lookupFailure('the stopped tasks', 'ecs:ListTasks and ecs:DescribeTasks', error),
      ],
    });
    return;
  }
  const task = tasks[0];
  if (task === undefined) {
    report({
      source: 'ECS tasks',
      lines: [
        'No failed task of this operation was found. ECS keeps a stopped task for about an hour.',
      ],
    });
    return;
  }

  const lines = taskLines(ctx, task);
  if (tasks.length > 1) lines.push(`(${tasks.length - 1} more failed task(s) not shown)`);
  if (lines.length > 0) report({ source: `ECS task ${taskIdOf(task)}`, lines });
  await reportContainerLogs(ctx, task, report);
}

async function describeService(
  ctx: DiagnosisContext,
  cluster: string | undefined,
  service: string,
  during: (at: Date | undefined) => boolean
): Promise<{ events?: string[]; taskDefinition?: string; problem?: string }> {
  const { DescribeServicesCommand } = await import('@aws-sdk/client-ecs');
  try {
    const client = await ctx.clients.ecs();
    const answer = await client.send(
      new DescribeServicesCommand({ cluster, services: [service] }),
      { abortSignal: ctx.signal }
    );
    const found = answer.services?.[0];
    const gone = { problem: 'The service no longer exists.' };
    if (found === undefined) return gone;
    const events = (found.events ?? [])
      .filter((e) => during(e.createdAt) && isProblem(e.message ?? ''))
      .flatMap((e) => shownLines(ctx, e.message ?? ''));
    return {
      ...(found.status === 'INACTIVE' && gone),
      events: distinctEvents(events).slice(0, MAX_SERVICE_EVENTS),
      ...(found.taskDefinition !== undefined && { taskDefinition: found.taskDefinition }),
    };
  } catch (error) {
    return isNotFound(error)
      ? {}
      : { problem: lookupFailure('the service', 'ecs:DescribeServices', error) };
  }
}

/** A crash loop repeats one event with another task id each time. */
function distinctEvents(events: string[]): string[] {
  const seen = new Set<string>();
  return events.filter((event) => {
    const key = event.replace(/[0-9a-f]{32}/g, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function failedTasks(
  ctx: DiagnosisContext,
  of: {
    cluster: string | undefined;
    service: string | undefined;
    taskDefinition: string | undefined;
    during: (at: Date | undefined) => boolean;
  }
): Promise<Task[]> {
  const { DescribeTasksCommand, ListTasksCommand } = await import('@aws-sdk/client-ecs');
  const client = await ctx.clients.ecs();
  const family = /(?:^|:task-definition\/)([A-Za-z0-9_-]+)(?::\d+)?$/.exec(
    of.taskDefinition ?? ''
  )?.[1];
  // By family, not by service: ListTasks refuses the name of a deleted service.
  const listed = await client.send(
    new ListTasksCommand({
      cluster: of.cluster,
      desiredStatus: 'STOPPED',
      ...(family !== undefined && { family }),
      maxResults: 100,
    }),
    { abortSignal: ctx.signal }
  );
  const arns = listed.taskArns ?? [];
  if (arns.length === 0) return [];
  const answer = await client.send(new DescribeTasksCommand({ cluster: of.cluster, tasks: arns }), {
    abortSignal: ctx.signal,
  });
  const pinned = of.taskDefinition?.startsWith('arn:') ? of.taskDefinition : undefined;
  const stoppedAt = (task: Task): number =>
    (task.stoppedAt ?? task.stoppingAt ?? task.createdAt)?.getTime() ?? 0;
  const matching = (answer.tasks ?? [])
    .filter(
      (task) =>
        (of.service === undefined
          ? pinned !== undefined && task.group?.startsWith('service:') === true
          : task.group === `service:${of.service}`) &&
        (pinned === undefined || task.taskDefinitionArn === pinned) &&
        of.during(task.createdAt) &&
        !SCALED_IN.test(task.stoppedReason ?? '')
    )
    .sort((a, b) => stoppedAt(b) - stoppedAt(a));
  // With no service name, several services on one task definition cannot be told apart.
  return new Set(matching.map((task) => task.group)).size > 1 ? [] : matching;
}

const taskIdOf = (task: Task): string => task.taskArn?.split('/').pop() ?? '(no id)';

function taskLines(ctx: DiagnosisContext, task: Task): string[] {
  const lines = task.stoppedReason ? [`Stopped: ${task.stoppedReason}`] : [];
  for (const container of task.containers ?? []) {
    const exit = container.exitCode === undefined ? '' : `exit code ${container.exitCode}`;
    const detail = [exit, container.reason ?? ''].filter((part) => part !== '').join(': ');
    if (detail !== '') lines.push(`Container ${container.name ?? '(unnamed)'}: ${detail}`);
  }
  return lines.flatMap((line) => shownLines(ctx, line));
}

async function reportContainerLogs(
  ctx: DiagnosisContext,
  task: Task,
  report: (section: DiagnosisSection) => void
): Promise<void> {
  const ran = (task.containers ?? []).filter((c) => c.exitCode !== undefined);
  if (ran.length === 0 || task.taskDefinitionArn === undefined) return;
  const failed = ran.filter((c) => c.exitCode !== 0);
  const wanted = failed.length > 0 ? failed : ran;

  const { DescribeTaskDefinitionCommand } = await import('@aws-sdk/client-ecs');
  let definitions: ContainerDefinition[];
  try {
    const client = await ctx.clients.ecs();
    const answer = await client.send(
      new DescribeTaskDefinitionCommand({ taskDefinition: task.taskDefinitionArn }),
      { abortSignal: ctx.signal }
    );
    definitions = answer.taskDefinition?.containerDefinitions ?? [];
  } catch (error) {
    report({
      source: 'ECS task definition',
      lines: [lookupFailure('the task definition', 'ecs:DescribeTaskDefinition', error)],
    });
    return;
  }

  for (const container of wanted) {
    const log = definitions.find((d) => d.name === container.name)?.logConfiguration;
    if (log === undefined) {
      report({
        source: `Container ${container.name ?? '(unnamed)'}`,
        lines: [
          'It has no log configuration, so its output is lost. Set `logging: ecs.LogDrivers.awsLogs({ streamPrefix: ... })` on the container to keep it.',
        ],
      });
      continue;
    }
    const group = log.options?.['awslogs-group'];
    const region = log.options?.['awslogs-region'] ?? ctx.region;
    if (log.logDriver !== 'awslogs' || group === undefined || region !== ctx.region) continue;
    const prefix = log.options?.['awslogs-stream-prefix'];
    const stream =
      prefix === undefined ? container.runtimeId : `${prefix}/${container.name}/${taskIdOf(task)}`;
    if (stream === undefined) continue;
    const lines = await readContainerLog(ctx, group, stream);
    report({
      source: `CloudWatch Logs ${group} (container ${container.name})`,
      lines: lines.length > 0 ? lines : ['No log output.'],
    });
  }
}

async function readContainerLog(
  ctx: DiagnosisContext,
  logGroupName: string,
  logStreamName: string
): Promise<string[]> {
  const { GetLogEventsCommand } = await import('@aws-sdk/client-cloudwatch-logs');
  try {
    const client = await ctx.clients.logs();
    const answer = await client.send(
      new GetLogEventsCommand({
        logGroupName,
        logStreamName,
        startFromHead: false,
        limit: MAX_LOG_LINES,
      }),
      { abortSignal: ctx.signal }
    );
    return lastLines((answer.events ?? []).flatMap((e) => shownLines(ctx, e.message ?? '')));
  } catch (error) {
    return isNotFound(error)
      ? ['The log stream does not exist.']
      : [lookupFailure('the container log', 'logs:GetLogEvents', error)];
  }
}
