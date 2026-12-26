/**
 * `cdkd scrub` over a stack output that EMBEDS a `NoEcho` value (found by the
 * #7190 integ): the output keeps the template's literal text around the mask
 * (`token=***;`), as a deploy's value scan persists it, instead of being
 * masked whole. Masking it whole made the next `cdkd diff` report a change
 * the deploy never makes. An older binary's plaintext is masked the same way.
 * Through `scrubStack` and the REAL resolver.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';
import { noEchoOutputsComparison } from '../../../../src/deployment/secret-redaction.js';

vi.mock('../../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
    ssm: { send: vi.fn() },
  }),
}));

import { scrubStack } from '../../../../src/cli/commands/scrub.js';
import { IntrinsicFunctionResolver } from '../../../../src/deployment/intrinsic-function-resolver.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const SHORT = 'q~7';

function template(outputs: Record<string, unknown>): CloudFormationTemplate {
  return {
    Parameters: { Short: { Type: 'String', NoEcho: true, Default: SHORT } },
    Resources: {
      Tok: { Type: 'AWS::CloudFormation::CustomResource', Properties: { ServiceToken: 'arn' } },
    },
    Outputs: outputs,
  } as unknown as CloudFormationTemplate;
}

const JOIN = { 'Fn::Join': ['', ['token=', { 'Fn::GetAtt': ['Tok', 'Token'] }, ';']] };

function stateWith(outputs: Record<string, unknown>): StackState {
  return {
    version: 18 as never,
    region: 'us-east-1',
    stackName: 'EmbeddedOutputStack',
    resources: {
      Tok: {
        physicalId: 'tok-1',
        resourceType: 'AWS::CloudFormation::CustomResource',
        properties: { ServiceToken: 'arn' },
        attributes: { Token: '***' },
        noEchoAttributeNames: ['Token'],
      },
    },
    outputs,
    lastModified: 0,
  };
}

describe('cdkd scrub - an output embedding a NoEcho value keeps its literal text (#7190)', () => {
  let stateBackend: Record<string, ReturnType<typeof vi.fn>>;
  const lockManager = {
    acquireLockWithRetry: vi.fn(async () => undefined),
    listRetiringExports: vi.fn(async () => undefined),
    releaseLock: vi.fn(async () => undefined),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
      listStacks: vi.fn().mockResolvedValue([]),
    };
  });

  async function scrub(
    state: StackState,
    tpl: CloudFormationTemplate,
    region = 'us-east-1'
  ): Promise<StackState | undefined> {
    stateBackend['getState']!.mockResolvedValue({ state, etag: 'etag-1' });
    await scrubStack(
      { stackName: 'EmbeddedOutputStack', template: tpl } as never,
      region,
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );
    const call = stateBackend['saveState']!.mock.calls.at(-1);
    return call ? (call[2] as StackState) : undefined;
  }

  it('leaves an output already in the exact form alone, and the diff is clean', async () => {
    const tpl = template({ Emb: { Value: JOIN } });
    const state = stateWith({ Emb: 'token=***;' });
    const saved = await scrub(state, tpl);
    // Nothing to repair, so nothing is written.
    expect(saved).toBeUndefined();
    const outputs = state.outputs;
    expect(outputs['Emb']).toBe('token=***;');
    // The diff's own comparison, against what the template resolves to.
    const compare = noEchoOutputsComparison(
      { Emb: JOIN },
      {
        parameters: new Set(['Short']),
        attributeIsNoEcho: (id, attribute) => id === 'Tok' && attribute === 'Token',
      }
    );
    const { current, desired } = compare(outputs, { Emb: 'token=***;' });
    expect(current!['Emb']).toEqual(desired['Emb']);
  });

  it('an output already in the exact form sends no stack through the rewrite', async () => {
    // A stored key the template lacks would be dropped by any rewrite.
    const saved = await scrub(
      stateWith({ Emb: 'token=***;', Gone: 'stale' }),
      template({ Emb: { Value: JOIN } })
    );
    expect(saved).toBeUndefined();
  });

  it('masks an older plaintext embedding a short NoEcho attribute as token=***;', async () => {
    const saved = await scrub(stateWith({ Emb: `token=${SHORT};` }), template({ Emb: { Value: JOIN } }));
    expect(saved!.outputs['Emb']).toBe('token=***;');
  });

  it('masks whole an older plaintext embedding a NoEcho parameter, as a deploy stores it', async () => {
    const value = { 'Fn::Sub': '${AWS::Region}/token=${Short};' };
    const saved = await scrub(stateWith({ Emb: `us-east-1/token=${SHORT};` }), template({ Emb: { Value: value } }));
    expect(saved!.outputs['Emb']).toBe('***');
    const compare = noEchoOutputsComparison({ Emb: value }, { parameters: new Set(['Short']) });
    const { current, desired } = compare(saved!.outputs, { Emb: `us-east-1/token=${SHORT};` });
    expect(current!['Emb']).toEqual(desired['Emb']);
  });

  it('keeps a pseudo parameter in the clear and masks every other part', async () => {
    const saved = await scrub(
      stateWith({ Emb: `us-east-1/${SHORT}` }),
      template({ Emb: { Value: { 'Fn::Sub': '${AWS::Region}/${Tok.Token}' } } })
    );
    expect(saved!.outputs['Emb']).toBe('us-east-1/***');
  });

  it('keeps the region whole where the literal beside it also occurs in it', async () => {
    const saved = await scrub(
      stateWith({ Emb: `${SHORT}-us-east-1` }),
      template({
        Emb: { Value: { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Tok', 'Token'] }, '-', { Ref: 'AWS::Region' }]] } },
      })
    );
    expect(saved!.outputs['Emb']).toBe('***-us-east-1');
  });

  // #9366: each pseudo parameter keeps the value the deploy resolver gives it.
  it.each([
    'AWS::AccountId',
    'AWS::Partition',
    'AWS::Region',
    'AWS::StackId',
    'AWS::StackName',
    'AWS::URLSuffix',
  ])('keeps %s as the deploy resolver gives it', async (name) => {
    const tpl = template({ Emb: { Value: { 'Fn::Sub': `\${${name}}/\${Tok.Token}` } } });
    const deployed = await new IntrinsicFunctionResolver('us-east-1').resolve(
      { Ref: name },
      { template: tpl, resources: {}, stackName: 'EmbeddedOutputStack' }
    );
    expect(typeof deployed).toBe('string');
    const saved = await scrub(stateWith({ Emb: `${deployed as string}/${SHORT}` }), tpl);
    expect(saved!.outputs['Emb']).toBe(`${deployed as string}/***`);
  });

  it('keeps AWS::Region folded, as the deploy resolver gives it, under a mis-cased region', async () => {
    const tpl = template({ Emb: { Value: { 'Fn::Sub': '${AWS::Region}/${Tok.Token}' } } });
    const deployed = await new IntrinsicFunctionResolver('US-EAST-1').resolve(
      { Ref: 'AWS::Region' },
      { template: tpl, resources: {}, stackName: 'EmbeddedOutputStack' }
    );
    expect(deployed).toBe('us-east-1');
    const saved = await scrub(stateWith({ Emb: `us-east-1/${SHORT}` }), tpl, 'US-EAST-1');
    expect(saved!.outputs['Emb']).toBe('us-east-1/***');
  });

  it('masks the plaintext alias of an output already in its deploy form', async () => {
    const saved = await scrub(
      stateWith({ Emb: 'token=***;', EmbAlias: `token=${SHORT};` }),
      template({ Emb: { Value: JOIN, Export: { Name: 'EmbAlias' } } })
    );
    expect(saved!.outputs['Emb']).toBe('token=***;');
    expect(saved!.outputs['EmbAlias']).toBe('***');
  });

  it('masks a pseudo parameter scrub cannot resolve', async () => {
    const saved = await scrub(
      stateWith({ Emb: `x/${SHORT}` }),
      template({ Emb: { Value: { 'Fn::Sub': '${AWS::NotificationARNs}/${Tok.Token}' } } })
    );
    expect(saved!.outputs['Emb']).toBe('***/***');
  });

  it('keeps no fragment of a secret when a delimiter recurs inside it', async () => {
    const saved = await scrub(
      stateWith({ Emb: 'bkt-us-east-1-SECA-SECB' }),
      template({
        Emb: { Value: { 'Fn::Sub': ['${Other}-${AWS::Region}-${Tok.Token}', { Other: { 'Fn::GetAtt': ['Tok', 'Token'] } }] } },
      })
    );
    expect(saved!.outputs['Emb']).toBe('***-us-east-1-***');
  });

  it('masks whole a long stored value that fails the match, without backtracking', async () => {
    const started = Date.now();
    const saved = await scrub(
      stateWith({ Emb: '-'.repeat(4000) }),
      template({ Emb: { Value: { 'Fn::Sub': '${Short}-${Short}-${Short}-${Short}!' } } })
    );
    expect(saved!.outputs['Emb']).toBe('***');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('masks whole a stored value lacking the leading literal', async () => {
    const saved = await scrub(stateWith({ Emb: `xoken=${SHORT};` }), template({ Emb: { Value: JOIN } }));
    expect(saved!.outputs['Emb']).toBe('***');
  });

  it('masks whole a stored value lacking a middle literal', async () => {
    const saved = await scrub(
      stateWith({ Emb: SHORT }),
      template({ Emb: { Value: { 'Fn::Sub': '${Short}-${Short}' } } })
    );
    expect(saved!.outputs['Emb']).toBe('***');
  });

  it('masks whole a stored value the template text does not match', async () => {
    const saved = await scrub(stateWith({ Emb: `x${SHORT}` }), template({ Emb: { Value: JOIN } }));
    expect(saved!.outputs['Emb']).toBe('***');
  });

  it('masks whole an output that reads the value directly', async () => {
    const saved = await scrub(
      stateWith({ Emb: SHORT }),
      template({ Emb: { Value: { Ref: 'Short' } } })
    );
    expect(saved!.outputs['Emb']).toBe('***');
  });
});
