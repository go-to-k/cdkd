import { describe, expect, it, vi } from 'vite-plus/test';
import {
  investigateCloudTrail,
  stackPrincipal,
} from '../../../../src/deployment/diagnosis/cloudtrail.js';
import type { DiagnosisSection } from '../../../../src/deployment/diagnosis/context.js';
import { type Answers, awsError, fakeContext } from './_fake-clients.js';

const role = stackPrincipal('Role', 'AWS::IAM::Role', 'app-role-1')!;
const fn = stackPrincipal('Fn', 'AWS::Lambda::Function', 'app-fn')!;
const OLD = Date.now() - 3_600_000;

let nextId = 0;
const event = (over: Record<string, unknown> = {}, roleName = 'app-role-1', session = 'app-fn') => ({
  EventId: `e${nextId++}`,
  CloudTrailEvent: JSON.stringify({
    eventTime: new Date(OLD).toISOString(),
    eventSource: 's3.amazonaws.com',
    eventName: 'GetObject',
    errorCode: 'AccessDenied',
    errorMessage: 'not authorized',
    userIdentity: {
      arn: `arn:aws:sts::123456789012:assumed-role/${roleName}/${session}`,
      sessionContext: { sessionIssuer: { arn: `arn:aws:iam::123456789012:role/${roleName}` } },
    },
    ...over,
  }),
});

async function run(answers: Answers, principals = [role, fn], last = OLD) {
  const { ctx, calls } = fakeContext(answers);
  const sections: DiagnosisSection[] = [];
  await investigateCloudTrail(ctx, principals, { firstFailure: last, lastFailure: last }, (s) =>
    sections.push(s)
  );
  return { calls, text: sections.flatMap((s) => s.lines).join('\n') };
}

