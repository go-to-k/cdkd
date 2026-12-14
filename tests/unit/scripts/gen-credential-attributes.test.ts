/**
 * `scripts/gen-credential-attributes.ts` (go-to-k/cdkd#7391): the generator
 * fails on an unclassified credential-looking attribute and on a stale row,
 * emits only `credential` rows, and the committed module is fresh against the
 * pinned `@aws-cdk/aws-service-spec`. Every other path needs a row unless the
 * frozen baseline lists it, and that baseline only shrinks (go-to-k/cdkd#7838).
 */
import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import {
  BASELINE_FILE,
  CREDENTIAL_DOC_PATTERN,
  OUT_FILE,
  allAttributePaths,
  deriveCredentialAttributes,
  generate,
  matchedCredentialPaths,
  parseBaseline,
  reconcileBaseline,
  renderBaseline,
  renderCredentialAttributesModule,
} from '../../../scripts/gen-credential-attributes.ts';
import {
  CREDENTIAL_ATTRIBUTE_CLASSIFICATION,
  type AttributeClassification,
} from '../../../scripts/credential-attribute-classification.ts';
import {
  loadSpec,
  type SpecTypeDefinition,
} from '../../../scripts/gen-getatt-attributes.ts';
import { CREDENTIAL_GETATT_ATTRIBUTES } from '../../../src/utils/credential-attributes.generated.js';

const str = { type: { type: 'string' } };
const noStructs = new Map<string, SpecTypeDefinition>();
const credential = (reason = 'r'): AttributeClassification => ({ verdict: 'credential', reason });
const not = (reason = 'r'): AttributeClassification => ({ verdict: 'not', reason });

/** The installed spec, read once per file: each read gunzips and parses the whole db. */
let cachedSpec: ReturnType<typeof loadSpec> | undefined;
const spec = (): ReturnType<typeof loadSpec> => (cachedSpec ??= loadSpec());

