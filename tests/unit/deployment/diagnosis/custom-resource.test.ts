import { describe, expect, it } from 'vite-plus/test';
import type { DiagnosisSection } from '../../../../src/deployment/diagnosis/context.js';
import { investigateCustomResource } from '../../../../src/deployment/diagnosis/custom-resource.js';
import type { FailureToDiagnose } from '../../../../src/deployment/diagnosis/target.js';
import { type Answers, awsError, fakeContext } from './_fake-clients.js';

const arn = (name: string, region = 'us-east-1'): string =>
  `arn:aws:lambda:${region}:123456789012:function:${name}`;
const START = Date.now() - 60_000;

const failure = (over: Partial<FailureToDiagnose> = {}): FailureToDiagnose => ({
  logicalId: 'CR',
  resourceType: 'Custom::X',
  target: { kind: 'custom-resource', functionArn: arn('outer') },
  startedAt: START,
  failedAt: START + 10_000,
  ...over,
});

async function run(answers: Answers, of = failure(), mask?: (t: string) => string) {
  const { ctx, calls } = fakeContext(answers, mask);
  const sections: DiagnosisSection[] = [];
  await investigateCustomResource(ctx, of, (s) => sections.push(s));
  return { calls, sections, text: sections.map((s) => [s.source, ...s.lines].join('\n')).join('\n') };
}

const config = (over: Record<string, unknown> = {}) => () => over;
const events = (...messages: string[]) => () => ({ events: messages.map((message) => ({ message })) });

