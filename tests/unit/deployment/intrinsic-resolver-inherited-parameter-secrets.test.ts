import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  recordNestedStackParameterExpressions,
  recordResolvedPair,
  recordNoEchoParameterFreshValue,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

vi.mock('../../../src/utils/logger.js', () => {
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

import { getLogger } from '../../../src/utils/logger.js';

beforeEach(() => {
  vi.clearAllMocks();
});

function debugLines(): string {
  const debug = getLogger().debug as unknown as { mock: { calls: unknown[][] } };
  return debug.mock.calls.map((call) => String(call[0])).join('\n');
}

const SECRET = 'production';
const EXPR = '{{resolve:secretsmanager:prod/app/env:SecretString:stage::}}';
const PARAM = 'referencetoParentStage';

const template: CloudFormationTemplate = {
  Parameters: {
    [PARAM]: { Type: 'String' },
    OtherParam: { Type: 'String' },
    ListParam: { Type: 'CommaDelimitedList' },
  },
  Resources: {},
};

function makeContext(
  parameters: Record<string, unknown>,
  inherited?: Map<string, string>
): ResolverContext & { recordedSecretValues: Map<string, string> } {
  const recordedSecretValues = new Map<string, string>();
  return {
    template,
    resources: {},
    parameters,
    recordedSecretValues,
    ...(inherited && { inheritedSecrets: inherited }),
  } as ResolverContext & { recordedSecretValues: Map<string, string> };
}

describe('IntrinsicFunctionResolver — inherited nested-stack parameter secrets (#1903 / #2087)', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

  it('records the pair when a Ref resolves to exactly the inherited plaintext, and returns the REAL value', async () => {
    const ctx = makeContext({ [PARAM]: SECRET }, new Map([[SECRET, EXPR]]));

    await expect(resolver.resolve({ Ref: PARAM }, ctx)).resolves.toBe(SECRET);
    expect(ctx.recordedSecretValues.get(SECRET)).toBe(EXPR);
  });

  it('records an EMBEDDED plaintext, which is how an Fn::Sub-built parameter arrives', async () => {
    const embedded = `postgres://app:${SECRET}@db.internal:5432/app`;
    const ctx = makeContext({ [PARAM]: embedded }, new Map([[SECRET, EXPR]]));

    await expect(resolver.resolve({ Ref: PARAM }, ctx)).resolves.toBe(embedded);
    expect(ctx.recordedSecretValues.get(SECRET)).toBe(EXPR);
  });

  /**
   * Assert on the losing parameter `PAIR_A`; asking about the survivor `PAIR_B` would pass either
   * way.
   */
  const PAIR_EXPR_A = '{{resolve:secretsmanager:prod/db/cred:SecretString:handoff::}}';
  const PAIR_EXPR_B = '{{resolve:secretsmanager:prod/db/cred:SecretString:handoff:AWSCURRENT:}}';
  const PAIR_SHARED = 'sh4red-h4ndoff-pl4intext-2291';
  const PAIR_A = 'HandoffSecretA';
  const PAIR_B = 'HandoffSecretB';

  function collidingParentBag(): RecordedSecretValues {
    const parent: RecordedSecretValues = new Map([[PAIR_SHARED, PAIR_EXPR_B]]);
    recordResolvedPair(parent, PAIR_EXPR_A, PAIR_SHARED);
    recordResolvedPair(parent, PAIR_EXPR_B, PAIR_SHARED);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { [PAIR_A]: PAIR_SHARED, [PAIR_B]: PAIR_SHARED } },
      { Parameters: { [PAIR_A]: PAIR_EXPR_A, [PAIR_B]: PAIR_EXPR_B } }
    );
    return parent;
  }

  it('records the LOSING parameter under ITS OWN expression, not the collapsed survivor (#2291)', async () => {
    const parent = collidingParentBag();
    expect(parent.size).toBe(1);
    expect(parent.get(PAIR_SHARED)).toBe(PAIR_EXPR_B);

    const ctx = makeContext({ [PAIR_A]: PAIR_SHARED, [PAIR_B]: PAIR_SHARED }, parent);
    await expect(resolver.resolve({ Ref: PAIR_A }, ctx)).resolves.toBe(PAIR_SHARED);
    expect(ctx.recordedSecretValues.get(PAIR_SHARED)).toBe(PAIR_EXPR_A);
  });

  it('makes the VALUE SCAN agree with the diff side for an Fn::Sub leaf over the losing parameter (#2291)', async () => {
    const parent = collidingParentBag();
    const ctx = makeContext({ [PAIR_A]: PAIR_SHARED, [PAIR_B]: PAIR_SHARED }, parent);

    const resolved = await resolver.resolve(
      { 'Fn::Sub': `postgres://u:\${${PAIR_A}}@host` },
      ctx
    );
    expect(resolved).toBe(`postgres://u:${PAIR_SHARED}@host`);
    expect(ctx.recordedSecretValues.get(PAIR_SHARED)).toBe(PAIR_EXPR_A);
  });

  it('applies the override ONLY to the pair whose plaintext IS the whole value (#2291)', async () => {
    // `INNER` must be a substring of `PAIR_SHARED`, or it is never carried and the whole-value
    // guard goes untested.
    const INNER = 'h4ndoff-pl4intext';
    const INNER_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:inner::}}';
    expect(PAIR_SHARED).toContain(INNER);
    expect(INNER.length).toBeGreaterThanOrEqual(MIN_NEEDLE_LENGTH);

    const parent = collidingParentBag();
    parent.set(INNER, INNER_EXPR);

    const ctx = makeContext({ [PAIR_A]: PAIR_SHARED }, parent);
    await resolver.resolve({ Ref: PAIR_A }, ctx);

    expect(ctx.recordedSecretValues.get(PAIR_SHARED)).toBe(PAIR_EXPR_A);
    expect(ctx.recordedSecretValues.get(INNER)).toBe(INNER_EXPR);
  });

  it('records the LOSING LIST-typed parameter under ITS OWN expression (#2327)', async () => {
    const parent = collidingParentBag();
    expect(parent.get(PAIR_SHARED)).toBe(PAIR_EXPR_B);

    const ctx = makeContext({ [PAIR_A]: [PAIR_SHARED], [PAIR_B]: [PAIR_SHARED] }, parent);

    await expect(resolver.resolve({ Ref: PAIR_A }, ctx)).resolves.toEqual([PAIR_SHARED]);
    expect(ctx.recordedSecretValues.get(PAIR_SHARED)).toBe(PAIR_EXPR_A);
  });

  it('keeps a LIST element\'s merely-CONTAINED secret on its own expression (#2327)', async () => {
    const INNER = 'h4ndoff-pl4intext';
    const INNER_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:inner::}}';
    expect(PAIR_SHARED).toContain(INNER);
    expect(INNER.length).toBeGreaterThanOrEqual(MIN_NEEDLE_LENGTH);

    const parent = collidingParentBag();
    parent.set(INNER, INNER_EXPR);

    const ctx = makeContext({ [PAIR_A]: [PAIR_SHARED] }, parent);
    await resolver.resolve({ Ref: PAIR_A }, ctx);

    expect(ctx.recordedSecretValues.get(PAIR_SHARED)).toBe(PAIR_EXPR_A);
    expect(ctx.recordedSecretValues.get(INNER)).toBe(INNER_EXPR);
  });

  it('records nothing for a parameter whose value does not carry the plaintext at all', async () => {
    const ctx = makeContext(
      { [PARAM]: SECRET, OtherParam: 'ordinary-public-config' },
      new Map([[SECRET, EXPR]])
    );

    await expect(resolver.resolve({ Ref: 'OtherParam' }, ctx)).resolves.toBe(
      'ordinary-public-config'
    );
    expect(ctx.recordedSecretValues.size).toBe(0);
  });

  it('records through Fn::Sub and Fn::Join, since both re-enter the same Ref branch', async () => {
    const subCtx = makeContext({ [PARAM]: SECRET }, new Map([[SECRET, EXPR]]));
    await expect(resolver.resolve({ 'Fn::Sub': `stage-\${${PARAM}}` }, subCtx)).resolves.toBe(
      `stage-${SECRET}`
    );
    expect(subCtx.recordedSecretValues.get(SECRET)).toBe(EXPR);

    const joinCtx = makeContext({ [PARAM]: SECRET }, new Map([[SECRET, EXPR]]));
    await expect(
      resolver.resolve({ 'Fn::Join': ['-', ['stage', { Ref: PARAM }]] }, joinCtx)
    ).resolves.toBe(`stage-${SECRET}`);
    expect(joinCtx.recordedSecretValues.get(SECRET)).toBe(EXPR);
  });

  it('scans string ELEMENTS of a CommaDelimitedList parameter', async () => {
    const ctx = makeContext(
      { ListParam: ['alpha', `beta-${SECRET}`, 'gamma'] },
      new Map([[SECRET, EXPR]])
    );

    await expect(resolver.resolve({ Ref: 'ListParam' }, ctx)).resolves.toEqual([
      'alpha',
      `beta-${SECRET}`,
      'gamma',
    ]);
    expect(ctx.recordedSecretValues.get(SECRET)).toBe(EXPR);
  });

  it('applies the MIN_NEEDLE_LENGTH floor to the SUBSTRING arm but not to the WHOLE-VALUE arm', async () => {
    const short = 'ab'.repeat(Math.max(1, Math.floor((MIN_NEEDLE_LENGTH - 1) / 2)));
    expect(short.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    const shortExpr = '{{resolve:secretsmanager:prod/app/tiny:SecretString:v::}}';

    const substringCtx = makeContext(
      { [PARAM]: `prefix-${short}-suffix` },
      new Map([[short, shortExpr]])
    );
    await resolver.resolve({ Ref: PARAM }, substringCtx);
    expect(substringCtx.recordedSecretValues.size).toBe(0);

    const wholeCtx = makeContext({ [PARAM]: short }, new Map([[short, shortExpr]]));
    await resolver.resolve({ Ref: PARAM }, wholeCtx);
    expect(wholeCtx.recordedSecretValues.get(short)).toBe(shortExpr);
  });

  it('carries a sub-floor LITERAL frame the parent recorded as a WHOLE value, through the floorless arm (#2745)', async () => {
    // The whole framed value must stay below `MIN_NEEDLE_LENGTH`, or the substring arm carries it
    // too.
    const short = 'ab'.repeat(Math.max(1, Math.floor((MIN_NEEDLE_LENGTH - 2) / 2)));
    const shortExpr = '{{resolve:secretsmanager:prod/app/tiny:SecretString:v::}}';
    const framed = `p${short}`;
    expect(framed.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    const framedExpr = `p${shortExpr}`;
    const ctx = makeContext(
      { [PARAM]: framed },
      new Map([
        [short, shortExpr],
        [framed, framedExpr],
      ])
    );

    await expect(resolver.resolve({ Ref: PARAM }, ctx)).resolves.toBe(framed);
    expect(ctx.recordedSecretValues.get(framed)).toBe(framedExpr);
    expect(ctx.recordedSecretValues.has(short)).toBe(false);
    expect(redactSecretsForState(framed, ctx.recordedSecretValues)).toBe(framedExpr);
  });

  it("records a framed LOSER under ITS OWN frame, through the parent's per-name association (#3079)", async () => {
    const pin = 'q7';
    const tokenA = '{{resolve:secretsmanager:prod/app/pin-a:SecretString:pin::}}';
    const tokenB = '{{resolve:secretsmanager:prod/app/pin-b:SecretString:pin::}}';
    const parent: RecordedSecretValues = new Map([[pin, tokenB]]);
    recordResolvedPair(parent, tokenA, pin);
    recordResolvedPair(parent, tokenB, pin);
    recordNestedStackParameterExpressions(
      parent,
      'AWS::CloudFormation::Stack',
      { Parameters: { PinA: `port:${pin}`, PinB: `port:${pin}` } },
      { Parameters: { PinA: `port:${tokenA}`, PinB: `port:${tokenB}` } }
    );
    expect(parent.get(`port:${pin}`)).toBe(`port:${tokenB}`);

    const loser = makeContext({ PinA: `port:${pin}`, PinB: `port:${pin}` }, parent);
    await expect(resolver.resolve({ Ref: 'PinA' }, loser)).resolves.toBe(`port:${pin}`);
    expect(loser.recordedSecretValues.get(`port:${pin}`)).toBe(`port:${tokenA}`);
    expect(redactSecretsForState(`port:${pin}`, loser.recordedSecretValues)).toBe(`port:${tokenA}`);

    const survivor = makeContext({ PinA: `port:${pin}`, PinB: `port:${pin}` }, parent);
    await expect(resolver.resolve({ Ref: 'PinB' }, survivor)).resolves.toBe(`port:${pin}`);
    expect(survivor.recordedSecretValues.get(`port:${pin}`)).toBe(`port:${tokenB}`);
  });

  it('records nothing at all when no map was inherited (a top-level stack)', async () => {
    const ctx = makeContext({ [PARAM]: SECRET });

    await expect(resolver.resolve({ Ref: PARAM }, ctx)).resolves.toBe(SECRET);
    expect(ctx.recordedSecretValues.size).toBe(0);
  });

  it('MASKS the inherited plaintext on the `Resolved Ref to parameter` debug line', async () => {
    const ctx = makeContext({ [PARAM]: SECRET }, new Map([[SECRET, EXPR]]));

    await expect(resolver.resolve({ Ref: PARAM }, ctx)).resolves.toBe(SECRET);

    const lines = debugLines();
    expect(lines).toContain('Resolved Ref to parameter');
    expect(lines).toContain(PARAM);
    expect(lines).toContain(SECRET_MASK);
    expect(lines).not.toContain(SECRET);
  });

  it('leaves an ORDINARY parameter value visible on the same line (masking scope control)', async () => {
    const ctx = makeContext({ OtherParam: 'ordinary-public-config' }, new Map([[SECRET, EXPR]]));

    await expect(resolver.resolve({ Ref: 'OtherParam' }, ctx)).resolves.toBe(
      'ordinary-public-config'
    );

    expect(debugLines()).toContain('ordinary-public-config');
  });
});

