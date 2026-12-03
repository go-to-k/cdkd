import { describe, it, expect } from 'vite-plus/test';
import { NestedStackProvider } from '../../../src/provisioning/providers/nested-stack-provider.js';
import {
  withNestedStackContext,
  type NestedStackProviderContext,
} from '../../../src/provisioning/nested-stack-context.js';

/**
 * go-to-k/cdkd#7627: `NestedStackProvider.refuseCreate` is `create()`'s
 * pre-flight, which a destroy-then-create replacement runs BEFORE deleting the
 * old child stack. It reads the nested-deploy context the deploy entry point
 * binds (`withNestedStackContext`) and refuses, as `create()` does before it
 * reads a file or deploys anything: no context, a destroy-mode context, a
 * missing asset path, and a non-scalar child parameter. The template-tree
 * check and the child template read stay in `create()` (they read files).
 */

const TYPE = 'AWS::CloudFormation::Stack';

function deployContext(nestedTemplates: Record<string, string>): NestedStackProviderContext {
  return {
    parentStackName: 'Parent',
    parentRegion: 'us-east-1',
    accountId: '123456789012',
    nestedTemplates,
    dagBuilder: {},
    diffCalculator: {},
  } as unknown as NestedStackProviderContext;
}

/** The message `fn` throws, or `undefined` when it does not throw. */
async function thrownMessage(fn: () => unknown): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Run `fn` under `ctx`, or with no context bound when `ctx` is undefined. */
function under<T>(ctx: NestedStackProviderContext | undefined, fn: () => T): T {
  return ctx === undefined ? fn() : withNestedStackContext(ctx, fn);
}

describe('NestedStackProvider.refuseCreate mirrors create() (go-to-k/cdkd#7627)', () => {
  const cases: ReadonlyArray<
    readonly [string, NestedStackProviderContext | undefined, Record<string, unknown>, RegExp]
  > = [
    ['no nested-stack context', undefined, {}, /invoked outside withNestedStackContext\(\) scope/],
    [
      'a destroy-mode context',
      { parentStackName: 'Parent', parentRegion: 'us-east-1' } as NestedStackProviderContext,
      {},
      /deploy-mode context fields .* are missing/,
    ],
    [
      'a missing asset path',
      deployContext({}),
      {},
      /Nested template file not found for AWS::CloudFormation::Stack Child/,
    ],
    [
      'a non-scalar child parameter',
      deployContext({ Child: '/nonexistent/child.template.json' }),
      { Parameters: { P: { Ref: 'X' } } },
      /child Parameter P resolved to a non-scalar value \(type=object\)/,
    ],
  ];

  for (const [label, ctx, properties, pattern] of cases) {
    it(`refuses ${label} with create()'s message`, async () => {
      const provider = new NestedStackProvider();
      const fromRefuse = await under(ctx, () =>
        thrownMessage(() => provider.refuseCreate('Child', TYPE, properties))
      );
      const fromCreate = await under(ctx, () =>
        thrownMessage(() => provider.create('Child', TYPE, properties))
      );
      expect(fromRefuse).toMatch(pattern);
      expect(fromRefuse).toBe(fromCreate);
    });
  }

  it('does not throw for a valid bag, and reads no file (the template path does not exist)', () => {
    const provider = new NestedStackProvider();
    const result = withNestedStackContext(
      deployContext({ Child: '/nonexistent/child.template.json' }),
      () => provider.refuseCreate('Child', TYPE, { Parameters: { Size: 3, Names: ['a', 'b'] } })
    );
    expect(result.childParameters).toEqual({ Size: '3', Names: 'a,b' });
  });
});
