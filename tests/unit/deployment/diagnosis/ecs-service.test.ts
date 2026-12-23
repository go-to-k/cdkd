import { describe, expect, it } from 'vite-plus/test';
import type { DiagnosisSection } from '../../../../src/deployment/diagnosis/context.js';
import { investigateEcsService } from '../../../../src/deployment/diagnosis/ecs-service.js';
import type { FailureToDiagnose } from '../../../../src/deployment/diagnosis/target.js';
import { type Answers, awsError, fakeContext } from './_fake-clients.js';

const START = Date.parse('2026-12-23T00:00:00Z');
const at = (seconds: number): Date => new Date(START + seconds * 1000);
const TD = 'arn:aws:ecs:us-east-1:123456789012:task-definition/fam:3';
const id = (c: string): string => c.repeat(32);

const failure: FailureToDiagnose = {
  logicalId: 'Svc',
  resourceType: 'AWS::ECS::Service',
  target: { kind: 'ecs-service', cluster: 'c1', service: 'svc', taskDefinition: TD },
  startedAt: START,
  failedAt: START + 60_000,
};

const task = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  taskArn: `arn:aws:ecs:us-east-1:123456789012:task/c1/${id('a')}`,
  taskDefinitionArn: TD,
  group: 'service:svc',
  createdAt: at(10),
  stoppedAt: at(20),
  stoppedReason: 'Essential container in task exited',
  containers: [{ name: 'app', exitCode: 1 }],
  ...over,
});

const answers = (over: Answers = {}): Answers => ({
  DescribeServices: () => ({ services: [{ events: [], taskDefinition: TD }] }),
  ListTasks: () => ({ taskArns: ['t'] }),
  DescribeTasks: () => ({ tasks: [task()] }),
  DescribeTaskDefinition: () => ({
    taskDefinition: {
      containerDefinitions: [
        {
          name: 'app',
          logConfiguration: {
            logDriver: 'awslogs',
            options: {
              'awslogs-group': '/ecs/app',
              'awslogs-region': 'us-east-1',
              'awslogs-stream-prefix': 'p',
            },
          },
        },
      ],
    },
  }),
  GetLogEvents: () => ({ events: [{ message: 'cannot connect to db' }] }),
  ...over,
});

async function run(over: Answers = {}, of: FailureToDiagnose = failure) {
  const { ctx, calls } = fakeContext(answers(over));
  const sections: DiagnosisSection[] = [];
  await investigateEcsService(ctx, of, (s) => sections.push(s));
  return { calls, sections, text: sections.map((s) => [s.source, ...s.lines].join('\n')).join('\n') };
}

