import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  GetBucketNotificationConfigurationCommand,
  GetBucketLifecycleConfigurationCommand,
  PutBucketNotificationConfigurationCommand,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';

/**
 * Issue #1748: the notification `Events` list and the lifecycle transition
 * aliases were recorded in a spelling `readCurrentState` never emits. (The
 * notification ARN and `NoncurrentDays` aliases the issue also covered are now
 * refused pre-flight and no longer read — issue #3585, pinned below.)
 *
 * The class (`.claude/rules/providers.md` records it as the #1686
 * never-emitted-KEY class, reached through the SHAPE rather than through a
 * value): where the provider accepts more than one spelling of a key on the
 * DESIRED side but its reverse-mapper emits only ONE, a record written in the
 * other spelling can never match the readback. `cdkd drift` re-reports it
 * forever and `--revert` re-issues the same call — with NO warning anywhere,
 * because nothing is malformed and nothing is substituted.
 *
 * Rows are written so the obvious wrong implementations FAIL:
 *
 * 1. **The recorded bag is compared against what `readCurrentState` ACTUALLY
 *    EMITS** for the same configuration, not against a hand-written literal.
 *    "Records the emitted spelling" is the whole contract, so a test that pins
 *    a literal on both sides cannot see the two drifting — and this is exactly
 *    the axis the bug lived on.
 * 2. **The tolerated key must be REMOVED, not set to `undefined`.**
 *    `JSON.stringify` drops an `undefined` member but the state record survives
 *    a `structuredClone` with the key intact, so the `unionWalkObjects` drift
 *    path would still see two different key sets. Asserted with `in`, which a
 *    `toEqual` comparison cannot see.
 * 3. **The CFn-spelled polarity asserts `effectiveProperties` is ABSENT**, not
 *    equal to the desired bag. The engine gates on `??`, so an implementation
 *    that always answers is indistinguishable by value and would rewrite the
 *    record on every deploy.
 * 4. **The TWIN is asserted alongside every fold.** Recording the emitted
 *    spelling without folding the template side the same way makes an unchanged
 *    template redeploy as `1 to update` forever (issue #1717 measured that on
 *    the sibling fold) — so a fold shipped without its twin is worse than no
 *    fold at all.
 * 5. **A SKIPPED lifecycle Put must NOT be folded.** AWS still holds the
 *    previous configuration there, so folding the DESIRED bag over it would
 *    describe a call that never went out.
 */

const { mockSend, childLogger } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn((): unknown => childLogger),
  },
}));

// CreateBucket goes through its own S3Client (issue #4639); forward it to the
// shared double below.
vi.mock('@aws-sdk/client-s3', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-s3')>()),
  ...(await import('./s3-create-client-forward.js')).forwardedS3Client(),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    s3: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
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

import { NoSuchBucket } from '@aws-sdk/client-s3';
import { S3BucketProvider } from '../../../src/provisioning/providers/s3-bucket-provider.js';
import { findNestedRequiredViolations } from '../../../src/provisioning/nested-required.js';

/**
 * Every send answers `{}`, except the us-east-1 create pre-flight's
 * `GetBucketLocation`, which finds no bucket: a bucket the pre-flight finds
 * under an explicit `BucketName` is refused as already held
 * (go-to-k/cdkd#4684).
 */
function sendAnsweringNoBucket(cmd: unknown): Promise<unknown> {
  if ((cmd as { constructor: { name: string } }).constructor.name === 'GetBucketLocationCommand') {
    return Promise.reject(
      new NoSuchBucket({
        message: 'The specified bucket does not exist',
        $metadata: { httpStatusCode: 404 },
      })
    );
  }
  return Promise.resolve({});
}

const RESOURCE_TYPE = 'AWS::S3::Bucket';
const BUCKET = 'never-emitted-spellings-bucket';
const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:topic';
const QUEUE_ARN = 'arn:aws:sqs:us-east-1:123456789012:queue';
const LAMBDA_ARN = 'arn:aws:lambda:us-east-1:123456789012:function:fn';
const TRANSITION_DATE = '2030-01-01T00:00:00.000Z';

let provider: S3BucketProvider;

beforeEach(() => {
  vi.clearAllMocks();
  childLogger.child.mockReturnValue(childLogger);
  provider = new S3BucketProvider();
  mockSend.mockImplementation(sendAnsweringNoBucket);
});

function sentCommands<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  commandType: new (...args: any[]) => T
): T[] {
  return mockSend.mock.calls.map((c) => c[0]).filter((c) => c instanceof commandType) as T[];
}

/** Walk a nested path out of a recorded / sent bag without a cast at every hop. */
function at(value: unknown, ...path: Array<string | number>): unknown {
  let current: unknown = value;
  for (const segment of path) {
    if (current === null || current === undefined) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

/**
 * What `readCurrentState` emits for a bucket whose live notification /
 * lifecycle configuration is the one the sent command carries.
 *
 * This drives the REAL reverse-mappers rather than restating them, so a row
 * asserting "the record matches the readback" keeps meaning that when either
 * side changes. The SDK response is built from the command the provider itself
 * sent, which is what makes the assertion a round-trip rather than two
 * independent literals.
 */
async function readbackOf(
  kind: 'notification' | 'lifecycle',
  sdkInput: Record<string, unknown>
): Promise<unknown> {
  const responses = new Map<unknown, unknown>([
    [GetBucketNotificationConfigurationCommand, kind === 'notification' ? sdkInput : {}],
    [
      GetBucketLifecycleConfigurationCommand,
      kind === 'lifecycle' ? sdkInput : { Rules: [] },
    ],
  ]);
  mockSend.mockImplementation((command: object) => {
    for (const [type, response] of responses) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (command instanceof (type as any)) return Promise.resolve(response);
    }
    return Promise.resolve({});
  });
  const state = await provider.readCurrentState(BUCKET, 'L', RESOURCE_TYPE);
  return kind === 'notification'
    ? at(state, 'NotificationConfiguration')
    : at(state, 'LifecycleConfiguration');
}

/**
 * Drive an UPDATE whose previous side declares nothing, and return the sent SDK
 * input alongside the effective bag the engine would record.
 */
async function update(properties: Record<string, unknown>): Promise<{
  effective: Record<string, unknown> | undefined;
  notificationInput: Record<string, unknown> | undefined;
  lifecycleInput: Record<string, unknown> | undefined;
}> {
  const result = await provider.update('L', BUCKET, RESOURCE_TYPE, properties, {
    BucketName: BUCKET,
  });
  return {
    effective: result.effectiveProperties,
    notificationInput: sentCommands(PutBucketNotificationConfigurationCommand)[0]?.['input'] as
      | unknown as Record<string, unknown>
      | undefined,
    lifecycleInput: sentCommands(PutBucketLifecycleConfigurationCommand)[0]?.['input'] as unknown as
      | Record<string, unknown>
      | undefined,
  };
}

describe('issue #3585: the notification ARN SDK spellings are refused, not read', () => {
  // `Topic` / `Queue` / `Function` are schema-required members and
  // `AWS::S3::Bucket` is in `CFN_ENFORCED_TYPES`, so a template spelling the
  // ARN the SDK way is refused pre-flight. The provider's `?? t['TopicArn']`
  // alias reads (and their #1748 folds) were unreachable and were dropped.
  const families = [
    {
      listKey: 'TopicConfigurations',
      emitted: 'Topic',
      tolerated: 'TopicArn',
      arn: TOPIC_ARN,
    },
    {
      listKey: 'QueueConfigurations',
      emitted: 'Queue',
      tolerated: 'QueueArn',
      arn: QUEUE_ARN,
    },
    {
      listKey: 'LambdaConfigurations',
      emitted: 'Function',
      tolerated: 'LambdaFunctionArn',
      arn: LAMBDA_ARN,
    },
  ] as const;

  for (const { listKey, emitted, tolerated, arn } of families) {
    it(`refuses a ${tolerated}-spelled item pre-flight: ${emitted} is required`, () => {
      expect(
        findNestedRequiredViolations(RESOURCE_TYPE, {
          NotificationConfiguration: {
            [listKey]: [{ [tolerated]: arn, Event: 's3:ObjectCreated:*' }],
          },
        })
      ).toEqual([
        {
          resourceType: RESOURCE_TYPE,
          path: `NotificationConfiguration.${listKey}[0]`,
          missing: [emitted],
        },
      ]);
    });

    it(`no longer reads ${tolerated}: the ARN does not reach the wire`, async () => {
      // Reachable only past the refusal (an unresolved intrinsic on the path
      // skips the pre-flight walk), so pin that the alias is really gone.
      const { effective, notificationInput } = await update({
        BucketName: BUCKET,
        NotificationConfiguration: {
          [listKey]: [{ [tolerated]: arn, Event: 's3:ObjectCreated:*' }],
        },
      });

      expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(1);
      expect(JSON.stringify(at(notificationInput, 'NotificationConfiguration'))).not.toContain(
        arn
      );
      expect(effective).toBeUndefined();
    });

    it(`does not fold a declared ${tolerated} onto ${emitted} on the template side`, () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        NotificationConfiguration: {
          [listKey]: [{ [tolerated]: arn, Event: 's3:ObjectCreated:*' }],
        },
      });

      expect(at(canonical, 'NotificationConfiguration', listKey, 0)).toEqual({
        [tolerated]: arn,
        Event: 's3:ObjectCreated:*',
      });
    });

    it(`sends and records an ordinary ${emitted}-spelled template unchanged`, async () => {
      const properties = {
        BucketName: BUCKET,
        NotificationConfiguration: {
          [listKey]: [{ [emitted]: arn, Event: 's3:ObjectCreated:*' }],
        },
      };
      expect(findNestedRequiredViolations(RESOURCE_TYPE, properties)).toEqual([]);

      const { effective, notificationInput } = await update(properties);

      // The Put FIRED and carried the ARN — without this, "no effective bag" is
      // also satisfied by an applier that never ran at all.
      expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(1);
      expect(JSON.stringify(at(notificationInput, 'NotificationConfiguration'))).toContain(arn);
      expect(effective).toBeUndefined();
    });
  }
});

