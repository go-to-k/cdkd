import { describe, it, expectTypeOf } from 'vite-plus/test';
import { matchOutcome, type DriftOutcome } from '../../../src/cli/commands/drift.js';

describe('DriftOutcome exhaustiveness (issue #2135)', () => {
  it('pins the variants, so a new one is a deliberate edit rather than a default', () => {
    expectTypeOf<DriftOutcome['kind']>().toEqualTypeOf<
      'drifted' | 'clean' | 'notCompared' | 'unsupported' | 'skipped' | 'deleted'
    >();
  });

  it('refuses a handler record that omits a variant', () => {
    // @ts-expect-error — `notCompared` is missing. THE fence: this is what a
    const partial: Parameters<typeof matchOutcome<string>>[1] = {
      drifted: () => 'drifted',
      clean: () => 'clean',
      unsupported: () => 'unsupported',
      skipped: () => 'skipped',
      deleted: () => 'deleted',
    };
    void partial;
  });

  it('accepts a handler record that names every variant', () => {
    const total: Parameters<typeof matchOutcome<string>>[1] = {
      drifted: () => 'drifted',
      clean: () => 'clean',
      notCompared: () => 'notCompared',
      unsupported: () => 'unsupported',
      skipped: () => 'skipped',
      deleted: () => 'deleted',
    };
    void total;
  });

  it('hands each handler its OWN variant, not the bare union', () => {
    matchOutcome<void>({ kind: 'clean', logicalId: 'X', resourceType: 'AWS::SQS::Queue' }, {
      drifted: (d) => expectTypeOf(d.changes).toExtend<unknown[]>(),
      clean: (c) => expectTypeOf(c.logicalId).toEqualTypeOf<string>(),
      // Keep the union exact, not `string`: a new cause must fail here so exit-code and wording
      // consumers are revisited.
      notCompared: (n) =>
        expectTypeOf(n.notComparedCause).toEqualTypeOf<
          | 'refused'
          | 'unresolvedToken'
          | 'readFailed'
          | 'incompleteRead'
          | 'readAborted'
          | 'baselineRefused'
          | 'unreadableRecord'
          | 'unreadableMap'
          | 'uncertifiedBaseline'
          | 'noEchoParameter'
          | 'maskedEcho'
          | 'derivedSecret'
          | 'secretInRecord'
          | 'captureMissed'
          | 'propertyNotRead'
        >(),
      unsupported: () => {},
      skipped: () => {},
      deleted: (del) => expectTypeOf(del.logicalId).toEqualTypeOf<string>(),
    });
  });

  it('rejects a `clean` outcome carrying a completeness marker', () => {
    // The type error for an excess property is reported on the property, so the directive sits
    // there.
    const flaggedClean: DriftOutcome = {
      kind: 'clean',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      // @ts-expect-error — `clean` carries no completeness marker.
      notComparedCause: 'refused',
    };
    void flaggedClean;
  });

  it('requires a cause on `notCompared` — the reason IS the exit code', () => {
    // @ts-expect-error — without it the exit decision cannot tell a refusal
    const causeless: DriftOutcome = {
      kind: 'notCompared',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
    };
    void causeless;
  });

  it('requires `drifted` to STATE its completeness, even when complete', () => {
    // @ts-expect-error — required rather than optional: a drifted resource
    const silentDrift: DriftOutcome = {
      kind: 'drifted',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      changes: [],
      awsProperties: {},
      secrets: new Map(),
      maskedPaths: new Set(),
      // Keep present so `notComparedCause` is the only missing member the directive can fail on.
      uncertifiedPaths: [],
      secretsIncomplete: false,
    };
    void silentDrift;
  });

  it('requires `drifted` to STATE whether its secrets map is complete', () => {
    // @ts-expect-error — `secretsIncomplete` is required.
    const unstated: DriftOutcome = {
      kind: 'drifted',
      logicalId: 'Fn',
      resourceType: 'AWS::Lambda::Function',
      changes: [],
      awsProperties: {},
      secrets: new Map(),
      maskedPaths: new Set(),
      uncertifiedPaths: [],
      notComparedCause: undefined,
    };
    void unstated;
  });
});
