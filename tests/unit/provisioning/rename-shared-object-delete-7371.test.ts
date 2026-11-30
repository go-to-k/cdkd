import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#7371: a construct renamed gets a new logical id, created before
// the old one is deleted. For an SNS subscription (`Subscribe` hands back the
// existing ARN) and a queue / topic policy (one policy slot per queue / topic),
// both records then name ONE AWS object, and deleting either (the deploy's
// cleanup of the old id, or a rollback's delete of the new CREATE) removed
// what the surviving record describes, while the deploy reported success.

const sqsSend = vi.fn();
const snsSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sqs: { send: sqsSend, config: { region: () => Promise.resolve('us-east-1') } },
    sns: { send: snsSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import {
  deployStackRecordsView,
  destroyStackRecordsView,
  replayStackRecordsView,
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import type { ResourceState } from '../../../src/types/state.js';
import { SNSSubscriptionProvider } from '../../../src/provisioning/providers/sns-subscription-provider.js';
import {
  QUEUE_POLICY_SHARED_QUEUE_SKIP_REASON,
  SQSQueuePolicyProvider,
} from '../../../src/provisioning/providers/sqs-queue-policy-provider.js';
import {
  SNSTopicPolicyProvider,
  TOPIC_POLICY_SHARED_TOPIC_SKIP_REASON,
} from '../../../src/provisioning/providers/sns-topic-policy-provider.js';

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:my-topic';
const SUB = `${TOPIC}:4efc3a86-d9be-4898-b1b8-20825611e30b`;
const Q1 = 'https://sqs.us-east-1.amazonaws.com/123456789012/q1';
const Q2 = 'https://sqs.us-east-1.amazonaws.com/123456789012/q2';
const DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Principal: { Service: 'sns.amazonaws.com' }, Action: 'sqs:SendMessage', Resource: '*' }],
};
const OTHER_DOC = {
  Version: '2012-10-17',
  Statement: [{ Effect: 'Deny', Principal: '*', Action: 'sqs:*', Resource: '*' }],
};

function record(
  resourceType: string,
  physicalId: string,
  properties: Record<string, unknown> = {}
): ResourceState {
  return { resourceType, physicalId, properties, attributes: {}, dependencies: [] } as ResourceState;
}

function sentCommands(send: ReturnType<typeof vi.fn>, name: string): unknown[] {
  return send.mock.calls.map((c) => c[0]).filter((cmd) => cmd?.constructor?.name === name);
}

/** The deploy's cleanup of the old id: `old` is deleted, `fresh` was created this run. */
function cleanupView(
  records: Record<string, ResourceState>,
  old: string,
  fresh: readonly string[] = []
): StackRecordsView {
  return deployStackRecordsView(
    records,
    records,
    new Set([old]),
    () => false,
    undefined,
    (lid) => fresh.includes(lid)
  );
}

beforeEach(() => {
  sqsSend.mockReset();
  snsSend.mockReset();
  // The live policy is the renamed records' document, so a delete that does
  // not ask about survivors (the failed-create path's content check included)
  // clears it.
  sqsSend.mockImplementation(async (cmd: { constructor: { name: string } }) =>
    cmd.constructor.name === 'GetQueueAttributesCommand'
      ? { Attributes: { Policy: JSON.stringify(DOC) } }
      : {}
  );
  snsSend.mockImplementation(async (cmd: { constructor: { name: string } }) =>
    cmd.constructor.name === 'GetTopicAttributesCommand'
      ? { Attributes: { Owner: '123456789012', TopicArn: TOPIC, Policy: JSON.stringify(DOC) } }
      : {}
  );
});