describe('issue #1748: the notification Event / Events spelling', () => {
  // `Event` is the member the CFn schema declares and therefore the one EVERY
  // template carries — so the readback's unconditional `Events` disagreed with
  // every notification-configured bucket's record.
  it('readNotification emits the CFn Event for a single-event live configuration', async () => {
    const readback = await readbackOf('notification', {
      TopicConfigurations: [{ Id: 't1', TopicArn: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }],
    });

    const item = at(readback, 'TopicConfigurations', 0) as Record<string, unknown>;
    expect(item['Event']).toBe('s3:ObjectCreated:*');
    expect('Events' in item).toBe(false);
  });

  it('...and keeps Events for a multi-event one, which has no CFn spelling', async () => {
    const readback = await readbackOf('notification', {
      TopicConfigurations: [
        { Id: 't1', TopicArn: TOPIC_ARN, Events: ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'] },
      ],
    });

    const item = at(readback, 'TopicConfigurations', 0) as Record<string, unknown>;
    expect(item['Events']).toEqual(['s3:ObjectCreated:*', 's3:ObjectRemoved:*']);
    expect('Event' in item).toBe(false);
  });

  it('records the Events -> Event fold on the CREATE path too (readback-shaped bag)', async () => {
    // The create path has its own `recordEffectiveFold` call, which no update
    // row reaches. An `Events`-only item reaches it as a readback-shaped bag
    // (a replay create); a template must declare the required `Event`.
    const result = await provider.create('L', RESOURCE_TYPE, {
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }],
      },
    });

    expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(1);
    const item = at(
      result.effectiveProperties,
      'NotificationConfiguration',
      'TopicConfigurations',
      0
    ) as Record<string, unknown>;
    expect(item['Event']).toBe('s3:ObjectCreated:*');
    expect('Events' in item).toBe(false);
  });

  it('records Event for a declared single-element Events tolerance', async () => {
    const { effective } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }],
      },
    });

    const item = at(effective, 'NotificationConfiguration', 'TopicConfigurations', 0) as Record<
      string,
      unknown
    >;
    expect(item['Event']).toBe('s3:ObjectCreated:*');
    expect('Events' in item).toBe(false);
  });

  it('leaves a multi-element Events declaration alone — both sides then hold it', async () => {
    // Folding a 2-element list onto the scalar would LOSE an event, so the
    // arity rule refuses; the readback emits `Events` for that shape too, so
    // the two still meet.
    const properties = {
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [
          { Topic: TOPIC_ARN, Events: ['s3:ObjectCreated:*', 's3:ObjectRemoved:*'] },
        ],
      },
    };
    const { effective } = await update(properties);
    expect(effective).toBeUndefined();
    expect(
      at(
        provider.canonicalizeDesiredProperties(RESOURCE_TYPE, properties),
        'NotificationConfiguration',
        'TopicConfigurations',
        0,
        'Events'
      )
    ).toEqual(['s3:ObjectCreated:*', 's3:ObjectRemoved:*']);
  });

  it('prefers a declared Event over Events, exactly as the wire does', async () => {
    const { effective, notificationInput } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [
          { Topic: TOPIC_ARN, Event: 's3:ObjectCreated:*', Events: ['s3:ObjectRemoved:*'] },
        ],
      },
    });

    expect(
      at(notificationInput, 'NotificationConfiguration', 'TopicConfigurations', 0, 'Events')
    ).toEqual(['s3:ObjectCreated:*']);
    const item = at(effective, 'NotificationConfiguration', 'TopicConfigurations', 0) as Record<
      string,
      unknown
    >;
    expect(item['Event']).toBe('s3:ObjectCreated:*');
    expect('Events' in item).toBe(false);
  });
});

describe('issue #1748: lifecycle transition aliases', () => {
  const rule = (extra: Record<string, unknown>) => ({
    Id: 'r1',
    Status: 'Enabled',
    Prefix: '',
    ...extra,
  });

  const cases = [
    {
      name: 'Transitions[].Days',
      listKey: 'Transitions',
      emitted: 'TransitionInDays',
      tolerated: 'Days',
      value: 30,
    },
    {
      name: 'Transitions[].Date',
      listKey: 'Transitions',
      emitted: 'TransitionDate',
      tolerated: 'Date',
      value: TRANSITION_DATE,
    },
  ] as const;

  for (const { name, listKey, emitted, tolerated, value } of cases) {
    it(`records ${emitted}, the spelling readLifecycle emits, for a declared ${name}`, async () => {
      const properties = {
        BucketName: BUCKET,
        LifecycleConfiguration: {
          Rules: [rule({ [listKey]: [{ [tolerated]: value, StorageClass: 'GLACIER' }] })],
        },
      };

      const { effective, lifecycleInput } = await update(properties);

      const item = at(effective, 'LifecycleConfiguration', 'Rules', 0, listKey, 0) as Record<
        string,
        unknown
      >;
      expect(item[emitted]).toBe(value);
      expect(tolerated in item).toBe(false);

      // The same round-trip fence as the notification family: compare against
      // what `readCurrentState` emits for the configuration actually sent.
      const readback = await readbackOf(
        'lifecycle',
        at(lifecycleInput, 'LifecycleConfiguration') as Record<string, unknown>
      );
      expect(at(readback, 'Rules', 0, listKey, 0)).toEqual(item);
    });

    it(`folds the template side identically for a declared ${name}`, () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [rule({ [listKey]: [{ [tolerated]: value, StorageClass: 'GLACIER' }] })],
        },
      });

      const item = at(canonical, 'LifecycleConfiguration', 'Rules', 0, listKey, 0) as Record<
        string,
        unknown
      >;
      expect(item[emitted]).toBe(value);
      expect(tolerated in item).toBe(false);
    });
  }

  it('leaves an ordinary CFn-spelled lifecycle template completely alone', async () => {
    const { effective, lifecycleInput } = await update({
      BucketName: BUCKET,
      LifecycleConfiguration: {
        Rules: [
          rule({
            Transitions: [{ TransitionInDays: 30, StorageClass: 'GLACIER' }],
            NoncurrentVersionTransitions: [
              { TransitionInDays: 45, StorageClass: 'GLACIER' },
            ],
          }),
        ],
      },
    });

    // Same vacuity guard as the notification sibling: the Put fired.
    expect(lifecycleInput).toBeDefined();
    expect(effective).toBeUndefined();
  });

  it('folds every aliased transition item rather than only the first', async () => {
    // The issue named the `Date` alias; the mechanical audit found its `Days`
    // sibling. A fold that stops at the first match leaves the sibling broken —
    // the "diff the WHOLE blob, not the reported key" rule.
    const { effective } = await update({
      BucketName: BUCKET,
      LifecycleConfiguration: {
        Rules: [
          rule({
            Transitions: [
              { Days: 30, StorageClass: 'GLACIER' },
              { Date: TRANSITION_DATE, StorageClass: 'DEEP_ARCHIVE' },
            ],
          }),
        ],
      },
    });

    expect(at(effective, 'LifecycleConfiguration', 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionInDays: 30,
      StorageClass: 'GLACIER',
    });
    const second = at(effective, 'LifecycleConfiguration', 'Rules', 0, 'Transitions', 1) as Record<
      string,
      unknown
    >;
    expect(second['TransitionDate']).toBe(TRANSITION_DATE);
    expect('Date' in second).toBe(false);
  });

  it('does NOT fold a SKIPPED lifecycle Put — the previous value is what AWS holds', async () => {
    // A malformed rule `Status` skips the WHOLE Put (the Put replaces every
    // rule), so AWS still holds the previously-applied configuration. Folding
    // the desired bag over that would describe a call that never went out.
    const previousLifecycle = {
      Rules: [{ Id: 'r0', Status: 'Enabled', Prefix: '', TransitionInDays: 10 }],
    };
    const result = await provider.update(
      'L',
      BUCKET,
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        LifecycleConfiguration: {
          Rules: [
            {
              Id: 'r1',
              Status: null,
              Prefix: '',
              Transitions: [{ Days: 30, StorageClass: 'GLACIER' }],
            },
          ],
        },
      },
      { BucketName: BUCKET, LifecycleConfiguration: previousLifecycle },
      { replayingState: true }
    );

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(at(result.effectiveProperties, 'LifecycleConfiguration')).toEqual(previousLifecycle);
  });
});

