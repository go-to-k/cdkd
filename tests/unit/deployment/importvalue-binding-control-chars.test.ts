import { describe, it, expect, vi } from 'vite-plus/test';

import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import type { ExportIndexStore } from '../../../src/state/export-index-store.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

/**
 * Mocked at the package because the resolver builds its own SSM client; an empty answer drives
 * not-found.
 */
const ssmSend = vi.hoisted(() => vi.fn(async () => ({ Parameter: undefined })));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-ssm')>();
  return {
    ...actual,
    SSMClient: vi.fn(() => ({
      send: ssmSend,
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

const ESC = String.fromCharCode(0x1b);
const HOSTILE = `Prod${ESC}[2K\rEvil`;

/** U+2028: `stripControlChars` leaves it in; only `displaySafe` removes it. */
const LS = ' ';

function emptyBackend(): S3StateBackend {
  return {
    listStacks: vi.fn(async () => []),
    getState: vi.fn(async () => null),
  } as unknown as S3StateBackend;
}

function buildContext(overrides: Partial<ResolverContext> = {}): ResolverContext {
  const template: CloudFormationTemplate = { Resources: {} };
  return {
    template,
    resources: {},
    stackName: 'Consumer',
    stateBackend: emptyBackend(),
    ...overrides,
  };
}

async function captureLog<T extends 'warn' | 'debug' | 'error' | 'info'>(
  method: T,
  body: () => Promise<void>
): Promise<string> {
  const calls = vi.fn();
  const logger = await import('../../../src/utils/logger.js');
  const got = logger.getLogger() as unknown as Record<string, unknown>;
  const previous = got[method];
  got[method] = calls;
  try {
    await body();
  } finally {
    got[method] = previous;
  }
  return calls.mock.calls.map((c) => String(c[0])).join('\n');
}

describe('Fn::ImportValue renders its export name through the display builder (go-to-k/cdkd#3426)', () => {
  it('the exports-index WARN carries no raw ESC or CR — the site the issue called sharpest', async () => {
    const failingIndex = {
      lookup: vi.fn(async () => {
        throw new Error('AccessDenied: cdkd/_index/us-east-1/exports.json');
      }),
    } as unknown as ExportIndexStore;

    const warned = await captureLog('warn', async () => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      await resolver
        .resolve({ 'Fn::ImportValue': HOSTILE }, buildContext({ exportIndex: failingIndex }))
        .catch(() => undefined);
    });

    expect(warned, 'the index-lookup warn never fired, so this case proves nothing').toContain(
      'Exports index lookup failed'
    );
    expect(warned).toContain('lookup failed for an export whose name is not a plain identifier:');
    expect(warned, 'a raw ESC reached the index-lookup warn').not.toContain(ESC);
    expect(warned, 'a raw CR reached the index-lookup warn').not.toContain('\r');
  });

  it('the not-found THROW carries no raw ESC or CR', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve({ 'Fn::ImportValue': HOSTILE }, buildContext())
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err, 'the resolve was expected to REFUSE; a resolved value proves nothing').toBeDefined();
    const message = String(err?.message ?? '');
    expect(message).toContain('not found in any stack');
    expect(message).toContain('export (not shown: it is not a plain identifier) not found');
    expect(message, 'a raw ESC reached the throw').not.toContain(ESC);
    expect(message, 'a raw CR reached the throw').not.toContain('\r');
  });

  it('strips the class `stripControlChars` does NOT cover — U+2028', async () => {
    // Asserted on the DEBUG line: the throw describes an altered name, so it cannot show U+2028
    // handling.
    const debugged = await captureLog('debug', async () => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      await resolver
        .resolve({ 'Fn::ImportValue': `Prod${LS}Evil` }, buildContext())
        .catch(() => undefined);
    });
    const line = debugged.split('\n').find((l) => l.startsWith('Resolving Fn::ImportValue: '));
    expect(line, 'the binding debug line never fired, so this case proves nothing').toBeDefined();
    expect(line).toContain('Prod');
    expect(line).toContain('Evil');
    expect(line, 'U+2028 reached the binding').not.toContain(LS);
  });

  it('leaves an ORDINARY export name byte-identical', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve({ 'Fn::ImportValue': 'My-Prod:Api-Url.v1' }, buildContext())
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err).toBeDefined();
    expect(String(err?.message ?? '')).toContain("export 'My-Prod:Api-Url.v1' not found");
  });
});

describe('an Fn::Sub PLACEHOLDER NAME cannot forge a line either (go-to-k/cdkd#3426 sweep)', () => {
  it('the Ref-not-found warn carries no raw ESC or CR', async () => {
    const warned = await captureLog('warn', async () => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      await resolver
        .resolve({ 'Fn::Sub': `x\${${HOSTILE}}` }, buildContext())
        .catch(() => undefined);
    });

    expect(warned, 'the Ref-not-found warn never fired, so this case proves nothing').toContain(
      'not a resource, parameter, or pseudo parameter'
    );
    expect(warned).toContain('Prod');
    expect(warned).toContain('Evil');
    expect(warned, 'a raw ESC reached the Ref-not-found warn').not.toContain(ESC);
    expect(warned, 'a raw CR reached the Ref-not-found warn').not.toContain('\r');
  });
});

describe('the parameter-value debug lines sanitize too (go-to-k/cdkd#3426 sweep)', () => {
  it("a template DEFAULT reaches the debug line stripped, through maskInherited's own sanitizer", async () => {
    // Must use the `Default` arm: the user-provided line is sanitized earlier, hiding a broken
    // `maskInherited`.
    const logged = await captureLog('debug', async () => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      await resolver.resolveParameters({
        Resources: {},
        Parameters: { Stage: { Type: 'String', Default: HOSTILE } },
      });
    });

    expect(logged, 'the default-value parameter line never fired').toContain('using default value');
    expect(logged).toContain('Prod');
    expect(logged).toContain('Evil');
    expect(logged, 'a raw ESC reached the parameter debug line').not.toContain(ESC);
    expect(logged, 'a raw CR reached the parameter debug line').not.toContain('\r');
  });

  it("strips U+2028 there too, which is the half stripControlChars cannot do", async () => {
    const logged = await captureLog('debug', async () => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      await resolver.resolveParameters({
        Resources: {},
        Parameters: { Stage: { Type: 'String', Default: `Prod${LS}Evil` } },
      });
    });

    expect(logged, 'the default-value parameter line never fired').toContain('using default value');
    expect(logged).toContain('Prod');
    expect(logged).toContain('Evil');
    expect(logged, 'U+2028 reached the parameter debug line').not.toContain(LS);
  });
});

describe('the dynamic-reference bindings sanitize too (go-to-k/cdkd#3426 sweep)', () => {
  it('a hostile SSM parameter name is kept out of its refusal', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });

    const err = await resolver
      .resolve(`{{resolve:ssm:${HOSTILE}}}`, buildContext())
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );

    expect(err, 'the dynamic reference was expected to FAIL to resolve').toBeDefined();
    const message = String(err?.message ?? '');
    expect(message, 'a different SSM failure fired, so this case proves nothing').toContain(
      'SSM parameter'
    );
    expect(message).toContain('SSM parameter (not shown: it is not a plain identifier)');
    expect(message, 'a raw ESC reached the SSM refusal').not.toContain(ESC);
    expect(message, 'a raw CR reached the SSM refusal').not.toContain('\r');
  });
});
