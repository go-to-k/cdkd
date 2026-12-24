import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { fallbackNameRuleTypes } from '../../../src/provisioning/resource-name.js';

/**
 * Except `unmeasured`, verdicts come from a live create without the name. `clientToken`: the
 * handler renames per invocation, so cdkd must name the type.
 */
type Verdict =
  | 'handlerNamed'
  | 'createdUnnamed'
  | 'clientToken'
  | 'serviceRequiresName'
  | 'notGenerated'
  | 'unmeasured';
interface LedgerRow {
  verdict: Verdict;
  detail: string;
  region?: string;
  cfnFailsTheSame?: true;
}

const capture = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-optional-names.json', import.meta.url), 'utf8')
) as { types: Record<string, Array<{ property: string }>> };
const ledger = JSON.parse(
  readFileSync(
    new URL('../../fixtures/cc-handler-un-named-create-ledger.json', import.meta.url),
    'utf8'
  )
) as { rows: Record<string, LedgerRow> };
const entries = Object.entries(ledger.rows);
const typeOf = (key: string): string => key.slice(0, key.lastIndexOf('.'));

const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());
const sdkTypes = new Set(registry.getRegisteredTypes());
const ruledTypes = new Set(fallbackNameRuleTypes());

const population = Object.entries(capture.types)
  .filter(([type]) => !sdkTypes.has(type) && !ruledTypes.has(type))
  .flatMap(([type, rows]) => rows.map((row) => `${type}.${row.property}`))
  .sort();

describe('Cloud Control handlers that rename an un-named resource per invocation (#8071)', () => {
  it('classifies every row of a type cdkd leaves to the handler', () => {
    const unclassified = population.filter((key) => ledger.rows[key] === undefined);
    expect(unclassified).toEqual([]);
  });

  it('holds no row outside the population', () => {
    // A `clientToken` row stays even outside the population: it is why its type has a name rule.
    const stale = entries
      .filter(([key, row]) => row.verdict !== 'clientToken' && !population.includes(key))
      .map(([key]) => key);
    expect(stale).toEqual([]);
  });

  it('names every type whose handler renames per invocation', () => {
    const clientToken = entries.filter(([, row]) => row.verdict === 'clientToken');
    expect(clientToken.map(([key]) => key).sort()).toEqual([
      'AWS::VpcLattice::Service.Name',
      'AWS::VpcLattice::TargetGroup.Name',
    ]);
    const captured = new Set(
      Object.entries(capture.types).flatMap(([type, rows]) =>
        rows.map((row) => `${type}.${row.property}`)
      )
    );
    for (const [key] of clientToken) {
      expect(captured.has(key), key).toBe(true);
      expect(ruledTypes.has(typeOf(key)), key).toBe(true);
      expect(sdkTypes.has(typeOf(key)), key).toBe(false);
    }
  });

  it('records where each measured row was created', () => {
    for (const [key, row] of entries) {
      if (row.verdict !== 'notGenerated' && row.verdict !== 'unmeasured') {
        expect(row.region, key).toMatch(/^[a-z]{2}(-[a-z]+)+-\d$/);
      }
      expect(row.detail, key).not.toBe('');
    }
  });

  // A Cloud Control failure alone also fits a handler that names the resource from the logical id
  // only CloudFormation passes; such a type needs a name rule (go-to-k/cdkd#9115).
  it('blames the service for a missing name only where CloudFormation fails too', () => {
    const oneSided = entries
      .filter(([, row]) => row.verdict === 'serviceRequiresName' && row.cfnFailsTheSame !== true)
      .map(([key]) => key);
    expect(oneSided).toEqual([]);
  });

  it('keeps the unmeasured rows under a ceiling that only falls', () => {
    // An exact ceiling that only falls: lower it when a row is measured.
    const unmeasured = entries.filter(([, row]) => row.verdict === 'unmeasured');
    const excluded = 'AWS::ODB::AutonomousDatabaseBackup.DisplayName';
    expect(ledger.rows[excluded]?.verdict).toBe('unmeasured');
    expect(unmeasured.filter(([key]) => key !== excluded)).toHaveLength(142);
  });
});