describe('deriveCredentialAttributes', () => {
  it('throws on a credential-looking attribute with no classification row', () => {
    expect(() =>
      deriveCredentialAttributes(
        [{ cloudFormationType: 'AWS::X::Y', attributes: { Arn: str, StreamKey: str } }],
        { classification: new Map(), typeDefinitions: noStructs }
      )
    ).toThrow(/AWS::X::Y\.StreamKey reads like it may hold a credential/);
  });

  it('demands a row for a URL-named path, not for a SecurityGroup name (go-to-k/cdkd#7823)', () => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { WebhookUrl: str, RepositoryUri: str, SecurityGroupIds: str },
    };
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map([['AWS::X::Y.RepositoryUri', not()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.WebhookUrl reads like it may hold a credential/);
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual([
      'AWS::X::Y.RepositoryUri',
      'AWS::X::Y.WebhookUrl',
    ]);
  });

  it('demands a row for an activation code, passcode or OTP name, not for a name that only spells "otp" across words (go-to-k/cdkd#7829)', () => {
    // Each matches only this arm (no `key`, `secret`, `url`, ... in them).
    const named = [
      'ActivationCode',
      'DevicePasscode',
      'OtpSeed',
      'MfaOTP',
      'otpSeed',
      'Otp',
      'TotpSeed',
      'TotpCode',
      'MfaTotp',
      'HotpCounter',
      'MfaTOTP',
      'totpCode',
      'user_otp',
      'mfa_totp_seed',
      'otp',
    ];
    // Names the real spec carries (or could): `otp` inside them is not a word.
    const across = [
      'SnapshotPolicyId',
      'SpotPrice',
      'RootPrefix',
      'IoTPolicy',
      'PingSlotPeriod',
      'HotplugEnabled',
      'user_hotpath',
      'Hotpot',
    ];
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: Object.fromEntries([...named, ...across].map((n) => [n, str])),
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(
      named.map((n) => `AWS::X::Y.${n}`).sort()
    );
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map(named.filter((n) => n !== 'OtpSeed').map((n) => [`AWS::X::Y.${n}`, not()])),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.OtpSeed reads like it may hold a credential/);
  });

  it('demands a row for a registration, enrollment or pairing code, not for other registration names (go-to-k/cdkd#7829)', () => {
    const named = [
      'RegistrationCode',
      'EnrollmentCode',
      'EnrolmentCode',
      'PairingCode',
      'DevicePairingCode',
      'pairing_code',
    ];
    const other = ['RegistrationArn', 'RegistrationState', 'RegistrationId', 'PairingMode'];
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: Object.fromEntries([...named, ...other].map((n) => [n, str])),
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(
      named.map((n) => `AWS::X::Y.${n}`).sort()
    );
  });

  it.each([
    'Treat this value as sensitive.',
    'The code must be kept secret.',
    'Keep the token confidential.',
    'Keep it secret.',
    'Keep this value secret.',
    'Keep your activation code secret.',
    'Treat it as confidential.',
    'The code is confidential.',
  ])('demands a row for a member documented "%s" (go-to-k/cdkd#7829)', (documentation) => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { Address: { type: { type: 'string' }, documentation } },
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual(['AWS::X::Y.Address']);
  });

  it.each([
    'The ARN of the secret.',
    'Follows the format us-east-2a (case-sensitive).',
    'The status of automated sensitive data discovery for the account.',
    'The secret is kept in Secrets Manager.',
    'Keep track of the secret rotation.',
    'Confidential computing is enabled.',
  ])('does not demand a row for a member documented "%s"', (documentation) => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { Address: { type: { type: 'string' }, documentation } },
    };
    expect(matchedCredentialPaths([resource], noStructs).matched).toEqual([]);
  });

  it('demands a row for a member its documentation calls a credential, whatever its name (go-to-k/cdkd#7823)', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      [
        '1',
        {
          $id: '1',
          properties: {
            Ingest: { type: { type: 'string' }, documentation: 'Treat the address as a credential.' },
            Region: { type: { type: 'string' }, documentation: 'The Region of the secret.' },
          },
        },
      ],
    ]);
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: {
        Details: { type: { type: 'ref', reference: { $ref: '1' } } },
        Address: { type: { type: 'string' }, documentation: 'This value is sensitive.' },
      },
    };
    expect(matchedCredentialPaths([resource], typeDefinitions).matched).toEqual([
      'AWS::X::Y.Address',
      'AWS::X::Y.Details.Ingest',
    ]);
    const table = deriveCredentialAttributes([resource], {
      classification: new Map([
        ['AWS::X::Y.Address', not()],
        ['AWS::X::Y.Details.Ingest', credential()],
      ]),
      typeDefinitions,
    });
    expect([...table]).toEqual([['AWS::X::Y', ['Details.Ingest']]]);
  });

  it('throws on a row the spec no longer yields', () => {
    expect(() =>
      deriveCredentialAttributes([{ cloudFormationType: 'AWS::X::Y', attributes: { Arn: str } }], {
        classification: new Map([['AWS::X::Y.StreamKey', credential()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/row AWS::X::Y\.StreamKey no longer names a spec attribute/);
  });

  it('emits only credential rows, member paths included, with array steps dropped', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      ['1', { $id: '1', properties: { Token: str, TokenArn: str } }],
    ]);
    const table = deriveCredentialAttributes(
      [
        {
          cloudFormationType: 'AWS::X::Y',
          attributes: {
            Arn: str,
            KeyArn: str,
            Value: str,
            Details: {
              type: { type: 'array', element: { type: 'ref', reference: { $ref: '1' } } },
            },
          },
        },
      ],
      {
        classification: new Map([
          ['AWS::X::Y.KeyArn', not()],
          ['AWS::X::Y.Value', credential()],
          ['AWS::X::Y.Details[].Token', credential()],
          ['AWS::X::Y.Details[].TokenArn', not()],
        ]),
        typeDefinitions,
      }
    );
    expect([...table]).toEqual([['AWS::X::Y', ['Details.Token', 'Value']]]);
  });

  it('gates a free-form map / json value whatever its name, and emits it whole', () => {
    const resource = {
      cloudFormationType: 'AWS::X::Y',
      attributes: {
        Outputs: { type: { type: 'map', element: { type: 'string' } } },
        Data: { type: { type: 'json' } },
      },
    };
    expect(() =>
      deriveCredentialAttributes([resource], {
        classification: new Map([['AWS::X::Y.<json>@Data', not()]]),
        typeDefinitions: noStructs,
      })
    ).toThrow(/AWS::X::Y\.<map>@Outputs reads like it may hold a credential/);
    const table = deriveCredentialAttributes([resource], {
      classification: new Map([
        ['AWS::X::Y.<map>@Outputs', credential()],
        ['AWS::X::Y.<json>@Data', not()],
      ]),
      typeDefinitions: noStructs,
    });
    expect([...table]).toEqual([['AWS::X::Y', ['Outputs']]]);
  });

  it('throws on a struct reference with no type definition', () => {
    expect(() =>
      deriveCredentialAttributes(
        [
          {
            cloudFormationType: 'AWS::X::Y',
            attributes: { Details: { type: { type: 'ref', reference: { $ref: '9' } } } },
          },
        ],
        { classification: new Map(), typeDefinitions: noStructs }
      )
    ).toThrow(/AWS::X::Y\.Details \(\$ref 9\) has no type definition/);
  });

  it('throws on a credential reached through a map value', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      ['1', { $id: '1', properties: { Token: str } }],
    ]);
    expect(() =>
      deriveCredentialAttributes(
        [
          {
            cloudFormationType: 'AWS::X::Y',
            attributes: {
              Things: {
                type: { type: 'map', element: { type: 'ref', reference: { $ref: '1' } } },
              },
            },
          },
        ],
        { classification: new Map([['AWS::X::Y.Things{}.Token', credential()]]), typeDefinitions }
      )
    ).toThrow(/reached through a map value/);
  });
});