describe('investigateCloudTrail', () => {
  it('names the function whose call failed, once with a count', async () => {
    const found = [event(), event()];
    const { text } = await run({ LookupEvents: () => ({ Events: found }) });
    expect(text).toBe(
      'Fn (AWS::Lambda::Function): AccessDenied on s3.amazonaws.com:GetObject: not authorized (2 times)'
    );
  });

  it.each([
    ['a role whose name only starts the same', event({}, 'app-role-10', 's')],
    ['a successful call', event({ errorCode: undefined })],
    ['a dry run that would have succeeded', event({ errorCode: 'Client.DryRunOperation' })],
    ['an unreadable record', { CloudTrailEvent: '{' }],
  ])('ignores %s', async (_, found) => {
    expect((await run({ LookupEvents: () => ({ Events: [found] }) })).text).toBe('');
  });

  it.each([
    ['a role named like a fixed ARN segment', 'role', 'other-role'],
    ['a session named after a stack role', 'app-role-1', 'other-role'],
  ])('ignores %s', async (_, name, caller) => {
    const principal = stackPrincipal('R', 'AWS::IAM::Role', name)!;
    const answers = { LookupEvents: () => ({ Events: [event({}, caller, name)] }) };
    expect((await run(answers, [principal])).text).toBe('');
  });

  it('names a stack function by the ARN its credentials were issued to', async () => {
    const issued = {
      inScopeOf: { credentialsIssuedTo: 'arn:aws:lambda:us-east-1:123456789012:function:app-fn' },
    };
    const found = event({}, 'app-role-1', 'another-session');
    const record = JSON.parse(found.CloudTrailEvent) as { userIdentity: object };
    Object.assign(record.userIdentity, issued);
    const { calls, text } = await run({
      LookupEvents: () => ({ Events: [{ CloudTrailEvent: JSON.stringify(record) }] }),
    });
    expect(text).toMatch(/^Fn \(AWS::Lambda::Function\)/);
    expect((calls[0]!.input['StartTime'] as Date).getTime()).toBe(OLD - 5 * 60_000);
  });

  it('believes the function CloudTrail names over the session name', async () => {
    const issued = event();
    const record = JSON.parse(issued.CloudTrailEvent) as { userIdentity: Record<string, unknown> };
    record.userIdentity['inScopeOf'] = {
      credentialsIssuedTo: 'arn:aws:lambda:us-east-1:123456789012:function:elsewhere',
    };
    const { text } = await run({
      LookupEvents: () => ({ Events: [{ CloudTrailEvent: JSON.stringify(record) }] }),
    });
    // The outside function uses the stack's role.
    expect(text).toMatch(/^Role \(AWS::IAM::Role\)/);
  });

  it('ignores the log stream a Lambda function has not created yet', async () => {
    const found = event({ eventName: 'CreateLogStream', errorCode: 'ResourceNotFoundException' });
    expect((await run({ LookupEvents: () => ({ Events: [found] }) })).text).toBe('');
  });

  it('never asks for a time range that ends before it starts', async () => {
    const { calls, text } = await run(
      { LookupEvents: () => ({ Events: [] }) },
      [role],
      Date.now() - 1_000
    );
    expect(calls).toHaveLength(1);
    const { StartTime, EndTime } = calls[0]!.input as { StartTime: Date; EndTime: Date };
    expect(StartTime.getTime()).toBeLessThan(EndTime.getTime());
    expect(text).toContain('up to 15 minutes');
  });

  it("finds a function's call by name behind any number of other events", async () => {
    const { calls, text } = await run({
      LookupEvents: (input) =>
        input['LookupAttributes'] !== undefined
          ? { Events: [event()] }
          : { Events: [event({}, 'other-role', 'other')], NextToken: 'n' },
    });
    expect(text).toMatch(/^Fn \(AWS::Lambda::Function\): AccessDenied/);
    expect(calls[0]!.input).toMatchObject({
      LookupAttributes: [{ AttributeKey: 'Username', AttributeValue: 'app-fn' }],
    });
  });

  it('counts an event both searches return once', async () => {
    const own = event();
    const { text } = await run({ LookupEvents: () => ({ Events: [own] }) });
    expect(text).toContain('AccessDenied');
    expect(text).not.toContain('times)');
  });

  it('still scans when the search by name is throttled', async () => {
    const { text } = await run({
      LookupEvents: (input) => {
        if (input['LookupAttributes'] !== undefined) throw awsError('ThrottlingException');
        return { Events: [event()] };
      },
    });
    expect(text).toContain('Fn (AWS::Lambda::Function): AccessDenied');
    expect(text).toContain('ThrottlingException');
  });

  it('searches the function an error names first, and says what it left out', async () => {
    const many = Array.from(
      { length: 12 },
      (_, i) => stackPrincipal(`F${i}`, 'AWS::Lambda::Function', `fn-${i}-x`)!
    );
    const { ctx, calls } = fakeContext({
      LookupEvents: (input) =>
        input['LookupAttributes'] === undefined ? { Events: [] } : { Events: [], NextToken: 'n' },
    });
    const sections: DiagnosisSection[] = [];
    await investigateCloudTrail(
      ctx,
      many,
      { firstFailure: OLD, lastFailure: OLD, failed: 'boom Logs: /aws/lambda/fn-11-x' },
      (s) => sections.push(s)
    );
    expect(calls[0]!.input['LookupAttributes']).toEqual([
      { AttributeKey: 'Username', AttributeValue: 'fn-11-x' },
    ]);
    expect(sections[0]!.lines).toEqual([
      '2 function(s) of the stack were not searched by name.',
      'Only the newest 50 events of each function were checked.',
    ]);
  });

  it('reports what it has when the scan takes too long', async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const { calls, text } = await run(
      {
        LookupEvents: () => {
          clock.mockReturnValue(start + 41_000);
          return { Events: [event({}, 'app-role-1', 's')], NextToken: 'n' };
        },
      },
      [role]
    );
    expect(calls).toHaveLength(1);
    expect(text).toContain('Role (AWS::IAM::Role): AccessDenied');
    expect(text).toContain('only the newest 1 events');
  });

  it('makes no call for a stack with no role or function', async () => {
    expect((await run({}, [])).calls).toEqual([]);
  });

  it('stops after ten pages and says so', async () => {
    const { calls, text } = await run(
      { LookupEvents: () => ({ Events: [event()], NextToken: 'n' }) },
      [role]
    );
    expect(calls).toHaveLength(10);
    expect(text).toContain('only the newest 10 events');
  });

  it('says when a recent failure may not have been delivered yet', async () => {
    const { text } = await run({ LookupEvents: () => ({ Events: [] }) }, [role], Date.now() - 180_000);
    expect(text).toContain('up to 15 minutes');
  });

  it('names the missing permission', async () => {
    expect((await run({})).text).toContain('cloudtrail:LookupEvents');
  });
});

describe('stackPrincipal', () => {
  it('takes the name of roles and functions only', () => {
    expect(stackPrincipal('B', 'AWS::S3::Bucket', 'bucket')).toBeUndefined();
    expect(stackPrincipal('R', 'AWS::IAM::Role', 'arn:aws:iam::1:role/p/name')?.name).toBe('name');
  });
});
