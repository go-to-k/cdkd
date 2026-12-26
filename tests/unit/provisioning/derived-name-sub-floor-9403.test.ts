/**
 * go-to-k/cdkd#9403 class: a derived-name pair whose RESOLVED raw value embeds a secret shorter than
 * BASE_MASKER_SUBSTRING_FLOOR is still a needle. The base masker cannot see such a secret inside a
 * longer value; the operation's bound resolved-secret bags can, at any length. Generated over secret
 * length x where the secret sits in the name x a rewritten (prefixed) derived name, through the one
 * helper every provider builds its pairs with, plus the predicate the hand-filtered sites call.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  BASE_MASKER_SUBSTRING_FLOOR,
  createMaskedLogSinks,
  isSecretDerivedName,
  withDerivedNameMasks,
} from '../../../src/provisioning/masked-retry-logger.js';
import { createSecretMasker } from '../../../src/deployment/secret-redaction.js';
import { withCurrentResourceSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import { glueOperationSinks } from '../../../src/provisioning/providers/glue/names.js';
import { lambdaOperationSinks } from '../../../src/provisioning/providers/lambda-function/shared.js';
import { SecretsManagerSecretProvider } from '../../../src/provisioning/providers/secretsmanager-secret-provider.js';
import type { MaskedLogSinks, MaskerFn } from '../../../src/provisioning/masked-retry-logger.js';
import { secretNameNeedlesOf } from '../../../src/deployment/secret-name-needles.js';
import { holdsSecretDerivedLeaf } from '../../../src/provisioning/cloud-control/id-log.js';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

const quiet = { debug: () => undefined, warn: () => undefined };
const REF = '{{resolve:secretsmanager:s:SecretString:::}}';

const SECRETS = ['q', 'q7', 'q7z', 'q7zk', 'q7zkw'];
const SHAPES: Array<[string, (secret: string) => string]> = [
  ['suffix', (s) => `role-${s}`],
  ['prefix', (s) => `${s}-role`],
  ['inside', (s) => `ro${s}le`],
];
const REWRITES: Array<[string, (name: string) => string]> = [
  ['as declared', (n) => n],
  ['stack-prefixed', (n) => `MyStack-${n}`],
];

const cases = SECRETS.flatMap((secret) =>
  SHAPES.flatMap(([shape, build]) =>
    REWRITES.map(([rewrite, derive]) => ({ secret, shape, rewrite, raw: build(secret), derive }))
  )
);

describe('a resolved name embedding a sub-floor secret is a derived-name needle (#9403 class)', () => {
  it('covers secrets below and above the substring floor', () => {
    expect(SECRETS.filter((s) => s.length < BASE_MASKER_SUBSTRING_FLOOR).length).toBeGreaterThan(0);
    expect(SECRETS.filter((s) => s.length >= BASE_MASKER_SUBSTRING_FLOOR).length).toBeGreaterThan(
      0
    );
  });

  it.each(cases)('$secret $shape, $rewrite', ({ secret, raw, derive }) => {
    const bag = new Map([[secret, REF]]);
    const derived = derive(raw);
    withCurrentResourceSecrets(bag, () => {
      const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
      expect(isSecretDerivedName(raw, base.mask)).toBe(true);
      const { mask } = withDerivedNameMasks(quiet, base, [[raw, derived]]);
      const line = mask(`replacing role: from old to ${derived} now`);
      expect(line).not.toContain(derived);
      expect(line).not.toContain(raw);
    });
  });

  it('a name embedding no secret stays a plain name', () => {
    const bag = new Map([['zz', REF]]);
    withCurrentResourceSecrets(bag, () => {
      const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
      expect(isSecretDerivedName('role-q7', base.mask)).toBe(false);
      const { mask } = withDerivedNameMasks(quiet, base, [['role-q7', 'role-q7']]);
      expect(mask('replacing role-q7')).toBe('replacing role-q7');
    });
  });

  it('outside a bound bag, a sub-floor secret is no evidence by itself', () => {
    const bag = new Map([['q7', REF]]);
    const base = createMaskedLogSinks(quiet, createSecretMasker(bag));
    expect(isSecretDerivedName('role-q7', base.mask)).toBe(false);
  });
});

/** The builders that pick their own pairs with the predicate before handing them on. */
const FILTERING_BUILDERS: Array<
  [string, (mask: MaskerFn, pairs: Array<readonly [unknown, string]>) => MaskedLogSinks]
