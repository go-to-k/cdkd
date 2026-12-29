/** The marker itself: what is read back from state, how a leaf is marked, and which leaf it covers. */
import { describe, expect, it } from 'vite-plus/test';
import {
  importedReferenceProvenance,
  provenanceForWrittenRecord,
  referenceProvenanceOf,
  sameOutputTrims,
  withOutputTrimsOf,
  withTokenVersionsDropped,
} from '../../../src/deployment/reference-provenance-record.js';
import {
  applyReferenceTrim,
  collectTrimmedAt,
  type TrimmedAtByToken,
  trimsOfLeaf,
  trimsOfValue,
} from '../../../src/deployment/trimmed-references.js';
import {
  recordSecretResolution,
} from '../../../src/deployment/secret-redaction.js';
import {
  mergePairTables,
  paddedPlaintextsIn,
  sharePairTable,
} from '../../../src/deployment/secret-redaction/pairs.js';
import {
  carryCrossStackAssociations,
  crossStackSourceKey,
  recordCrossStackExpression,
} from '../../../src/deployment/secret-redaction/cross-stack.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import { withRefreshedReadVersions } from '../../../src/deployment/deploy-engine/read-provenance-moved.js';
import { withRegeneratedVersions } from '../../../src/deployment/rollback-executor/replay-props.js';
import type { ReferenceProvenance, ResourceState } from '../../../src/types/state.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:pw::}}';
const OTHER = '{{resolve:secretsmanager:app:SecretString:other::}}';
const PADDED = '  secret-text\n';
const bagOf = (...pairs: Array<[string, string]>): Map<string, string> => {
  const bag = new Map<string, string>();
  for (const [token, plaintext] of pairs) {
    recordSecretResolution(bag, token, plaintext, { pairEvidence: true });
  }
  return bag;
};
const marksOf = (stored: unknown, sent: unknown, bag: Map<string, string>): unknown => {
  const into: TrimmedAtByToken = new Map();
  collectTrimmedAt(stored, sent, '/properties', [bag], into);
  return Object.fromEntries(into);
};

describe('marking a leaf by comparing what is stored with what was sent', () => {
  it.each([
    ['untrimmed', TOKEN, PADDED, undefined],
    ['trimmed', TOKEN, 'secret-text', 'both'],
    ['cut before', `${TOKEN};x`, 'secret-text\n;x', 'lead'],
    ['cut after', `x ${TOKEN}`, 'x   secret-text', 'trail'],
    ['twice, alike', `${TOKEN},${TOKEN}`, 'secret-text,secret-text', 'both'],
    ['twice, not alike', `${TOKEN},${TOKEN}`, `secret-text,${PADDED}`, undefined],
    ['a text no reading gives', TOKEN, 'something else', undefined],
  ])('%s', (_name, stored, sent, edge) => {
    expect(marksOf({ A: stored }, { A: sent }, bagOf([TOKEN, PADDED]))).toEqual(
      edge === undefined ? {} : { [TOKEN]: { '/properties/A': edge } }
    );
  });

  it('marks every reference of a leaf that holds many, each padded and trimmed', () => {
    const many = Array.from({ length: 12 }, (_, i) => [TOKEN.replace('}}', `v${i}}}`), ` pad-${i}\n`] as [string, string]);
    const stored = many.map(([token]) => token).join(',');
    const sent = many.map(([, text]) => text.trim()).join(',');
    expect(marksOf({ A: stored }, { A: sent }, bagOf(...many))).toEqual(
      Object.fromEntries(many.map(([token]) => [token, { '/properties/A': 'both' }]))
    );
  });

  it('marks each reference of a leaf by itself, and escapes a key', () => {
    const bag = bagOf([TOKEN, PADDED], [OTHER, 'plain-other']);
    expect(marksOf({ 'a/b~': [`${TOKEN}${OTHER}`] }, { 'a/b~': ['secret-textplain-other'] }, bag)).toEqual({
      [TOKEN]: { '/properties/a~1b~0/0': 'both' },
    });
  });

  it('marks nothing for a secret with no edge whitespace', () => {
    expect(marksOf({ A: TOKEN }, { A: 'secret-text' }, bagOf([TOKEN, 'secret-text']))).toEqual({});
  });
});