describe('issue #3585: NoncurrentVersionTransitions[].NoncurrentDays is refused, not read', () => {
  // `TransitionInDays` is schema-required on both the plural and the legacy
  // singular form, so the SDK spelling is refused pre-flight and the provider's
  // `?? nvt['NoncurrentDays']` alias read (and its #1748 fold) were dropped.
  const nvtRule = (nvt: Record<string, unknown>) => ({
    Id: 'r1',
    Status: 'Enabled',
    Prefix: '',
    NoncurrentVersionTransitions: [nvt],
  });

  it('refuses a NoncurrentDays-spelled transition pre-flight', () => {
    expect(
      findNestedRequiredViolations(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [nvtRule({ NoncurrentDays: 45, StorageClass: 'GLACIER' })],
        },
      })
    ).toEqual([
      {
        resourceType: RESOURCE_TYPE,
        path: 'LifecycleConfiguration.Rules[0].NoncurrentVersionTransitions[0]',
        missing: ['TransitionInDays'],
      },
    ]);
  });

  it('no longer sends NoncurrentDays from the alias', async () => {
    const { lifecycleInput } = await update({
      BucketName: BUCKET,
      LifecycleConfiguration: {
        Rules: [nvtRule({ NoncurrentDays: 45, StorageClass: 'GLACIER' })],
      },
    });

    expect(lifecycleInput).toBeDefined();
    expect(
      at(
        lifecycleInput,
        'LifecycleConfiguration',
        'Rules',
        0,
        'NoncurrentVersionTransitions',
        0,
        'NoncurrentDays'
      )
    ).toBeUndefined();
  });

  it('does not fold a declared NoncurrentDays onto TransitionInDays on the template side', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [nvtRule({ NoncurrentDays: 45, StorageClass: 'GLACIER' })],
      },
    });

    expect(
      at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'NoncurrentVersionTransitions', 0)
    ).toEqual({ NoncurrentDays: 45, StorageClass: 'GLACIER' });
  });
});

describe('issue #1748: the fold and its twin converge', () => {
  // The point of shipping the twin: after one deploy, the RECORD and the
  // canonicalized TEMPLATE must be equal, or the next `cdkd diff` reports a
  // change nobody made and re-issues the same Put forever. The notification
  // `Events` lists stand in for a readback-shaped bag (`drift --revert`): a
  // template must declare the required `Event`, so pre-flight refuses them.
  it('a redeploy of the unchanged template is a no-op on both sides', async () => {
    const template = {
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Events: ['s3:ObjectCreated:*'] }],
        QueueConfigurations: [{ Queue: QUEUE_ARN, Events: ['s3:ObjectRemoved:*'] }],
      },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'r1',
            Status: 'Enabled',
            Prefix: '',
            Transitions: [{ Days: 30, Date: undefined, StorageClass: 'GLACIER' }],
            NoncurrentVersionTransitions: [{ TransitionInDays: 45, StorageClass: 'GLACIER' }],
          },
        ],
      },
    };

    const { effective } = await update(template);
    expect(effective).toBeDefined();

    const canonicalTemplate = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, template);
    expect(canonicalTemplate['NotificationConfiguration']).toEqual(
      effective?.['NotificationConfiguration']
    );
    expect(canonicalTemplate['LifecycleConfiguration']).toEqual(
      effective?.['LifecycleConfiguration']
    );
  });
});

describe('issue #1748: the arms the update path does not reach', () => {
  const aliasRule = {
    Id: 'r1',
    Status: 'Enabled',
    Prefix: '',
    Transitions: [{ Days: 30, StorageClass: 'GLACIER' }],
  };

  // The create path has its OWN `recordEffectiveFold` and its own skip answer,
  // and only lifecycle has a skip arm there — so neither is reachable from the
  // update rows above.
  it('records the fold on a template-path CREATE', async () => {
    const result = await provider.create('L', RESOURCE_TYPE, {
      BucketName: BUCKET,
      LifecycleConfiguration: { Rules: [aliasRule] },
    });

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(1);
    const item = at(
      result.effectiveProperties,
      'LifecycleConfiguration',
      'Rules',
      0,
      'Transitions',
      0
    ) as Record<string, unknown>;
    expect(item['TransitionInDays']).toBe(30);
    expect('Days' in item).toBe(false);
  });

  it('DROPS the key when the create-path Put is skipped — a fresh bucket has no previous value', async () => {
    // Reachable only from the rollback executor's reverse-replacement arm,
    // whose `replayingState` context downgrades the refusal a malformed
    // `Status` would otherwise throw. Nothing was applied, so the effective bag
    // must not describe a call that never went out — and must not fold either.
    const result = await provider.create(
      'L',
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        LifecycleConfiguration: { Rules: [{ ...aliasRule, Status: null }] },
      },
      { replayingState: true }
    );

    expect(sentCommands(PutBucketLifecycleConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties).toBeDefined();
    expect('LifecycleConfiguration' in (result.effectiveProperties ?? {})).toBe(false);
  });

  it('leaves a non-array Events alone rather than reshaping it', () => {
    // The wire prefers `Event` and ignores a malformed `Events`; with neither
    // usable there is nothing to fold onto, so the item is left for the
    // applier's own handling.
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Events: 'ObjectCreated' }],
      },
    });

    expect(at(canonical, 'NotificationConfiguration', 'TopicConfigurations', 0)).toEqual({
      Topic: TOPIC_ARN,
      Events: 'ObjectCreated',
    });
  });

  it('identity-returns a non-plain-object block on either fold', () => {
    // A malformed block must still reach the provider's own refusal rather than
    // being reshaped into something that looks valid.
    for (const block of ['Enabled', 42, [], null]) {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        NotificationConfiguration: block,
        LifecycleConfiguration: block,
      });
      expect(canonical['NotificationConfiguration']).toEqual(block);
      expect(canonical['LifecycleConfiguration']).toEqual(block);
    }
  });

  it('falls through a NULLISH TransitionInDays to the Days alias, as the wire does', () => {
    // The one row pinning the nullish fall-through of `foldToleratedAliases`:
    // a presence test would record `null` while the wire sent the alias value.
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [
          {
            ...aliasRule,
            Transitions: [{ TransitionInDays: null, Days: 30, StorageClass: 'GLACIER' }],
          },
        ],
      },
    });

    const t = at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Transitions', 0) as Record<
      string,
      unknown
    >;
    expect(t['TransitionInDays']).toBe(30);
    expect('Days' in t).toBe(false);
  });
});

/**
 * Issues #1754 / #1755 / #1759 — the residuals the #1748 round-trip fence
 * MEASURED and this file now covers.
 *
 * Everything below keeps the five rules the header states, plus two more the
 * residuals forced:
 *
 * 6. **A WHOLE-RULE fence, not a per-key one.** The #1748 rows compared one
 *    nested item at a time, which is exactly why they missed the RULE-level
 *    divergences (`ExpirationInDays`, `NoncurrentVersionExpirationInDays`, the
 *    sent-but-unrecorded `Filter`). The rows here assert the whole recorded
 *    rule against the whole emitted one.
 * 7. **The arms that must NOT fold are pinned too**, with the reason. A fold
 *    that also folds a colliding singular, a refused value or a warned
 *    narrowing makes the comparison equal, so the provider is never called
 *    again and the warning STOPS.
 */

/** Drive an UPDATE and return the record + the readback for the same call. */
async function lifecycleRoundTrip(rules: Array<Record<string, unknown>>): Promise<{
  recorded: unknown;
  readback: unknown;
  effective: Record<string, unknown> | undefined;
}> {
  const properties = { BucketName: BUCKET, LifecycleConfiguration: { Rules: rules } };
  const { effective, lifecycleInput } = await update(properties);
  const recorded = at(effective, 'LifecycleConfiguration') ?? properties.LifecycleConfiguration;
  const readback = await readbackOf(
    'lifecycle',
    at(lifecycleInput, 'LifecycleConfiguration') as Record<string, unknown>
  );
  return { recorded, readback, effective };
}