describe('the unreviewed-path baseline (go-to-k/cdkd#7838)', () => {
  const resource = {
    cloudFormationType: 'AWS::X::Y',
    attributes: { Arn: str, Address: str },
  };

  it('fails on a path with a plain name that is neither classified nor in the baseline, naming the row to add', () => {
    const run = () =>
      deriveCredentialAttributes([resource], {
        classification: new Map(),
        typeDefinitions: noStructs,
        baseline: new Set(['AWS::X::Y.Arn']),
      });
    expect(run).toThrow(
      "AWS::X::Y.Address is an attribute path no one has reviewed: add a CREDENTIAL_ATTRIBUTE_CLASSIFICATION row (scripts/credential-attribute-classification.ts) saying 'credential' or 'not', and why"
    );
    // The remedy is a row, never a baseline line.
    expect(run).not.toThrow(/baseline/);
    expect(run).not.toThrow(/AWS::X::Y\.Arn/);
  });

  it('passes a path the baseline lists or a row classifies', () => {
    for (const [classification, baseline] of [
      [new Map(), new Set(['AWS::X::Y.Arn', 'AWS::X::Y.Address'])],
      [new Map([['AWS::X::Y.Address', not()]]), new Set(['AWS::X::Y.Arn'])],
    ] as const) {
      expect(
        deriveCredentialAttributes([resource], {
          classification,
          typeDefinitions: noStructs,
          baseline,
        })
      ).toEqual(new Map());
    }
  });

  it('emits a plain-named path its row calls a credential', () => {
    expect(
      deriveCredentialAttributes([resource], {
        classification: new Map([['AWS::X::Y.Address', credential()]]),
        typeDefinitions: noStructs,
        baseline: new Set(['AWS::X::Y.Arn']),
      })
    ).toEqual(new Map([['AWS::X::Y', ['Address']]]));
  });

  it('demands a row for every struct member a new attribute carries', () => {
    const typeDefinitions = new Map<string, SpecTypeDefinition>([
      ['1', { $id: '1', properties: { Endpoint: str } }],
    ]);
    const withStruct = {
      cloudFormationType: 'AWS::X::Y',
      attributes: { Details: { type: { type: 'ref', reference: { $ref: '1' } } } },
    };
    expect(() =>
      deriveCredentialAttributes([withStruct], {
        classification: new Map([['AWS::X::Y.Details', not()]]),
        typeDefinitions,
        baseline: new Set(),
      })
    ).toThrow(/AWS::X::Y\.Details\.Endpoint is an attribute path no one has reviewed/);
  });

  it('keeps the name arms over a baseline entry: a credential-looking path needs its row anyway', () => {
    expect(() =>
      deriveCredentialAttributes(
        [{ cloudFormationType: 'AWS::X::Y', attributes: { StreamKey: str } }],
        {
          classification: new Map(),
          typeDefinitions: noStructs,
          baseline: new Set(['AWS::X::Y.StreamKey']),
        }
      )
    ).toThrow(/AWS::X::Y\.StreamKey reads like it may hold a credential/);
  });

  it('marks stale an entry the spec no longer yields and one a row now classifies', () => {
    expect(
      reconcileBaseline(
        ['AWS::X::Y.Address', 'AWS::X::Y.Arn', 'AWS::X::Y.Status'],
        new Map([['AWS::X::Y.Status', not()]]),
        new Set(['AWS::X::Y.Arn', 'AWS::X::Y.Gone', 'AWS::X::Y.Status'])
      )
    ).toEqual({ stale: ['AWS::X::Y.Gone', 'AWS::X::Y.Status'], kept: ['AWS::X::Y.Arn'] });
  });

  it('renders sorted and grouped by type, and parses back what it rendered', () => {
    const keys = ['AWS::B::C.Z', 'AWS::A::B.Arn', 'AWS::B::C.Details[].Id', 'AWS::A::B.Arn'];
    const text = renderBaseline(keys);
    expect(text.split('\n').filter((line) => !line.startsWith('#'))).toEqual([
      'AWS::A::B',
      '  Arn',
      'AWS::B::C',
      '  Details[].Id',
      '  Z',
      '',
    ]);
    expect([...parseBaseline(text)].sort()).toEqual([...new Set(keys)].sort());
  });

  it.each([
    ['a path before any type', '  Arn\n'],
    ['a type with no paths', 'AWS::A::B\nAWS::B::C\n  Arn\n'],
    ['a trailing type with no paths', 'AWS::A::B\n  Arn\nAWS::B::C\n'],
    ['a malformed type line', 'AWS::A::B\n  Arn\nnot a type\n'],
    ['a path with whitespace', 'AWS::A::B\n  Arn Id\n'],
  ])('refuses %s', (_label, text) => {
    expect(() => parseBaseline(text)).toThrow();
  });

  it('flags a version that gained a line over the one before it', () => {
    expect(grownEntries(new Set(['A.a', 'A.b']), new Set(['A.a']))).toEqual([]);
    expect(grownEntries(new Set(['A.a']), new Set(['A.a', 'B.hand']))).toEqual(['B.hand']);
  });
});

