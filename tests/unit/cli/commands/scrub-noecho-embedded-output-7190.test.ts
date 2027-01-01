/**
 * `cdkd scrub` over a stack output that EMBEDS a `NoEcho` value: it is stored
 * `***` whole, as a deploy stores it (deploy-engine/noecho.ts
 * `maskOutputsByPosition`), whether it reads a `NoEcho` attribute or
 * parameter, so the next `cdkd diff` reports no change (#9366). Through
 * `scrubStack` and the REAL resolver.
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

describe('cdkd scrub - an output embedding a NoEcho value is stored *** whole (#9366)', () => {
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
    tpl: CloudFormationTemplate
  ): Promise<StackState | undefined> {
    stateBackend['getState']!.mockResolvedValue({ state, etag: 'etag-1' });
    await scrubStack(
      { stackName: 'EmbeddedOutputStack', template: tpl } as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      { dryRun: false, logger: logger as never }
    );
    const call = stateBackend['saveState']!.mock.calls.at(-1);
    return call ? (call[2] as StackState) : undefined;
  }

  const sources = {
    parameters: new Set(['Short']),
    attributeIsNoEcho: (id: string, attribute: string) => id === 'Tok' && attribute === 'Token',
  };

  it.each(['007', '7'])('keeps and masks the export a Number parameter names %s (#9969)', async (name) => {
    const tpl = template({ Emb: { Value: JOIN, Export: { Name: { Ref: 'Num' } } } });
    tpl.Parameters!['Num'] = { Type: 'Number', Default: name };
    const saved = await scrub(stateWith({ Emb: 'token=plain;', [name]: 'token=plain;' }), tpl);
    expect(saved?.outputs).toEqual({ Emb: '***', [name]: '***' });
  });

  it('leaves an output already stored *** alone, and the diff is clean', async () => {
    const tpl = template({ Emb: { Value: JOIN } });
    const state = stateWith({ Emb: '***', Gone: 'stale' });
    // A stored key the template lacks would be dropped by any rewrite.
    expect(await scrub(state, tpl)).toBeUndefined();
    const { current, desired } = noEchoOutputsComparison({ Emb: JOIN }, sources)(state.outputs, {
      Emb: 'token=***;',
    });
    expect(current!['Emb']).toEqual(desired['Emb']);
  });

  it.each([
    ['a short NoEcho attribute', JOIN, `token=${SHORT};`],
    ['a NoEcho parameter', { 'Fn::Sub': '${AWS::Region}/token=${Short};' }, `us-east-1/token=${SHORT};`],
    ['a pseudo parameter beside a NoEcho attribute', { 'Fn::Sub': '${AWS::AccountId}/${Tok.Token}' }, `123456789012/${SHORT}`],
    ['the value directly', { Ref: 'Short' }, SHORT],
  ])('masks whole an older plaintext embedding %s, as a deploy stores it', async (_, value, plain) => {
    const saved = await scrub(stateWith({ Emb: plain }), template({ Emb: { Value: value } }));
    expect(saved!.outputs['Emb']).toBe('***');
    const { current, desired } = noEchoOutputsComparison({ Emb: value }, sources)(saved!.outputs, {
      Emb: plain,
    });
    expect(current!['Emb']).toEqual(desired['Emb']);
  });

  it('masks whole the token=***; form an earlier scrub wrote', async () => {
    const saved = await scrub(stateWith({ Emb: 'token=***;' }), template({ Emb: { Value: JOIN } }));
    expect(saved!.outputs['Emb']).toBe('***');
  });

  it('masks the plaintext alias of an output already stored ***', async () => {
    const saved = await scrub(
      stateWith({ Emb: '***', EmbAlias: `token=${SHORT};` }),
      template({ Emb: { Value: JOIN, Export: { Name: 'EmbAlias' } } })
    );
    expect(saved!.outputs['Emb']).toBe('***');
    expect(saved!.outputs['EmbAlias']).toBe('***');
  });

  it('keeps a public output whose name an Export.Name repeats', async () => {
    const saved = await scrub(
      stateWith({ Emb: `token=${SHORT};`, Public: 'public-value' }),
      template({
        Emb: { Value: JOIN, Export: { Name: 'Public' } },
        Public: { Value: 'public-value' },
      })
    );
    expect(saved!.outputs['Emb']).toBe('***');
    expect(saved!.outputs['Public']).toBe('public-value');
  });

  it("masks a condition-suppressed output's key an Export.Name repeats: a deploy stores the alias there", async () => {
    const tpl = template({
      Emb: { Value: JOIN, Export: { Name: 'Public' } },
      Public: { Value: 'public-value', Condition: 'Never' },
    });
    (tpl as { Conditions?: unknown }).Conditions = {
      Never: { 'Fn::Equals': ['a', 'b'] },
    };
    const saved = await scrub(stateWith({ Emb: '***', Public: `token=${SHORT};` }), tpl);
    expect(saved!.outputs['Public']).toBe('***');
  });
});
