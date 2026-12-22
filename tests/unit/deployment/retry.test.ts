import { describe, it, expect, vi } from 'vite-plus/test';
import {
  withRetry,
  IAM_PROPAGATION_INITIAL_DELAY_MS,
  IAM_PROPAGATION_MAX_DELAY_MS,
  IAM_PROPAGATION_MAX_RETRIES,
  NAME_COOLDOWN_INITIAL_DELAY_MS,
  NAME_COOLDOWN_MAX_DELAY_MS,
  NAME_COOLDOWN_TOTAL_BUDGET_MS,
} from '../../../src/deployment/retry.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

describe('withRetry - Lambda CapacityProvider propagation sequence (#3227)', () => {
  const ROLE_WORDING =
    "CREATE failed for Provider2281708E: The operator role is invalid or doesn't have " +
    'sufficient permissions. (Service: Lambda, Status Code: 400)';
  const SG_WORDING =
    'CREATE failed for Provider2281708E: One or more security group IDs are invalid. ' +
    'Check that the IDs are correct and try again. (Service: Lambda, Status Code: 400)';
  // Verbatim AWS wording (ids replaced); do not paraphrase.
  const EC2_WORDING =
    'CREATE failed for SpareProvider8B33A338: The operator role ' +
    'arn:aws:iam::123456789012:role/CdkdLmiCapacityProviderExample-SpareProviderOperatorRole6345D27C ' +
    "doesn't have permission to perform ec2:DescribeSecurityGroups on the capacity provider. " +
    'Grant the operator role ec2:DescribeSecurityGroups permission and try again. ' +
    '(Service: Lambda, Status Code: 400)';

  it('rides the probe sequence -- role, role, ec2:DescribeSecurityGroups, SUCCESS', async () => {
    const sequence = [ROLE_WORDING, ROLE_WORDING, EC2_WORDING];
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      const message = sequence[calls++];
      if (message !== undefined) throw new Error(message);
      return 'ok';
    });
    await expect(withRetry(op, 'SpareProvider8B33A338', { sleep: () => Promise.resolve() })).resolves.toBe(
      'ok'
    );
    expect(op).toHaveBeenCalledTimes(4);
  });

  it('retries a create that fails with the security-group wording on the FIRST attempt', async () => {
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error(SG_WORDING);
      return 'ok';
    });
    await expect(withRetry(op, 'Provider2281708E', { sleep: () => Promise.resolve() })).resolves.toBe(
      'ok'
    );
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('keeps retrying when the role wording is FOLLOWED by the security-group wording', async () => {
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new Error(ROLE_WORDING);
      if (calls === 2) throw new Error(SG_WORDING);
      return 'ok';
    });
    await expect(withRetry(op, 'Provider2281708E', { sleep: () => Promise.resolve() })).resolves.toBe(
      'ok'
    );
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('still TERMINATES on the dense budget when the security-group wording persists', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error(SG_WORDING));
    await expect(
      withRetry(op, 'Provider2281708E', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow('One or more security group IDs are invalid');
    expect(op).toHaveBeenCalledTimes(IAM_PROPAGATION_MAX_RETRIES + 1);

    // Sum the sleeps, not `sleeps.length`: interruptible backoff slices one delay into several
    // `sleep` calls.
    const expectedTotalMs = Array.from({ length: IAM_PROPAGATION_MAX_RETRIES }, (_, i) =>
      Math.min(IAM_PROPAGATION_INITIAL_DELAY_MS * 2 ** i, IAM_PROPAGATION_MAX_DELAY_MS)
    ).reduce((a, b) => a + b, 0);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(expectedTotalMs);
    expect(expectedTotalMs).toBe(47_750);
    expect(sleeps[0]).toBe(IAM_PROPAGATION_INITIAL_DELAY_MS);
  });
});

