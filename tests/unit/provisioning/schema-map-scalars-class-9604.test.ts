/**
 * go-to-k/cdkd#9604 (recurrence of #7896): the value of every map the registry schemas type, under
 * every kind of key, is converted on each route as an ordinary property is, and is never refused.
 */
import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { convertReplayedScalars, convertScalars } from '../../../src/deployment/scalar-coerce.js';
import { maskSecretsInText } from '../../../src/deployment/secret-redaction.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import {
  NOT_COERCED,
  validateScalarTypes,
  type ScalarTypeTree,
} from '../../../src/provisioning/schema-scalar-coerce.js';

type Bag = Record<string, unknown>;
const FREE = '{}';
const KEYS = ['LEVEL', '{}', '[]', 'constructor', 'a.b'];
const SECRET = 'hunter2-secret';
const secrets = (): Map<string, string> => new Map([[SECRET, '{{resolve:secretsmanager:s}}']]);

interface Site {
  type: string;
  tree: ScalarTypeTree;
  steps: string[];
}

const sites: Site[] = [...PROPERTY_SCALAR_TYPES].flatMap(([type, json]) => {
  const tree = JSON.parse(json) as ScalarTypeTree;
  const walk = (node: ScalarTypeTree, steps: string[]): Site[] =>
    Object.entries(node).flatMap(([key, child]) => {
      const at = [...steps, key];
      if (typeof child !== 'string') return walk(child, at);
      return child === 's' && key === FREE ? [{ type, tree, steps: at }] : [];
    });
  return NOT_COERCED.get(type)?.has('Parameters.{}') ? [] : walk(tree, []);
});

/** The map entry at `steps`, its last key `key`; an outer map's key is `outer`. */
const bagAt = ({ steps }: Site, key: string, entry: unknown, beside: Bag = {}): Bag =>
  steps
    .slice(0, -1)
    .reduceRight<unknown>(
      (inner, step) => (step === '[]' ? [inner] : { [step === FREE ? 'outer' : step]: inner }),
      { [key]: entry, ...beside }
    ) as Bag;

async function wrongAt(
  check: (site: Site, key: string) => Promise<Array<[what: string, got: unknown, want: unknown]>>
): Promise<string[]> {
  const wrong: string[] = [];
  for (const site of sites) {
    for (const key of KEYS) {
      for (const [what, got, want] of await check(site, key)) {
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          wrong.push(`${site.type} ${site.steps.join('.')} ${key}: ${what}`);
        }
      }
    }
  }
  return wrong.slice(0, 20);
}

