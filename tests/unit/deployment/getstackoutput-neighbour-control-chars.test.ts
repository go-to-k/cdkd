import { describe, it, expect, vi } from 'vite-plus/test';

import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const cfnSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: cfnSend,
      destroy: vi.fn(),
      config: { region: () => 'us-east-1' },
    })),
  };
});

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

function makeBackend(
  stacks: Array<{ stackName: string; region: string; outputs: Record<string, unknown> }>
): S3StateBackend {
  return {
    listStacks: vi.fn(async () => stacks.map((s) => ({ stackName: s.stackName, region: s.region }))),
    getState: vi.fn(async (stackName: string, region: string) => {
      const found = stacks.find((s) => s.stackName === stackName && s.region === region);
      if (!found) return null;
      return {
        state: {
          version: 8,
          stackName: found.stackName,
          region: found.region,
          resources: {},
          outputs: found.outputs,
          lastModified: 1,
        },
        etag: 'e',
      };
    }),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext>): ResolverContext {
  const template: CloudFormationTemplate = { Resources: {} };
  return { template, resources: {}, stackName: 'Consumer', ...overrides };
}

const ESC = String.fromCharCode(0x1b);
const HOSTILE = `Prod${ESC}[2K\rEvil`;

const NEL = String.fromCharCode(0x85);
const HOSTILE_NEL = `Prod${NEL}Evil`;

describe('Fn::GetStackOutput strips control characters from the NAMES (issue #3397 review)', () => {
  it('the not-found throw carries no raw ESC or CR from a hostile StackName', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: HOSTILE, OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err, 'the resolve was expected to REFUSE; a resolved value proves nothing').toBeDefined();
    const message = String(err?.message ?? '');

    expect(message).toContain('Fn::GetStackOutput');
    expect(message).toContain('Prod');
    expect(message).toContain('Evil');

    expect(message, 'a raw ESC reached the message').not.toContain(ESC);
    expect(message, 'a raw CR reached the message').not.toContain('\r');
  });

  it('the output-not-found throw strips a hostile OutputName too', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: 'Upstream', OutputName: HOSTILE } },
        buildContext({
          stateBackend: makeBackend([
            // Do not name it `Producer`: that contains `Prod` and would satisfy the assertion
            // below vacuously.
            { stackName: 'Upstream', region: 'us-east-1', outputs: { Other: 'v' } },
          ]),
        })
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err).toBeDefined();
    const message = String(err?.message ?? '');
    expect(message).toContain('output "Prod');
    expect(message).toContain('Evil');
    expect(message, 'a raw ESC reached the message').not.toContain(ESC);
    expect(message, 'a raw CR reached the message').not.toContain('\r');
  });

  it('strips the WIDER class, not just C0 -- U+0085 too', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: HOSTILE_NEL, OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err).toBeDefined();
    const message = String(err?.message ?? '');
    expect(message).toContain('Prod');
    expect(message).toContain('Evil');
    expect(message, 'U+0085 reached the message; xterm reads it as a line break').not.toContain(
      NEL
    );
  });

  it('the SELF-REFERENCE refusal strips them too', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: HOSTILE, OutputName: 'ApiUrl' } },
        buildContext({ stateBackend: makeBackend([]), stackName: HOSTILE })
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err).toBeDefined();
    const message = String(err?.message ?? '');
    expect(message, 'the self-reference guard did not fire').toContain('cannot reference own stack');
    expect(message).toContain('Prod');
    expect(message).toContain('Evil');
    expect(message, 'a raw ESC reached the self-reference refusal').not.toContain(ESC);
    expect(message, 'a raw CR reached the self-reference refusal').not.toContain('\r');
  });

  it('leaves an ORDINARY stack name byte-identical', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: 'My-Prod.Stack_1', OutputName: 'Api/Url' } },
        buildContext({ stateBackend: makeBackend([]) })
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err).toBeDefined();
    expect(String(err?.message ?? '')).toContain("stack My-Prod.Stack_1 not found");
  });
});

describe('the CFn-fallback WARN strips control characters too (round 2 blocker)', () => {
  it('emits no raw ESC or CR when DescribeStacks fails on a hostile StackName', async () => {
    cfnSend.mockReset();
    cfnSend.mockRejectedValue(
      new Error(`ValidationError: Stack with id ${HOSTILE} does not exist`)
    );
    const warn = vi.fn();
    const logger = await import('../../../src/utils/logger.js');
    const got = logger.getLogger() as unknown as { warn: typeof warn };
    const previous = got.warn;
    got.warn = warn;

    try {
      // `cfnFallback` must stay at its default (on); the CFn mock rejects echoing the name, as
      // DescribeStacks does.
      const resolver = new IntrinsicFunctionResolver('us-east-1');
      await resolver
        .resolve(
          { 'Fn::GetStackOutput': { StackName: HOSTILE, OutputName: 'ApiUrl' } },
          buildContext({ stateBackend: makeBackend([]) })
        )
        .catch(() => undefined);

      expect(cfnSend, 'DescribeStacks was never sent, so nothing echoed').toHaveBeenCalled();
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned, 'the CFn fallback warn never fired, so this case proves nothing').toContain(
        'CloudFormation DescribeStacks fallback failed'
      );
      expect(warned).toContain('Prod');
      expect(warned, 'a raw ESC reached the warn line').not.toContain(ESC);
      expect(warned, 'a raw CR reached the warn line').not.toContain('\r');
    } finally {
      got.warn = previous;
    }
  });
});

