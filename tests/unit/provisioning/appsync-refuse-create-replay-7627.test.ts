import { describe, it, expect } from 'vite-plus/test';
import { AppSyncProvider } from '../../../src/provisioning/providers/appsync-provider.js';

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