describe('a map of strings, every one the registry types (#9604)', () => {
  it('holds the known maps', () => {
    expect(sites.length).toBeGreaterThan(400);
    const names = sites.map(({ type, steps }) => `${type} ${steps.join('.')}`);
    expect(names).toContain('AWS::Lambda::Function Environment.Variables.{}');
    expect(names).toContain('AWS::ApiGateway::Stage Variables.{}');
    expect(names).toContain('AWS::ECS::TaskDefinition ContainerDefinitions.[].DockerLabels.{}');
  });

  it('sends and replays a literal as its text, and leaves the rest', async () => {
    expect(
      await wrongAt(async (site, key) => {
        const rows: Array<[string, unknown, unknown]> = [];
        for (const [value, sent] of [
          [5, '5'],
          [1.5, '1.5'],
          [true, 'true'],
          ['1.50', '1.50'],
          ['{{resolve:ssm:p}}', '{{resolve:ssm:p}}'],
          [{ Ref: 'P' }, { Ref: 'P' }],
          [{ 'Fn::GetAtt': ['A', 'B'] }, { 'Fn::GetAtt': ['A', 'B'] }],
          [null, null],
          // cdkd cannot render these as CloudFormation does; AWS decides.
          [1e21, 1e21],
        ]) {
          const bag = bagAt(site, key, value, { OTHER: 'x' });
          const want = bagAt(site, key, sent, { OTHER: 'x' });
          const { properties, refusals } = await convertScalars(site.type, bag);
          rows.push([`deploy ${JSON.stringify(value)}`, properties, want]);
          rows.push([`refused ${JSON.stringify(value)}`, refusals, []]);
          rows.push([`replay ${JSON.stringify(value)}`, await convertReplayedScalars(site.type, bag, []), want]);
        }
        return rows;
      })
    ).toEqual([]);
  });

  it("sends a Number parameter's text, beside a secret too, and leaves the secret", async () => {
    expect(
      await wrongAt(async (site, key) => {
        const numberParameters = {
          template: bagAt(site, key, { Ref: 'N' }, { DB: { Ref: 'S' } }),
          text: new Map([['N', '1.50']]),
        };
        const sent = async (beside: Bag, secretCorpora?: Array<Map<string, string>>): Promise<unknown> =>
          (
            await convertScalars(site.type, bagAt(site, key, 1.5, beside), {
              numberParameters,
              ...(secretCorpora && { secretCorpora }),
            })
          ).properties;
        return [
          ['alone', await sent({ DB: 'x' }), bagAt(site, key, '1.50', { DB: 'x' })],
          ['beside a secret', await sent({ DB: SECRET }, [secrets()]), bagAt(site, key, '1.50', { DB: SECRET })],
          [
            'a boolean beside a secret',
            await convertReplayedScalars(site.type, bagAt(site, key, true, { DB: SECRET }), [secrets()]),
            bagAt(site, key, 'true', { DB: SECRET }),
          ],
        ];
      })
    ).toEqual([]);
  });

  it('shows no drift between a number an older cdkd recorded and the text AWS returns', async () => {
    expect(
      await wrongAt(async (site, key) => {
        const drift = (recorded: unknown, live: unknown): number =>
          calculateResourceDrift(bagAt(site, key, recorded), bagAt(site, key, live), {
            resourceType: site.type,
            sentScalarTypes: site.tree,
          }).length;
        return [
          ['5 / "5"', drift(5, '5'), 0],
          ['true / "true"', drift(true, 'true'), 0],
          ['5 / "6"', drift(5, '6'), 1],
        ];
      })
    ).toEqual([]);
  });
});

describe('a map of other values', () => {
  it('converts a typed one, and refuses none before AWS does', async () => {
    const type = 'AWS::ApiGateway::UsagePlan';
    const bag = (burst: unknown): Bag => ({
      ApiStages: [{ ApiId: 'a', Throttle: { '/GET': { BurstLimit: burst } } }],
    });
    expect((await convertScalars(type, bag('5'))).properties).toEqual(bag(5));
    expect(await convertScalars(type, bag('abc'))).toMatchObject({ properties: bag('abc'), refusals: [] });
    await expect(
      validateScalarTypes([{ logicalId: 'A', resourceType: type, properties: bag('abc') }])
    ).resolves.toBeUndefined();
  });
});

describe('a secret Number (#9604)', () => {
  const LAMBDA = 'AWS::Lambda::Function';
  const vars = (value: unknown): Bag => ({ Environment: { Variables: { PIN: value } } });
  const sent = async (value: number, given: string): Promise<unknown> =>
    (
      await convertScalars(LAMBDA, vars(value), {
        secretCorpora: [bag],
        numberParameters: {
          template: vars({ Ref: 'P' }),
          text: new Map([['P', given]]),
          childSecrets: { bag, fed: () => true },
        },
      })
    ).properties;
  let bag: Map<string, string>;
  beforeEach(() => {
    bag = new Map([['123456', '***']]);
  });

  it.each(['123456', '0123456', '123456.0'])('is sent as given (%s), which the maskers then hold', async (given) => {
    expect(await sent(123456, given)).toEqual(vars(given));
    expect(maskSecretsInText(`refused <${given}>`, bag)).toBe('refused <***>');
  });
});

describe('the parameters of a nested stack', () => {
  it('are converted by the caller, which hides the text of a NoEcho Number', async () => {
    const bag = new Map<string, string>();
    const { properties } = await convertScalars(
      'AWS::CloudFormation::Stack',
      { Parameters: { P: 1.5 } },
      {
        numberParameters: {
          template: { Parameters: { P: { Ref: 'N' } } },
          text: new Map([['N', '1.50']]),
          childSecrets: { bag, fed: () => true },
        },
      }
    );
    expect(properties).toEqual({ Parameters: { P: '1.50' } });
    expect(maskSecretsInText('sent 1.50', bag)).not.toContain('1.50');
  });
});
