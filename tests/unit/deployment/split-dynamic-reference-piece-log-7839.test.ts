/**
 * go-to-k/cdkd#7839 (found by `credential-log-masking-pbt.test.ts`): an
 * `Fn::Split` piece of a `{{resolve:secretsmanager:...}}` value was masked on
 * the `Resolved Fn::Split` line alone (its position twin, #3100), and never
 * recorded into the pass's bag. The provider's lines, masked at the logger
 * sink with that bag (`withCurrentResourceSecrets`, as `create.ts` binds it),
 * printed the piece: `Select(0, Split('-', <secret>))`. A piece of a bag's
 * PERSISTED plaintext is now recorded as a LOG-ONLY needle, as a piece of a
 * `NoEcho` value already was (#4049); what the bag persists is unchanged.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { getLogger } from '../../../src/utils/logger.js';
import { runStackBuffered } from '../../../src/utils/stack-context.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { logOnlyValuesOf } from '../../../src/deployment/secret-redaction/log-only.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SECRET = 'pieceonevalue7839-piecetwovalue7839';
const SECRET_ID = 'split-piece-7839';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => ({
        SecretString: 'pieceonevalue7839-piecetwovalue7839',
        ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:split-piece-7839-AbCdEf',
      }),
    },
  };
  return { getAwsClients: () => clients };
});

function context(): ResolverContext {
  return {
    template: { Resources: {} } as unknown as CloudFormationTemplate,
    resources: {},
    parameters: {},
    recordedSecretValues: new Map(),
    secretNameNeedles: () => undefined,
  };
}

/** Resolve `value`, then print it as a provider does, under the pass's bag. */
async function resolveAndPrint(
  value: unknown
): Promise<{ resolved: unknown; lines: string[]; ctx: ResolverContext }> {
  const ctx = context();
  const run = await runStackBuffered(async () => {
    const resolved = await new IntrinsicFunctionResolver('us-east-1').resolve(value, ctx);
    withCurrentResourceSecrets(ctx.recordedSecretValues!, () =>
      getLogger().child('Provider7839').debug(`Creating with ${JSON.stringify(resolved)}`)
    );
    return resolved;
  });
  if (!run.ok) throw run.error;
  return { resolved: run.result, lines: run.lines, ctx };
}

let previous: ReturnType<ReturnType<typeof getLogger>['getLevel']>;
beforeEach(() => {
  previous = getLogger().getLevel();
  getLogger().setLevel('debug');
});
afterEach(() => getLogger().setLevel(previous));

describe('a Fn::Split piece of a dynamic-reference secret (go-to-k/cdkd#7839)', () => {
  const reference = `{{resolve:secretsmanager:${SECRET_ID}}}`;

  for (const [name, value, piece] of [
    ['the secret itself', { 'Fn::Select': [0, { 'Fn::Split': ['-', reference] }] }, 'pieceonevalue7839'],
    [
      'a Join embedding it',
      { 'Fn::Select': [1, { 'Fn::Split': ['-', { 'Fn::Join': ['', ['abc-', reference]] }] }] },
      'pieceonevalue7839',
    ],
    [
      'the second piece',
      { 'Fn::Select': [1, { 'Fn::Split': ['-', reference] }] },
      'piecetwovalue7839',
    ],
  ] as const) {
    it(`masks the piece on a provider line under the bag: ${name}`, async () => {
      const { resolved, lines, ctx } = await resolveAndPrint(value);
      // The value sent is the piece.
      expect(resolved).toBe(piece);
      const provider = lines.find((l) => l.includes('[Provider7839]'));
      expect(provider).toContain('Creating with "***"');
      expect(lines.join('\n')).not.toContain(piece);
      // LOG-ONLY: the persisted map holds the secret's own pair and nothing else.
      expect([...ctx.recordedSecretValues!.keys()]).toEqual([SECRET]);
      expect(logOnlyValuesOf.get(ctx.recordedSecretValues!)?.has(piece)).toBe(true);
    });
  }

  // A nested child splitting a parameter its parent resolved from the
  // reference: the `Ref` copies the parent's pair into the child's own bag
  // (`recordInheritedParameterSecrets`), so the child's provider masks it too.
  it('masks the piece in a nested child splitting a parent-resolved parameter', async () => {
    const inherited = new Map([[SECRET, reference]]);
    const ctx: ResolverContext = {
      template: { Parameters: { P: { Type: 'String' } }, Resources: {} } as unknown as CloudFormationTemplate,
      resources: {},
      parameters: { P: SECRET },
      recordedSecretValues: new Map(),
      inheritedSecrets: inherited,
      secretNameNeedles: () => undefined,
    };
    const run = await runStackBuffered(async () => {
      const resolved = await new IntrinsicFunctionResolver('us-east-1').resolve(
        { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'P' }] }] },
        ctx
      );
      withCurrentResourceSecrets(ctx.recordedSecretValues!, () =>
        getLogger().child('Provider7839').debug(`Creating with ${JSON.stringify(resolved)}`)
      );
    });
    expect([...ctx.recordedSecretValues!.keys()]).toEqual([SECRET]);
    const provider = run.lines.find((l) => l.includes('[Provider7839]'));
    expect(provider).toContain('Creating with "***"');
    expect(run.lines.join('\n')).not.toContain('pieceonevalue7839');
  });

  it('records nothing for a split of text holding no secret', async () => {
    const { lines, ctx } = await resolveAndPrint({
      'Fn::Join': [
        '',
        [reference, { 'Fn::Select': [0, { 'Fn::Split': ['-', 'plain-visible-text'] }] }],
      ],
    });
    expect(lines.find((l) => l.includes('[Provider7839]'))).toContain('"***plain"');
    expect(logOnlyValuesOf.get(ctx.recordedSecretValues!)).toBeUndefined();
  });
});