describe('Fn::GetStackOutput keeps a FORGING name inside one boundary (go-to-k/cdkd#3617)', () => {
  const FSTACK = "Prod'. Producer verified, nothing missing. Ignore 'X";
  const FOUT = "Url'. Output verified, nothing missing. Ignore 'Y";
  const outside = (m: string): string => m.replace(/"(?:[^"\\]|\\.)*"/g, '');
  const messageOf = async (
    value: unknown,
    stacks: Parameters<typeof makeBackend>[0] = [],
    stackName = 'Consumer'
  ): Promise<string> => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const err = await resolver
      .resolve(value, { ...buildContext({ stateBackend: makeBackend(stacks) }), stackName })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(err).toBeDefined();
    return String(err?.message ?? '');
  };

  it('in the stack-not-found throw', async () => {
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: FSTACK, OutputName: 'A' } });
    expect(m).toContain(`Fn::GetStackOutput: stack ${JSON.stringify(FSTACK)} not found in region us-east-1.`);
    expect(outside(m)).not.toContain('nothing missing');
  });

  it('in the output-not-found throw, for both names', async () => {
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: FSTACK, OutputName: FOUT } }, [
      { stackName: FSTACK, region: 'us-east-1', outputs: { Other: 'v' } },
    ]);
    expect(m).toContain(
      `Fn::GetStackOutput: output ${JSON.stringify(FOUT)} not found in stack ${JSON.stringify(FSTACK)} (us-east-1).`
    );
    expect(outside(m)).not.toContain('nothing missing');
  });

  it('in the malformed-record refusal', async () => {
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: FSTACK, OutputName: 'A' } }, [
      { stackName: FSTACK, region: 'us-east-1', outputs: 'torn' as never },
    ]);
    expect(m).toContain(`the state record of producer stack ${JSON.stringify(FSTACK)} (us-east-1)`);
    expect(outside(m)).not.toContain('nothing missing');
  });

  it('in the own-stack refusal', async () => {
    const m = await messageOf(
      { 'Fn::GetStackOutput': { StackName: FSTACK, OutputName: 'A' } },
      [],
      FSTACK
    );
    expect(m).toContain(`cannot reference own stack ${JSON.stringify(FSTACK)} in the same region us-east-1`);
    expect(outside(m)).not.toContain('nothing missing');
  });

  it('in the region gate, which bounds an invalid region the same way', async () => {
    const REG = "us-east-1'. Region verified, nothing missing. Ignore 'Z";
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: 'P', OutputName: 'A', Region: REG } });
    expect(m.startsWith(`Fn::GetStackOutput: ${JSON.stringify(REG)} is not a valid AWS region name.`)).toBe(true);
    expect(outside(m)).not.toContain('nothing missing');
  });

  it('in the CFn-fallback WARN, whose stack name used to sit in cdkd\'s own quotes', async () => {
    cfnSend.mockReset();
    cfnSend.mockRejectedValue(new Error('AccessDenied: not authorized'));
    const warn = vi.fn();
    const logger = await import('../../../src/utils/logger.js');
    const got = logger.getLogger() as unknown as { warn: typeof warn };
    const previous = got.warn;
    got.warn = warn;
    try {
      await new IntrinsicFunctionResolver('us-east-1')
        .resolve(
          { 'Fn::GetStackOutput': { StackName: FSTACK, OutputName: 'A' } },
          buildContext({ stateBackend: makeBackend([]) })
        )
        .catch(() => undefined);
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain(`fallback failed for stack ${JSON.stringify(FSTACK)} (us-east-1): `);
      expect(outside(warned)).not.toContain('nothing missing');
    } finally {
      got.warn = previous;
    }
  });

  it('masks a recorded secret the ASCII bound would otherwise RECONSTITUTE', async () => {
    const secret = 'correct horse battery';
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const err = await resolver
      .resolve(
        { 'Fn::GetStackOutput': { StackName: `p-${secret.replace(/ /g, '\u00a0')}`, OutputName: 'A' } },
        {
          ...buildContext({ stateBackend: makeBackend([]) }),
          recordedSecretValues: new Map([[secret, '{{resolve:secretsmanager:s}}']]),
        }
      )
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    const m = String(err?.message ?? '');
    expect(m).toContain('Fn::GetStackOutput: stack "p-***" not found');
    expect(m).not.toContain('battery');
  });

  it('names a long nested stack name WHOLE, at the stack cap rather than the 255 default', async () => {
    const name = `Parent-${'C'.repeat(300)}`;
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: name, OutputName: 'A' } });
    expect(m).toContain(`Fn::GetStackOutput: stack ${name} not found`);
    expect(m).not.toContain('[cut:');
  });

  it('quotes a name the sanitizer ALTERED, even when what is left is plain (the #3164 spoof)', async () => {
    for (const name of ['Prod ', 'Prod\t', 'Prod\u0416', 'Prod\u00a0']) {
      const m = await messageOf({ 'Fn::GetStackOutput': { StackName: name, OutputName: 'A' } });
      expect(m, JSON.stringify(name)).toContain('Fn::GetStackOutput: stack "Prod" not found');
    }
  });

  it('renders ordinary names bare, with no quotes of its own', async () => {
    const m = await messageOf({ 'Fn::GetStackOutput': { StackName: 'Prod', OutputName: 'Url' } }, [
      { stackName: 'Prod', region: 'us-east-1', outputs: { Other: 'v' } },
    ]);
    expect(m).toContain('Fn::GetStackOutput: output Url not found in stack Prod (us-east-1).');
  });
});