/** Entries `newer` lists that `older` did not: a baseline only shrinks. */
function grownEntries(older: ReadonlySet<string>, newer: ReadonlySet<string>): string[] {
  return [...newer].filter((key) => !older.has(key)).sort();
}

describe('committed unreviewed-path baseline', () => {
  it('is fresh against the installed spec and classification (the `--check` predicate)', () => {
    const committed = readFileSync(BASELINE_FILE, 'utf8');
    // Throws unless every path the spec yields has a row or a baseline line.
    const { stale, kept, renderedBaseline } = generate(spec(), committed);
    expect(stale).toEqual([]);
    expect(committed).toBe(renderedBaseline);
    // A truncated or emptied baseline would pass the subset checks below.
    expect(kept.length).toBeGreaterThan(1000);
  });

  it('a run over the real spec fails, naming the path, once a baseline line is missing', () => {
    const committed = readFileSync(BASELINE_FILE, 'utf8');
    const line = '\n  AppName\n';
    expect(committed).toContain(`AWS::Amplify::App\n  AppId${line}`);
    expect(() => generate(spec(), committed.replace(line, '\n'))).toThrow(
      'AWS::Amplify::App.AppName is an attribute path no one has reviewed: add a CREDENTIAL_ATTRIBUTE_CLASSIFICATION row'
    );
  });

  it('never grew: the working tree and HEAD list nothing main did not', () => {
    const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf-8',
    }).trim();
    // Throws on any git error: a failed read must not pass as "no version".
    const git = (...args: string[]): string =>
      execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const file = relative(repoRoot, BASELINE_FILE);
    // Main only changes through PRs, so checking each PR against the main it
    // merges into covers the whole history without walking it. On CI's merge
    // ref the merge base is main's tip and HEAD is the merge. Outside CI an
    // absent `origin/main` (a tree with no remote) only skips that step.
    let base: string | undefined;
    try {
      base = git('merge-base', 'HEAD', 'origin/main').trim();
    } catch (error) {
      if (process.env['GITHUB_ACTIONS'] === 'true') throw error;
    }
    // `ls-tree` answers empty for a path the commit lacks and fails on a git
    // error, which a bare `show` would conflate.
    const present = (rev: string): boolean => git('ls-tree', rev, '--', file).trim() !== '';
    const versions = [
      { at: `merge base ${base ?? '(none)'}`, rev: base },
      { at: 'HEAD', rev: 'HEAD' },
    ].flatMap(({ at, rev }) =>
      rev !== undefined && present(rev)
        ? [{ at, keys: parseBaseline(git('show', `${rev}:${file}`)) }]
        : []
    );
    // Once the file is on main, main's version must be the first one compared.
    if (base !== undefined && present(base)) {
      expect(versions[0]!.at).toBe(`merge base ${base}`);
    }
    versions.push({ at: 'working tree', keys: parseBaseline(readFileSync(BASELINE_FILE, 'utf8')) });
    // At least one committed version, or nothing was compared. A tree that
    // ships the file only as an uncommitted patch over a base without it (the
    // remote runner) has none; CI checks out full history, so there it must.
    if (process.env['GITHUB_ACTIONS'] === 'true') {
      expect(base).toBeDefined();
      expect(versions.length).toBeGreaterThanOrEqual(2);
    }
    for (let i = 1; i < versions.length; i++) {
      expect(
        grownEntries(versions[i - 1]!.keys, versions[i]!.keys),
        `${file} at ${versions[i]!.at} added lines: a new path needs a row in scripts/credential-attribute-classification.ts`
      ).toEqual([]);
    }
  });
});

