import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import {
  scrubResourceRecord,
  clearRecordedSecretExpressions,
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_BASELINE_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:app/db:SecretString:password}}';
const PLAINTEXT = 'the-real-resolved-secret-value';
const LITERAL = 'an-unrelated-literal';

describe('secret-redaction - anchor pairing (issue #2012)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  const readback = (bag: unknown, source: unknown): Record<string, unknown> =>
    redactSecretsForState(
      bag,
      new Map<string, string>(),
      source,
      STATE_SOURCED_BASELINE_RULES
    ) as Record<string, unknown>;

  it('ROW 1 CLOSES: a keyless string array pairs when its literal elements anchor it', () => {
    const out = readback(
      { Command: ['--pw', PLAINTEXT, '--verbose'] },
      { Command: ['--pw', EXPR, '--verbose'] }
    );

    expect(out['Command']).toEqual(['--pw', EXPR, '--verbose']);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('ROW 2 CLOSES: an element with no Name/Key identity pairs on its own literal field', () => {
    const out = readback(
      { Fields: [{ Field: 'pw', Val: PLAINTEXT }] },
      { Fields: [{ Field: 'pw', Val: EXPR }] }
    );

    expect(out['Fields']).toEqual([{ Field: 'pw', Val: EXPR }]);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('closes ROW 2 through scrubResourceRecord, the call the commands actually make', () => {
    const scrubbed = scrubResourceRecord(
      {
        properties: { Fields: [{ Field: 'pw', Val: EXPR }] },
        observedProperties: { Fields: [{ Field: 'pw', Val: PLAINTEXT }] },
      },
      new Map<string, string>()
    );

    expect(scrubbed.observedProperties!['Fields']).toEqual([{ Field: 'pw', Val: EXPR }]);
    expect(JSON.stringify(scrubbed)).not.toContain(PLAINTEXT);
  });

  it('anchors on VALUE, not on serialized key order', () => {
    const out = readback(
      { Fields: [{ Meta: { tier: 'std', region: 'us-east-1' }, Val: PLAINTEXT }] },
      { Fields: [{ Meta: { region: 'us-east-1', tier: 'std' }, Val: EXPR }] }
    );

    expect((out['Fields'] as Array<Record<string, unknown>>)[0]!['Val']).toBe(EXPR);
  });

  it('ROW 3 REFUSES: a DIFFERING anchor rejects the pairing', () => {
    const out = readback(
      { Entries: [{ Name: '', Value: LITERAL }] },
      { Entries: [{ Name: 'db', Value: EXPR }] }
    );

    const entries = out['Entries'] as Array<Record<string, unknown>>;
    expect(entries[0]!['Value']).toBe(SECRET_MASK);
    expect(entries[0]!['Value']).not.toBe(EXPR);
    expect(entries[0]!['Name']).toBe('');
  });

  it('ROW 4 REFUSES: differing KEY SETS reject the pairing', () => {
    const out = readback(
      { Entries: [{ Value: 'x' }] },
      { Entries: [{ Name: 'db', Value: EXPR }] }
    );

    expect((out['Entries'] as Array<Record<string, unknown>>)[0]!['Value']).toBe(SECRET_MASK);
  });

  it('ROW 4 REFUSES on the KEY SETS even when a sibling anchor corroborates', () => {
    // `Kind` supplies the distinguishing anchor, so only the differing key sets can refuse.
    const out = readback(
      { Entries: [{ Kind: 'entry', Value: 'x' }] },
      { Entries: [{ Kind: 'entry', Name: 'db', Value: EXPR }] }
    );

    const entries = out['Entries'] as Array<Record<string, unknown>>;
    expect(entries[0]!['Value']).toBe(SECRET_MASK);
    expect(entries[0]!['Value']).not.toBe(EXPR);
    expect(Object.hasOwn(entries[0]!, 'Name')).toBe(false);
    expect(entries[0]!['Kind']).toBe('entry');
  });

  it('REFUSES a pairing whose only matching anchor is NON-DISTINGUISHING', () => {
    const out = readback(
      { Entries: [{ Name: '', Value: LITERAL }] },
      { Entries: [{ Name: '', Value: EXPR }] }
    );

    const entry = (out['Entries'] as Array<Record<string, unknown>>)[0]!;
    expect(entry['Value']).toBe(SECRET_MASK);
    expect(entry['Value']).not.toBe(EXPR);
  });

  it('REFUSES a pairing anchored only by a NON-STRING equal field', () => {
    const out = readback(
      { Entries: [{ Ordinal: 1, Enabled: true, Value: LITERAL }] },
      { Entries: [{ Ordinal: 1, Enabled: true, Value: EXPR }] }
    );

    const entry = (out['Entries'] as Array<Record<string, unknown>>)[0]!;
    expect(entry['Value']).toBe(SECRET_MASK);
    expect(entry['Value']).not.toBe(EXPR);
    expect(entry['Ordinal']).toBe(1);
    expect(entry['Enabled']).toBe(true);
  });

  it('REFUSES once the list is REORDERED, which is what makes anchors evidence', () => {
    const out = readback(
      { Command: ['--verbose', PLAINTEXT, '--pw'] },
      { Command: ['--pw', EXPR, '--verbose'] }
    );

    expect(out['Command']).toEqual(['--verbose', SECRET_MASK, '--pw']);
  });

  it('REFUSES once AWS NORMALISES a sibling field, which is the stated yield cost', () => {
    const out = readback(
      { Fields: [{ Field: 'pw', Mode: 'ENABLED', Val: PLAINTEXT }] },
      { Fields: [{ Field: 'pw', Mode: 'enabled', Val: EXPR }] }
    );

    const field = (out['Fields'] as Array<Record<string, unknown>>)[0]!;
    expect(field['Val']).toBe(SECRET_MASK);
    expect(field['Val']).not.toBe(EXPR);
    expect(field['Field']).toBe('pw');
    expect(field['Mode']).toBe(SECRET_MASK);
  });

  it('refuses the WHOLE pairing when a reference position meets a CONTAINER', () => {
    // Two elements on purpose: with one, the caller's own container guard hides a missing
    // corroboration guard.
    const mixed = `postgres://u:${EXPR}@h`;
    const out = readback(
      {
        Fields: [
          { Field: 'a', Val: { nested: 'structure' } },
          { Field: 'b', Val: `postgres://u:${PLAINTEXT}@h` },
        ],
      },
      {
        Fields: [
          { Field: 'a', Val: EXPR },
          { Field: 'b', Val: mixed },
        ],
      }
    );

    const fields = out['Fields'] as Array<Record<string, unknown>>;
    expect(fields[0]!['Val']).toEqual({ nested: SECRET_MASK });
    expect(fields[1]!['Val']).toBe(SECRET_MASK);
    expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
  });

  it('adds no element when the bag is SHORTER than the source', () => {
    const out = readback({ Command: ['--pw', PLAINTEXT] }, { Command: ['--pw', EXPR, '--verbose'] });

    expect(out['Command']).toEqual(['--pw', SECRET_MASK]);
  });
});

describe('secret-redaction - anchor pairing, per-element evidence (issue #2012 review)', () => {
  beforeEach(() => clearRecordedSecretExpressions());
  afterEach(() => clearRecordedSecretExpressions());

  const EXPR_A = '{{resolve:secretsmanager:app/a:SecretString:pw}}';
  const EXPR_B = '{{resolve:secretsmanager:app/b:SecretString:pw}}';
  const PLAIN_A = 'resolved-value-of-a';
  const PLAIN_B = 'resolved-value-of-b';

  const readback = (bag: unknown, source: unknown): Record<string, unknown> =>
    redactSecretsForState(
      bag,
      new Map<string, string>(),
      source,
      STATE_SOURCED_BASELINE_RULES
    ) as Record<string, unknown>;

  it('REFUSES a repeated-flag argv whose two secret slots AWS returned swapped', () => {
    const out = readback(
      { Command: ['--pw', PLAIN_B, '--pw', PLAIN_A] },
      { Command: ['--pw', EXPR_A, '--pw', EXPR_B] }
    );

    expect(out['Command']).toEqual(['--pw', SECRET_MASK, '--pw', SECRET_MASK]);
    expect(out['Command']).not.toEqual(['--pw', EXPR_A, '--pw', EXPR_B]);
    expect(JSON.stringify(out)).not.toContain(PLAIN_A);
    expect(JSON.stringify(out)).not.toContain(PLAIN_B);
  });

  it('REFUSES the same repeated-flag argv when AWS returned the values IN ORDER', () => {
    const out = readback(
      { Command: ['--pw', PLAIN_A, '--pw', PLAIN_B] },
      { Command: ['--pw', EXPR_A, '--pw', EXPR_B] }
    );

    expect(out['Command']).toEqual(['--pw', SECRET_MASK, '--pw', SECRET_MASK]);
    expect(out['Command']).not.toEqual(['--pw', EXPR_A, '--pw', EXPR_B]);
    expect(JSON.stringify(out)).not.toContain(PLAIN_A);
    expect(JSON.stringify(out)).not.toContain(PLAIN_B);
  });

  it('REFUSES two OBJECT elements the anchors describe identically', () => {
    const out = readback(
      { Fields: [{ Field: 'pw', Val: PLAIN_B }, { Field: 'pw', Val: PLAIN_A }] },
      { Fields: [{ Field: 'pw', Val: EXPR_A }, { Field: 'pw', Val: EXPR_B }] }
    );

    expect(out['Fields']).toEqual([
      { Field: 'pw', Val: SECRET_MASK },
      { Field: 'pw', Val: SECRET_MASK },
    ]);
    expect(JSON.stringify(out)).not.toContain(PLAIN_A);
    expect(JSON.stringify(out)).not.toContain(PLAIN_B);
  });

  it('REFUSES the AmazonMQ Users shape, where every element carries Groups:[admin]', () => {
    const ADMIN_USER = '{{resolve:secretsmanager:mq/admin:SecretString:username}}';
    const ADMIN_PW = '{{resolve:secretsmanager:mq/admin:SecretString:password}}';
    const APP_USER = '{{resolve:secretsmanager:mq/app:SecretString:username}}';
    const APP_PW = '{{resolve:secretsmanager:mq/app:SecretString:password}}';

    const out = readback(
      {
        Users: [
          { Username: 'app-svc', Password: 'app-plaintext-pw', Groups: ['admin'] },
          { Username: 'mq-admin', Password: 'admin-plaintext-pw', Groups: ['admin'] },
        ],
      },
      {
        Users: [
          { Username: ADMIN_USER, Password: ADMIN_PW, Groups: ['admin'] },
          { Username: APP_USER, Password: APP_PW, Groups: ['admin'] },
        ],
      }
    );

    const users = out['Users'] as Array<Record<string, unknown>>;
    expect(users[0]!['Password']).toBe(SECRET_MASK);
    expect(users[0]!['Password']).not.toBe(ADMIN_PW);
    expect(users[1]!['Password']).toBe(SECRET_MASK);
    expect(users[0]!['Groups']).toEqual(['admin']);
  });

  it('CLOSES the same AmazonMQ shape once the two users are distinguishable', () => {
    const ADMIN_PW = '{{resolve:secretsmanager:mq/admin:SecretString:password}}';
    const APP_PW = '{{resolve:secretsmanager:mq/app:SecretString:password}}';

    const out = readback(
      {
        Users: [
          {
            Username: 'mq-admin',
            Password: 'admin-plaintext-pw',
            Groups: ['admin'],
            ConsoleAccess: true,
            ReplicationUser: false,
          },
          {
            Username: 'app-svc',
            Password: 'app-plaintext-pw',
            Groups: ['app'],
            ConsoleAccess: false,
            ReplicationUser: false,
          },
        ],
      },
      {
        Users: [
          {
            Username: 'mq-admin',
            Password: ADMIN_PW,
            Groups: ['admin'],
            ConsoleAccess: true,
            ReplicationUser: false,
          },
          {
            Username: 'app-svc',
            Password: APP_PW,
            Groups: ['app'],
            ConsoleAccess: false,
            ReplicationUser: false,
          },
        ],
      }
    );

    const users = out['Users'] as Array<Record<string, unknown>>;
    expect(users[0]!['Password']).toBe(ADMIN_PW);
    expect(users[1]!['Password']).toBe(APP_PW);
    expect(JSON.stringify(out)).not.toContain('plaintext-pw');
  });

  it('REFUSES once AWS NORMALISES a sibling in the realistic shape', () => {
    const ADMIN_PW = '{{resolve:secretsmanager:mq/admin:SecretString:password}}';
    const APP_PW = '{{resolve:secretsmanager:mq/app:SecretString:password}}';

    const out = readback(
      {
        Users: [
          { Username: 'mq-admin', Password: 'admin-plaintext-pw', Groups: ['ADMIN'] },
          { Username: 'app-svc', Password: 'app-plaintext-pw', Groups: ['APP'] },
        ],
      },
      {
        Users: [
          { Username: 'mq-admin', Password: ADMIN_PW, Groups: ['admin'] },
          { Username: 'app-svc', Password: APP_PW, Groups: ['app'] },
        ],
      }
    );

    const users = out['Users'] as Array<Record<string, unknown>>;
    expect(users[0]!['Password']).toBe(SECRET_MASK);
    expect(users[1]!['Password']).toBe(SECRET_MASK);
    expect(users[0]!['Username']).toBe('mq-admin');
    expect(users[1]!['Username']).toBe('app-svc');
  });

  it('REFUSES an element with no evidence beside one that has some', () => {
    const out = readback(
      {
        L: [
          { Name: 'db', Value: PLAIN_A },
          { Name: '', Value: LITERAL },
        ],
      },
      {
        L: [
          { Name: 'db', Value: EXPR_A },
          { Name: '', Value: EXPR_B },
        ],
      }
    );

    const list = out['L'] as Array<Record<string, unknown>>;
    expect(list[1]!['Value']).toBe(SECRET_MASK);
    expect(list[1]!['Value']).not.toBe(EXPR_B);
    expect(list[0]!['Value']).toBe(SECRET_MASK);
    expect(list[0]!['Name']).toBe('db');
  });

  it('REFUSES a no-evidence sibling anchored only by a NUMBER', () => {
    const out = readback(
      {
        L: [
          { Name: 'db', Value: PLAIN_A },
          { Id: 7, Value: LITERAL },
        ],
      },
      {
        L: [
          { Name: 'db', Value: EXPR_A },
          { Id: 7, Value: EXPR_B },
        ],
      }
    );

    const l = out['L'] as Array<Record<string, unknown>>;
    expect(l[1]!['Value']).toBe(SECRET_MASK);
    expect(l[1]!['Value']).not.toBe(EXPR_B);
    expect(l[1]!['Id']).toBe(7);
  });

  it('REFUSES overwriting an out-of-band edit that a PURE-ANCHOR sibling would license', () => {
    const out = readback(
      { E: [{ V: 'us-east-1' }, { V: 'someone-set-this-by-hand' }] },
      { E: [{ V: 'us-east-1' }, { V: EXPR_A }] }
    );

    const e = out['E'] as Array<Record<string, unknown>>;
    expect(e[1]!['V']).toBe(SECRET_MASK);
    expect(e[1]!['V']).not.toBe(EXPR_A);
    expect(e[0]!['V']).toBe('us-east-1');
  });

  it('CLOSES a BARE reference leaf on the frame, which the case above must not', () => {
    const out = readback(
      { E: ['us-east-1', PLAIN_A] },
      { E: ['us-east-1', EXPR_A] }
    );

    expect(out['E']).toEqual(['us-east-1', EXPR_A]);
  });

  it('REFUSES a bare reference leaf when the frame carries no distinguishing anchor', () => {
    const out = readback({ E: [0, PLAIN_A] }, { E: [0, EXPR_A] });

    expect(out['E']).toEqual([0, SECRET_MASK]);
    expect(JSON.stringify(out)).not.toContain(PLAIN_A);
  });

  it('REFUSES a pairing anchored by a Date, which compared equal to {} before', () => {
    // `Extra` supplies the distinguishing anchor, so only the `Date`-vs-`{}` comparison decides.
    const out = readback(
      { Fields: [{ Meta: new Date('2020-01-01T00:00:00Z'), Extra: 'id', Val: PLAIN_A }] },
      { Fields: [{ Meta: {}, Extra: 'id', Val: EXPR_A }] }
    );

    const field = (out['Fields'] as Array<Record<string, unknown>>)[0]!;
    expect(field['Val']).toBe(SECRET_MASK);
    expect(field['Val']).not.toBe(EXPR_A);
    expect(field['Meta']).toBeInstanceOf(Date);
    expect((field['Meta'] as Date).toISOString()).toBe('2020-01-01T00:00:00.000Z');
  });

  it('REFUSES a bag LONGER than the source even when the prefix matches', () => {
    const out = readback(
      { Command: ['--pw', PLAIN_A, 'aws-added'] },
      { Command: ['--pw', EXPR_A] }
    );

    expect(out['Command']).toEqual(['--pw', SECRET_MASK, SECRET_MASK]);
  });

  it('PAIRS a bag carrying an EXTRA key the source does not have (issue #2012)', () => {
    const out = readback(
      { Fields: [{ Kind: 'entry', Val: PLAIN_A, AwsAdded: 'x' }] },
      { Fields: [{ Kind: 'entry', Val: EXPR_A }] }
    );

    const fields = out['Fields'] as Array<Record<string, unknown>>;
    expect(fields[0]!['Val']).toBe(EXPR_A);
    expect(fields[0]!['AwsAdded']).toBe('x');
  });

  it('still REFUSES when a SOURCE key is missing from the bag, extra bag keys or not', () => {
    const out = readback(
      { Fields: [{ Kind: 'entry', Val: PLAIN_A, AwsAdded: 'x' }] },
      { Fields: [{ Kind: 'entry', Name: 'db', Val: EXPR_A }] }
    );

    const fields = out['Fields'] as Array<Record<string, unknown>>;
    expect(fields[0]!['Val']).toBe(SECRET_MASK);
    expect(fields[0]!['Val']).not.toBe(EXPR_A);
    expect(Object.hasOwn(fields[0]!, 'Name')).toBe(false);
    expect(fields[0]!['Kind']).toBe('entry');
  });

  it('PAIRS past a bag key explicitly set to undefined that the source lacks', () => {
    const out = readback(
      { Fields: [{ Kind: 'entry', Val: PLAIN_A, Opt: undefined }] },
      { Fields: [{ Kind: 'entry', Val: EXPR_A }] }
    );

    const fields = out['Fields'] as Array<Record<string, unknown>>;
    expect(fields[0]!['Val']).toBe(EXPR_A);
    expect(Object.hasOwn(fields[0]!, 'Opt')).toBe(true);
  });

  it('REFUSES a pairing anchored only by null', () => {
    const out = readback(
      { L: [{ N: null, V: LITERAL }] },
      { L: [{ N: null, V: EXPR_A }] }
    );
    const entry = (out['L'] as Array<Record<string, unknown>>)[0]!;
    expect(entry['V']).toBe(SECRET_MASK);
    expect(entry['V']).not.toBe(EXPR_A);
    expect(entry['N']).toBeNull();
  });

  it('REFUSES a pairing anchored only by an EMPTY container', () => {
    const out = readback(
      { L: [{ Meta: {}, Tags: [], V: LITERAL }] },
      { L: [{ Meta: {}, Tags: [], V: EXPR_A }] }
    );
    const entry = (out['L'] as Array<Record<string, unknown>>)[0]!;
    expect(entry['V']).toBe(SECRET_MASK);
    expect(entry['V']).not.toBe(EXPR_A);
    expect(entry['Meta']).toEqual({});
    expect(entry['Tags']).toEqual([]);
  });

  it('REFUSES two elements whose anchors differ only by INNER LIST ORDER', () => {
    const ADMIN_USER = '{{resolve:secretsmanager:mq/admin:SecretString:username}}';
    const ADMIN_PW = '{{resolve:secretsmanager:mq/admin:SecretString:password}}';
    const APP_USER = '{{resolve:secretsmanager:mq/app:SecretString:username}}';
    const APP_PW = '{{resolve:secretsmanager:mq/app:SecretString:password}}';

    const out = readback(
      {
        Users: [
          { Username: 'u2-appuser', Password: 'plain-B', Groups: ['admin', 'ops'] },
          { Username: 'u1-admin', Password: 'plain-A', Groups: ['ops', 'admin'] },
        ],
      },
      {
        Users: [
          { Username: ADMIN_USER, Password: ADMIN_PW, Groups: ['admin', 'ops'] },
          { Username: APP_USER, Password: APP_PW, Groups: ['ops', 'admin'] },
        ],
      }
    );

    const users = out['Users'] as Array<Record<string, unknown>>;
    expect(users[0]!['Password']).toBe(SECRET_MASK);
    expect(users[0]!['Password']).not.toBe(ADMIN_PW);
    expect(users[0]!['Username']).not.toBe(ADMIN_USER);
    expect(users[1]!['Password']).toBe(SECRET_MASK);
    expect(users[0]!['Groups']).toEqual(['admin', 'ops']);
  });

  it('REFUSES a THREE-element list permutation inside an anchor', () => {
    const out = readback(
      {
        L: [
          { Tags: ['a', 'b', 'c'], V: 'plain-B' },
          { Tags: ['b', 'c', 'a'], V: 'plain-A' },
        ],
      },
      {
        L: [
          { Tags: ['a', 'b', 'c'], V: EXPR_A },
          { Tags: ['b', 'c', 'a'], V: EXPR_B },
        ],
      }
    );

    // Keep the permutation on the SOURCE side: on the bag side rule 1 refuses first and the sort
    // goes untested.
    const list = out['L'] as Array<Record<string, unknown>>;
    expect(list[0]!['V']).toBe(SECRET_MASK);
    expect(list[1]!['V']).toBe(SECRET_MASK);
    expect(list[0]!['V']).not.toBe(EXPR_A);
    expect(list[0]!['Tags']).toEqual(['a', 'b', 'c']);
  });

  it('REFUSES an anchor list REORDERED in place, because rule 1 stays order-SENSITIVE', () => {
    const out = readback(
      {
        L: [
          { Tags: ['ops', 'admin'], V: PLAIN_A },
          { Tags: ['app'], V: PLAIN_B },
        ],
      },
      {
        L: [
          { Tags: ['admin', 'ops'], V: EXPR_A },
          { Tags: ['app'], V: EXPR_B },
        ],
      }
    );

    const list = out['L'] as Array<Record<string, unknown>>;
    expect(list[0]!['V']).toBe(SECRET_MASK);
    expect(list[1]!['V']).toBe(SECRET_MASK);
    expect(list[0]!['V']).not.toBe(EXPR_A);
    expect(list[0]!['Tags']).toEqual(['ops', 'admin']);
  });

  it('CLOSES two elements distinguished by list CONTENT, anchors matching in place', () => {
    const out = readback(
      {
        L: [
          { Tags: ['admin', 'ops'], V: PLAIN_A },
          { Tags: ['app'], V: PLAIN_B },
        ],
      },
      {
        L: [
          { Tags: ['admin', 'ops'], V: EXPR_A },
          { Tags: ['app'], V: EXPR_B },
        ],
      }
    );

    expect(out['L']).toEqual([
      { Tags: ['admin', 'ops'], V: EXPR_A },
      { Tags: ['app'], V: EXPR_B },
    ]);
  });

  it('CLOSES two reference positions sitting under ONE anchor', () => {
    const out = readback(
      { L: [{ Field: 'creds', User: PLAIN_A, Pass: PLAIN_B }] },
      { L: [{ Field: 'creds', User: EXPR_A, Pass: EXPR_B }] }
    );

    expect(out['L']).toEqual([{ Field: 'creds', User: EXPR_A, Pass: EXPR_B }]);
    expect(JSON.stringify(out)).not.toContain('resolved-value-of');
  });
});