describe('withRetry', () => {
  it('returns the operation result when it succeeds on first try', async () => {
    const op = vi.fn().mockResolvedValue('ok');
    const result = await withRetry(op, 'MyResource', { sleep: () => Promise.resolve() });
    expect(result).toBe('ok');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('rethrows non-retryable errors immediately without retrying', async () => {
    const op = vi.fn().mockRejectedValue(new Error('InvalidParameterValue'));
    await expect(
      withRetry(op, 'MyResource', { sleep: () => Promise.resolve() })
    ).rejects.toThrow('InvalidParameterValue');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('retries transient IAM-propagation failures and eventually succeeds', async () => {
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) {
        throw new Error('The role defined for the function cannot be assumed by Lambda.');
      }
      return 'ok';
    });
    const result = await withRetry(op, 'MyResource', { sleep: () => Promise.resolve() });
    expect(result).toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('uses exponential backoff starting at 1s by default (1s, 2s, 4s, ...)', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(
      new Error('The role defined for the function cannot be assumed by Lambda.')
    );
    await expect(
      withRetry(op, 'MyResource', {
        maxRetries: 4,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow();
    // Delays are slept in 1000ms chunks: 1+2+4+8 = 15 calls before the 5th attempt rethrows.
    expect(sleeps).toHaveLength(15);
    expect(sleeps.every((ms) => ms === 1000)).toBe(true);
    expect(op).toHaveBeenCalledTimes(5);
  });

  it('caps the per-retry delay at maxDelayMs (default 8s)', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error('cannot be assumed'));
    await expect(
      withRetry(op, 'MyResource', {
        maxRetries: 6,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow();
    expect(sleeps).toHaveLength(31);
    expect(op).toHaveBeenCalledTimes(7);
  });

  it('respects a custom maxDelayMs', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error('cannot be assumed'));
    await expect(
      withRetry(op, 'MyResource', {
        maxRetries: 4,
        maxDelayMs: 2_000,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow();
    expect(sleeps).toHaveLength(7);
  });

  it('respects a custom initialDelayMs and maxRetries', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error('DependencyViolation'));
    await expect(
      withRetry(op, 'MyResource', {
        maxRetries: 2,
        initialDelayMs: 5_000,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow();
    expect(sleeps).toHaveLength(13);
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('aborts mid-sleep if isInterrupted() returns true', async () => {
    const op = vi.fn().mockRejectedValue(new Error('DependencyViolation'));
    let calls = 0;
    await expect(
      withRetry(op, 'MyResource', {
        sleep: () => Promise.resolve(),
        isInterrupted: () => {
          calls++;
          return calls > 0;
        },
        onInterrupted: () => new Error('SIGINT'),
      })
    ).rejects.toThrow('SIGINT');
    expect(op).toHaveBeenCalledTimes(1);
  });

  it('logs each retry attempt via the supplied logger', async () => {
    const debug = vi.fn();
    const op = vi
      .fn()
      .mockRejectedValueOnce(new Error('DependencyViolation'))
      .mockResolvedValueOnce('ok');
    await withRetry(op, 'MyResource', {
      sleep: () => Promise.resolve(),
      logger: { debug },
    });
    expect(debug).toHaveBeenCalledTimes(1);
    expect(debug.mock.calls[0]?.[0]).toMatch(/Retrying MyResource in 1s/);
  });

  it('rethrows the last error after exhausting maxRetries', async () => {
    const op = vi.fn().mockRejectedValue(new Error('cannot be assumed'));
    await expect(
      withRetry(op, 'MyResource', {
        maxRetries: 2,
        sleep: () => Promise.resolve(),
      })
    ).rejects.toThrow('cannot be assumed');
    expect(op).toHaveBeenCalledTimes(3);
  });
});

describe('withRetry IAM-propagation cadence', () => {
  const delaysFrom = (debug: ReturnType<typeof vi.fn>): number[] =>
    debug.mock.calls.map((call) => {
      const m = /Retrying \S+ in ([\d.]+)s/.exec(String(call[0]));
      return Number(m?.[1]);
    });

  it('uses the dense sub-second schedule for an IAM-propagation error', async () => {
    const debug = vi.fn();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      // The exact EC2 wire message; do not paraphrase.
      if (calls < 6) {
        throw new Error(
          "Value (BenchEc2-Instance1InstanceProfileC04770B7) for parameter iamInstanceProfile.name is invalid. Invalid IAM Instance Profile name"
        );
      }
      return 'ok';
    });

    const result = await withRetry(op, 'Instance1', {
      sleep: () => Promise.resolve(),
      logger: { debug },
    });

    expect(result).toBe('ok');
    expect(delaysFrom(debug)).toEqual([0.25, 0.5, 1, 2, 2]);
  });

  it('keeps the generic exponential schedule for a non-propagation transient error', async () => {
    const debug = vi.fn();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 6) {
        throw new Error('Rate exceeded. Ensure you have the high-throughput setting enabled');
      }
      return 'ok';
    });

    const result = await withRetry(op, 'Param1', {
      sleep: () => Promise.resolve(),
      logger: { debug },
    });

    expect(result).toBe('ok');
    expect(delaysFrom(debug)).toEqual([1, 2, 4, 8, 8]);
  });

  it('keeps the generic schedule for a throttle raised by error NAME (no message match)', async () => {
    const debug = vi.fn();
    const throttle = Object.assign(new Error('Too many requests for this account'), {
      name: 'ThrottlingException',
    });
    const op = vi.fn().mockRejectedValueOnce(throttle).mockResolvedValueOnce('ok');

    await withRetry(op, 'Param1', { sleep: () => Promise.resolve(), logger: { debug } });

    expect(delaysFrom(debug)).toEqual([1]);
  });

  it('re-classifies per attempt: a throttle hit mid-propagation backs off exponentially', async () => {
    const debug = vi.fn();
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new Error('Invalid IAM Instance Profile name');
      if (calls === 2) throw new Error('Rate exceeded');
      if (calls === 3) throw new Error('Invalid IAM Instance Profile name');
      return 'ok';
    });

    await withRetry(op, 'Instance1', { sleep: () => Promise.resolve(), logger: { debug } });

    expect(delaysFrom(debug)).toEqual([0.25, 2, 1]);
  });

  it('does not shrink the propagation retry window (total sleep >= the generic 47s budget)', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error('Invalid IAM Instance Profile name'));

    await expect(
      withRetry(op, 'Instance1', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow(/Invalid IAM Instance Profile/);

    const totalMs = sleeps.reduce((a, b) => a + b, 0);
    expect(totalMs).toBe(47_750);
    expect(totalMs).toBeGreaterThanOrEqual(47_000);
    expect(op).toHaveBeenCalledTimes(27);
  });

  it('an interleaved non-propagation transient does NOT collapse the propagation budget', async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      // The 9th call lands one past the generic 8-retry ceiling.
      if (calls === 9) throw new Error('Rate exceeded');
      throw new Error('Invalid IAM Instance Profile name');
    });

    await expect(
      withRetry(op, 'Instance1', {
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
      })
    ).rejects.toThrow(/Invalid IAM Instance Profile/);

    expect(op).toHaveBeenCalledTimes(27);

    const totalMs = sleeps.reduce((a, b) => a + b, 0);
    expect(totalMs).toBe(47_750 - 2_000 + 8_000);
  });

  it('a sequence that NEVER sees a propagation error keeps the generic 8-retry budget', async () => {
    const op = vi.fn().mockRejectedValue(new Error('Rate exceeded'));

    await expect(
      withRetry(op, 'Param1', { sleep: () => Promise.resolve() })
    ).rejects.toThrow('Rate exceeded');

    expect(op).toHaveBeenCalledTimes(9);
  });

  it('honours an explicit caller schedule even for a propagation error', async () => {
    const debug = vi.fn();
    const op = vi.fn().mockRejectedValue(new Error('Invalid IAM Instance Profile name'));

    await expect(
      withRetry(op, 'Instance1', {
        maxRetries: 3,
        initialDelayMs: 5_000,
        sleep: () => Promise.resolve(),
        logger: { debug },
      })
    ).rejects.toThrow();

    expect(delaysFrom(debug)).toEqual([5, 8, 8]);
    expect(op).toHaveBeenCalledTimes(4);
  });

  it('honours an explicit maxRetries alone (no dense-schedule budget extension)', async () => {
    const op = vi.fn().mockRejectedValue(new Error('cannot be assumed'));

    await expect(
      withRetry(op, 'Fn1', { maxRetries: 2, sleep: () => Promise.resolve() })
    ).rejects.toThrow('cannot be assumed');

    expect(op).toHaveBeenCalledTimes(3);
  });

  it('still rethrows a non-retryable error on the propagation path', async () => {
    const op = vi.fn().mockRejectedValue(new Error('ValidationError: image id is malformed'));
    await expect(
      withRetry(op, 'Instance1', { sleep: () => Promise.resolve() })
    ).rejects.toThrow('ValidationError');
    expect(op).toHaveBeenCalledTimes(1);
  });
});