describe('the records that carry the mark', () => {
  const marked = { [TOKEN]: { trimmedAt: { '/properties/A': 'both' } } };

  it('an import marks the value it resolved', () => {
    const bag = bagOf([TOKEN, PADDED]);
    expect(importedReferenceProvenance({ A: TOKEN }, bag, { A: 'secret-text' })).toEqual(marked);
    expect(importedReferenceProvenance({ A: TOKEN }, bag, { A: PADDED })).toBeUndefined();
  });

  it('an update in place keeps the mark of a leaf it carried over, and drops that of one it sent', () => {
    const previous = { properties: { A: TOKEN }, referenceProvenance: marked } as unknown as ResourceState;
    const write = (sent: unknown): unknown =>
      provenanceForWrittenRecord({
        record: { properties: { A: TOKEN } },
        sent: { properties: { A: sent } },
        secrets: bagOf([TOKEN, PADDED]),
        previous,
        inPlace: { createOnly: [], attributesCarried: true },
      })?.[TOKEN]?.trimmedAt;
    expect(write(TOKEN)).toEqual({ '/properties/A': 'both' });
    expect(write('secret-text')).toEqual({ '/properties/A': 'both' });
    expect(write(PADDED)).toBeUndefined();
  });

  it('an update in place keeps the mark of an attribute it carried, and drops that of one it read again', () => {
    const at = { '/attributes/Outputs.Out': 'both' };
    const previous = {
      attributes: { 'Outputs.Out': TOKEN },
      referenceProvenance: { [TOKEN]: { trimmedAt: at } },
    } as unknown as ResourceState;
    const write = (attributesCarried: boolean): unknown =>
      provenanceForWrittenRecord({
        record: { attributes: { 'Outputs.Out': TOKEN } },
        sent: { attributes: { 'Outputs.Out': TOKEN } },
        secrets: bagOf([TOKEN, PADDED]),
        previous,
        inPlace: { createOnly: [], attributesCarried },
      })?.[TOKEN]?.trimmedAt;
    expect(write(true)).toEqual(at);
    expect(write(false)).toBeUndefined();
  });

  it('a move of the versions keeps the mark', () => {
    const V1 = '11111111-1111-4111-8111-111111111111';
    const V2 = '22222222-2222-4222-8222-222222222222';
    const trimmedAt = { '/properties/A': 'both' };
    const record = {
      properties: { A: TOKEN },
      referenceProvenance: { [TOKEN]: { region: 'us-east-1', versions: [V1], readVersions: [V1], trimmedAt } },
    } as unknown as ResourceState;
    const markOf = (r: ResourceState): unknown => referenceProvenanceOf(r)?.[TOKEN];
    expect(markOf(withTokenVersionsDropped(record, new Set([TOKEN])))).toEqual({
      region: 'us-east-1',
      trimmedAt,
    });
    expect(
      markOf(
        withRefreshedReadVersions(record, [
          { token: TOKEN, paths: new Set(), recorded: [V1], served: new Set([V2]), region: 'us-east-1' },
        ])
      )
    ).toEqual({ region: 'us-east-1', versions: [V2], readVersions: [V2], trimmedAt });
    const regenerated = withRegeneratedVersions(
      record,
      { regeneratedSecrets: new Set(['app']) } as never,
      new Map(),
      'us-east-1'
    );
    expect(markOf(regenerated)).toEqual({ region: 'us-east-1', trimmedAt });
  });

  it("an output takes this pass's marks and keeps the rest of its entry", () => {
    const entry = { region: 'us-east-1' };
    const cut = { Out: { [TOKEN]: { ...entry, trimmedAt: { '': 'both' as const } } } };
    const whole = { Out: { [TOKEN]: entry } };
    expect(sameOutputTrims(cut, whole)).toBe(false);
    expect(withOutputTrimsOf(cut, whole)).toEqual(whole);
    expect(withOutputTrimsOf(whole, cut)).toEqual(cut);
    expect(withOutputTrimsOf(cut, undefined)).toEqual(whole);
    expect(withOutputTrimsOf(cut, structuredClone(cut))).toBe(cut);
  });

  it.each([
    ['not an object', 'both'],
    ['a list', ['both']],
    ['an unknown side', { '/properties/A': 'left' }],
    ['no pointer', { A: 'both' }],
  ])('reads a malformed mark as absent: %s', (_name, trimmedAt) => {
    const record = { referenceProvenance: { [TOKEN]: { region: 'us-east-1', trimmedAt } } };
    expect(referenceProvenanceOf(record)).toEqual({ [TOKEN]: { region: 'us-east-1' } });
  });
});

