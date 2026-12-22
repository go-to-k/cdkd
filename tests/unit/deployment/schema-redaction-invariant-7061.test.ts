import { describe, it, expect } from 'vite-plus/test';
import {
  recordMaskOnlyValue,
  recordResolvedPair,
  scrubResourceRecord,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { noEchoComparisonForTemplate } from '../../../src/deployment/deploy-engine/noecho.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { casesOf, placed, type Case, type Shape } from './schema-redaction-cases.js';

/** Literal floor and cap, deliberately not derived from the generator. */
const MIN_CASES = 2000;
const MAX_CASES = 6000;

type Form = 'whole' | 'embedded' | 'noecho';
const FORMS: readonly Form[] = ['whole', 'embedded', 'noecho'];
type Scrub = typeof scrubResourceRecord;
type Claims = 'unclaimed' | 'same-generation';
const CLAIMS: readonly Claims[] = ['unclaimed', 'same-generation'];
function scrubbed(
  c: Case,
  index: number,
  form: Form,
  claims: Claims,
  scrub: Scrub = scrubResourceRecord
): { persisted: unknown; source: Record<string, unknown>; resolved: Record<string, unknown>; plaintext: string } {
  const plaintext = `inv7061-pl4intext-${index}-${form}`;
  const expression = `{{resolve:secretsmanager:inv7061/${index}:SecretString:${form}::}}`;
  const wrap = (v: string): string => (form === 'embedded' ? `pre-${v}-post` : v);
  const secrets: RecordedSecretValues = new Map();
  if (form === 'noecho') {
    recordMaskOnlyValue(secrets, plaintext);
  } else {
    secrets.set(plaintext, expression);
    recordResolvedPair(secrets, expression, plaintext);
  }
  const source = placed(c.path, form === 'noecho' ? { Ref: 'SecretParam' } : wrap(expression));
  const record = {
    properties: placed(c.path, wrap(plaintext)),
    attributes: { Echo: wrap(plaintext) },
    observedProperties: { ...placed(c.path, wrap(plaintext)), ReadbackOnly7061: wrap(plaintext) },
  };
  const resolved = placed(c.path, wrap(plaintext));
  const claim =
    claims === 'same-generation' ? ({ properties: 'same-generation', observed: 'same-generation' } as const) : {};
  return { persisted: scrub(record, secrets, source, undefined, claim), source, resolved, plaintext };
}

const EXCEPTIONS: Readonly<Record<string, string>> = {};

function diffSides(
  c: Case,
  form: Form,
  source: Record<string, unknown>,
  resolved: Record<string, unknown>,
  current: Record<string, unknown>,
  plaintext: string
): { desired: unknown; current: unknown } {
  if (form !== 'noecho') return { desired: source, current };
  const template = {
    Parameters: { SecretParam: { Type: 'String', NoEcho: true } },
    Resources: { R: { Type: c.type, Properties: source } },
  } as unknown as CloudFormationTemplate;
  const compare = noEchoComparisonForTemplate(template, undefined, { SecretParam: plaintext }, {});
  const sides = compare?.({ logicalId: 'R', resourceType: c.type, templateProperties: source, desired: resolved, current });
  return sides ?? { desired: resolved, current };
}

function invariantFailures(cases: readonly Case[], scrub: Scrub = scrubResourceRecord): { failures: string[]; excepted: Set<string> } {
  const failures: string[] = [];
  const excepted = new Set<string>();
  cases.forEach((c, index) => {
    for (const form of FORMS) for (const claims of CLAIMS) {
      const key = `${c.type} ${c.path.join('/')} ${form} ${claims}`;
      const { persisted, source, resolved, plaintext } = scrubbed(c, index, form, claims, scrub);
      const record = persisted as { properties: Record<string, unknown> };
      const problems: string[] = [];
      if (JSON.stringify(persisted).includes(plaintext)) problems.push('plaintext persisted');
      const sides = diffSides(c, form, source, resolved, record.properties, plaintext);
      if (JSON.stringify(sides.desired) !== JSON.stringify(sides.current)) problems.push('an unchanged redeploy plans a change');
      if (problems.length === 0) continue;
      if (Object.hasOwn(EXCEPTIONS, key)) excepted.add(key);
      else failures.push(`${key}: ${problems.join(', ')}`);
    }
  });
  return { failures, excepted };
}

describe('schema redaction invariant (go-to-k/cdkd#7061 slice (c))', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  const cases = casesOf();

  it('the population is between its floor and cap, with every shape and kind represented', () => {
    expect(cases.length).toBeGreaterThanOrEqual(MIN_CASES);
    expect(cases.length).toBeLessThanOrEqual(MAX_CASES);
    const count = (shape: Shape): number => cases.filter((c) => c.shapes.includes(shape)).length;
    expect(count('top-level')).toBeGreaterThanOrEqual(500);
    expect(count('nested')).toBeGreaterThanOrEqual(100);
    expect(count('array-item')).toBeGreaterThanOrEqual(50);
    expect(count('map-value')).toBeGreaterThanOrEqual(400);
    expect(count('create-only')).toBeGreaterThanOrEqual(50);
    expect(cases.filter((c) => c.kinds.includes('writeOnly')).length).toBeGreaterThanOrEqual(1000);
    expect(cases.filter((c) => c.kinds.includes('secretNamed')).length).toBeGreaterThanOrEqual(500);
    expect(cases.filter((c) => c.kinds.includes('mapValue')).length).toBeGreaterThanOrEqual(400);
  });

  it('every write-only and secret-named path is redacted on persist and plans no change on an unchanged redeploy', () => {
    const { failures, excepted } = invariantFailures(cases);
    expect(failures).toEqual([]);
    expect(Object.keys(EXCEPTIONS).filter((k) => !excepted.has(k))).toEqual([]);
  });

  it('probe: a writer that persists the record as handed fails the invariant on every case and form', () => {
    const passThrough = ((record: unknown) => record) as Scrub;
    const sample = cases.slice(0, 20);
    const { failures } = invariantFailures(sample, passThrough);
    expect(failures).toHaveLength(sample.length * FORMS.length * CLAIMS.length);
    for (const f of failures) expect(f).toMatch(/plaintext persisted/);
  });
});
