import type { ECSProvider } from '../ecs-provider.js';
import { DescribeServicesCommand, type Service, type ServiceEvent } from '@aws-sdk/client-ecs';
import type { UnassumedRole } from '../../../deployment/retryable-errors/late-role-refusal.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { MaskedLogSinks } from '../../masked-retry-logger.js';
import {
  EcsCircuitBreakerVerdict,
  serviceAtVerdict,
  settleRolloutDelays,
  type RequestedRollout,
} from './shared.js';

const UNASSUMED_ROLE =
  /\b(?:unable to|could not|cannot|can't|failed to) assume\b[^\n]{0,120}?(arn:aws[\w-]*:iam::\d{12}:role\/[\w+=,.@/-]+)/i;
/** The execution or task role, which `ecs-tasks` assumes; `ecs` assumes every other one. */
const FOR_A_TASK = /\bfor this task\b|\blaunch a task\b/i;
const INFRASTRUCTURE_ROLE = /\binfrastructure role\b/i;
const TASKS_STARTED = /\bhas started \d+ tasks\b/i;
const DEPLOYMENT_ENDED = /\bdeployment (?:failed|rolled back)\b/i;

const EVENT_LAG_MS = 3_000;

/** The roles ECS said it could not assume, from texts ordered newest first. */
export function unassumedRolesIn(newestFirst: readonly string[]): UnassumedRole[] {
  const found: UnassumedRole[] = [];
  let tasksStartedSince = false;
  for (const text of newestFirst) {
    if (TASKS_STARTED.test(text)) tasksStartedSince = true;
    const arn = UNASSUMED_ROLE.exec(text)?.[1];
    if (arn === undefined) continue;
    const forTask = FOR_A_TASK.test(text) && !INFRASTRUCTURE_ROLE.test(text);
    // ECS launches tasks again by itself, so one that started later got past the refusal.
    if (forTask && tasksStartedSince) continue;
    const role: UnassumedRole = {
      // The ARN can end the sentence.
      roleArn: arn.replace(/[.,]$/, ''),
      principal: forTask ? 'ecs-tasks' : 'ecs',
    };
    if (!found.some((f) => f.roleArn === role.roleArn && f.principal === role.principal)) {
      found.push(role);
    }
  }
  return found;
}

/**
 * Without the account id: the message can reach a CI log. No wording that the retry rules read as
 * a refused request.
 */
export function unassumedRolesText(roles: readonly UnassumedRole[]): string {
  if (roles.length === 0) return '';
  const names = [...new Set(roles.map((role) => role.roleArn.split('/').pop()!))];
  return ` The IAM role that ECS did not assume: ${names.join(', ')}.`;
}

/**
 * Never throws. Reads the service only when the verdict's own answer does not yet say why the
 * deployment ended, so call it before the service is deleted.
 */
export async function unassumedRolesOf(
  this: ECSProvider,
  waitError: unknown,
  requested: RequestedRollout | undefined,
  cluster: string | undefined,
  serviceRef: string,
  log: MaskedLogSinks
): Promise<UnassumedRole[]> {
  const since = requested?.createdAt?.getTime();
  if (!(waitError instanceof EcsCircuitBreakerVerdict) || since === undefined) return [];
  const eventsOf = (service: Service | undefined): string[] =>
    (service?.events ?? [])
      .filter((event: ServiceEvent) => (event.createdAt?.getTime() ?? 0) >= since)
      .map((event) => event.message ?? '');
  const reasonOf = (service: Service | undefined): string[] =>
    (service?.deployments ?? [])
      .filter((deployment) => deployment.id === requested?.deploymentId)
      .map((deployment) => deployment.rolloutStateReason ?? '');

  let service = serviceAtVerdict(waitError);
  try {
    for (let reads = 0; ; reads++) {
      const events = eventsOf(service);
      const roles = unassumedRolesIn([...events, ...reasonOf(service)]);
      if (roles.length > 0) return roles;
      if (reads === 2 || events.some((text) => DEPLOYMENT_ENDED.test(text))) return [];
      if (reads === 1) await settleRolloutDelays.sleep(EVENT_LAG_MS);
      const answer = await this.getClient().send(
        new DescribeServicesCommand({ cluster, services: [serviceRef] })
      );
      service = answer?.services?.[0];
    }
  } catch (error) {
    log.debug(
      `Reading why the deployment of an ECS service failed did not work: ${describeAwsFailure(error).detail}`
    );
    return [];
  }
}