describe('investigateCustomResource', () => {
  it('reads the log group the function names, inside the time of the operation', async () => {
    const { calls, text } = await run({
      GetFunctionConfiguration: config({ LoggingConfig: { LogGroup: '/my/group' } }),
      FilterLogEvents: () => ({
        events: ['START RequestId: 1', 'Traceback: boom'].map((message) => ({
          message,
          logStreamName: '2026/12/23/outer[$LATEST][a]',
        })),
      }),
    });
    expect(text).toContain('/my/group');
    expect(text).toContain('Traceback: boom');
    expect(text).not.toContain('START RequestId');
    expect(calls.find((c) => c.name === 'FilterLogEvents')?.input).toMatchObject({
      logGroupName: '/my/group',
      startTime: START - 5_000,
      endTime: START + 70_000,
    });
  });

  it("follows the Provider framework to the user's handler and prints no other variable", async () => {
    const { calls, text } = await run({
      GetFunctionConfiguration: (input) =>
        input['FunctionName'] === arn('outer')
          ? { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: arn('user'), DB: 'hunter2' } } }
          : {},
      FilterLogEvents: (input) => events(`from ${String(input['logGroupName'])}`)(),
    });
    expect(text).toContain('from /aws/lambda/user');
    expect(text).toContain('from /aws/lambda/outer');
    expect(text).not.toContain('hunter2');
    expect(calls.filter((c) => c.name === 'GetFunctionConfiguration')).toHaveLength(2);
  });

  it('reads the stream the error names first', async () => {
    const stream = '2026/12/23/[$LATEST]0123456789abcdef';
    const { calls } = await run(
      { GetFunctionConfiguration: config(), FilterLogEvents: events('x') },
      failure({ message: `See the details in CloudWatch Log Stream: ${stream} (RequestId: 1)` })
    );
    expect(calls.filter((c) => c.name === 'FilterLogEvents').map((c) => c.input['logStreamNames'])).toEqual([
      [stream],
    ]);
  });

  it('uses the conventional group of a deleted function, but not when the read is denied', async () => {
    const gone = await run({
      GetFunctionConfiguration: () => {
        throw awsError('ResourceNotFoundException');
      },
      FilterLogEvents: events('last words'),
    });
    expect(gone.text).toContain('last words');
    const denied = await run({ FilterLogEvents: events('unrelated') });
    expect(denied.text).toContain('lambda:GetFunctionConfiguration');
    expect(denied.text).not.toContain('unrelated');
  });

  it('makes no call for a function in another region', async () => {
    const { calls } = await run(
      {},
      failure({ target: { kind: 'custom-resource', functionArn: arn('f', 'eu-west-1') } })
    );
    expect(calls).toEqual([]);
  });

  it('reads again once when a fresh failure has no log yet', async () => {
    let reads = 0;
    const { text } = await run(
      {
        GetFunctionConfiguration: config(),
        FilterLogEvents: () => (++reads === 1 ? { events: [] } : events('late')()),
      },
      failure({ failedAt: Date.now() })
    );
    expect(text).toContain('late');
    expect(reads).toBe(2);
  });

  it("finds the user's handler from the error once the framework's function is gone", async () => {
    const { text } = await run(
      {
        GetFunctionConfiguration: () => {
          throw awsError('ResourceNotFoundException');
        },
        FilterLogEvents: (input) => events(`from ${String(input['logGroupName'])}`)(),
      },
      failure({ message: 'Error: boom  Logs: /aws/lambda/user  at x', stackFunctions: ['user'] })
    );
    expect(text).toContain('from /aws/lambda/user');
    expect(text).toContain('The function no longer exists.');
  });

  it('reads no function outside the stack, whatever the error names', async () => {
    const { calls } = await run(
      { GetFunctionConfiguration: config(), FilterLogEvents: events('x') },
      failure({ message: 'Logs: /aws/lambda/foreign', stackFunctions: ['user'] })
    );
    expect(calls.map((c) => c.input['logGroupName'])).not.toContain('/aws/lambda/foreign');
  });

  it('follows an empty page, and reads the whole group when the named stream is gone', async () => {
    const { text } = await run(
      {
        GetFunctionConfiguration: config(),
        FilterLogEvents: (input) => {
          if (input['logStreamNames'] !== undefined) throw awsError('ResourceNotFoundException');
          return input['nextToken'] === undefined
            ? { events: [], nextToken: 'n' }
            : events('the cause')();
        },
      },
      failure({ message: 'CloudWatch Log Stream: 2026/12/23/[$LATEST]abc' })
    );
    expect(text).toContain('the cause');
  });

  it('keeps to its own streams in a log group functions share', async () => {
    const { text } = await run({
      GetFunctionConfiguration: config({ LoggingConfig: { LogGroup: '/shared' } }),
      FilterLogEvents: () => ({
        events: [
          { message: 'mine', logStreamName: '2026/12/23/outer[$LATEST][a]' },
          { message: 'foreign', logStreamName: '2026/12/23/other-outer[$LATEST][b]' },
          { message: 'foreign', logStreamName: 'another-app/web/1' },
        ],
      }),
    });
    expect(text).toContain('mine');
    expect(text).not.toContain('foreign');
  });

  it('waits for its own lines rather than showing those of a function it shares a group with', async () => {
    const stream = (name: string) => ({ message: name, logStreamName: `2026/12/23/${name}[1][a]` });
    let reads = 0;
    const { text } = await run(
      {
        GetFunctionConfiguration: config({ LoggingConfig: { LogGroup: '/shared' } }),
        FilterLogEvents: () => ({
          events: ++reads === 1 ? [stream('foreign')] : [stream('foreign'), stream('outer')],
        }),
      },
      failure({ failedAt: Date.now() })
    );
    expect(reads).toBe(2);
    expect(text).not.toContain('foreign');
  });

  it('waits for the log group a new function has not created yet', async () => {
    let reads = 0;
    const { text } = await run(
      {
        GetFunctionConfiguration: config(),
        FilterLogEvents: () => {
          if (++reads < 4) throw awsError('ResourceNotFoundException');
          return events('the cause')();
        },
      },
      failure({ failedAt: Date.now() })
    );
    expect(text).toContain('the cause');
  });

  it("stops waiting for the framework's log once the user's handler has one", async () => {
    const { calls } = await run(
      {
        GetFunctionConfiguration: (input) =>
          input['FunctionName'] === arn('outer')
            ? { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: arn('user') } } }
            : {},
        FilterLogEvents: (input) =>
          input['logGroupName'] === '/aws/lambda/user' ? events('cause')() : { events: [] },
      },
      failure({ failedAt: Date.now() })
    );
    const outer = calls.filter((c) => c.input['logGroupName'] === '/aws/lambda/outer');
    expect(outer.length).toBeLessThanOrEqual(2);
  });

  it('waits only for the handler the error names', async () => {
    const { calls, sections } = await run(
      {
        GetFunctionConfiguration: (input) =>
          input['FunctionName'] === arn('outer')
            ? {
                Environment: {
                  Variables: {
                    USER_ON_EVENT_FUNCTION_ARN: arn('on-event'),
                    USER_IS_COMPLETE_FUNCTION_ARN: arn('is-complete'),
                  },
                },
              }
            : {},
        FilterLogEvents: events(),
      },
      failure({ failedAt: Date.now(), message: 'boom Logs: /aws/lambda/on-event' })
    );
    const reads = (group: string): number =>
      calls.filter((c) => c.input['logGroupName'] === `/aws/lambda/${group}`).length;
    expect([reads('on-event'), reads('is-complete'), reads('outer')]).toEqual([5, 1, 1]);
    // What is read already is reported without waiting for the rest.
    expect(sections.at(-1)?.source).toContain('on-event');
  });

  it("keeps waiting for the framework's log when the handler's cannot be read", async () => {
    let reads = 0;
    const { text } = await run(
      {
        GetFunctionConfiguration: (input) =>
          input['FunctionName'] === arn('outer')
            ? { Environment: { Variables: { USER_ON_EVENT_FUNCTION_ARN: arn('user') } } }
            : {},
        FilterLogEvents: (input) => {
          if (input['logGroupName'] === '/aws/lambda/user') throw awsError('AccessDeniedException');
          return ++reads < 4 ? { events: [] } : events('the cause')();
        },
      },
      failure({ failedAt: Date.now() })
    );
    expect(text).toContain('the cause');
  });

  it('gives up waiting after four more reads', async () => {
    const { calls } = await run(
      { GetFunctionConfiguration: config(), FilterLogEvents: events() },
      failure({ failedAt: Date.now() })
    );
    expect(calls.filter((c) => c.name === 'FilterLogEvents')).toHaveLength(5);
  });

  it('says when there is no output and when the group does not exist', async () => {
    const empty = await run({ GetFunctionConfiguration: config(), FilterLogEvents: events() });
    expect(empty.text).toContain('No log output');
    const gone = await run({
      GetFunctionConfiguration: config(),
      FilterLogEvents: () => {
        throw awsError('ResourceNotFoundException');
      },
    });
    expect(gone.text).toContain('The log group does not exist.');
  });

  it('masks known secrets', async () => {
    const { text } = await run(
      { GetFunctionConfiguration: config(), FilterLogEvents: events('password=hunter2') },
      failure(),
      (t) => t.replaceAll('hunter2', '***')
    );
    expect(text).toContain('password=***');
  });
});