describe('AWS::SNS::Subscription delete with a surviving record of the same ARN (#7371)', () => {
  const type = 'AWS::SNS::Subscription';
  const records = { SubA: record(type, SUB), SubB: record(type, SUB) };

  it("does not unsubscribe on the deploy's cleanup of the renamed-away id", async () => {
    await withStackRecords(cleanupView(records, 'SubA', ['SubB']), () =>
      new SNSSubscriptionProvider().delete('SubA', SUB, type, {})
    );
    expect(sentCommands(snsSend, 'UnsubscribeCommand')).toHaveLength(0);
  });

  it("does not unsubscribe on a rollback's delete of the new CREATE", async () => {
    await withStackRecords(replayStackRecordsView(records), () =>
      new SNSSubscriptionProvider().delete('SubB', SUB, type, {})
    );
    expect(sentCommands(snsSend, 'UnsubscribeCommand')).toHaveLength(0);
  });

  it('does not unsubscribe on a destroy when a retained record holds the ARN', async () => {
    const retained = { ...records, SubB: { ...records.SubB, deletionPolicy: 'Retain' } as ResourceState };
    await withStackRecords(destroyStackRecordsView(retained), () =>
      new SNSSubscriptionProvider().delete('SubA', SUB, type, {})
    );
    expect(sentCommands(snsSend, 'UnsubscribeCommand')).toHaveLength(0);
  });

  it('unsubscribes when no other record holds the ARN', async () => {
    const other = { SubA: record(type, SUB), SubB: record(type, `${TOPIC}:another-sub`) };
    await withStackRecords(cleanupView(other, 'SubA', ['SubB']), () =>
      new SNSSubscriptionProvider().delete('SubA', SUB, type, {})
    );
    expect(sentCommands(snsSend, 'UnsubscribeCommand')).toHaveLength(1);
  });

  it('unsubscribes when the only same-ARN record is of another type', async () => {
    const other = { SubA: record(type, SUB), X: record('AWS::SNS::Topic', SUB) };
    await withStackRecords(cleanupView(other, 'SubA'), () =>
      new SNSSubscriptionProvider().delete('SubA', SUB, type, {})
    );
    expect(sentCommands(snsSend, 'UnsubscribeCommand')).toHaveLength(1);
  });
});