describe('issue #1754: the legacy SINGULAR transition objects', () => {
  const singularCases = [
    {
      pluralKey: 'Transitions',
      singularKey: 'Transition',
      singular: { StorageClass: 'DEEP_ARCHIVE', TransitionInDays: 90 },
      plural: [{ StorageClass: 'GLACIER', TransitionInDays: 30 }],
    },
    {
      pluralKey: 'NoncurrentVersionTransitions',
      singularKey: 'NoncurrentVersionTransition',
      singular: { StorageClass: 'DEEP_ARCHIVE', TransitionInDays: 90 },
      plural: [{ StorageClass: 'GLACIER', TransitionInDays: 30 }],
    },
  ] as const;

  for (const { pluralKey, singularKey, singular, plural } of singularCases) {
    it(`merges a non-colliding ${singularKey} into ${pluralKey}, which is the only spelling readLifecycle emits`, async () => {
      const { recorded, readback } = await lifecycleRoundTrip([
        { Id: 'r1', Status: 'Enabled', Prefix: 'archive/', [pluralKey]: plural, [singularKey]: singular },
      ]);

      const rule = at(recorded, 'Rules', 0) as Record<string, unknown>;
      // REMOVED, not `undefined` — the drift walk sees a present-but-undefined key.
      expect(singularKey in rule).toBe(false);
      expect(rule[pluralKey]).toEqual([...plural, singular]);
      // The fence: the recorded rule IS what `readCurrentState` emits for the
      // configuration that was just sent.
      expect(at(readback, 'Rules', 0)).toEqual(rule);
    });

    it(`merges a ${singularKey} declared with NO plural sibling`, async () => {
      const { recorded, readback } = await lifecycleRoundTrip([
        { Id: 'r1', Status: 'Enabled', Prefix: 'archive/', [singularKey]: singular },
      ]);

      const rule = at(recorded, 'Rules', 0) as Record<string, unknown>;
      expect(singularKey in rule).toBe(false);
      expect(rule[pluralKey]).toEqual([singular]);
      expect(at(readback, 'Rules', 0)).toEqual(rule);
    });

    it(`folds the template side identically for ${singularKey}`, () => {
      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [
            { Id: 'r1', Status: 'Enabled', Prefix: 'archive/', [pluralKey]: plural, [singularKey]: singular },
          ],
        },
      });

      const rule = at(canonical, 'LifecycleConfiguration', 'Rules', 0) as Record<string, unknown>;
      expect(singularKey in rule).toBe(false);
      expect(rule[pluralKey]).toEqual([...plural, singular]);
    });

    it(`leaves a COLLIDING ${singularKey} alone on BOTH sides, so the wire's warning keeps firing`, async () => {
      // The decision this issue was split out for. `mergeLegacySingular` DROPS
      // the singular and WARNS on a StorageClass collision; folding both sides
      // identically would make the comparison equal, so `update()` would never
      // be called again and that warning would stop after one deploy — the
      // #1670 finding-3 concealment. Keeping both keys leaves the difference
      // visible instead.
      const colliding = { StorageClass: 'GLACIER', TransitionInDays: 90 };
      const rules = [
        { Id: 'r1', Status: 'Enabled', Prefix: 'archive/', [pluralKey]: plural, [singularKey]: colliding },
      ];
      const { recorded } = await lifecycleRoundTrip(rules);

      const rule = at(recorded, 'Rules', 0) as Record<string, unknown>;
      expect(rule[singularKey]).toEqual(colliding);
      expect(rule[pluralKey]).toEqual(plural);
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('storage class GLACIER')
      );

      const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: { Rules: rules },
      });
      expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, singularKey)).toEqual(colliding);
    });
  }

  it('runs the alias fold over a merged singular too, rather than only over the declared plural', async () => {
    // The singular can carry the SDK day/date spellings as well, so the merge
    // has to happen BEFORE the alias fold or a `Transition: {Days}` lands in
    // the plural array still spelled `Days`.
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'r1', Status: 'Enabled', Prefix: 'archive/', Transition: { Days: 90, StorageClass: 'GLACIER' } },
    ]);

    expect(at(recorded, 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionInDays: 90,
      StorageClass: 'GLACIER',
    });
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('leaves a non-object singular alone, exactly as mergeLegacySingular does', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [{ Id: 'r1', Status: 'Enabled', Prefix: 'archive/', Transition: 'GLACIER' }],
      },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Transition')).toBe('GLACIER');
  });
});