describe('which leaf a mark covers', () => {
  const field: Record<string, ReferenceProvenance> = {
    [TOKEN]: { trimmedAt: { '/properties/A': 'both', '/properties/L/0': 'both' } },
  };
  const at = (pointer: string, properties?: unknown): unknown =>
    trimsOfLeaf(field, TOKEN, pointer, properties)?.get(TOKEN);

  it('covers its own leaf only', () => {
    expect(at('/properties/A')).toBe('both');
    expect(at('/properties/B')).toBeUndefined();
  });

  it('covers the observed leaf at the same place, or anywhere when every use is trimmed', () => {
    const mixed = { A: TOKEN, B: TOKEN, L: [TOKEN] };
    expect(at('/observedProperties/A', mixed)).toBe('both');
    expect(at('/observedProperties/B', mixed)).toBeUndefined();
    // AWS returned the list in another order.
    expect(at('/observedProperties/L/1', mixed)).toBeUndefined();
    expect(at('/observedProperties/L/1', { A: TOKEN, L: [TOKEN] })).toBe('both');
  });

  it('covers a value read as a whole only when its leaves agree', () => {
    const entryOf = (token: string): ReferenceProvenance | undefined => field[token];
    expect(trimsOfValue({ A: TOKEN }, '/properties', entryOf)?.get(TOKEN)).toBe('both');
    expect(trimsOfValue({ A: TOKEN, B: TOKEN }, '/properties', entryOf)).toBeUndefined();
  });
});

describe('serving the trimmed value', () => {
  it.each(['both', 'lead', 'trail'] as const)('%s: a record still takes the reference', (edge) => {
    const bag = bagOf([TOKEN, PADDED]);
    const served = applyReferenceTrim(new Map([[TOKEN, edge]]), TOKEN, PADDED, bag);
    expect(served).toBe({ both: 'secret-text', lead: 'secret-text\n', trail: '  secret-text' }[edge]);
    const stored = JSON.stringify(redactSecretsForState({ A: served }, bag));
    expect(stored).not.toContain('secret-text');
    expect(stored).toContain(TOKEN);
  });
});

describe('the in-memory evidence follows its bag', () => {
  const texts = new Map([[TOKEN, new Set([PADDED])]]);

  it('a merged bag and a view know the untrimmed text', () => {
    const [merged, view, pass] = [bagOf(), bagOf(), bagOf()];
    mergePairTables(bagOf([TOKEN, PADDED]), merged);
    expect(paddedPlaintextsIn(merged)).toEqual(texts);
    sharePairTable(view, pass);
    recordSecretResolution(pass, TOKEN, PADDED, { pairEvidence: true });
    expect(paddedPlaintextsIn(view)).toEqual(texts);
  });

  it('a read that gave two values stays refused in the bag it is carried to', () => {
    const source = { 'Fn::ImportValue': 'name' };
    const stored = (conflict: boolean): unknown => {
      const [from, to] = [bagOf(), bagOf([TOKEN, 'same-text'], [OTHER, 'same-text'])];
      const key = crossStackSourceKey(source)!;
      recordCrossStackExpression(from, key, TOKEN, 'same-text');
      if (conflict) recordCrossStackExpression(from, key, OTHER, 'same-text');
      carryCrossStackAssociations(from, to);
      recordCrossStackExpression(to, key, TOKEN, 'same-text');
      return redactSecretsForState({ A: 'same-text' }, to, { A: source });
    };
    expect(stored(false)).toEqual({ A: TOKEN });
    expect(stored(true)).not.toEqual({ A: TOKEN });
  });
});
