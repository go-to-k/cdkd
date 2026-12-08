/**
 * go-to-k/cdkd#7747 / #7746: when a refused revert may be settled as
 * unrecoverable. Only an AWS refusal for good, read from the error NAME (never
 * an auth or credential error), and never over a copy a replacement op of the
 * same segment restores (#7746's new copy put back by a newer segment).
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  refusedForGood,
  settleLostCopyRevert,
} from '../../../src/deployment/rollback-executor/replay-completed-settle.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import { CloudControlOperationFailedError } from '../../../src/provisioning/cloud-control/shared.js';
import type {
  CompletedOperation,
  RollbackExecutorContext,
  RollbackReplayResult,
} from '../../../src/deployment/rollback-executor/types.js';
import type { ResourceState } from '../../../src/types/state.js';

const named = (name: string, message = 'refused'): Error => Object.assign(new Error(message), { name });

describe('refusedForGood on the errors providers really throw (#7747)', () => {
  it('an SDK provider\'s ProvisioningError wrapping AWS\'s not-found is a refusal for good', () => {
    const wrapped = new ProvisioningError('Failed to update R', 'AWS::CloudWatch::Alarm', 'R', 'r', named('ResourceNotFoundException'));
    expect(refusedForGood(wrapped)).toBe(true);
  });

  it('a Cloud Control NotFound (ccErrorCode) is a refusal for good', () => {
    const cc = new CloudControlOperationFailedError('CC UPDATE failed', 'AWS::X::Y', 'R', 'r', 'NotFound', 'UPDATE');
    expect(refusedForGood(cc)).toBe(true);
  });

  it('a Cloud Control InvalidRequest is one only when its text names a lost id', () => {
    const cc = new CloudControlOperationFailedError('CC UPDATE failed', 'AWS::X::Y', 'R', 'r', 'InvalidRequest', 'UPDATE');
    expect(refusedForGood(cc, ['sg-0123456789abcdef0'])).toBe(false);
  });

  // AWS's usual not-found text ("does not exist") is also a message the
  // retry classifier keeps for eventual consistency; the replay's retries are
  // spent here, so it reads as what it is.
  it('a Cloud Control InvalidRequest naming a security group that does not exist', () => {
    const cc = new CloudControlOperationFailedError(
      "Resource handler returned message: \"The security group 'sg-0123456789abcdef0' does not exist\"",
      'AWS::EC2::Instance',
      'R',
      'i-0123',
      'InvalidRequest',
      'UPDATE'
    );
    expect(refusedForGood(cc, ['sg-0123456789abcdef0'])).toBe(true);
    expect(refusedForGood(cc, ['sg-0fedcba9876543210'])).toBe(false);
  });

  it.each([
    ['InvalidGroup.NotFound', "The security group 'sg-0123456789abcdef0' does not exist"],
    ['QueueDoesNotExist', 'The specified queue does not exist.'],
    ['AWS.SimpleQueueService.NonExistentQueue', 'The specified queue does not exist for this wsdl version.'],
  ])('an SDK provider wrapping %s', (name, message) => {
    const wrapped = new ProvisioningError(`Failed to update R: ${message}`, 'AWS::Lambda::EventSourceMapping', 'R', 'r', named(name, message));
    expect(refusedForGood(wrapped)).toBe(true);
  });

  it('a validation error naming a property like AccessTokenValidity is not read as auth', () => {
    const wrapped = new ProvisioningError(
      'Failed to update R',
      'AWS::Cognito::UserPoolClient',
      'R',
      'r',
      named('InvalidParameterException', 'AccessTokenValidity names pool-lost, which does not exist')
    );
    expect(refusedForGood(wrapped, ['pool-lost'])).toBe(true);
  });

  // Invalid-request refusals a re-run fixes (IAM propagation, a throttle in
  // validation clothing): never settled, even with a lost id at hand.
  it.each([
    ['InvalidParameterValueException', 'The role defined for the function cannot be assumed by Lambda.'],
    ['InvalidParameterValueException', 'The provided execution role does not have permissions to call CreateNetworkInterface on EC2'],
    ['InvalidParameter', 'Invalid parameter: Policy Error: PrincipalNotFound'],
    ['ValidationException', 'Rate exceeded'],
  ])('a wrapped %s "%s" is not', (name, message) => {
    const wrapped = new ProvisioningError(`Failed to update R: ${message}`, 'AWS::Lambda::Function', 'R', 'r', named(name, message));
    expect(refusedForGood(wrapped, ['sg-0123456789abcdef0'])).toBe(false);
  });

  // The lost id must be a distinctive whole token of AWS's text: a short or
  // common literal the old properties held ('default', a number) is not.
  it.each([
    ['a common word', 'default', 'Invalid parameter: default is not a valid value'],
    ['a bare number', '1234567', 'Value 1234567 at MemorySize is out of range'],
    ['a short literal', 'sg-1', 'The security group sg-1 is not valid'],
    ['a prefix of a longer token', 'sg-0123456789abcdef', "The security group 'sg-0123456789abcdef0' is not valid"],
  ])('an invalid request naming %s is not', (_what, id, message) => {
    expect(refusedForGood(named('InvalidParameterValueException', message), [id])).toBe(false);
  });

  it('an invalid request naming the lost id inside AWS text still is', () => {
    const err = named('InvalidParameterValueException', "Invalid security group ID: 'sg-0123456789abcdef0', it may have been deleted.");
    expect(refusedForGood(err, ['sg-0123456789abcdef0'])).toBe(true);
  });

  it('a retryable text is not settled even when it names the lost id', () => {
    const err = named('InvalidParameterValueException', 'Role arn:aws:iam::1:role/lost-role cannot be assumed by Lambda.');
    expect(refusedForGood(err, ['arn:aws:iam::1:role/lost-role'])).toBe(false);
  });

  // #7874: the retry classifier's regex half (a just-deleted dependent's hold).
  it('a dependent-release refusal is not settled even when it names the lost id', () => {
    const ts = 'arn:aws:elasticloadbalancing:us-west-2:111122223333:truststore/ts/0d3f620a58d5ed6f';
    const err = named('InvalidRequest', `Trust store with ARN '${ts}' is currently associated`);
    expect(refusedForGood(err, [ts])).toBe(false);
  });

  it('a wrapped auth error is not, at any depth', () => {
    const wrapped = new ProvisioningError(
      'Failed to update R',
      'AWS::CloudWatch::Alarm',
      'R',
      'r',
      named('UnrecognizedClientException', 'The security token included in the request is invalid.')
    );
    expect(refusedForGood(wrapped)).toBe(false);
    const cc = new CloudControlOperationFailedError('CC UPDATE failed: AccessDenied', 'AWS::X::Y', 'R', 'r', 'AccessDenied', 'UPDATE');
    expect(refusedForGood(cc)).toBe(false);
  });
});

describe('refusedForGood (#7747)', () => {
  it.each(['ResourceNotFoundException', 'NoSuchEntity', 'NotFoundException'])(
    '%s is a refusal for good',
    (name) => {
      expect(refusedForGood(named(name))).toBe(true);
    }
  );

  it.each(['InvalidParameterValueException', 'InvalidRequestException', 'ValidationException'])(
    '%s is one only when its text names a lost id',
    (name) => {
      expect(refusedForGood(named(name, 'refused: q-lost is not valid'), ['q-lost'])).toBe(true);
      expect(refusedForGood(named(name, 'refused: q-lost is not valid'))).toBe(false);
      expect(refusedForGood(named(name, 'refused: q-other is not valid'), ['q-lost'])).toBe(false);
    }
  );

  it.each([
    ['UnrecognizedClientException', 'The security token included in the request is invalid.'],
    ['ExpiredTokenException', 'The security token included in the request is expired'],
    ['AccessDeniedException', 'User is not authorized'],
    ['InvalidClientTokenId', 'The security token included in the request is invalid'],
    ['ThrottlingException', 'Rate exceeded'],
    ['Error', 'something not found and invalid'],
  ])('%s is not', (name, message) => {
    expect(refusedForGood(named(name, message))).toBe(false);
  });
});

describe('settleLostCopyRevert never settles over a copy this rollback restores (#7746)', () => {
  const T = 'AWS::AppSync::Resolver';
  const rec = (physicalId: string, properties: Record<string, unknown>, dependencies: string[] = []): ResourceState =>
    ({ physicalId, resourceType: T, properties, attributes: {}, dependencies }) as ResourceState;
  const scope = () => ({
    ctx: {
      region: 'us-east-1',
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    } as unknown as RollbackExecutorContext,
    stackName: 'S',
    result: { failures: 0, warnings: 0, skipped: 0, interrupted: false, orphaned: [], rolledBackCreates: [] } as RollbackReplayResult,
  });
  const reader = {
    logicalId: 'R1',
    changeType: 'UPDATE',
    resourceType: T,
    physicalId: 'r1-0000000000000001',
    previousState: rec('r1-0000000000000001', { Ref: 'r0-original-000001' }, ['R0']),
  } as CompletedOperation;
  // R0's replacement in the same segment: original -> B; a newer segment put
  // B's record back as B'.
  const r0Op = {
    logicalId: 'R0',
    changeType: 'UPDATE',
    resourceType: T,
    physicalId: 'r0-b-00000000000001',
    properties: { Key: 'k1' },
    previousState: rec('r0-original-000001', { Key: 'k0' }),
    oldDeletedBeforeCreate: true,
  } as CompletedOperation;
  const state = (): Record<string, ResourceState> => ({
    R0: rec('r0-bprime-000000001', { Key: 'k1' }),
    R1: rec('r1-0000000000000001', { Ref: 'r0-bprime-000000001' }, ['R0']),
  });
  // As an SDK provider throws it: AWS's error wrapped in a ProvisioningError.
  const refused = new ProvisioningError(
    'Failed to update R1',
    T,
    'R1',
    'r1-0000000000000001',
    named('InvalidRequestException', 'the referenced resource r0-original-000001 was not found')
  );

  it("R0's new copy put back: R1's refused revert is left a failure, not settled", () => {
    const s = scope();
    expect(settleLostCopyRevert(reader, 'revert', refused, reader, state(), s, [r0Op, reader])).toBe(false);
    expect(s.result.skipped).toBe(0);
  });

  it('with no such replacement op (a copy lost before the deploy): settled', () => {
    const s = scope();
    expect(settleLostCopyRevert(reader, 'revert', refused, reader, state(), s, [reader])).toBe(true);
    expect(s.result.skipped).toBe(1);
  });

  // A redacted old value (the mask, a dynamic reference, or a position the
  // record's provenance marks) is no id: never read as a lost copy, even
  // under a not-found refusal (cdkd masks the error text with the same marker).
  it.each([
    ['the mask', { Ref: '***' }, {}],
    ['a dynamic reference', { Ref: '{{resolve:ssm:/p/r0}}' }, {}],
    ['a provenance-marked position', { Ref: 'r0-original-000001' }, { maskedPropertyFingerprints: { Ref: 'f' } }],
  ])('an old value held redacted (%s) is never a lost copy', (_what, oldProps, provenance) => {
    const s = scope();
    const masked = {
      ...reader,
      previousState: { ...rec('r1-0000000000000001', oldProps, ['R0']), ...provenance },
    } as CompletedOperation;
    const notFound = new ProvisioningError('Failed to update R1: ***', T, 'R1', 'r1-0000000000000001', named('NotFoundException', 'Resource *** not found'));
    expect(settleLostCopyRevert(masked, 'revert', notFound, masked, state(), s, [masked])).toBe(false);
    expect(s.result.skipped).toBe(0);
  });

  it('an auth error is never settled', () => {
    const s = scope();
    const auth = named('UnrecognizedClientException', 'The security token included in the request is invalid.');
    expect(settleLostCopyRevert(reader, 'revert', auth, reader, state(), s, [reader])).toBe(false);
  });
});