describe('issue #1755: the RULE-level lifecycle divergences', () => {
  it('records the WHOLE ordinary CDK-shaped rule as readLifecycle emits it', async () => {
    // The headline measurement: an ordinary CDK-shaped rule using NO cdkd
    // tolerance at all still disagreed with the readback on three keys.
    const { recorded, readback } = await lifecycleRoundTrip([
      {
        Id: 'cdk-rule',
        Status: 'Enabled',
        ExpirationInDays: 30,
        NoncurrentVersionExpirationInDays: 7,
        Transitions: [{ TransitionInDays: 90, StorageClass: 'GLACIER' }],
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 3 },
      },
    ]);

    expect(at(recorded, 'Rules', 0)).toEqual({
      Id: 'cdk-rule',
      Status: 'Enabled',
      ExpirationInDays: 30,
      NoncurrentVersionExpiration: { NoncurrentDays: 7 },
      Transitions: [{ TransitionInDays: 90, StorageClass: 'GLACIER' }],
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: 3 },
      Filter: { Prefix: '' },
    });
    // ...and the whole recorded rule is what the readback emits.
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('folds the template side to the same bag', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [{ Id: 'cdk-rule', ExpirationInDays: 30, NoncurrentVersionExpirationInDays: 7 }],
      },
    });

    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0)).toEqual({
      Id: 'cdk-rule',
      Status: 'Enabled',
      ExpirationInDays: 30,
      NoncurrentVersionExpiration: { NoncurrentDays: 7 },
      Filter: { Prefix: '' },
    });
  });

  it('moves a bare top-level Prefix under Filter when ANY rule forces the V2 form', async () => {
    // `useFilterForm` is decided across the WHOLE list, so a per-rule fold
    // cannot answer this — the second rule is what pushes the first into V2.
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'v1-ish', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 },
      { Id: 'scope-less', Status: 'Enabled', ExpirationInDays: 60 },
    ]);

    expect(at(recorded, 'Rules', 0, 'Filter')).toEqual({ Prefix: 'logs/' });
    expect('Prefix' in (at(recorded, 'Rules', 0) as Record<string, unknown>)).toBe(false);
    expect(at(recorded, 'Rules', 1, 'Filter')).toEqual({ Prefix: '' });
    expect(at(readback, 'Rules')).toEqual(at(recorded, 'Rules'));
  });

  it('leaves a V1 configuration completely alone — nothing moves when every rule is prefix-only', async () => {
    // The identity arm, and the vacuity guard for the row above: without it a
    // fold that ALWAYS built a Filter would look correct.
    const { recorded, readback, effective } = await lifecycleRoundTrip([
      { Id: 'a', Status: 'Enabled', Prefix: 'logs/', ExpirationInDays: 30 },
      { Id: 'b', Status: 'Enabled', Prefix: 'tmp/', ExpirationInDays: 60 },
    ]);

    expect(effective).toBeUndefined();
    expect(at(recorded, 'Rules', 0, 'Prefix')).toBe('logs/');
    expect(at(readback, 'Rules')).toEqual(at(recorded, 'Rules'));
  });

  it('moves rule-level TagFilters and ObjectSize* under Filter, which is where the readback emits them', async () => {
    const tagFilters = [{ Key: 'env', Value: 'prod' }];
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'tagged', Status: 'Enabled', TagFilters: tagFilters, ExpirationInDays: 30 },
      {
        Id: 'combined',
        Status: 'Enabled',
        Prefix: 'big/',
        ObjectSizeGreaterThan: 1024,
        ExpirationInDays: 60,
      },
    ]);

    expect(at(recorded, 'Rules', 0, 'Filter')).toEqual({ TagFilters: tagFilters });
    expect('TagFilters' in (at(recorded, 'Rules', 0) as Record<string, unknown>)).toBe(false);
    expect(at(recorded, 'Rules', 1, 'Filter')).toEqual({
      Prefix: 'big/',
      ObjectSizeGreaterThan: 1024,
    });
    expect(at(readback, 'Rules')).toEqual(at(recorded, 'Rules'));
  });

  it('records the ISO date the readback emits for an ExpirationDate', async () => {
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'dated', Status: 'Enabled', Prefix: 'x/', ExpirationDate: '2030-01-01' },
    ]);

    expect(at(recorded, 'Rules', 0, 'ExpirationDate')).toBe('2030-01-01T00:00:00.000Z');
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('folds the cdkd-only Expiration OBJECT onto the CFn scalars', async () => {
    // The applier accepts `Expiration` as a third source; the CFn `Rule`
    // definition has no such member, so recording it would put a spelling in
    // state that no template can declare.
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'obj', Status: 'Enabled', Prefix: 'x/', Expiration: { Days: 30 } },
    ]);

    const rule = at(recorded, 'Rules', 0) as Record<string, unknown>;
    expect('Expiration' in rule).toBe(false);
    expect(rule['ExpirationInDays']).toBe(30);
    expect(at(readback, 'Rules', 0)).toEqual(rule);
  });

  it('round-trips a marker-ONLY rule, whose Expiration exists solely to carry the flag', async () => {
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'markers', Status: 'Enabled', Prefix: 'markers/', ExpiredObjectDeleteMarker: true },
    ]);

    expect(at(recorded, 'Rules', 0, 'ExpiredObjectDeleteMarker')).toBe(true);
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('coerces a stringly-typed legacy NoncurrentVersionExpirationInDays exactly as the wire does', async () => {
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'legacy', Status: 'Enabled', Prefix: 'x/', NoncurrentVersionExpirationInDays: '365' },
    ]);

    expect(at(recorded, 'Rules', 0, 'NoncurrentVersionExpiration')).toEqual({
      NoncurrentDays: 365,
    });
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  // go-to-k/cdkd#8445: the modern object wins on the wire, so the scalar is a
  // respelling only when it names the same days; one naming OTHER days is
  // dropped by the wire and stays visible here.
  it.each([
    ['the same days', 30, false],
    ['other days', 7, true],
  ])('folds the legacy scalar beside the modern object naming %s', (_label, legacy, kept) => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'both',
            Status: 'Enabled',
            Prefix: 'x/',
            NoncurrentVersionExpirationInDays: legacy,
            NoncurrentVersionExpiration: { NoncurrentDays: 30 },
          },
        ],
      },
    });

    const rule = at(canonical, 'LifecycleConfiguration', 'Rules', 0) as Record<string, unknown>;
    expect('NoncurrentVersionExpirationInDays' in rule).toBe(kept);
    expect(rule['NoncurrentVersionExpiration']).toEqual({ NoncurrentDays: 30 });
  });

  it('drops a declared-but-EMPTY transition list, which the applier never sends', async () => {
    const { recorded, readback } = await lifecycleRoundTrip([
      {
        Id: 'empty',
        Status: 'Enabled',
        Prefix: 'x/',
        ExpirationInDays: 30,
        Transitions: [],
        NoncurrentVersionTransitions: [],
      },
    ]);

    const rule = at(recorded, 'Rules', 0) as Record<string, unknown>;
    expect('Transitions' in rule).toBe(false);
    expect('NoncurrentVersionTransitions' in rule).toBe(false);
    expect(at(readback, 'Rules', 0)).toEqual(rule);
  });

  it('supplies the defaulted-but-SENT Status, which AWS reports on every rule', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: [{ Id: 'r', Prefix: 'x/', ExpirationInDays: 1 }] },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Status')).toBe('Enabled');
  });

  it('leaves the WHOLE configuration alone when a rule is REFUSED', () => {
    // The Put is skipped for the whole configuration, so AWS keeps the previous
    // one; folding the desired side onto it would compare equal, `update()`
    // would never run, and the skip warning would stop.
    const rules = [
      { Id: 'ok', Status: 'Enabled', ExpirationInDays: 30 },
      { Id: 'bad', Status: null, ExpirationInDays: 60 },
    ];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(canonical['LifecycleConfiguration']).toEqual({ Rules: rules });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Filter')).toBeUndefined();
  });

  it('leaves the WHOLE configuration alone for a malformed Filter container', () => {
    const rules = [{ Id: 'bad', Status: 'Enabled', Filter: 'logs/' }];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(canonical['LifecycleConfiguration']).toEqual({ Rules: rules });
  });

  it('leaves an EMPTY Rules array alone — readLifecycle emits exactly that placeholder', () => {
    // Measured on the reverse-mapper, not assumed: `readLifecycle` answers
    // `{Rules: []}` for an unconfigured bucket (issue #1718), so the declared
    // placeholder ALREADY equals the readback and folding it would invent a
    // difference. The transition-list sibling above answers the OPPOSITE way
    // for exactly the same reason, measured the same way.
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: [] },
    });
    expect(canonical['LifecycleConfiguration']).toEqual({ Rules: [] });
  });

  it('leaves a rule-level ExpiredObjectDeleteMarker colliding with Days ALONE (measured)', () => {
    // S3 forbids combining the marker with Days/Date; the applier WARNS and
    // applies neither. Folding the marker away on both sides would stop that
    // difference being reported, so it is left visible until the template drops
    // one of the two declarations.
    const rules = [
      { Id: 'clash', Status: 'Enabled', Prefix: 'x/', ExpirationInDays: 30, ExpiredObjectDeleteMarker: true },
    ];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'ExpiredObjectDeleteMarker')).toBe(
      true
    );
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'ExpirationInDays')).toBe(30);
  });

  it('leaves an UNREADABLE rule-level ExpiredObjectDeleteMarker alone', () => {
    // `coerceCfnBoolean` answers `undefined`, the wire silently ignores it, and
    // nothing warns — so the difference is the user's only signal.
    const rules = [
      { Id: 'junk', Status: 'Enabled', Prefix: 'x/', ExpirationInDays: 30, ExpiredObjectDeleteMarker: { Ref: 'P' } },
    ];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'ExpiredObjectDeleteMarker')).toEqual(
      { Ref: 'P' }
    );
  });
});

describe('issue #1759: the notification EventBridge / empty-family residuals', () => {
  it('records the BOOLEAN for a stringly-typed EventBridgeEnabled, which is what the readback emits', async () => {
    const properties = {
      BucketName: BUCKET,
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: 'true' } },
    };
    const { effective, notificationInput } = await update(properties);

    expect(at(effective, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: true,
    });
    const sent = at(notificationInput, 'NotificationConfiguration') as Record<string, unknown>;
    const readback = await readbackOf('notification', sent);
    expect(at(readback, 'EventBridgeConfiguration')).toEqual(
      at(effective, 'NotificationConfiguration', 'EventBridgeConfiguration')
    );
  });

  it('records `false` for the stringly-typed disabled half too', async () => {
    // The vacuity guard for the row above: a fold that always answered `true`
    // would pass it.
    const { effective, notificationInput } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: 'FALSE' } },
    });

    expect(at(effective, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: false,
    });
    const sent = at(notificationInput, 'NotificationConfiguration') as Record<string, unknown>;
    const readback = await readbackOf('notification', sent);
    expect(at(readback, 'EventBridgeConfiguration')).toEqual({ EventBridgeEnabled: false });
  });

  it('folds the template side identically', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: 'true' } },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: true,
    });
  });

  it('folds a declared null block to the disabled boolean the wire sends', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { EventBridgeConfiguration: null },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: false,
    });
  });

  it('leaves an already-boolean block byte-for-byte alone', async () => {
    const { effective, notificationInput } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: { EventBridgeConfiguration: { EventBridgeEnabled: true } },
    });
    expect(notificationInput).toBeDefined();
    expect(effective).toBeUndefined();
  });

  it('leaves a REFUSED EventBridgeEnabled completely alone on the template side', () => {
    // No patch, and the key not dropped: the wire SKIPS the whole Put for it, so
    // folding would collapse the desired side onto the retained previous value
    // and the skip warning would stop.
    const block = { EventBridgeEnabled: { Ref: 'SomeParam' } };
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { EventBridgeConfiguration: block },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual(block);
  });

  it('retains the PREVIOUS notification configuration when the update-path Put is skipped', async () => {
    const previous = {
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Event: 's3:ObjectCreated:*' }],
      },
    };
    const result = await provider.update(
      'L',
      BUCKET,
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        NotificationConfiguration: {
          EventBridgeConfiguration: { EventBridgeEnabled: 'yes' },
        },
      },
      previous,
      { replayingState: true }
    );

    expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(0);
    expect(result.effectiveProperties?.['NotificationConfiguration']).toEqual(
      previous.NotificationConfiguration
    );
  });

  it('DROPS a declared-but-EMPTY notification family, which readNotification never emits', async () => {
    const properties = {
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Event: 's3:ObjectCreated:*' }],
        QueueConfigurations: [],
        LambdaConfigurations: [],
        EventBridgeConfiguration: { EventBridgeEnabled: false },
      },
    };
    const { effective, notificationInput } = await update(properties);

    const recorded = at(effective, 'NotificationConfiguration') as Record<string, unknown>;
    expect('QueueConfigurations' in recorded).toBe(false);
    expect('LambdaConfigurations' in recorded).toBe(false);
    // MEASURED, not assumed: `readNotification` emits a family only under
    // `resp.<Family>.length > 0`, so an unconfigured one comes back ABSENT —
    // the opposite of `readLifecycle`'s always-emitted `{Rules: []}`, which is
    // why the lifecycle placeholder is RECORDED (issue #1718) and this is not.
    const sent = at(notificationInput, 'NotificationConfiguration') as Record<string, unknown>;
    const readback = (await readbackOf('notification', sent)) as Record<string, unknown>;
    expect('QueueConfigurations' in readback).toBe(false);
    expect(recorded).toEqual(readback);
  });

  it('leaves a NON-array family alone rather than dropping it', () => {
    // The applier's `Array.isArray` gate skips it too, but it is MALFORMED:
    // dropping it would make the desired side compare equal and stop the
    // difference being reported.
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { TopicConfigurations: 'not-a-list' },
    });
    expect(at(canonical, 'NotificationConfiguration', 'TopicConfigurations')).toBe('not-a-list');
  });

  it('MEASURED: an absent EventBridge block stays absent from the record', async () => {
    // `readNotification` emits `EventBridgeConfiguration` unconditionally, so
    // the record IS one key short here. Deliberately not folded: nothing was
    // declared, so there is no spelling to normalize, and supplying the key
    // would record one the template does not have on EVERY
    // notification-configured bucket. #1430 already scopes that difference as a
    // one-time, self-clearing drift on the `properties`-fallback baseline.
    const { effective, notificationInput } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Event: 's3:ObjectCreated:*' }],
      },
    });

    expect(effective).toBeUndefined();
    const sent = at(notificationInput, 'NotificationConfiguration') as Record<string, unknown>;
    const readback = (await readbackOf('notification', sent)) as Record<string, unknown>;
    expect(readback['EventBridgeConfiguration']).toEqual({ EventBridgeEnabled: false });
  });
});