describe('investigateEcsService', () => {
  it('shows the stop reason, the exit code and the container log', async () => {
    const { calls, text } = await run();
    expect(text).toContain('Essential container in task exited');
    expect(text).toContain('Container app: exit code 1');
    expect(text).toContain('cannot connect to db');
    expect(calls.find((c) => c.name === 'ListTasks')?.input).toMatchObject({
      cluster: 'c1',
      family: 'fam',
      desiredStatus: 'STOPPED',
    });
    expect(calls.find((c) => c.name === 'GetLogEvents')?.input).toMatchObject({
      logGroupName: '/ecs/app',
      logStreamName: `p/app/${id('a')}`,
      startFromHead: false,
    });
  });

  it('shows a problem event once per kind, and none from before the operation', async () => {
    const { text } = await run({
      DescribeServices: () => ({
        services: [
          {
            events: [
              { createdAt: at(30), message: `(task ${id('a')}) failed container health checks` },
              { createdAt: at(20), message: `(task ${id('b')}) failed container health checks` },
              { createdAt: at(10), message: 'has started 1 tasks' },
              { createdAt: at(-60), message: 'was unable to place a task' },
            ],
          },
        ],
      }),
    });
    expect(text.match(/failed container health checks/g)).toHaveLength(1);
    expect(text).not.toContain('has started');
    expect(text).not.toContain('unable to place');
  });

  it.each([
    ['another service', { group: 'service:other' }],
    ['before the operation', { createdAt: at(-60) }],
    ['from a later run', { createdAt: at(90) }],
    ['another revision', { taskDefinitionArn: TD.replace(':3', ':2') }],
    ['stopped by a scale-in', { stoppedReason: 'Scaling activity initiated by (deployment x)' }],
  ])('ignores a task that is %s', async (_, over) => {
    const { calls, sections } = await run({ DescribeTasks: () => ({ tasks: [task(over)] }) });
    expect(sections.map((s) => s.lines.join())).toEqual([
      expect.stringContaining('No failed task of this operation'),
    ]);
    expect(calls.some((c) => c.name === 'GetLogEvents')).toBe(false);
  });

  it('shows the newest failed task and counts the others', async () => {
    const { text } = await run({
      DescribeTasks: () => ({
        tasks: [
          task({ stoppedAt: at(20), stoppedReason: 'older' }),
          task({ stoppedAt: at(40), stoppedReason: 'newer' }),
        ],
      }),
    });
    expect(text).toContain('newer');
    expect(text).not.toContain('older');
    expect(text).toContain('(1 more failed task(s) not shown)');
  });

  it('reads no log for a container that never started, and shows its reason', async () => {
    const { calls, text } = await run({
      DescribeTasks: () => ({
        tasks: [task({ containers: [{ name: 'app', reason: 'CannotPullContainerError: x' }] })],
      }),
    });
    expect(text).toContain('CannotPullContainerError');
    expect(calls.some((c) => c.name === 'GetLogEvents')).toBe(false);
  });

  it('says how to keep the output of a container with no log configuration', async () => {
    const { text } = await run({
      DescribeTaskDefinition: () => ({ taskDefinition: { containerDefinitions: [{ name: 'app' }] } }),
    });
    expect(text).toContain('no log configuration');
  });

  it('names the missing permission and never the AWS message', async () => {
    const denied = (): never => {
      throw awsError('AccessDeniedException', 'User: arn:aws:iam::123456789012:user/me denied');
    };
    const { text } = await run({ DescribeServices: denied, ListTasks: denied });
    expect(text).toContain('ecs:DescribeServices');
    expect(text).toContain('ecs:ListTasks');
    expect(text).not.toContain('123456789012');
  });

  it.each([
    ['missing', { services: [], failures: [{ reason: 'MISSING' }] }],
    ['inactive', { services: [{ status: 'INACTIVE' }] }],
  ])('says when the service is %s, and still reads its tasks', async (_, answer) => {
    const { text } = await run({ DescribeServices: () => answer });
    expect(text).toContain('The service no longer exists.');
    expect(text).toContain('cannot connect to db');
  });

  it('keeps the events of an inactive service', async () => {
    const { text } = await run({
      DescribeServices: () => ({
        services: [
          { status: 'INACTIVE', events: [{ createdAt: at(10), message: 'unable to place a task' }] },
        ],
      }),
    });
    expect(text).toContain('unable to place a task');
  });

  it('judges an event by what it says, not by the names in it', async () => {
    const say = (message: string) => ({ createdAt: at(10), message });
    const { text } = await run({
      DescribeServices: () => ({
        services: [
          {
            events: [
              say('(service error-handler) has reached a steady state.'),
              say('(service error-handler) has started 1 tasks: (task 0f).'),
              say('(service error-handler) was unable to place a task.'),
            ],
          },
        ],
      }),
    });
    expect(text).toContain('was unable to place a task');
    expect(text).not.toContain('steady state');
    expect(text).not.toContain('has started');
  });

  it('says when the log stream is gone', async () => {
    const { text } = await run({
      GetLogEvents: () => {
        throw awsError('ResourceNotFoundException');
      },
    });
    expect(text).toContain('The log stream does not exist.');
  });

  it('says when the cluster is gone', async () => {
    const gone = (): never => {
      throw awsError('ClusterNotFoundException');
    };
    expect((await run({ DescribeServices: gone, ListTasks: gone })).text).toContain(
      'The cluster no longer exists.'
    );
  });

  it('shows an exit code of 0 too', async () => {
    const { text } = await run({
      DescribeTasks: () => ({ tasks: [task({ containers: [{ name: 'app', exitCode: 0 }] })] }),
    });
    expect(text).toContain('Container app: exit code 0');
  });

  it('with no service name, takes tasks of one service only', async () => {
    const of = { ...failure, target: { kind: 'ecs-service', taskDefinition: TD } as const };
    expect((await run({}, of)).text).toContain('cannot connect to db');
    const mixed = await run(
      { DescribeTasks: () => ({ tasks: [task(), task({ group: 'service:other' })] }) },
      of
    );
    expect(mixed.text).toContain('No failed task');
  });

  it('reads no log kept in another region', async () => {
    const { calls } = await run({
      DescribeTaskDefinition: () => ({
        taskDefinition: {
          containerDefinitions: [
            {
              name: 'app',
              logConfiguration: {
                logDriver: 'awslogs',
                options: {
                  'awslogs-group': 'g',
                  'awslogs-region': 'eu-west-1',
                  'awslogs-stream-prefix': 'app',
                },
              },
            },
          ],
        },
      }),
    });
    expect(calls.some((c) => c.name === 'GetLogEvents')).toBe(false);
  });
});
