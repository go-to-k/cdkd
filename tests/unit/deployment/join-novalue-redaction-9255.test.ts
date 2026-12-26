/**
 * A secret inside an `Fn::Join` that also holds an `AWS::NoValue` part stays positioned for state
 * (#9255). The join drops that part with its delimiter, so a walker that rebuilt the join from the
 * template with the delimiter matched no text and left a secret below the value scan's needle floor
 * in plaintext. Generated over each way a part drops x its position x the bag's generation.
 */
import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';
import {
  clearRecordedSecretExpressions,
  recordResolvedPair,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { TEMPLATE_DERIVED_RULES } from '../../../src/deployment/secret-redaction/rules.js';
import { recordDroppedArrayElements } from '../../../src/deployment/secret-redaction/resolver-outcomes.js';
import { positionByIntrinsicSkeleton } from '../../../src/deployment/secret-redaction/positions/skeleton.js';

const TOKEN = '{{resolve:secretsmanager:prod/db:SecretString:pin}}';
const PIN = 'q7';

/** How the part comes to drop, and whether the resolver's record is what says so. */
const DROPS: ReadonlyArray<{ name: string; part: () => unknown; recorded: boolean }> = [
  { name: 'a bare Ref', part: () => ({ Ref: 'AWS::NoValue' }), recorded: false },
  {
    name: 'an Fn::If the resolver recorded as dropped',
    part: () => ({ 'Fn::If': ['Off', 'x', { Ref: 'AWS::NoValue' }] }),
    recorded: true,
  },
];

function secretsFor(): RecordedSecretValues {
  const secrets: RecordedSecretValues = new Map([[PIN, TOKEN]]);
  recordResolvedPair(secrets, TOKEN, PIN);
  return secrets;
}

describe('a secret beside a dropped AWS::NoValue Fn::Join part is positioned for state (#9255)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  for (const drop of DROPS) {
    for (let at = 0; at <= 2; at++) {
      for (const sameGeneration of [true, false]) {
        it(`${drop.name} at position ${at}, same generation ${sameGeneration}`, () => {
          const secrets = secretsFor();
          const list: unknown[] = ['port', TOKEN];
          list.splice(at, 0, drop.part());
          if (drop.recorded) recordDroppedArrayElements(secrets, list, [at]);

          const out = redactSecretsForState(
            { Dsn: `port:${PIN}` },
            secrets,
            { Dsn: { 'Fn::Join': [':', list] } },
            TEMPLATE_DERIVED_RULES,
            sameGeneration
          );

          expect(out).toEqual({ Dsn: `port:${TOKEN}` });
        });
      }
    }
  }

  for (const drop of DROPS) {
    it(`the skeleton positioner skips ${drop.name} for a whole-value secret join`, () => {
      const secrets = secretsFor();
      const list: unknown[] = [drop.part(), TOKEN];
      if (drop.recorded) recordDroppedArrayElements(secrets, list, [0]);
      expect(
        positionByIntrinsicSkeleton(PIN, { 'Fn::Join': [':', list] }, secrets, new Set([TOKEN]))
      ).toBe(TOKEN);
    });
  }

  it('control: the same join with no AWS::NoValue part', () => {
    const out = redactSecretsForState(
      { Dsn: `port:${PIN}` },
      secretsFor(),
      { Dsn: { 'Fn::Join': [':', ['port', TOKEN]] } },
      TEMPLATE_DERIVED_RULES,
      false
    );
    expect(out).toEqual({ Dsn: `port:${TOKEN}` });
  });
});