/**
 * The arms the first cut of these folds left unprobed — every one of them a case
 * where a REGRESSION would pass the rows above.
 *
 * The nullish rows are the sharpest and the reason this block exists: a
 * `??` / nullish default in a canonicalizer reads a DECLARED `null` as ABSENT and
 * folds the template onto the substituted value, which kills the provider's own
 * refusal — and every NON-nullish malformed fixture (`'yes'`, an array, an
 * unresolved intrinsic) passes happily against that bug. So each fold is probed
 * with a declared `null` specifically.
 */
describe('the declared-null and refusal arms of each fold', () => {
  const scoped = (extra: Record<string, unknown>) => ({
    Id: 'r1',
    Status: 'Enabled',
    Prefix: 'x/',
    ...extra,
  });
  const canonicalRule = (rules: Array<Record<string, unknown>>): Record<string, unknown> =>
    at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: { Rules: rules },
      }),
      'LifecycleConfiguration',
      'Rules',
      0
    ) as Record<string, unknown>;

  it('REFUSES a DECLARED-null EventBridgeEnabled rather than reading it as absent', async () => {
    // The #1751 trap, one property over. `coerceCfnBoolean(null)` is `undefined`,
    // so a guard narrowed to "declared AND non-null" would take the ABSENT branch
    // and ENABLE delivery on a live bucket — and `'yes'` would still refuse, so
    // the existing rows would not notice.
    await provider.update(
      'L',
      BUCKET,
      RESOURCE_TYPE,
      {
        BucketName: BUCKET,
        NotificationConfiguration: {
          EventBridgeConfiguration: { EventBridgeEnabled: null },
        },
      },
      { BucketName: BUCKET },
      { replayingState: true }
    );

    expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(0);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('EventBridgeEnabled must be a boolean')
    );
  });

  it('...and the twin leaves that same declared null completely alone', () => {
    const block = { EventBridgeEnabled: null };
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { EventBridgeConfiguration: block },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual(block);
  });

  it('REFUSES a non-null NON-OBJECT EventBridgeConfiguration container', async () => {
    // Issue #1759 asked for this arm to be a deliberate decision rather than a
    // side effect: pre-fix, `!isPlainObject(eb)` was the FIRST disjunct of the
    // enable gate, so a string container ENABLED delivery. It is now refused by
    // `configBooleanRefusal`'s container half, and #1430's usable-value polarity
    // (asserted on both integ phases) is untouched because a real boolean never
    // reaches this arm.
    await provider.update(
      'L',
      BUCKET,
      RESOURCE_TYPE,
      { BucketName: BUCKET, NotificationConfiguration: { EventBridgeConfiguration: 'true' } },
      { BucketName: BUCKET },
      { replayingState: true }
    );

    expect(sentCommands(PutBucketNotificationConfigurationCommand)).toHaveLength(0);
    expect(childLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('EventBridgeConfiguration must be an object')
    );
  });

  it('records the DEFAULT for a declared block with no EventBridgeEnabled key', () => {
    // CFn marks the member required, so a bare `{}` is an affirmative declaration
    // and the wire enables. The RECORD arm is separate from the wire arm and had
    // no row.
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: { EventBridgeConfiguration: {} },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: true,
    });
  });

  it('drops a stray key from the EventBridge block, which the readback never emits', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      NotificationConfiguration: {
        EventBridgeConfiguration: { EventBridgeEnabled: true, Junk: 1 },
      },
    });
    expect(at(canonical, 'NotificationConfiguration', 'EventBridgeConfiguration')).toEqual({
      EventBridgeEnabled: true,
    });
  });

  it.each([
    ['a declared null', null],
    ['a blank string', ''],
    ['an unresolved intrinsic', { Ref: 'P' }],
  ])(
    'leaves an UNREADABLE legacy NoncurrentVersionExpirationInDays (%s) alone',
    (_label, value) => {
      // `coerceCfnNumber` answers `undefined`, the wire sends NO
      // NoncurrentVersionExpiration at all, and nothing warns — so the difference
      // is the user's only signal.
      const rule = canonicalRule([scoped({ NoncurrentVersionExpirationInDays: value })]);
      expect(rule['NoncurrentVersionExpirationInDays']).toEqual(value);
      expect('NoncurrentVersionExpiration' in rule).toBe(false);
    }
  );

  it('leaves a MALFORMED NoncurrentVersionExpiration object beside the legacy scalar alone', () => {
    // The wire's `isPlainObject` test rejects it and falls through to the scalar,
    // so folding would REPLACE the malformed value with a well-formed one.
    const rule = canonicalRule([
      scoped({ NoncurrentVersionExpirationInDays: 7, NoncurrentVersionExpiration: 'junk' }),
    ]);
    expect(rule['NoncurrentVersionExpirationInDays']).toBe(7);
    expect(rule['NoncurrentVersionExpiration']).toBe('junk');
  });

  it.each([
    ['an invalid ExpirationDate string', { ExpirationDate: 'not-a-date' }],
    ['an invalid nested Expiration.Date', { Expiration: { Date: 'not-a-date' } }],
    ['a truthy non-shape Expiration', { Expiration: [1, 2] }],
    [
      'a non-boolean nested ExpiredObjectDeleteMarker',
      { Expiration: { Days: 30, ExpiredObjectDeleteMarker: 'true' } },
    ],
  ])('leaves an UNFOLDABLE expiration (%s) alone', (_label, extra) => {
    // Each of these is a shape the applier forwards verbatim (or would send as an
    // Invalid Date), so there is no effective value to claim AWS will report.
    const rule = canonicalRule([scoped(extra)]);
    for (const [key, value] of Object.entries(extra)) expect(rule[key]).toEqual(value);
  });

  it('DROPS a declared-null Expiration, which sends nothing at all', () => {
    const rule = canonicalRule([scoped({ Expiration: null })]);
    expect('Expiration' in rule).toBe(false);
    expect('ExpirationInDays' in rule).toBe(false);
  });

  it('folds a nested marker-ONLY Expiration onto the rule-level CFn spelling', () => {
    const rule = canonicalRule([scoped({ Expiration: { ExpiredObjectDeleteMarker: true } })]);
    expect('Expiration' in rule).toBe(false);
    expect(rule['ExpiredObjectDeleteMarker']).toBe(true);
  });

  it.each([
    ['a non-array Rules', 'not-a-list'],
    ['a non-object rule ELEMENT', ['junk']],
  ])('leaves the WHOLE configuration alone for %s', (_label, rules) => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules')).toEqual(rules);
  });

  it('leaves the WHOLE configuration alone for a malformed TagFilters container', () => {
    // The third of the applier's three guards; the `Filter` and `Status` arms are
    // fenced above and this one was not.
    const rules = [scoped({ TagFilters: 'not-a-list' })];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules')).toEqual(rules);
  });

  it('reads a declared-null TagFilters as NO ENTRIES, exactly as the wire does', () => {
    // `== null`, not `=== undefined`: the applier treats it as "no entries", so
    // the rule stays plain-prefix-only (V1) and the key is dropped because the
    // readback emits nothing for it.
    const rule = canonicalRule([scoped({ TagFilters: null, ExpirationInDays: 30 })]);
    expect('TagFilters' in rule).toBe(false);
    expect(rule['Prefix']).toBe('x/');
    expect('Filter' in rule).toBe(false);
  });

  it.each([
    ['ObjectSizeGreaterThan', 1024],
    ['ObjectSizeLessThan', 4096],
  ])('builds the single-component %s Filter arm', async (key, value) => {
    const { recorded, readback } = await lifecycleRoundTrip([
      { Id: 'sized', Status: 'Enabled', [key]: value, ExpirationInDays: 30 },
    ]);
    expect(at(recorded, 'Rules', 0, 'Filter')).toEqual({ [key]: value });
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('MEASURED: an AWS-GENERATED notification Id is NOT folded into the record', async () => {
    // Issue #1755's fourth bullet, measured rather than assumed. The applier
    // sends `Id: t['Id']`, so a template declaring none sends none; AWS generates
    // one and `readNotification` emits it. That is an AWS-COMPUTED value, which
    // belongs in `observedProperties` (captured by `readCurrentState`) and NOT in
    // `properties` — putting it there would make the DESIRED baseline drift from
    // the template and disable the #1160 absent-field removal derivation. It also
    // fails the #1643 "knowable at send time" test outright: the value does not
    // exist yet when the fold runs.
    const { effective, notificationInput } = await update({
      BucketName: BUCKET,
      NotificationConfiguration: {
        TopicConfigurations: [{ Topic: TOPIC_ARN, Event: 's3:ObjectCreated:*' }],
        EventBridgeConfiguration: { EventBridgeEnabled: false },
      },
    });

    // Nothing was folded — the declared item carries no Id and the record keeps none.
    const recordedItem = (at(effective, 'NotificationConfiguration', 'TopicConfigurations', 0) ??
      {}) as Record<string, unknown>;
    expect('Id' in recordedItem).toBe(false);

    // ...while the readback DOES emit the id AWS generated for it.
    const sent = at(notificationInput, 'NotificationConfiguration') as Record<string, unknown>;
    const withGeneratedId = {
      ...sent,
      TopicConfigurations: [{ ...(sent['TopicConfigurations'] as unknown[])[0]!, Id: 'aws-made' }],
    };
    const readback = await readbackOf('notification', withGeneratedId);
    expect(at(readback, 'TopicConfigurations', 0, 'Id')).toBe('aws-made');
  });
});

