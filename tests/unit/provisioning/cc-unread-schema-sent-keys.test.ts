import { describe, expect, it, vi } from 'vite-plus/test';
import type { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { maskDeployedNonAttributeKeys } from '../../../src/provisioning/cloud-control/read.js';

const record = (type: string, model: Record<string, unknown>, sent: Record<string, unknown>) =>
  maskDeployedNonAttributeKeys.call(
    { logger: { debug: vi.fn() } } as unknown as CloudControlProvider,
    model,
    Object.keys(model),
    type,
    'id',
    Promise.resolve(undefined),
    sent,
    (text) => text
  );

describe('the recorded Cloud Control model of a type whose schema cannot be read', () => {
  it('masks what the template sent, and keeps the rest for Fn::GetAtt', async () => {
    const sent = { ServiceName: 'web', Env: [{ Name: 'PIN', Value: '42' }] };
    expect(
      await record('AWS::AppRunner::Service', { ...sent, ServiceUrl: 'web.example.com' }, sent)
    ).toEqual({
      ServiceName: '***',
      Env: [{ Name: '***', Value: '***' }],
      ServiceUrl: 'web.example.com',
    });
  });

  it('keeps a read-only attribute AWS adds inside a sent property', async () => {
    const sent = {
      ServiceName: 'web',
      PrivateRegistryAccess: { EcrImagePullerRole: { IsActive: true }, Note: '42' },
    };
    const model = {
      ServiceName: 'web',
      PrivateRegistryAccess: {
        EcrImagePullerRole: { IsActive: true, PrincipalArn: 'arn:aws:iam::1:role/puller' },
        Note: '42',
      },
    };
    expect(await record('AWS::Lightsail::Container', model, sent)).toEqual({
      ServiceName: '***',
      PrivateRegistryAccess: {
        EcrImagePullerRole: { IsActive: '***', PrincipalArn: 'arn:aws:iam::1:role/puller' },
        Note: '***',
      },
    });
  });

  it('keeps a sent property that is an attribute too', async () => {
    const sent = { BranchName: 'main', BasicAuthConfig: { Password: '42' } };
    expect(await record('AWS::Amplify::Branch', { ...sent }, sent)).toEqual({
      BranchName: 'main',
      BasicAuthConfig: { Password: '***' },
    });
  });
});