describe('the reviewed classification', () => {
  it('covers every path the installed spec matches and names only paths it yields, each row with a reason', () => {
    const { resources, typeDefinitions } = spec();
    const { matched } = matchedCredentialPaths(resources, typeDefinitions);
    const keys = new Set(CREDENTIAL_ATTRIBUTE_CLASSIFICATION.keys());
    expect(matched.filter((key) => !keys.has(key))).toEqual([]);
    const all = new Set(allAttributePaths(resources, typeDefinitions));
    expect([...keys].filter((key) => !all.has(key))).toEqual([]);
    for (const [key, row] of CREDENTIAL_ATTRIBUTE_CLASSIFICATION) {
      expect(row.reason.trim(), key).not.toBe('');
    }
  });
});

describe('committed credential-attributes.generated.ts', () => {
  it('equals a fresh generation from the installed spec (the `--check` predicate)', () => {
    const { resources, typeDefinitions, version } = spec();
    const rendered = renderCredentialAttributesModule(
      deriveCredentialAttributes(resources, { typeDefinitions }),
      version
    );
    expect(readFileSync(OUT_FILE, 'utf8')).toBe(rendered);
  });

  it('carries the credentials the hand list held and the ones #7391 measured', () => {
    // Anchors, not a count: an empty or truncated table re-opens #7391.
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::AppSync::ApiKey']).toEqual(['ApiKey', 'ApiKeyId']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::EC2::IpamExternalResourceVerificationToken']).toEqual(
      ['TokenValue']
    );
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IVS::StreamKey']).toEqual(['Value']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IVS::IngestConfiguration']).toEqual(['StreamKey']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::ManagedBlockchain::Accessor']).toEqual([
      'BillingToken',
    ]);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::IAM::AccessKey']).toEqual(['SecretAccessKey']);
  });

  it('carries the secret-bearing webhook URLs #7823 found', () => {
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::Amplify::Webhook']).toEqual(['WebhookUrl']);
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::EventsV2::EventSource']).toEqual([
      'Details.WebhookDetails.WebhookUrl',
    ]);
  });

  it('carries the WorkSpaces Thin Client activation code #7829 found', () => {
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::WorkSpacesThinClient::Environment']).toEqual([
      'ActivationCode',
    ]);
  });

  it('protects opaque extension settings and approved command arguments at the map root', () => {
    expect(CREDENTIAL_GETATT_ATTRIBUTES['AWS::CloudExtensions::ProfileEntry']).toEqual([
      'Approved',
      'EffectiveSettings',
    ]);
  });

  it("the documentation arm sees the spec's own credential note on the EventsV2 webhook URL", () => {
    // Pins the arm to real spec text: the same entry under a name no name
    // pattern matches still demands a row, so a reworded note or a lost
    // documentation read fails here instead of the arm going blind.
    const { resources, typeDefinitions } = spec();
    const source = resources.find((r) => r.cloudFormationType === 'AWS::EventsV2::EventSource');
    const entry = (source?.attributes as Record<string, { documentation?: unknown }> | undefined)?.[
      'Details.WebhookDetails.WebhookUrl'
    ];
    expect(typeof entry?.documentation).toBe('string');
    expect(CREDENTIAL_DOC_PATTERN.test(entry!.documentation as string)).toBe(true);
    const renamed = { cloudFormationType: 'AWS::X::Y', attributes: { Address: entry } };
    expect(matchedCredentialPaths([renamed], typeDefinitions).matched).toEqual([
      'AWS::X::Y.Address',
    ]);
  });
});