/**
 * The three divergences the CODE review found by comparing the fold, the wire
 * and the readback PER ITEM rather than per member — which is the same
 * unit-upgrade lesson one level down from the whole-rule fence above.
 */
describe('PR-review residuals: transition dates and junk list elements', () => {
  it('records the ISO TransitionDate the readback emits, not the declared spelling', async () => {
    // The blocker: the alias fold only RENAMED `Date` -> `TransitionDate`, while
    // the applier sends `new Date(...)` and `readLifecycle` emits
    // `.toISOString()`. Exactly the class `foldLifecycleExpiration` closes for
    // the RULE-level `ExpirationDate` one member over.
    const { recorded, readback } = await lifecycleRoundTrip([
      {
        Id: 'dated-transition',
        Status: 'Enabled',
        Prefix: 'x/',
        Transitions: [{ TransitionDate: '2030-01-01', StorageClass: 'GLACIER' }],
      },
    ]);

    expect(at(recorded, 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionDate: '2030-01-01T00:00:00.000Z',
      StorageClass: 'GLACIER',
    });
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('...through the SDK `Date` alias too, since the alias fold runs first', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'r',
            Status: 'Enabled',
            Prefix: 'x/',
            Transitions: [{ Date: '2030-01-01', StorageClass: 'GLACIER' }],
          },
        ],
      },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionDate: '2030-01-01T00:00:00.000Z',
      StorageClass: 'GLACIER',
    });
  });

  it('leaves an UNPARSEABLE TransitionDate alone — the wire sends an Invalid Date', () => {
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'r',
            Status: 'Enabled',
            Prefix: 'x/',
            Transitions: [{ TransitionDate: 'not-a-date', StorageClass: 'GLACIER' }],
          },
        ],
      },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionDate: 'not-a-date',
      StorageClass: 'GLACIER',
    });
  });

  it('drops a JUNK transition element the wire filters, with NO legacy singular present', async () => {
    // `mergeLegacySingular` filters the plural array unconditionally, so the
    // junk never reaches AWS. Keying the fold on the singular's presence made
    // the filtering depend on an unrelated key.
    const { recorded, readback } = await lifecycleRoundTrip([
      {
        Id: 'junky',
        Status: 'Enabled',
        Prefix: 'x/',
        Transitions: ['junk', { TransitionInDays: 30, StorageClass: 'GLACIER' }],
      },
    ]);

    expect(at(recorded, 'Rules', 0, 'Transitions')).toEqual([
      { TransitionInDays: 30, StorageClass: 'GLACIER' },
    ]);
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('drops the whole list when every element is junk — the wire sends none', () => {
    const rule = at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [{ Id: 'r', Status: 'Enabled', Prefix: 'x/', Transitions: ['junk'] }],
        },
      }),
      'LifecycleConfiguration',
      'Rules',
      0
    ) as Record<string, unknown>;
    expect('Transitions' in rule).toBe(false);
  });

  it('filters the junk even when a COLLIDING singular keeps the rule otherwise unfolded', () => {
    const rule = at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [
            {
              Id: 'r',
              Status: 'Enabled',
              Prefix: 'x/',
              Transitions: ['junk', { TransitionInDays: 30, StorageClass: 'GLACIER' }],
              Transition: { TransitionInDays: 90, StorageClass: 'GLACIER' },
            },
          ],
        },
      }),
      'LifecycleConfiguration',
      'Rules',
      0
    ) as Record<string, unknown>;
    // The collision keeps the singular visible...
    expect(rule['Transition']).toEqual({ TransitionInDays: 90, StorageClass: 'GLACIER' });
    // ...but the junk element still went nowhere.
    expect(rule['Transitions']).toEqual([{ TransitionInDays: 30, StorageClass: 'GLACIER' }]);
  });

  it('mirrors the wire TRUTHINESS test on a nested Expiration.Date', () => {
    // The applier reads `exp['Date'] ? new Date(...) : undefined`, so a falsy
    // date sends none; a presence test would record 1970-01-01.
    const rule = at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: {
          Rules: [{ Id: 'r', Status: 'Enabled', Prefix: 'x/', Expiration: { Days: 30, Date: 0 } }],
        },
      }),
      'LifecycleConfiguration',
      'Rules',
      0
    ) as Record<string, unknown>;
    expect('ExpirationDate' in rule).toBe(false);
    expect(rule['ExpirationInDays']).toBe(30);
  });

  it('leaves the WHOLE configuration alone when only SOME rule elements are objects', () => {
    // The vacuity hole the first probe of this arm exposed: with an
    // all-junk array `objectRules.length === 0` already short-circuits, so only
    // a MIXED array actually exercises the element-count guard.
    const rules = [{ Id: 'good', Status: 'Enabled', ExpirationInDays: 30 }, 'junk'];
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: rules },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules')).toEqual(rules);
  });
});

/**
 * The second review round's rows: the falsy-date defect, the TIMEZONE bound the
 * date fold now carries, and the marker / nested-date arms that had only their
 * negative twins.
 */
