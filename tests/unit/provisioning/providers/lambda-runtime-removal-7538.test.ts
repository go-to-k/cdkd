import { describe, it, expect } from 'vite-plus/test';
import { refuseInlineCodeRuntimeRemoval } from '../../../../src/provisioning/providers/lambda-function/runtime-removal.js';
import { isMarkedNonRetryable } from '../../../../src/deployment/retryable-errors.js';

/**
 * go-to-k/cdkd#7538: CloudFormation fails a template that removes `Runtime`
 * from an inline-`ZipFile` function ("Using the ZipFile attribute requires a
 * runtime to be specified"), and keeps the runtime when the code is in S3.
 */

const ZIP = { ZipFile: 'exports.handler = async () => 1;' };
const S3 = { S3Bucket: 'b', S3Key: 'k.zip' };
const PREV = { Runtime: 'nodejs20.x', Handler: 'index.handler', Code: ZIP };

const run = (
  properties: Record<string, unknown>,
  previous: Record<string, unknown> = PREV,
  context?: Parameters<typeof refuseInlineCodeRuntimeRemoval>[5]
) =>
  refuseInlineCodeRuntimeRemoval('Fn', 'fn-name', 'AWS::Lambda::Function', properties, previous, context);

describe('refuseInlineCodeRuntimeRemoval (go-to-k/cdkd#7538)', () => {
  it('refuses a template removal of Runtime on inline ZipFile code, non-retryable', () => {
    let thrown: unknown;
    try {
      run({ Handler: 'index.handler', Code: ZIP });
    } catch (error) {
      thrown = error;
    }
    expect(String(thrown)).toMatch(/removes Runtime while Code is an inline ZipFile/);
    expect(isMarkedNonRetryable(thrown)).toBe(true);
  });

  it('passes S3 code: CloudFormation keeps the runtime there', () => {
    expect(() => run({ Handler: 'index.handler', Code: S3 }, { ...PREV, Code: S3 })).not.toThrow();
  });

  it('passes a declared Runtime, and a record that never declared one', () => {
    expect(() => run({ Runtime: 'nodejs22.x', Code: ZIP })).not.toThrow();
    expect(() => run({ Code: ZIP }, { Code: ZIP })).not.toThrow();
  });

  it('passes a rollback replay and a drift --revert', () => {
    expect(() => run({ Code: ZIP }, PREV, { replayingState: true })).not.toThrow();
    expect(() => run({ Code: ZIP }, PREV, { desiredFromAwsReadback: true })).not.toThrow();
  });

  it('passes a Code that is not an object with ZipFile', () => {
    expect(() => run({ Code: undefined })).not.toThrow();
    expect(() => run({ Code: { ZipFile: null } })).not.toThrow();
    expect(() => run({ Code: [ZIP] })).not.toThrow();
  });
});
