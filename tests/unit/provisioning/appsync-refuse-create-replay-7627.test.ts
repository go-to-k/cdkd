import { describe, it, expect } from 'vite-plus/test';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';

/**
 * go-to-k/cdkd#7627: an AppSync DataSource / Resolver whose composite-id
 * segment holds a `|` is refused on a deploy, while a state replay (the
 * rollback's delete-first reversal) warns and goes on. `refuseCreate` must hand
 * its pre-flight the same replay sink `create()` does, or the reversal refuses
 * a record `create()` would restore. The wire fence's bags carry no `|`, so
 * these cases pin it.
 */
const CASES: { type: string; props: Record<string, unknown> }[] = [
  { type: 'AWS::AppSync::DataSource', props: { ApiId: 'api|x', Name: 'ds', Type: 'NONE' } },
  {
    type: 'AWS::AppSync::Resolver',
    props: { ApiId: 'api|x', TypeName: 'Query', FieldName: 'f' },
  },
];

describe('AppSync refuseCreate under a state replay (#7627)', () => {
  it.each(CASES)('$type: refused on a deploy', ({ type, props }) => {
    expect(() => new AppSyncProvider().refuseCreate('R', type, structuredClone(props))).toThrow(
      /contains '\|'/
    );
  });

  it.each(CASES)('$type: not refused on a replay, as create() warns instead', ({ type, props }) => {
    expect(() =>
      new AppSyncProvider().refuseCreate('R', type, structuredClone(props), { replayingState: true })
    ).not.toThrow();
  });
});
