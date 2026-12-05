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

  it.each(['NotFound', 'InvalidRequest'])('a Cloud Control %s (ccErrorCode) is a refusal for good', (code) => {
    const cc = new CloudControlOperationFailedError('CC UPDATE failed', 'AWS::X::Y', 'R', 'r', code, 'UPDATE');
    expect(refusedForGood(cc)).toBe(true);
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
    expect(refusedForGood(cc)).toBe(true);
  });

  it.each([
    ['InvalidGroup.NotFound', "The security group 'sg-0123456789abcdef0' does not exist"],
    ['QueueDoesNotExist', 'The specified queue does not exist.'],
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
      named('InvalidParameterException', 'AccessTokenValidity names a resource that does not exist')
    );
    expect(refusedForGood(wrapped)).toBe(true);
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
  it.each([
    'ResourceNotFoundException',
    'NoSuchEntity',
    'InvalidParameterValueException',
    'InvalidRequestException',
    'ValidationException',
    'NotFoundException',
  ])('%s is a refusal for good', (name) => {
    expect(refusedForGood(named(name))).toBe(true);
  });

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

  it('an auth error is never settled', () => {
    const s = scope();
    const auth = named('UnrecognizedClientException', 'The security token included in the request is invalid.');
    expect(settleLostCopyRevert(reader, 'revert', auth, reader, state(), s, [reader])).toBe(false);
  });
});