describe('withRetry isRetryable override', () => {
  it('retries an error shape the shared transient table excludes', async () => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw new Error('thing already exists');
        return 'ok';
      },
      'Res',
      {
        maxRetries: 5,
        initialDelayMs: 1,
        maxDelayMs: 1,
        sleep: async () => {},
        isRetryable: (message) => /already exists/i.test(message),
      }
    );
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('the override REPLACES the default classifier (transient errors are not retried unless matched)', async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          // 'trust policy' is in the shared transient table, but the override only accepts
          // 'already exists'.
          throw new Error('trust policy propagation');
        },
        'Res',
        {
          maxRetries: 5,
          initialDelayMs: 1,
          maxDelayMs: 1,
          sleep: async () => {},
          isRetryable: (message) => /already exists/i.test(message),
        }
      )
    ).rejects.toThrow(/trust policy/);
    expect(attempts).toBe(1);
  });
});

describe('withRetry honors the non-retryable marker (issue #1778)', () => {
  it('surfaces a marked error after ONE attempt even when a custom classifier says retry', async () => {
    const alwaysRetry = vi.fn().mockReturnValue(true);
    const op = vi.fn().mockRejectedValue(markNonRetryable(new Error('deliberate refusal')));

    await expect(
      withRetry(op, 'MyResource', {
        sleep: () => Promise.resolve(),
        isRetryable: alwaysRetry,
      })
    ).rejects.toThrow('deliberate refusal');

    expect(op).toHaveBeenCalledTimes(1);
    expect(alwaysRetry).not.toHaveBeenCalled();
  });

  it('INVERTED CONTROL — the same custom classifier still retries an UNMARKED error', async () => {
    const alwaysRetry = vi.fn().mockReturnValue(true);
    let calls = 0;
    const op = vi.fn().mockImplementation(async () => {
      calls++;
      if (calls < 3) throw new Error('deliberate refusal');
      return 'ok';
    });

    const result = await withRetry(op, 'MyResource', {
      sleep: () => Promise.resolve(),
      isRetryable: alwaysRetry,
    });

    expect(result).toBe('ok');
    expect(op).toHaveBeenCalledTimes(3);
    expect(alwaysRetry).toHaveBeenCalled();
  });

  it('surfaces a marked error after ONE attempt on the DEFAULT classifier path too', async () => {
    // The message matches a retryable pattern, so only the marker can make it terminal.
    const op = vi.fn().mockRejectedValue(markNonRetryable(new Error('DependencyViolation')));

    await expect(
      withRetry(op, 'MyResource', { sleep: () => Promise.resolve() })
    ).rejects.toThrow('DependencyViolation');

    expect(op).toHaveBeenCalledTimes(1);
  });

  it('finds the marker on a wrapped cause, not only on the thrown error', async () => {
    const inner = markNonRetryable(new Error('inner refusal'));
    const op = vi.fn().mockRejectedValue(new Error('DependencyViolation', { cause: inner }));

    await expect(
      withRetry(op, 'MyResource', { sleep: () => Promise.resolve() })
    ).rejects.toThrow('DependencyViolation');

    expect(op).toHaveBeenCalledTimes(1);
  });
});

