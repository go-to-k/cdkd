import { afterEach, describe, expect, it } from 'vite-plus/test';
import { investigateFailures } from '../../../../src/deployment/diagnosis/run.js';
import type { FailureToDiagnose } from '../../../../src/deployment/diagnosis/target.js';
import {
  beginCommandInterruptScope,
  disarmInterruptWatchForTests,
} from '../../../../src/provisioning/interrupt-watch.js';
import { fakeClients } from './_fake-clients.js';

const failure = (n: number): FailureToDiagnose => ({
  logicalId: `CR${n}`,
  resourceType: 'Custom::X',
  target: {
    kind: 'custom-resource',
    functionArn: `arn:aws:lambda:us-east-1:123456789012:function:f${n}`,
  },
  startedAt: 0,
  failedAt: 1,
});
const base = { region: 'us-east-1', mask: (t: string) => t };

const ownHandler = (): void => undefined;
afterEach(() => {
  process.removeListener('SIGINT', ownHandler);
  disarmInterruptWatchForTests();
});

describe('investigateFailures', () => {
  it('keeps what was found when the time limit ends a lookup that never answers', async () => {
    const { clients } = fakeClients({
      GetFunctionConfiguration: (input) =>
        String(input['FunctionName']).endsWith('f1') ? {} : new Promise(() => undefined),
      FilterLogEvents: () => ({ events: [{ message: 'boom' }] }),
    });
    const { diagnosed, end } = await investigateFailures([failure(1), failure(2)], {
      ...base,
      clients,
      budgetMs: 200,
    });
    expect(end).toBe('timed-out');
    expect(diagnosed.map((d) => d.sections.length)).toEqual([1, 0]);
  });

  it('ends on Ctrl-C well before the time limit', async () => {
    // Another listener is what keeps the watch from ending the process itself.
    process.on('SIGINT', ownHandler);
    beginCommandInterruptScope();
    const { clients } = fakeClients({ GetFunctionConfiguration: () => new Promise(() => undefined) });
    const running = investigateFailures([failure(1)], { ...base, clients, budgetMs: 4_000 });
    setTimeout(() => process.emit('SIGINT'), 20);
    expect((await running).end).toBe('interrupted');
  });

  it('masks a secret in the name of a log group', async () => {
    const { clients } = fakeClients({
      GetFunctionConfiguration: () => ({ LoggingConfig: { LogGroup: '/logs/hunter2' } }),
      FilterLogEvents: () => ({ events: [{ message: 'x', logStreamName: '2026/12/23/f[$LATEST][a]' }] }),
    });
    const { diagnosed } = await investigateFailures([failure(1)], {
      region: 'us-east-1',
      mask: (t) => t.replaceAll('hunter2', '***'),
      clients,
      budgetMs: 1_000,
    });
    expect(diagnosed[0]!.sections[0]!.source).toContain('/logs/***');
  });

  it("puts the user's handler before the framework, whichever is read first", async () => {
    const { clients } = fakeClients({
      GetFunctionConfiguration: (input) =>
        String(input['FunctionName']).endsWith(':user')
          ? {}
          : {
              Environment: {
                Variables: {
                  USER_ON_EVENT_FUNCTION_ARN: 'arn:aws:lambda:us-east-1:123456789012:function:user',
                },
              },
            },
      FilterLogEvents: () => ({ events: [{ message: 'x' }] }),
    });
    const { diagnosed } = await investigateFailures([failure(1)], {
      region: 'us-east-1',
      mask: (t) => t,
      clients,
      budgetMs: 1_000,
    });
    const { sections } = diagnosed[0]!;
    expect(sections).toHaveLength(2);
    expect(sections[0]!.source).toContain('/aws/lambda/user');
    expect(sections[1]).not.toHaveProperty('secondary');
  });

  it('looks up at most five failures', async () => {
    const { clients } = fakeClients({});
    const failures = Array.from({ length: 8 }, (_, i) => failure(i));
    const { diagnosed, omitted } = await investigateFailures(failures, {
      ...base,
      clients,
      budgetMs: 1_000,
    });
    expect(diagnosed).toHaveLength(5);
    expect(omitted).toBe(3);
  });
});