describe('second-round review: falsy dates, timezone determinism, marker arms', () => {
  const rule = (extra: Record<string, unknown>) => ({
    Id: 'r1',
    Status: 'Enabled',
    Prefix: 'x/',
    ...extra,
  });
  const canonicalRule = (extra: Record<string, unknown>): Record<string, unknown> =>
    at(
      provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
        LifecycleConfiguration: { Rules: [rule(extra)] },
      }),
      'LifecycleConfiguration',
      'Rules',
      0
    ) as Record<string, unknown>;

  it('leaves a FALSY TransitionDate alone rather than recording the epoch', async () => {
    // The defect: `cfnDateToIso(0)` answers `1970-01-01T00:00:00.000Z`, while the
    // applier's `(t['TransitionDate'] ?? t['Date']) ? new Date(...) : undefined`
    // sends NO date — so folding on PRESENCE manufactured exactly the permanent
    // phantom drift this fold exists to remove.
    const { recorded } = await lifecycleRoundTrip([
      rule({ Transitions: [{ TransitionDate: 0, StorageClass: 'GLACIER' }] }),
    ]);
    expect(at(recorded, 'Rules', 0, 'Transitions', 0)).toEqual({
      TransitionDate: 0,
      StorageClass: 'GLACIER',
    });
  });

  it('...and through the SDK Date alias, which the alias fold renames first', () => {
    const item = at(
      canonicalRule({ Transitions: [{ Date: 0, StorageClass: 'GLACIER' }] }),
      'Transitions',
      0
    );
    expect(item).toEqual({ TransitionDate: 0, StorageClass: 'GLACIER' });
  });

  const TZ_FOLDED = [
    ['a bare YYYY-MM-DD (spec-UTC)', '2030-01-01', '2030-01-01T00:00:00.000Z'],
    ['a Z-suffixed date-time', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z'],
    ['an offset-bearing date-time', '2030-01-01T09:00:00+09:00', '2030-01-01T00:00:00.000Z'],
    // Issue #5311: read as UTC, as CFn does, on the wire AND here.
    ['an offset-LESS ISO date-time', '2030-01-01T00:00:00', '2030-01-01T00:00:00.000Z'],
    ['an offset-less date-time with a space separator', '2030-01-01 00:00:00', '2030-01-01T00:00:00.000Z'],
    ['an offset-less date-time with a lowercase t', '2030-01-01t00:00', '2030-01-01T00:00:00.000Z'],
  ] as const;
  const TZ_LEFT_ALONE = [
    ['a non-ISO human date', 'Jan 1 2030'],
    ['a bare numeric string', '0'],
  ] as const;

  for (const [label, declared, iso] of TZ_FOLDED) {
    it(`folds ${label} on both date members`, () => {
      expect(canonicalRule({ ExpirationDate: declared })['ExpirationDate']).toBe(iso);
      expect(
        at(canonicalRule({ Transitions: [{ TransitionDate: declared, StorageClass: 'G' }] }), 'Transitions', 0, 'TransitionDate')
      ).toBe(iso);
    });
  }

  for (const [label, declared] of TZ_LEFT_ALONE) {
    it(`leaves ${label} ALONE, because its Date depends on the host timezone`, () => {
      // `canonicalizeDesiredProperties` is a DIFF-side pure function that runs
      // wherever the CLI runs, so a UTC runner and a JST laptop would fold the
      // same template to different ISO strings and manufacture a diff neither
      // machine can clear — strictly worse than the phantom drift being removed.
      expect(canonicalRule({ ExpirationDate: declared })['ExpirationDate']).toBe(declared);
      expect(
        at(canonicalRule({ Transitions: [{ TransitionDate: declared, StorageClass: 'G' }] }), 'Transitions', 0, 'TransitionDate')
      ).toBe(declared);
    });
  }

  it('folds the same template identically under a non-UTC TZ', () => {
    // The property that matters, asserted directly rather than inferred from the
    // regex: two hosts must agree. `process.env.TZ` is what `new Date` reads.
    const template = {
      LifecycleConfiguration: {
        Rules: [
          rule({
            ExpirationDate: '2030-01-01',
            Transitions: [
              { TransitionDate: '2030-01-01T09:00:00+09:00', StorageClass: 'G' },
              { TransitionDate: '2030-06-01T00:00:00', StorageClass: 'D' },
            ],
          }),
        ],
      },
    };
    const original = process.env.TZ;
    try {
      process.env.TZ = 'UTC';
      const utc = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, template);
      process.env.TZ = 'Asia/Tokyo';
      const jst = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, template);
      expect(JSON.stringify(jst)).toBe(JSON.stringify(utc));
      expect(JSON.stringify(jst)).toContain('"2030-06-01T00:00:00.000Z"');
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it('SENDS an offset-less date-time as UTC under a non-UTC TZ, and records what it sent (#5311)', async () => {
    // `new Date('2030-01-01T00:00:00')` is host-local: under JST it is
    // 2029-12-31T15:00Z, which S3 refuses (lifecycle dates must be midnight UTC)
    // and CFn never sends. The wire and the record must both read UTC.
    const original = process.env.TZ;
    try {
      process.env.TZ = 'Asia/Tokyo';
      const { recorded, readback } = await lifecycleRoundTrip([
        {
          Id: 'r1',
          Status: 'Enabled',
          Prefix: 'tz/',
          ExpirationDate: '2030-01-01T00:00:00',
          Transitions: [{ TransitionDate: '2029-06-01T00:00:00', StorageClass: 'GLACIER' }],
        },
      ]);
      const sent = at(readback, 'Rules', 0) as Record<string, unknown>;
      expect(sent['ExpirationDate']).toBe('2030-01-01T00:00:00.000Z');
      expect(at(sent, 'Transitions', 0, 'TransitionDate')).toBe('2029-06-01T00:00:00.000Z');
      expect(at(recorded, 'Rules', 0)).toEqual(sent);
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it('DROPS a rule-level ExpiredObjectDeleteMarker: false, which is never sent', async () => {
    // `false` is a legal synth and the applier only engages on TRUE, so AWS is
    // sent no marker and the readback emits none. Every other marker row uses
    // `true` / an intrinsic / the nested form.
    const { recorded, readback } = await lifecycleRoundTrip([
      rule({ ExpirationInDays: 30, ExpiredObjectDeleteMarker: false }),
    ]);
    const recordedRule = at(recorded, 'Rules', 0) as Record<string, unknown>;
    expect('ExpiredObjectDeleteMarker' in recordedRule).toBe(false);
    expect(recordedRule['ExpirationInDays']).toBe(30);
    expect(at(readback, 'Rules', 0)).toEqual(recordedRule);
  });

  it.each([
    ['true', true],
    ['false', false],
  ])('coerces a stringly-typed rule-level marker "%s" exactly as the wire does', (declared, coerced) => {
    const folded = canonicalRule({ ExpirationInDays: 30, ExpiredObjectDeleteMarker: declared });
    if (coerced) {
      // TRUE alongside a Days is the warned S3 conflict — left visible.
      expect(folded['ExpiredObjectDeleteMarker']).toBe(declared);
    } else {
      expect('ExpiredObjectDeleteMarker' in folded).toBe(false);
      expect(folded['ExpirationInDays']).toBe(30);
    }
  });

  it('coerces a stringly-typed marker on a marker-ONLY rule to the boolean AWS reports', async () => {
    const { recorded, readback } = await lifecycleRoundTrip([
      rule({ ExpiredObjectDeleteMarker: 'true' }),
    ]);
    expect(at(recorded, 'Rules', 0, 'ExpiredObjectDeleteMarker')).toBe(true);
    expect(at(readback, 'Rules', 0)).toEqual(at(recorded, 'Rules', 0));
  });

  it('folds a VALID nested Expiration.Date onto the rule-level CFn spelling', async () => {
    // The positive arm; only its falsy (`Date: 0`) and invalid (`'not-a-date'`)
    // twins existed.
    const { recorded, readback } = await lifecycleRoundTrip([
      rule({ Expiration: { Date: '2030-01-01' } }),
    ]);
    const recordedRule = at(recorded, 'Rules', 0) as Record<string, unknown>;
    expect('Expiration' in recordedRule).toBe(false);
    expect(recordedRule['ExpirationDate']).toBe('2030-01-01T00:00:00.000Z');
    expect(at(readback, 'Rules', 0)).toEqual(recordedRule);
  });
});

describe('go-to-k/cdkd#3515: lifecycle rule fold identity test (deepSameValue)', () => {
  // go-to-k/cdkd#3515 (s3-bucket-provider `deepSameValue`): the object arm
  // tested `key in b`, which answers TRUE for `__proto__` on every plain object.
  // A JSON-parsed `Filter` carrying an own `__proto__: {}` key was then compared
  // against `b['__proto__']` — Object.prototype, zero own keys — which read as
  // equal to `{}`. So the rebuilt `Filter: {Prefix: ''}` the wire sends compared
  // SAME as the declared `Filter`, and `effectiveLifecycleRule` returned the
  // ORIGINAL rule: the template side kept a Filter the readback never emits.
  it('folds a Filter carrying only an own __proto__ key onto the sent Filter {Prefix: ""}', () => {
    const declaredRule = {
      Id: 'r1',
      Status: 'Enabled',
      ExpirationInDays: 30,
      Filter: JSON.parse('{"__proto__": {}}') as Record<string, unknown>,
    };
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: [declaredRule] },
    });
    const filter = at(canonical, 'LifecycleConfiguration', 'Rules', 0, 'Filter') as Record<
      string,
      unknown
    >;
    expect(Object.keys(filter)).toEqual(['Prefix']);
    expect(filter['Prefix']).toBe('');
  });

  // Negative control (#3515): an own `__proto__` key the fold leaves in place
  // (a rule-level one is carried by the spread) is on BOTH sides of the
  // identity test, so an already-canonical rule is returned AS IS. An own-key
  // test that over-answers for prototype-member names reports it changed and
  // returns the rebuilt copy instead.
  it('returns an already-canonical rule carrying an own __proto__ key by identity', () => {
    const declaredRule = JSON.parse(
      '{"Id":"r1","Status":"Enabled","ExpirationInDays":30,"Filter":{"Prefix":"logs/"},"__proto__":{}}'
    ) as Record<string, unknown>;
    expect(Object.hasOwn(declaredRule, '__proto__')).toBe(true);
    const canonical = provider.canonicalizeDesiredProperties(RESOURCE_TYPE, {
      LifecycleConfiguration: { Rules: [declaredRule] },
    });
    expect(at(canonical, 'LifecycleConfiguration', 'Rules', 0)).toBe(declaredRule);
  });
});
