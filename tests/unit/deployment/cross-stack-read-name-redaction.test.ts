import { describe, it, expect, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { StackState } from '../../../src/types/state.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';

const SECRET_EXPR = '{{resolve:secretsmanager:prod/db:SecretString:password::}}';
const SECRET_PLAINTEXT = 'correct-horse-battery-staple';

function makeEngine(): DeployEngine {
  return new DeployEngine(
    { saveState: vi.fn(), getState: vi.fn(), listStacks: vi.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { dryRun: false },
    'us-east-1'
  );
}

/**
 * Seed `outputsPassSecretMaps`, not `outputSecrets`: assigning the latter skips the drain under
 * test.
 */
function seedSecrets(
  engine: DeployEngine,
  where: 'resource' | 'outputs',
  pairs: RecordedSecretValues
): void {
  const priv = engine as unknown as {
    secretsRun: { perResourceSecrets: Map<string, RecordedSecretValues> };
    outputsRun: { outputsPassSecretMaps: RecordedSecretValues[] };
  };
  if (where === 'resource') priv.secretsRun.perResourceSecrets.set('SomeResource', pairs);
  else priv.outputsRun.outputsPassSecretMaps.push(pairs);
}

function redact(engine: DeployEngine, state: StackState): StackState {
  return (
    engine as unknown as { redactStateForPersist(s: StackState): StackState }
  ).redactStateForPersist(state);
}

function baseState(overrides: Partial<StackState>): StackState {
  return {
    version: 10,
    stackName: 'Consumer',
    region: 'us-east-1',
    resources: {},
    outputs: {},
    lastModified: 0,
    ...overrides,
  } as StackState;
}

describe('cross-stack read names are redacted at persist (#3289)', () => {
  it('rewrites an `Fn::Sub`-assembled outputReads name back to its expression', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const persisted = redact(
      engine,
      baseState({
        outputReads: [
          {
            sourceStack: `prod-${SECRET_PLAINTEXT}`,
            sourceRegion: 'us-west-2',
            outputName: `Endpoint-${SECRET_PLAINTEXT}`,
          },
        ],
      })
    );

    const entry = persisted.outputReads![0]!;
    expect(entry.sourceStack).not.toContain(SECRET_PLAINTEXT);
    expect(entry.outputName).not.toContain(SECRET_PLAINTEXT);
    expect(entry.sourceStack).toBe(`prod-${SECRET_EXPR}`);
    expect(entry.outputName).toBe(`Endpoint-${SECRET_EXPR}`);
    expect(entry.sourceRegion).toBe('us-west-2');
  });

  it('rewrites an imports exportName but NOT its producer coordinates', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    // Producer coordinates contain the secret on purpose: rewriting them breaks
    // `scanActiveConsumers` matching.
    const persisted = redact(
      engine,
      baseState({
        imports: [
          {
            sourceStack: SECRET_PLAINTEXT,
            sourceRegion: 'eu-west-1',
            exportName: `Export-${SECRET_PLAINTEXT}`,
          },
        ],
      })
    );

    const entry = persisted.imports![0]!;
    expect(entry.exportName).toBe(`Export-${SECRET_EXPR}`);
    expect(entry.sourceStack).toBe(SECRET_PLAINTEXT);
    expect(entry.sourceRegion).toBe('eu-west-1');
  });

  it('reads the OUTPUTS pass bag too, not only the per-resource one', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'outputs', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const persisted = redact(
      engine,
      baseState({
        outputReads: [
          { sourceStack: 'Producer', sourceRegion: 'us-east-1', outputName: SECRET_PLAINTEXT },
        ],
      })
    );

    expect(persisted.outputReads![0]!.outputName).toBe(SECRET_EXPR);
  });

  it('leaves a name alone when no needle matches it', () => {
    // Redact through the SEEDED engine: an unseeded one changes nothing whatever the method does.
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const imports = [{ sourceStack: 'P', sourceRegion: 'us-east-1', exportName: 'ExportOne' }];
    const outputReads = [{ sourceStack: 'P', sourceRegion: 'us-east-1', outputName: 'OutputOne' }];

    const persisted = redact(engine, baseState({ imports, outputReads }));
    expect(persisted.imports).toEqual(imports);
    expect(persisted.outputReads).toEqual(outputReads);
  });

  it('redacts only the entries that carry a needle, across a multi-entry list', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const persisted = redact(
      engine,
      baseState({
        outputReads: [
          { sourceStack: 'Plain', sourceRegion: 'us-east-1', outputName: 'NoSecret' },
          { sourceStack: `s-${SECRET_PLAINTEXT}`, sourceRegion: 'us-east-1', outputName: 'B' },
          { sourceStack: 'AlsoPlain', sourceRegion: 'eu-west-1', outputName: 'C' },
        ],
        imports: [
          { sourceStack: 'P', sourceRegion: 'us-east-1', exportName: `e-${SECRET_PLAINTEXT}` },
          { sourceStack: 'P', sourceRegion: 'us-east-1', exportName: 'Untouched' },
        ],
      })
    );

    expect(persisted.outputReads!.map((e) => e.sourceStack)).toEqual([
      'Plain',
      `s-${SECRET_EXPR}`,
      'AlsoPlain',
    ]);
    expect(persisted.outputReads!.map((e) => e.outputName)).toEqual(['NoSecret', 'B', 'C']);
    expect(persisted.imports!.map((e) => e.exportName)).toEqual([
      `e-${SECRET_EXPR}`,
      'Untouched',
    ]);
  });

  it('does not DUPLICATE an entry the previous record already holds redacted', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const priv = engine as unknown as {
      recordedOutputReads: Array<{ sourceStack: string; sourceRegion: string; outputName: string }>;
      crossStackReadKeyNormalizer(): (name: string) => string;
    };
    priv.recordedOutputReads.push({
      sourceStack: `prod-${SECRET_PLAINTEXT}`,
      sourceRegion: 'us-east-1',
      outputName: 'O',
    });

    const normalize = priv.crossStackReadKeyNormalizer();
    expect(normalize(`prod-${SECRET_PLAINTEXT}`)).toBe(normalize(`prod-${SECRET_EXPR}`));
    expect(normalize('prod-a')).not.toBe(normalize('prod-b'));
  });

  it('normalizes using the OUTPUTS pass bag, which only the drain fills', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'outputs', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const priv = engine as unknown as {
      crossStackReadKeyNormalizer(): (name: string) => string;
    };
    const normalize = priv.crossStackReadKeyNormalizer();
    expect(normalize(`prod-${SECRET_PLAINTEXT}`)).toBe(normalize(`prod-${SECRET_EXPR}`));
  });

  it('normalizes to identity when this deploy resolved no secret', () => {
    const priv = makeEngine() as unknown as {
      crossStackReadKeyNormalizer(): (name: string) => string;
    };
    const normalize = priv.crossStackReadKeyNormalizer();
    expect(normalize(`prod-${SECRET_PLAINTEXT}`)).toBe(`prod-${SECRET_PLAINTEXT}`);
  });

  it('leaves an absent list ABSENT rather than minting an empty one', () => {
    const engine = makeEngine();
    seedSecrets(engine, 'resource', new Map([[SECRET_PLAINTEXT, SECRET_EXPR]]));

    const persisted = redact(engine, baseState({}));
    expect('imports' in persisted).toBe(false);
    expect('outputReads' in persisted).toBe(false);
  });
});