describe('withRetry does not burn the backoff on ResourceUpdateNotSupportedError (issue #1838)', () => {
  const LOGICAL_ID = 'MyDependencyViolationSub';

  it('rejects after exactly ONE attempt with ZERO sleeps', async () => {
    const slept: number[] = [];
    const op = vi
      .fn()
      .mockRejectedValue(new ResourceUpdateNotSupportedError('AWS::Lambda::LayerVersion', LOGICAL_ID));

    await expect(
      withRetry(op, LOGICAL_ID, {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      })
    ).rejects.toBeInstanceOf(ResourceUpdateNotSupportedError);

    expect(op).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it('CONTROL: the same message UNMARKED still burns the full default schedule', async () => {
    const slept: number[] = [];
    const message = new ResourceUpdateNotSupportedError('AWS::Lambda::LayerVersion', LOGICAL_ID)
      .message;
    const op = vi.fn().mockRejectedValue(new Error(message));

    await expect(
      withRetry(op, LOGICAL_ID, {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      })
    ).rejects.toThrow(message);

    expect(op).toHaveBeenCalledTimes(9);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(40_000);
  });
});

describe('withRetry rides a NAME COOLDOWN on its own grid (issue #2116)', () => {
  const COOLDOWN = 'You must wait 60 seconds after deleting a queue before you can create another with the same name.';
  const GENERIC_TRANSIENT = 'Schema is currently being altered';

  /**
   * Delays are summed between `operation` calls, not read from the log, which could disagree with
   * the real sleeps.
   */
  const drivePerAttempt = async (message: string): Promise<number[]> => {
    const events: Array<number | 'call'> = [];
    const op = vi.fn().mockImplementation(async () => {
      events.push('call');
      throw new Error(message);
    });
    await withRetry(op, 'MyResource', {
      sleep: (ms) => {
        events.push(ms);
        return Promise.resolve();
      },
    }).catch(() => undefined);
    const perAttempt: number[] = [];
    let acc = 0;
    let seenCall = false;
    for (const e of events) {
      if (e === 'call') {
        if (seenCall) perAttempt.push(acc);
        acc = 0;
        seenCall = true;
      } else {
        acc += e;
      }
    }
    if (seenCall) perAttempt.push(acc);
    return perAttempt.filter((d) => d > 0);
  };

  it('climbs 2s/4s/8s then holds at 10s — the SHAPE, not just the sum', async () => {
    expect(await drivePerAttempt(COOLDOWN)).toEqual([
      2_000, 4_000, 8_000, 10_000, 10_000, 10_000, 10_000, 10_000,
    ]);
  });

  it('CONTROL: the generic class keeps its own SHAPE too', async () => {
    expect(await drivePerAttempt(GENERIC_TRANSIENT)).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000, 8_000, 8_000, 8_000,
    ]);
  });

  it('spends the full 64s budget, which COVERS the 60s window SQS names', async () => {
    const perAttempt = await drivePerAttempt(COOLDOWN);
    const total = perAttempt.reduce((a, b) => a + b, 0);
    expect(total).toBe(NAME_COOLDOWN_TOTAL_BUDGET_MS);
    expect(total).toBeGreaterThanOrEqual(60_000);
    expect(NAME_COOLDOWN_TOTAL_BUDGET_MS).toBe(
      NAME_COOLDOWN_INITIAL_DELAY_MS +
        NAME_COOLDOWN_INITIAL_DELAY_MS * 2 +
        NAME_COOLDOWN_INITIAL_DELAY_MS * 4 +
        NAME_COOLDOWN_MAX_DELAY_MS * 5
    );
  });

  it('CONTROL: the generic transient class still totals 47s', async () => {
    const perAttempt = await drivePerAttempt(GENERIC_TRANSIENT);
    expect(perAttempt.reduce((a, b) => a + b, 0)).toBe(47_000);
  });

  it('the two classes differ in the GRID, not in the attempt count', async () => {
    const cooldownOp = vi.fn().mockRejectedValue(new Error(COOLDOWN));
    const genericOp = vi.fn().mockRejectedValue(new Error(GENERIC_TRANSIENT));
    const noSleep = (): Promise<void> => Promise.resolve();
    await withRetry(cooldownOp, 'A', { sleep: noSleep }).catch(() => undefined);
    await withRetry(genericOp, 'B', { sleep: noSleep }).catch(() => undefined);
    expect(cooldownOp).toHaveBeenCalledTimes(9);
    expect(genericOp).toHaveBeenCalledTimes(9);
  });

  it('a caller that passed its own schedule keeps it verbatim', async () => {
    const sleeps: number[] = [];
    const op = vi.fn().mockRejectedValue(new Error(COOLDOWN));
    await withRetry(op, 'MyResource', {
      maxRetries: 2,
      initialDelayMs: 5_000,
      maxDelayMs: 5_000,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    }).catch(() => undefined);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect(op).toHaveBeenCalledTimes(3);
  });

  it('SAYS it exhausted the budget instead of rethrowing in silence', async () => {
    const warn = vi.fn();
    const op = vi.fn().mockRejectedValue(new Error(COOLDOWN));
    await withRetry(op, 'MyQueue', {
      sleep: () => Promise.resolve(),
      logger: { debug: () => undefined, warn },
    }).catch(() => undefined);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0]?.[0] as string;
    expect(line).toContain('MyQueue: gave up after');
    expect(line).toContain('8 name-cooldown retries over 64.00s');
    expect(line).toContain('(the full name-cooldown budget)');
  });

  const giveUpLine = async (messages: string[]): Promise<string> => {
    const warn = vi.fn();
    let i = 0;
    const op = vi.fn().mockImplementation(async () => {
      const m = messages[Math.min(i++, messages.length - 1)] as string;
      throw new Error(m);
    });
    await withRetry(op, 'MyQueue', {
      sleep: () => Promise.resolve(),
      logger: { debug: () => undefined, warn },
    }).catch(() => undefined);
    return (warn.mock.calls[0]?.[0] as string | undefined) ?? '';
  };

  it('says "1 name-cooldown retry" in the SINGULAR, and claims no budget', async () => {
    const line = await giveUpLine([COOLDOWN, 'InvalidParameterValue: nope']);
    expect(line).toContain('1 name-cooldown retry over 2.00s');
    expect(line).not.toContain('retries over');
    expect(line).not.toContain('(the full name-cooldown budget)');
  });

  it('does not claim the full budget for ONE cooldown retry in a mixed sequence', async () => {
    const line = await giveUpLine([COOLDOWN, GENERIC_TRANSIENT]);
    expect(line).toContain('1 name-cooldown retry over 2.00s');
    expect(line).not.toContain('(the full name-cooldown budget)');
  });

  it('does not claim the full budget when an IAM-propagation latch extends the loop', async () => {
    const line = await giveUpLine([
      COOLDOWN,
      COOLDOWN,
      COOLDOWN,
      'The role defined for the function cannot be assumed by Lambda.',
    ]);
    expect(line).toContain('3 name-cooldown retries over 14.00s');
    expect(line).not.toContain('(the full name-cooldown budget)');
    expect(line).toContain('IAM-propagation');
    expect(line).toContain('(the full propagation budget)');
  });
});


describe('withRetry survives a rejection String() cannot convert (go-to-k/cdkd#3348)', () => {
  it('rethrows the ORIGINAL value, not a TypeError from stringifying it', async () => {
    for (const hostile of [
      Object.create(null) as object,
      { toString: null },
      {
        toString() {
          throw new Error('hostile toString');
        },
      },
    ]) {
      expect(() => String(hostile)).toThrow();

      const op = vi.fn().mockRejectedValue(hostile);
      await expect(
        withRetry(op, 'MyResource', { sleep: () => Promise.resolve() })
      ).rejects.toBe(hostile);
      expect(op).toHaveBeenCalledTimes(1);
    }
  });
});
