import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import { fallbackNameRuleTypes } from '../../../src/provisioning/resource-name.js';

/**
 * go-to-k/cdkd#8071 (the class of #8063): a Cloud Control handler that names
 * an un-named resource anew on EACH invocation re-sends the create under the
 * same client token with another name, and the service refuses it ("same
 * client token as a previous, but non-identical request"): the create fails
 * on every stack. The schema cannot tell; only a live create can.
 *
 * The population: every row of the public registry bundle's optional-name
 * capture (`tests/fixtures/cfn-registry-optional-names.json`, its `signal`
 * rows included since go-to-k/cdkd#8241) whose type cdkd
 * leaves to the Cloud Control handler, i.e. no SDK provider and no
 * `FALLBACK_NAME_RULES` entry. Each row carries the verdict of one live
 * create that omitted it (`tests/fixtures/cc-handler-un-named-create-ledger.json`):
 *
 * - `handlerNamed`: the create succeeded under the handler's name (sample in `detail`).
 * - `createdUnnamed`: the create succeeded and the resource has no name.
 * - `clientToken`: the #8063 failure. cdkd must name the type.
 * - `serviceRequiresName`: the create without the name failed, but not with
 *   the client-token error: the handler fills no name and the service or the
 *   handler refuses it. CloudFormation goes through the same handler; on the
 *   rows marked `cfnFailsTheSame` its `create-stack` was measured failing the
 *   same. cdkd names nothing, as CloudFormation does.
 * - `notGenerated`: no name the handler fills (a reference, a label, a default).
 * - `unmeasured`: not created (account-gated, costly, retired service), under a ceiling.
 *
 * A new row needs evidence or an explicit subscription exclusion (#8286).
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
    // A `clientToken` row stays: it is why its type has a rule.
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

  it('keeps the unmeasured rows under a ceiling that only falls', () => {
    // An exact ceiling: a PR adding a capture row and an `unmeasured` verdict
    // together fails here. Lower it when a row is measured (go-to-k/cdkd#8241
    // raised it once, for the rows found outside the name suffix).
    const unmeasured = entries.filter(([, row]) => row.verdict === 'unmeasured');
    // #8286: only this create needs a separate subscription outside the frozen set.
    const excluded = 'AWS::ODB::AutonomousDatabaseBackup.DisplayName';
    expect(ledger.rows[excluded]?.verdict).toBe('unmeasured');
    expect(unmeasured.filter(([key]) => key !== excluded)).toHaveLength(148);
  });
});
