/**
 * A nested child records a padded secret's trimmed text under the secret's expression
 * (go-to-k/cdkd#9406), so drift, rollback replay and the other routes re-resolving a persisted
 * `{{resolve:...}}` read the padded value back. What AWS holds is the trimmed text: it must print
 * masked on those routes too.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { setLevel: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...fns, child: () => fns }) };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: {
      send: vi.fn(async () => ({ Parameter: { Value: ' padded-ssm-secret\n', Type: 'SecureString' } })),
    },
    secretsManager: {
      send: vi.fn(async () => ({ SecretString: '  padded-sm-secret\n' })),
    },
  }),
}));

const { IntrinsicFunctionResolver, resetAccountInfoCache } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);
const { resolveDynamicReferences } = await import(
  '../../../src/deployment/intrinsic-resolver/dynamic-refs.js'
);
const { maskSecretsInText, clearRecordedSecretExpressions } = await import(
  '../../../src/deployment/secret-redaction.js'
);
const { redactSecretsForState } = await import(
  '../../../src/deployment/secret-redaction/redact-state.js'
);

describe('re-resolving a persisted padded secret (#9406)', () => {
  it.each([
    ['secretsmanager', '{{resolve:secretsmanager:prod/pw:SecretString:::}}', 'padded-sm-secret'],
    ['ssm-secure', '{{resolve:ssm-secure:/prod/pw}}', 'padded-ssm-secret'],
  ])('%s: the padded value and the trimmed text AWS holds both print masked', async (_, token, text) => {
    resetAccountInfoCache();
    clearRecordedSecretExpressions();
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const recordedSecretValues = new Map<string, string>();
    const resolved = await resolveDynamicReferences(resolver, token, {
      template: { Resources: {} },
      resources: {},
      recordedSecretValues,
    } as never);
    expect(resolved).toContain(text);
    const printed = maskSecretsInText(`state ${JSON.stringify(resolved)} aws ${text}`, recordedSecretValues);
    expect(printed).not.toContain(text);
    expect(redactSecretsForState(resolved, recordedSecretValues)).toBe(token);
  });
});
