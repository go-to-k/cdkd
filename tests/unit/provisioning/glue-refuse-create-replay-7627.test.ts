import { describe, it, expect } from 'vite-plus/test';
import { GlueProvider } from '../../../src/provisioning/providers/glue-provider.js';

/**
 * go-to-k/cdkd#7627: a Glue Table declaring
 * `OpenTableFormatInput.IcebergInput.IcebergTableInput` is refused on a deploy
 * (issue #1454), while a state replay (the rollback's delete-first reversal)
 * warns and goes on. `refuseCreate` must hand its pre-flight the same replay
 * context `create()` does, or the reversal refuses a record `create()` would
 * restore. The wire fence's bags never declare that member, so this pins it.
 */
const PROPS: Record<string, unknown> = {
  DatabaseName: 'db',
  TableInput: { Name: 't' },
  OpenTableFormatInput: {
    IcebergInput: { MetadataOperation: 'CREATE', IcebergTableInput: { Location: 's3://b/t' } },
  },
};

describe('Glue refuseCreate under a state replay (#7627)', () => {
  it('AWS::Glue::Table: refused on a deploy', () => {
    expect(() =>
      new GlueProvider().refuseCreate('R', 'AWS::Glue::Table', structuredClone(PROPS))
    ).toThrow(/IcebergTableInput/);
  });

  it('AWS::Glue::Table: not refused on a replay, as create() warns instead', () => {
    expect(() =>
      new GlueProvider().refuseCreate('R', 'AWS::Glue::Table', structuredClone(PROPS), {
        replayingState: true,
      })
    ).not.toThrow();
  });
});
