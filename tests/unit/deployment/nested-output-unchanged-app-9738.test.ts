/**
 * A deploy of an unchanged app sends no reader of an output of a nested stack that state holds as
 * `***`, and runs that stack only where nothing else can tell that its reader has nothing to send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { kms, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const NO_ECHO = { Type: 'String', NoEcho: true };
const OUT = { 'Fn::GetAtt': ['C', 'Outputs.Out'] };
const lambda = (Variables: Bag, more: Bag = {}): Bag => ({
  Type: 'AWS::Lambda::Function',
  Properties: { Environment: { Variables }, ...more },
});
const database = (properties: Bag): Bag => ({ Type: 'AWS::RDS::DBInstance', Properties: properties });

const PARAMETER_BESIDE = { S: { Ref: 'S' } };

/** `unreported`: its value is one that AWS does not report, so without a key it is sent again. */
const READERS: Record<string, { unreported?: true; of: (w: World, own: string) => Bag }> = {
  'a function': { of: (_w, own) => lambda({ B: OUT, OWN: own }) },
  'text around it': { of: (_w, own) => lambda({ B: { 'Fn::Sub': 'x-${C.Outputs.Out}-y' }, OWN: own }) },
  'a join with a parameter': {
    of: (_w, own) => lambda({ B: { 'Fn::Join': ['/', [{ Ref: 'S' }, OUT, 'y']] }, OWN: own }),
  },
  'a join with an attribute': {
    of: (_w, own) => lambda({ B: { 'Fn::Join': ['/', [{ 'Fn::GetAtt': ['Role', 'Arn'] }, OUT]] }, OWN: own }),
  },
  'the same output twice': {
    of: (_w, own) => lambda({ B: { 'Fn::Sub': '${C.Outputs.Out}/${C.Outputs.Out}' }, OWN: own }),
  },
  'a part of it': {
    of: (_w, own) =>
      lambda({ B: { 'Fn::Join': ['', [{ 'Fn::Select': [0, { 'Fn::Split': ['/', OUT] }] }, '!']] }, OWN: own }),
  },
  'a function with a secret of its own beside it': {
    of: (_w, own) => lambda({ B: OUT, A: { 'Fn::Sub': 'a-${T}' }, ...PARAMETER_BESIDE, OWN: own }),
  },
  'a function with a secret of its own in the same text': {
    of: (_w, own) => lambda({ B: { 'Fn::Sub': '${T}+${C.Outputs.Out}' }, OWN: own }),
  },
  'a function with a secret of its own elsewhere': {
    of: (_w, own) => lambda({ B: OUT, OWN: own }, { Description: { Ref: 'T' } }),
  },
  'a password': { unreported: true, of: (_w, own) => database({ MasterUserPassword: OUT, DBInstanceClass: own }) },
  'a database with a password of its own': {
    unreported: true,
    of: (_w, own) =>
      database({ MasterUserPassword: { Ref: 'T' }, DBInstanceClass: own, EngineVersion: OUT }),
  },
  'a nested stack given a secret of its own': {
    of: (w, own) =>
      w.nested(
        {
          Parameters: { P: NO_ECHO, A: NO_ECHO, O: { Type: 'String' } },
          Resources: { L: lambda({ B: { Ref: 'P' }, A: { Ref: 'A' }, O: { Ref: 'O' } }) },
        },
        { P: OUT, A: { Ref: 'T' }, O: own }
      ),
  },
  'a nested stack': {
    of: (w, own) =>
      w.nested(
        {
          Parameters: { P: NO_ECHO, O: { Type: 'String' } },
          Resources: { L: lambda({ B: { Ref: 'P' }, O: { Ref: 'O' } }) },
        },
        { P: OUT, O: own }
      ),
  },
};
const FROM: Record<string, unknown> = { 'a parameter': { Ref: 'T' }, 'a literal': 'literal-secret' };
const cases = Object.keys(READERS).flatMap((reader) =>
  Object.keys(FROM).flatMap((from) =>
    [1, 2].flatMap((levels) => [true, false].map((usable) => [reader, from, levels, usable] as const))
  )
);

describe.each(cases)('%s, the secret from %s, %i nested, KMS usable: %s', (reader, from, levels, usable) => {
  const { unreported, of } = READERS[reader]!;
  const ran: string[] = [];
  beforeEach(() => {
    resetDoubles();
    kms.usable = usable;
    ran.length = 0;
    const deploy = DeployEngine.prototype.deploy;
    vi.spyOn(DeployEngine.prototype, 'deploy').mockImplementation(function (this: DeployEngine, ...args) {
      ran.push(args[0]);
      return deploy.apply(this, args);
    });
  });
  afterEach(() => void vi.restoreAllMocks());

  const templateOf = (w: World, own = 'one', scheme = 'db'): Bag => {
    const leaf = {
      Parameters: { P: NO_ECHO },
      Resources: { F: lambda({ A: 'x' }) },
      Outputs: { Out: { Value: { 'Fn::Sub': `${scheme}-\${P}` } } },
    };
    const middle = {
      Parameters: { P: NO_ECHO },
      Resources: { G: w.nested(leaf, { P: { Ref: 'P' } }) },
      Outputs: { Out: { Value: { 'Fn::GetAtt': ['G', 'Outputs.Out'] } } },
    };
    return {
      Parameters: { T: NO_ECHO, S: { Type: 'String', Default: 'dev' } },
      Resources: {
        Role: { Type: 'AWS::IAM::Role', Properties: {} },
        C: w.nested(levels === 2 ? middle : leaf, { P: FROM[from] }),
        K: of(w, own),
      },
    };
  };
  const id = reader.startsWith('a nested stack') ? 'L' : 'K';
  const deploy = async (w: World, template: Bag, T = 'secret-one'): Promise<void> => {
    ran.length = 0;
    expect(await w.deploy(template, { parameters: { T } })).toBeUndefined();
  };
  const unchanged = async (w: World, template: Bag, T?: string): Promise<void> => {
    for (let i = 0; i < 2; i++) {
      await deploy(w, template, T);
      if (usable || !unreported) expect(w.sent).toEqual([]);
      if (usable) expect(ran).toEqual(['R']);
    }
  };
  const holds = (w: World, scheme: string, T: string): void => {
    expect(JSON.stringify(w.live.get(id))).toContain(
      `${scheme}-${from === 'a parameter' ? T : 'literal-secret'}`
    );
  };

  it('sends nothing while nothing changes, and each change once', async () => {
    const w = new World(['MasterUserPassword']);
    await deploy(w, templateOf(w));
    await unchanged(w, templateOf(w));

    await deploy(w, templateOf(w), 'secret-two');
    holds(w, 'db', 'secret-two');
    await unchanged(w, templateOf(w), 'secret-two');

    await deploy(w, templateOf(w, 'two'), 'secret-two');
    expect(w.sent.map((s) => s.id)).toEqual([id]);
    holds(w, 'db', 'secret-two');
    await unchanged(w, templateOf(w, 'two'), 'secret-two');

    await deploy(w, templateOf(w, 'two', 'pg'), 'secret-two');
    holds(w, 'pg', 'secret-two');
    await unchanged(w, templateOf(w, 'two', 'pg'), 'secret-two');

    await deploy(w, templateOf(w, 'three', 'pg'), 'secret-three');
    holds(w, 'pg', 'secret-three');
  });
});