describe('AWS::SQS::QueuePolicy delete with a surviving record of the same queue (#7371)', () => {
  const type = 'AWS::SQS::QueuePolicy';
  const props = (doc: unknown, queues = [Q1]) => ({ Queues: queues, PolicyDocument: doc });

  it("leaves the queue on the deploy's cleanup when the survivor records the same document", async () => {
    const records = { QPolA: record(type, Q1, props(DOC)), QPolB: record(type, Q1, props(DOC)) };
    const result = await withStackRecords(cleanupView(records, 'QPolA'), () =>
      new SQSQueuePolicyProvider().delete('QPolA', Q1, type, props(DOC))
    );
    expect(result).toBeUndefined();
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it("leaves the queue on a rollback's delete of the new CREATE (document as a JSON string)", async () => {
    const records = {
      QPolA: record(type, Q1, props(DOC)),
      QPolB: record(type, Q1, props(JSON.stringify(DOC))),
    };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(JSON.stringify(DOC)))
    );
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it('leaves the queue when the survivor has another document but was written this deploy', async () => {
    const records = { QPolA: record(type, Q1, props(DOC)), QPolB: record(type, Q1, props(OTHER_DOC)) };
    await withStackRecords(cleanupView(records, 'QPolA', ['QPolB']), () =>
      new SQSQueuePolicyProvider().delete('QPolA', Q1, type, props(DOC))
    );
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it("puts the survivor's document back when it differs and was written earlier (rollback of a rename + document change)", async () => {
    const records = { QPolA: record(type, Q1, props(DOC)), QPolB: record(type, Q1, props(OTHER_DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(OTHER_DOC))
    );
    expect(result).toBeUndefined();
    const sent = sentCommands(sqsSend, 'SetQueueAttributesCommand') as Array<{
      input: { QueueUrl: string; Attributes: { Policy: string } };
    }>;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.input.QueueUrl).toBe(Q1);
    expect(JSON.parse(sent[0]!.input.Attributes.Policy)).toEqual(DOC);
  });

  it('clears the queue once the last of two rolled-back creates with different documents goes', async () => {
    const records: Record<string, ResourceState> = {
      QPolB: record(type, Q1, props(DOC)),
      QPolC: record(type, Q1, props(OTHER_DOC)),
    };
    const view = replayStackRecordsView(records);
    await withStackRecords(view, () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(DOC))
    );
    delete records['QPolB'];
    await withStackRecords(view, () =>
      new SQSQueuePolicyProvider().delete('QPolC', Q1, type, props(OTHER_DOC))
    );
    const sent = sentCommands(sqsSend, 'SetQueueAttributesCommand') as Array<{
      input: { Attributes: { Policy: string } };
    }>;
    expect(sent.map((c) => c.input.Attributes.Policy)).toEqual([JSON.stringify(OTHER_DOC), '']);
  });

  it('skips, writing nothing, when the survivor holding the queue has a masked document', async () => {
    const masked = { ...DOC, Statement: [{ ...DOC.Statement[0], Resource: '***' }] };
    const records = { QPolA: record(type, Q1, props(masked)), QPolB: record(type, Q1, props(masked)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(masked))
    );
    expect(result).toEqual({ outcome: 'skipped', reason: QUEUE_POLICY_SHARED_QUEUE_SKIP_REASON });
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it('clears only the queues no survivor holds', async () => {
    const records = {
      QPolA: record(type, `${Q1},${Q2}`, props(DOC, [Q1, Q2])),
      QPolB: record(type, Q1, props(DOC)),
    };
    await withStackRecords(cleanupView(records, 'QPolA'), () =>
      new SQSQueuePolicyProvider().delete('QPolA', `${Q1},${Q2}`, type, props(DOC, [Q1, Q2]))
    );
    const sent = sentCommands(sqsSend, 'SetQueueAttributesCommand') as Array<{
      input: { QueueUrl: string };
    }>;
    expect(sent.map((c) => c.input.QueueUrl)).toEqual([Q2]);
  });

  it("puts the survivor's document back on the deploy's cleanup when it differs and is unchanged this deploy", async () => {
    const records = { QPolA: record(type, Q1, props(OTHER_DOC)), QPolB: record(type, Q1, props(DOC)) };
    await withStackRecords(cleanupView(records, 'QPolA'), () =>
      new SQSQueuePolicyProvider().delete('QPolA', Q1, type, props(OTHER_DOC))
    );
    const sent = sentCommands(sqsSend, 'SetQueueAttributesCommand') as Array<{
      input: { Attributes: { Policy: string } };
    }>;
    expect(sent.map((c) => JSON.parse(c.input.Attributes.Policy))).toEqual([DOC]);
  });

  it('skips when two surviving holders record different documents', async () => {
    const records = {
      QPolA: record(type, Q1, props(DOC)),
      QPolB: record(type, Q1, props(OTHER_DOC)),
      QPolX: record(type, Q1, props({ ...DOC, Id: 'x' })),
    };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolX', Q1, type, props({ ...DOC, Id: 'x' }))
    );
    expect(result).toEqual({ outcome: 'skipped', reason: QUEUE_POLICY_SHARED_QUEUE_SKIP_REASON });
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it('treats a queue gone before the put-back as done', async () => {
    const records = { QPolA: record(type, Q1, props(DOC)), QPolB: record(type, Q1, props(OTHER_DOC)) };
    sqsSend.mockRejectedValueOnce(
      Object.assign(new Error('The specified queue does not exist.'), { name: 'QueueDoesNotExist' })
    );
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(OTHER_DOC), {
        expectedRegion: 'us-east-1',
      })
    );
    expect(result).toBeUndefined();
  });

  it("leaves the queue on a rollback's delete of a FAILED create of the renamed id", async () => {
    const records = { QPolA: record(type, Q1, props(DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    expect(result).not.toMatchObject({ outcome: 'skipped' });
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it("puts the survivor's document back on a rollback's delete of a FAILED create with another document", async () => {
    const records = { QPolA: record(type, Q1, props(OTHER_DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    expect(result).not.toMatchObject({ outcome: 'skipped' });
    const sent = sentCommands(sqsSend, 'SetQueueAttributesCommand') as Array<{
      input: { Attributes: { Policy: string } };
    }>;
    expect(sent.map((c) => JSON.parse(c.input.Attributes.Policy))).toEqual([OTHER_DOC]);
  });

  it("writes nothing on a rollback's delete of a FAILED create when the survivor's document is masked", async () => {
    const masked = { ...DOC, Statement: [{ ...DOC.Statement[0], Resource: '***' }] };
    const records = { QPolA: record(type, Q1, props(masked)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SQSQueuePolicyProvider().delete('QPolB', Q1, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(0);
  });

  it('clears the queue when no other record holds it', async () => {
    const records = { QPolA: record(type, Q1, props(DOC)), QPolB: record(type, Q2, props(DOC)) };
    await withStackRecords(cleanupView(records, 'QPolA'), () =>
      new SQSQueuePolicyProvider().delete('QPolA', Q1, type, props(DOC))
    );
    expect(sentCommands(sqsSend, 'SetQueueAttributesCommand')).toHaveLength(1);
  });
});

describe('AWS::SNS::TopicPolicy delete with a surviving record of the same topic (#7371)', () => {
  const type = 'AWS::SNS::TopicPolicy';
  const props = (doc: unknown) => ({ Topics: [TOPIC], PolicyDocument: doc });

  it("leaves the topic on the deploy's cleanup when the survivor records the same document", async () => {
    const records = { TPolA: record(type, TOPIC, props(DOC)), TPolB: record(type, TOPIC, props(DOC)) };
    await withStackRecords(cleanupView(records, 'TPolA'), () =>
      new SNSTopicPolicyProvider().delete('TPolA', TOPIC, type, props(DOC))
    );
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it("leaves the topic on a rollback's delete of the new CREATE", async () => {
    const records = { TPolA: record(type, TOPIC, props(DOC)), TPolB: record(type, TOPIC, props(DOC)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(DOC))
    );
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it('leaves the topic when the survivor is recorded under a policy name, reading its Topics (#7372)', async () => {
    const records = {
      TPolA: record(type, 'MyStack-TPolA-1A2B3C', props(DOC)),
      TPolB: record(type, TOPIC, props(DOC)),
    };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(DOC))
    );
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it("puts the survivor's document back when it differs and was written earlier", async () => {
    const records = { TPolA: record(type, TOPIC, props(DOC)), TPolB: record(type, TOPIC, props(OTHER_DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(OTHER_DOC))
    );
    expect(result).toBeUndefined();
    const sent = sentCommands(snsSend, 'SetTopicAttributesCommand') as Array<{
      input: { TopicArn: string; AttributeValue: string };
    }>;
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!.input.AttributeValue)).toEqual(DOC);
  });

  it('skips when the survivor holding the topic has a redacted document', async () => {
    const ref = { ...DOC, Statement: [{ ...DOC.Statement[0], Resource: '{{resolve:ssm:/x}}' }] };
    const records = { TPolA: record(type, TOPIC, props(ref)), TPolB: record(type, TOPIC, props(OTHER_DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(OTHER_DOC))
    );
    expect(result).toEqual({ outcome: 'skipped', reason: TOPIC_POLICY_SHARED_TOPIC_SKIP_REASON });
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it("leaves the topic on a rollback's delete of a FAILED create of the renamed id", async () => {
    const records = { TPolA: record(type, TOPIC, props(DOC)) };
    const result = await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    expect(result).not.toMatchObject({ outcome: 'skipped' });
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it("puts the survivor's document back on a rollback's delete of a FAILED create with another document", async () => {
    const records = { TPolA: record(type, TOPIC, props(OTHER_DOC)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    const sent = sentCommands(snsSend, 'SetTopicAttributesCommand') as Array<{
      input: { AttributeValue: string };
    }>;
    expect(sent.map((c) => JSON.parse(c.input.AttributeValue))).toEqual([OTHER_DOC]);
  });

  it("writes nothing on a rollback's delete of a FAILED create when the survivor's document is redacted", async () => {
    const ref = { ...DOC, Statement: [{ ...DOC.Statement[0], Resource: '{{resolve:ssm:/x}}' }] };
    const records = { TPolA: record(type, TOPIC, props(ref)) };
    await withStackRecords(replayStackRecordsView(records), () =>
      new SNSTopicPolicyProvider().delete('TPolB', TOPIC, type, props(DOC), {
        failedCreateOrphan: true,
      })
    );
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(0);
  });

  it('resets the topic when no other record holds it', async () => {
    const records = { TPolA: record(type, TOPIC, props(DOC)) };
    await withStackRecords(cleanupView(records, 'TPolA'), () =>
      new SNSTopicPolicyProvider().delete('TPolA', TOPIC, type, props(DOC))
    );
    expect(sentCommands(snsSend, 'SetTopicAttributesCommand')).toHaveLength(1);
  });
});
