import { describe, expect, it } from 'vite-plus/test';
import { redactedDockerCause } from '../../../src/utils/docker-cmd.js';
import {
  isMarkedNonRetryable,
  isThrottlingError,
  isTransientServerError,
  markNonRetryable,
} from '../../../src/deployment/retryable-errors.js';
import { AssetError } from '../../../src/utils/error-handler.js';

/**
 * Fixtures mirror spawnStreaming's error (stderr, stdout, exitCode only). ARGS keeps a `-e`
 * secret, though no real argv has one, to exercise redaction.
 */
const SECRET = 'hunter2-SUPER-SECRET-VALUE';
const ARGS = ['run', '-e', `DB_PASSWORD=${SECRET}`, '--rm', 'my-image'];

interface SpawnErrorShape extends Error {
  stderr?: string;
  stdout?: string;
  exitCode?: number | null;
}

/** stderr must carry the secret, so that adding `stderr` to CLASSIFICATION_FIELDS fails a test. */
function spawnFailure(stderrText: string): SpawnErrorShape {
  const err = new Error(stderrText) as SpawnErrorShape;
  err.stderr = stderrText;
  err.stdout = '';
  err.exitCode = 125;
  return err;
}

function spawnFailureEchoingArgv(): SpawnErrorShape {
  return spawnFailure(
    `docker: invalid reference format\nwhile running: docker ${ARGS.join(' ')}\nunauthorized`
  );
}

describe('redactedDockerCause', () => {
  it('keeps the secret argv value out of the cause message', () => {
    const cause = redactedDockerCause(spawnFailureEchoingArgv(), ARGS);
    expect(cause).toBeInstanceOf(Error);
    expect(cause?.message).not.toContain(SECRET);
    expect(cause?.message).toContain('DB_PASSWORD');
  });

  it('keeps the secret out of EVERY field a printer or a chain-walker reads', () => {
    const cause = redactedDockerCause(spawnFailureEchoingArgv(), ARGS) as Error &
      Record<string, unknown>;
    // cli/index.ts prints the chain with util.inspect, which shows own enumerable props; the
    // spread models that.
    expect(JSON.stringify({ ...cause, message: cause.message, stack: cause.stack })).not.toContain(
      SECRET
    );
    expect(cause.stack ?? '').not.toContain(SECRET);
    expect(cause.cause).toBeUndefined();
    expect(
      cause.stderr,
      'the cause carries raw `stderr`, which holds the un-redacted argv the message just masked'
    ).toBeUndefined();
    expect(
      cause.stdout,
      'the cause carries raw `stdout`, which holds the un-redacted argv the message just masked'
    ).toBeUndefined();
  });

  it('preserves `exitCode`, which is the only classification the real error has', () => {
    const cause = redactedDockerCause(spawnFailure('denied'), ARGS) as Error &
      Record<string, unknown>;
    expect(
      cause.exitCode,
      "the cause dropped docker's exit status; `CLASSIFICATION_FIELDS` no longer carries " +
        "`exitCode`, which is the ONLY classification-bearing field spawnStreaming's SpawnError " +
        'sets.'
    ).toBe(125);
    expect(cause.name).toBe('Error');
  });

  it('still carries an SDK-shaped error’s fields, for a caller that has one', () => {
    const err = new Error('throttled') as Error & Record<string, unknown>;
    err.name = 'ThrottlingException';
    err.$metadata = { httpStatusCode: 429 };
    const cause = redactedDockerCause(err, ARGS) as Error & Record<string, unknown>;
    expect(cause.name).toBe('ThrottlingException');
    expect(cause.$metadata).toEqual({ httpStatusCode: 429 });
  });

  it('returns undefined for a non-Error throw rather than fabricating one', () => {
    expect(redactedDockerCause('a string', ARGS)).toBeUndefined();
    expect(redactedDockerCause(undefined, ARGS)).toBeUndefined();
  });

  it('prefers the stderr diagnostic, which is what the user needs', () => {
    const cause = redactedDockerCause(
      spawnFailure('denied: requested access to the resource is denied'),
      ARGS
    );
    expect(cause?.message).toContain('requested access to the resource is denied');
  });

  it('survives a throwing getter — it runs only inside a catch', () => {
    const hostile = new Error('boom');
    Object.defineProperty(hostile, 'exitCode', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });
    expect(() => redactedDockerCause(hostile, ARGS)).not.toThrow();
    const cause = redactedDockerCause(hostile, ARGS) as Error & Record<string, unknown>;
    expect(cause.message).toContain('boom');
    expect(cause.exitCode).toBeUndefined();
  });

  describe('the classifier verdict, which is what the cause is for', () => {
    function wrapped(inner: Error, withCause: boolean): AssetError {
      return new AssetError(
        'ECR login failed: <redacted>',
        withCause ? redactedDockerCause(inner, ARGS) : undefined
      );
    }

    it('a throttled SDK failure classifies as throttling THROUGH the wrapper', () => {
      const inner = new Error('Rate exceeded') as Error & Record<string, unknown>;
      inner.name = 'ThrottlingException';
      inner.$metadata = { httpStatusCode: 429 };

      expect(isThrottlingError(wrapped(inner, true))).toBe(true);
      expect(isThrottlingError(wrapped(inner, false))).toBe(false);
    });

    it('a 5xx SDK failure classifies as transient THROUGH the wrapper', () => {
      const inner = new Error('Internal failure') as Error & Record<string, unknown>;
      inner.name = 'InternalServerError';
      inner.$metadata = { httpStatusCode: 500 };

      expect(isTransientServerError(wrapped(inner, true))).toBe(true);
      expect(isTransientServerError(wrapped(inner, false))).toBe(false);
    });

    it('a non-retryable MARK survives, though no string allowlist could carry it', () => {
      const inner = markNonRetryable(new Error('bad argument')) as Error;

      expect(isMarkedNonRetryable(wrapped(inner, true))).toBe(true);
      expect(isMarkedNonRetryable(wrapped(inner, false))).toBe(false);
    });

    it('an ordinary docker exit is NOT classified as retryable by any of them', () => {
      const w = wrapped(spawnFailure('denied: requested access is denied'), true);
      expect(isThrottlingError(w)).toBe(false);
      expect(isTransientServerError(w)).toBe(false);
      expect(isMarkedNonRetryable(w)).toBe(false);
    });
  });
});