> = [
  ['glueOperationSinks', (mask, pairs) => glueOperationSinks(quiet, mask, pairs)],
  ['lambdaOperationSinks', (mask, pairs) => lambdaOperationSinks(quiet, mask, pairs)],
  [
    'SecretsManagerSecretProvider.operationSinks',
    (mask, pairs) => new SecretsManagerSecretProvider().operationSinks(mask, pairs),
  ],
];

const repo = join(import.meta.dirname, '../../..');
const sources = readdirSync(join(repo, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))
  .map((file) => ({
    path: relative(repo, join(repo, 'src', file)).split(sep).join('/'),
    text: readFileSync(join(repo, 'src', file), 'utf8'),
  }))
  .filter((file) => file.path !== 'src/provisioning/masked-retry-logger.ts');

/**
 * Every caller of the value predicate, by role. A log-needle choice must also see a sub-floor
 * secret (`isSecretDerivedName`, or the record's own bag); a decision must not widen to it.
 */
const VALUE_PREDICATE_CALLERS: Record<string, string> = {
  'src/deployment/secret-name-needles.ts': 'log needles, with containsRecordedSecret over the own bag',
  'src/provisioning/cloud-control/id-log.ts': 'decides what a CC readback records (deploy-only key)',
  'src/provisioning/providers/emr-cluster/update.ts': 'decides a resize match',
  'src/provisioning/providers/iam-role/update.ts': 'decides whether a Path change is a secret rotation',
  'src/provisioning/providers/scheduler-schedule/shared.ts': 'decides a recorded group name',
  'src/provisioning/providers/scheduler-schedule/update.ts': 'decides a group move',
  'src/provisioning/secret-reference-immutable.ts': 'decides an immutable-name guard',
};

describe('every derived-name needle choice sees a sub-floor secret too (#9403 class)', () => {
  it('derived-name pairs reach withDerivedNameMasks from at least 30 sources', () => {
    expect(sources.filter((f) => f.text.includes('withDerivedNameMasks(')).length).toBeGreaterThanOrEqual(30);
  });

  it('every caller of isSecretDerivedValue is classified; the needle choosers ask isSecretDerivedName', () => {
    expect(
      sources.filter((f) => f.text.includes('isSecretDerivedValue(')).map((f) => f.path).sort()
    ).toEqual(Object.keys(VALUE_PREDICATE_CALLERS).sort());
    expect(
      sources.filter((f) => f.text.includes('isSecretDerivedName(')).map((f) => f.path).sort()
    ).toEqual([
      'src/provisioning/cloud-control/id-log.ts',
      'src/provisioning/providers/glue/names.ts',
      'src/provisioning/providers/lambda-function/shared.ts',
      'src/provisioning/providers/secretsmanager-secret-provider.ts',
    ]);
  });

  it("the engine's secret-named record needles take a name built from a sub-floor secret", () => {
    const own = new Map([['v2', REF]]);
    const needles = secretNameNeedlesOf(
      'IuRole',
      {
        resourceType: 'AWS::IAM::Role',
        physicalId: 'stack-iu-role-v2',
        properties: { RoleName: 'stack-iu-role-v2' },
      },
      own,
      { embedded: own }
    );
    expect([...(needles ?? [])]).toContain('stack-iu-role-v2');
    // A stack-wide value outside the record's own bag is no evidence, as before.
    expect(
      secretNameNeedlesOf(
        'IuRole',
        { resourceType: 'AWS::IAM::Role', physicalId: 'role-v2', properties: { RoleName: 'role-v2' } },
        own,
        { embedded: undefined }
      )
    ).toBeUndefined();
  });

  it('a Cloud Control id is withheld for a desired leaf embedding a sub-floor secret', () => {
    const bag = new Map([['q7', REF]]);
    withCurrentResourceSecrets(bag, () => {
      expect(holdsSecretDerivedLeaf({ Name: 'name-q7' }, createSecretMasker(bag))).toBe(true);
      expect(holdsSecretDerivedLeaf({ Name: 'name-zz' }, createSecretMasker(bag))).toBe(false);
    });
  });

  it.each(FILTERING_BUILDERS)('%s', (_name, build) => {
    const bag = new Map([['q7', REF]]);
    withCurrentResourceSecrets(bag, () => {
      const { mask } = build(createSecretMasker(bag), [['name-q7', 'name-q7']]);
      expect(mask('creating name-q7 now')).not.toContain('name-q7');
    });
  });
});
