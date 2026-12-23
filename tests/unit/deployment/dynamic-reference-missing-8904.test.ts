import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/utils/aws-clients.js')>()),
  getAwsClients: () => ({ ssm: { send }, secretsManager: { send } }),
}));

import { isAlreadyDeletedFailure } from '../../../src/deployment/already-deleted.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { isPermanentResolutionError } from '../../../src/provisioning/policy-document-content.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
const SSM_MISSING = () => awsError('ParameterNotFound', 'UnknownError');
const SECRET_MISSING = () =>
  awsError('ResourceNotFoundException', "Secrets Manager can't find the specified secret.");

const failureOf = (value: unknown): Promise<Error> =>
  new IntrinsicFunctionResolver()
    .resolve(value, {
      template: { Resources: {} } as CloudFormationTemplate,
      resources: {},
      recordedSecretValues: new Map(),
    })
    .then(
      () => {
        throw new Error('resolved');
      },
      (error: Error) => error
    );

describe('a missing dynamic reference names itself (#8904)', () => {
  beforeEach(() => {
    send.mockReset();
  });

  it.each([
    ['ssm', '{{resolve:ssm:/app/NotFoundException}}', '/app/NotFoundException', SSM_MISSING],
    ['ssm-secure', '{{resolve:ssm-secure:/app/pw}}', '/app/pw', SSM_MISSING],
    ['secretsmanager', '{{resolve:secretsmanager:app/db:SecretString:pw}}', 'app/db', SECRET_MISSING],
  ])('%s', async (service, token, name, failure) => {
    send.mockImplementation(async () => {
      throw failure();
    });
    for (const value of [token, { 'Fn::Join': ['', ['a-', token]] }, { 'Fn::Sub': token }]) {
      const error = await failureOf(value);
      expect(error.message).toContain(`'${name}'`);
      expect(error.message).toContain('is missing');
      expect(error.message).toContain(`{{resolve:${service}:...}}`);
      expect(error.message).not.toContain('UnknownError');
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(isAlreadyDeletedFailure(error, error.message, [])).toBe(false);
      expect(isPermanentResolutionError(error)).toBe(true);
    }
  });

  it('relays any other failure as it was', async () => {
    send.mockImplementation(async () => {
      throw awsError('AccessDeniedException', 'denied');
    });
    const error = await failureOf('{{resolve:ssm:/app/x}}');
    expect(error.name).toBe('AccessDeniedException');
    expect(error.message).toBe('denied');
    expect(isMarkedNonRetryable(error)).toBe(false);
  });
});