describe('IntrinsicFunctionResolver.resolveParameters — the inherited-secret seam (#1903)', () => {
  const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

  function tpl(type: string): CloudFormationTemplate {
    return { Parameters: { [PARAM]: { Type: type } }, Resources: {} };
  }

  it('MASKS the plaintext on the `using user-provided value` debug line', async () => {
    await resolver.resolveParameters(tpl('String'), { [PARAM]: SECRET }, {
      inheritedSecrets: new Map([[SECRET, EXPR]]),
    });

    const lines = debugLines();
    expect(lines).toContain('using user-provided value');
    expect(lines).toContain(SECRET_MASK);
    expect(lines).not.toContain(SECRET);
  });

  it('leaves a non-inherited value visible on that line too', async () => {
    await resolver.resolveParameters(tpl('String'), { [PARAM]: 'ordinary-public-config' }, {
      inheritedSecrets: new Map([[SECRET, EXPR]]),
    });
    expect(debugLines()).toContain('ordinary-public-config');
  });

  it('REFUSES a Type: Number parameter fed an inherited secret, naming the parameter', async () => {
    await expect(
      resolver.resolveParameters(tpl('Number'), { [PARAM]: SECRET }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      })
    ).rejects.toThrow(/referencetoParentStage/);
  });

  it('never quotes the secret in the refusal message', async () => {
    let message: string | undefined;
    try {
      await resolver.resolveParameters(tpl('Number'), { [PARAM]: SECRET }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBeDefined();
    expect(message).not.toContain(SECRET);
    expect(message).toContain("Type: Number");
  });

  it('does NOT refuse a List<AWS::...> parameter carrying a comma-FREE secret (#2347)', async () => {
    await expect(
      resolver.resolveParameters(
        tpl('List<AWS::EC2::Subnet::Id>'),
        { [PARAM]: `subnet-a,${SECRET},subnet-c` },
        { inheritedSecrets: new Map([[SECRET, EXPR]]) }
      )
    ).resolves.toEqual({ [PARAM]: ['subnet-a', SECRET, 'subnet-c'] });
  });

  it('REFUSES a List<AWS::...> parameter whose secret CONTAINS a comma (#2347)', async () => {
    const JSON_SECRET = '{"user":"root","pass":"hunter2"}';
    const JSON_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:::}}';
    await expect(
      resolver.resolveParameters(
        tpl('List<AWS::EC2::SecurityGroup::Id>'),
        { [PARAM]: JSON_SECRET },
        { inheritedSecrets: new Map([[JSON_SECRET, JSON_EXPR]]) }
      )
    ).rejects.toThrow(/List<AWS::EC2::SecurityGroup::Id>/);
  });

  it('refuses List<Number> on the same terms', async () => {
    await expect(
      resolver.resolveParameters(tpl('List<Number>'), { [PARAM]: `1,${SECRET},3` }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      })
    ).rejects.toThrow(/List<Number>/);
  });

  it('does NOT refuse a Number parameter whose value carries no inherited secret', async () => {
    await expect(
      resolver.resolveParameters(tpl('Number'), { [PARAM]: '8080' }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      })
    ).resolves.toEqual({ [PARAM]: 8080 });
  });

  it('does NOT refuse a String parameter carrying the secret — that is the path that WORKS', async () => {
    await expect(
      resolver.resolveParameters(tpl('String'), { [PARAM]: SECRET }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      })
    ).resolves.toEqual({ [PARAM]: SECRET });
  });

  it('does NOT refuse CommaDelimitedList — its elements stay strings, which the redactor handles', async () => {
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: `a,${SECRET},c` }, {
        inheritedSecrets: new Map([[SECRET, EXPR]]),
      })
    ).resolves.toEqual({ [PARAM]: ['a', SECRET, 'c'] });
  });

  it('REFUSES a CommaDelimitedList whose secret CONTAINS a comma - the JSON-blob shape', async () => {
    const JSON_SECRET = '{"user":"root","pass":"hunter2"}';
    const JSON_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:::}}';
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: JSON_SECRET }, {
        inheritedSecrets: new Map([[JSON_SECRET, JSON_EXPR]]),
      })
    ).rejects.toThrow(/NESTED_STACK_SECRET_PARAMETER_TYPE|declared 'Type: CommaDelimitedList'/);
  });

  it('never quotes the shredded secret in the CommaDelimitedList refusal', async () => {
    const JSON_SECRET = '{"user":"root","pass":"hunter2"}';
    const JSON_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:::}}';
    let message = '';
    try {
      await resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: JSON_SECRET }, {
        inheritedSecrets: new Map([[JSON_SECRET, JSON_EXPR]]),
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain(JSON_SECRET);
    expect(message).not.toContain('hunter2');
    expect(message).not.toContain('"user":"root"');
  });

  it('does NOT refuse a CommaDelimitedList or Number fed a parent NoEcho PARAMETER value (go-to-k/cdkd#4043 round 11)', async () => {
    const list = 'alpha-piece-r11,bravo-piece-r11';
    const listBag: RecordedSecretValues = new Map();
    recordNoEchoParameterFreshValue(list, listBag);
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: list }, {
        inheritedSecrets: listBag,
      })
    ).resolves.toEqual({ [PARAM]: ['alpha-piece-r11', 'bravo-piece-r11'] });
    const portBag: RecordedSecretValues = new Map();
    recordNoEchoParameterFreshValue('5432', portBag);
    await expect(
      resolver.resolveParameters(tpl('Number'), { [PARAM]: '5432' }, { inheritedSecrets: portBag })
    ).resolves.toEqual({ [PARAM]: 5432 });
  });

  describe('a NoEcho parameter value and a secret reference resolving to the SAME plaintext (round 12)', () => {
    const SHARED = 'shared-secret-piece-1,shared-secret-piece-2';
    const REF = '{{resolve:secretsmanager:prod/db:SecretString:::}}';

    it('refuses when the NoEcho value was recorded FIRST and the reference overwrote it', async () => {
      const bag: RecordedSecretValues = new Map();
      recordNoEchoParameterFreshValue(SHARED, bag);
      bag.set(SHARED, REF);
      recordResolvedPair(bag, REF, SHARED);
      await expect(
        resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: SHARED }, {
          inheritedSecrets: bag,
        })
      ).rejects.toThrow(/declared 'Type: CommaDelimitedList'/);
    });

    it('refuses when the reference was recorded FIRST and the NoEcho value after it', async () => {
      const bag: RecordedSecretValues = new Map([[SHARED, REF]]);
      recordResolvedPair(bag, REF, SHARED);
      recordNoEchoParameterFreshValue(SHARED, bag);
      expect(bag.get(SHARED)).toBe(REF);
      await expect(
        resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: SHARED }, {
          inheritedSecrets: bag,
        })
      ).rejects.toThrow(/declared 'Type: CommaDelimitedList'/);
    });

    it('does not refuse the NoEcho value alone (the control)', async () => {
      const bag: RecordedSecretValues = new Map();
      recordNoEchoParameterFreshValue(SHARED, bag);
      await expect(
        resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: SHARED }, {
          inheritedSecrets: bag,
        })
      ).resolves.toEqual({ [PARAM]: SHARED.split(',') });
    });
  });

  it('still refuses a secret pair beside a NoEcho parameter entry in the same bag', async () => {
    const JSON_SECRET = '{"user":"root","pass":"hunter2"}';
    const bag: RecordedSecretValues = new Map([
      [JSON_SECRET, '{{resolve:secretsmanager:prod/db:SecretString:::}}'],
    ]);
    recordNoEchoParameterFreshValue('alpha-piece-r11,bravo-piece-r11', bag);
    await expect(
      resolver.resolveParameters(tpl('CommaDelimitedList'), { [PARAM]: JSON_SECRET }, {
        inheritedSecrets: bag,
      })
    ).rejects.toThrow(/declared 'Type: CommaDelimitedList'/);
  });

  it('does NOT refuse a Number parameter when NOTHING was inherited (a top-level stack)', async () => {
    await expect(
      resolver.resolveParameters(tpl('Number'), { [PARAM]: SECRET })
    ).resolves.toEqual({ [PARAM]: Number(SECRET) });
  });
});
