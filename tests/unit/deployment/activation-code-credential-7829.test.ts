/**
 * go-to-k/cdkd#7829: a WorkSpaces Thin Client environment's `ActivationCode`
 * registers a device to the environment, so it is masked like any other
 * credential attribute: in a `--verbose` `Resolved Fn::GetAtt` line, in
 * `cdkd state` / `cdkd diff` output, and in `cdkd orphan --force`'s
 * recorded-value reuse. The environment's other attributes stay visible.
 * Resolution itself is unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  credentialAttributeLeavesOfState,
  withSecretPhysicalIdsMaskedInState,
} from '../../../src/provisioning/secret-physical-id.js';
import { unsplicableCachedAttribute } from '../../../src/analyzer/orphan-rewriter/recorded-attributes.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

const debugSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: debugSpy, info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

const TYPE = 'AWS::WorkSpacesThinClient::Environment';
const CODE = 'ACT7829CODEXYZ';
const ARN = 'arn:aws:thinclient:us-east-1:123456789012:environment/env-visible-7829';
const ENVIRONMENT: ResourceState = {
  physicalId: 'env-visible-7829',
  resourceType: TYPE,
  properties: {},
  attributes: { ActivationCode: CODE, Arn: ARN, Id: 'env-visible-7829' },
} as unknown as ResourceState;

describe('WorkSpaces Thin Client ActivationCode (go-to-k/cdkd#7829)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('a --verbose Fn::GetAtt line redacts the activation code and keeps the Arn', async () => {
    const context: ResolverContext = {
      template: { Resources: { Env: { Type: TYPE } } } as unknown as CloudFormationTemplate,
      resources: { Env: ENVIRONMENT },
      parameters: {},
    };
    const resolver = new IntrinsicFunctionResolver();
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Env', 'ActivationCode'] }, context)).toBe(
      CODE
    );
    expect(await resolver.resolve({ 'Fn::GetAtt': ['Env', 'Arn'] }, context)).toBe(ARN);
    const logs = debugSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logs).not.toContain(CODE);
    expect(logs).toContain('Env.ActivationCode resolved to <redacted>');
    expect(logs).toContain(ARN);
  });

  it('cdkd state / diff mask the activation code and keep the Arn', () => {
    const state = { resources: { Env: ENVIRONMENT } };
    // The leaves `cdkd diff` registers as log-only values (diff-recursive/printing.ts).
    expect(credentialAttributeLeavesOfState(state)).toEqual([CODE]);
    // What `cdkd state show` / `state resources` print.
    const shown = JSON.stringify(withSecretPhysicalIdsMaskedInState(state));
    expect(shown).not.toContain(CODE);
    expect(shown).toContain(ARN);
  });

  it('cdkd orphan --force does not splice a cached activation code, and still splices the Arn', () => {
    expect(unsplicableCachedAttribute(TYPE, 'ActivationCode', CODE)).toBe(
      'a secret-valued attribute'
    );
    expect(unsplicableCachedAttribute(TYPE, 'Arn', ARN)).toBeUndefined();
  });
});
