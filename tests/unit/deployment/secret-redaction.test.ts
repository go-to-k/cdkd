import { describe, it, expect } from 'vite-plus/test';
import {
  maskSecretsInText,
  scrubResourceRecord,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_READBACK_RULES,
  TEMPLATE_SOURCED_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

const EXPR = '{{resolve:secretsmanager:my-secret:SecretString:password::}}';

function secrets(pairs: Array<[string, string]>): RecordedSecretValues {
  return new Map(pairs);
}

describe('secret-redaction', () => {
  describe('redactSecretsForState', () => {
    it('returns the input by identity when there are no secrets', () => {
      const bag = { a: 1, b: 'x' };
      expect(redactSecretsForState(bag, new Map())).toBe(bag);
    });

    it('replaces a whole-value secret leaf with its {{resolve:...}} expression', () => {
      const bag = { ClientSecret: 'super-secret-plaintext' };
      const out = redactSecretsForState(bag, secrets([['super-secret-plaintext', EXPR]]));
      expect(out).toEqual({ ClientSecret: EXPR });
    });

    it('replaces an embedded secret substring in a joined string', () => {
      const bag = { Url: 'https://user:super-secret-plaintext@host/db' };
      const out = redactSecretsForState(bag, secrets([['super-secret-plaintext', EXPR]]));
      expect(out).toEqual({ Url: `https://user:${EXPR}@host/db` });
    });

    it('redacts secrets nested in arrays and sub-objects', () => {
      const bag = {
        ProviderDetails: { client_secret: 'super-secret-plaintext', client_id: 'public-id' },
        List: ['ok', 'super-secret-plaintext'],
      };
      const out = redactSecretsForState(bag, secrets([['super-secret-plaintext', EXPR]]));
      expect(out).toEqual({
        ProviderDetails: { client_secret: EXPR, client_id: 'public-id' },
        List: ['ok', EXPR],
      });
    });

    it('does not scan for a below-threshold secret as a substring but still masks a whole-value match', () => {
      const bag = { Field: '0', Other: 'a value with 0 inside it' };
      const out = redactSecretsForState(bag, secrets([['0', EXPR]]));
      expect(out).toEqual({ Field: EXPR, Other: 'a value with 0 inside it' });
    });

    it('leaves non-secret values untouched', () => {
      const bag = { a: 'public', n: 42, b: true, nil: null };
      const out = redactSecretsForState(bag, secrets([['super-secret-plaintext', EXPR]]));
      expect(out).toEqual(bag);
    });

    it('handles regex-special characters in the secret value literally', () => {
      const secret = 'a.b*c(d)+e';
      const bag = { S: `prefix-${secret}-suffix` };
      const out = redactSecretsForState(bag, secrets([[secret, EXPR]]));
      expect(out).toEqual({ S: `prefix-${EXPR}-suffix` });
    });

    it('never treats an empty-string secret as a needle (would corrupt every empty leaf)', () => {
      const bag = { A: '', B: 'x', C: { D: '' } };
      const out = redactSecretsForState(bag, secrets([['', EXPR]]));
      expect(out).toEqual({ A: '', B: 'x', C: { D: '' } });
    });

    it('prefers the longest match when secrets overlap', () => {
      const bag = { S: 'abcdef' };
      const out = redactSecretsForState(
        bag,
        secrets([
          ['abc', '{{resolve:secretsmanager:short}}'],
          ['abcdef', '{{resolve:secretsmanager:long}}'],
        ])
      );
      expect(out).toEqual({ S: '{{resolve:secretsmanager:long}}' });
    });
  });

  describe('scrubResourceRecord', () => {
    it('returns the record by identity when there are no secrets', () => {
      const rec = { properties: { a: 'x' } };
      expect(scrubResourceRecord(rec, new Map())).toBe(rec);
    });

    it('redacts secrets across properties, attributes and observedProperties', () => {
      const rec = {
        physicalId: 'pid',
        resourceType: 'AWS::Cognito::UserPoolIdentityProvider',
        properties: { ProviderDetails: { client_secret: 'super-secret-plaintext' } },
        attributes: { ProviderDetails: { client_secret: 'super-secret-plaintext' } },
        observedProperties: { ProviderDetails: { client_secret: 'super-secret-plaintext' } },
      };
      const out = scrubResourceRecord(rec, secrets([['super-secret-plaintext', EXPR]]));
      expect(out.properties).toEqual({ ProviderDetails: { client_secret: EXPR } });
      expect(out.attributes).toEqual({ ProviderDetails: { client_secret: EXPR } });
      expect(out.observedProperties).toEqual({ ProviderDetails: { client_secret: EXPR } });
      expect(out.physicalId).toBe('pid');
      expect(out.resourceType).toBe('AWS::Cognito::UserPoolIdentityProvider');
    });

    it('leaves optional fields absent when the record has none', () => {
      const rec = { properties: { ClientSecret: 'super-secret-plaintext' } };
      const out = scrubResourceRecord(rec, secrets([['super-secret-plaintext', EXPR]]));
      expect(out.properties).toEqual({ ClientSecret: EXPR });
      expect('attributes' in out).toBe(false);
      expect('observedProperties' in out).toBe(false);
    });
  });

  describe('maskSecretsInText', () => {
    it('returns text unchanged when there are no secrets', () => {
      expect(maskSecretsInText('anything', new Map())).toBe('anything');
    });

    it('masks a whole-value secret', () => {
      expect(maskSecretsInText('super-secret-plaintext', secrets([['super-secret-plaintext', EXPR]]))).toBe(
        SECRET_MASK
      );
    });

    it('masks an embedded secret substring', () => {
      const out = maskSecretsInText(
        'Resolved Fn::Sub: pw=super-secret-plaintext done',
        secrets([['super-secret-plaintext', EXPR]])
      );
      expect(out).toBe(`Resolved Fn::Sub: pw=${SECRET_MASK} done`);
      expect(out).not.toContain('super-secret-plaintext');
    });
  });
});

describe('secret-redaction - value-key collision (issue #1904, value-only bound)', () => {
  const EXPR_PLAIN = '{{resolve:secretsmanager:s:SecretString:password}}';
  const EXPR_STAGED = '{{resolve:secretsmanager:s:SecretString:password:AWSCURRENT}}';
  const SHARED = 'one-and-the-same-secret';

  it('collapses two expressions sharing one resolved value onto the last-recorded one', () => {
    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_PLAIN);
    map.set(SHARED, EXPR_STAGED);
    expect(map.size).toBe(1);

    const redacted = redactSecretsForState(
      { Variables: { PLAIN: SHARED, STAGED: SHARED } },
      map
    ) as { Variables: Record<string, string> };

    expect(JSON.stringify(redacted)).not.toContain(SHARED);
    expect(redacted.Variables['PLAIN']).toBe(EXPR_STAGED);
    expect(redacted.Variables['STAGED']).toBe(EXPR_STAGED);
  });

  it('resolves the collision when the SOURCE bag supplies position (#1904 fix)', () => {
    const map: RecordedSecretValues = new Map();
    map.set(SHARED, EXPR_PLAIN);
    map.set(SHARED, EXPR_STAGED);

    const source = { Variables: { PLAIN: EXPR_PLAIN, STAGED: EXPR_STAGED } };
    const redacted = redactSecretsForState(
      { Variables: { PLAIN: SHARED, STAGED: SHARED } },
      map,
      source
    ) as { Variables: Record<string, string> };

    expect(redacted.Variables['PLAIN']).toBe(EXPR_PLAIN);
    expect(redacted.Variables['STAGED']).toBe(EXPR_STAGED);
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('redacts with NO secrets map at all when the source carries the expression (#1900)', () => {
    const observed = { Variables: { PLAIN: SHARED } };
    const source = { Variables: { PLAIN: EXPR_PLAIN } };

    const redacted = redactSecretsForState(observed, new Map(), source, STATE_SOURCED_READBACK_RULES) as {
      Variables: Record<string, string>;
    };

    expect(redacted.Variables['PLAIN']).toBe(EXPR_PLAIN);
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('does NOT persist a PUBLIC ssm expression the resolver never recorded (#1901)', () => {
    const PUBLIC_EXPR = '{{resolve:ssm:/app/public-host}}';
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PLAIN]]);

    const redacted = redactSecretsForState(
      { Host: 'db.example.com', Password: SHARED },
      secrets,
      { Host: PUBLIC_EXPR, Password: EXPR_PLAIN }
    ) as Record<string, string>;

    expect(redacted['Host']).toBe('db.example.com');
    expect(redacted['Password']).toBe(EXPR_PLAIN);
  });

  // Keep elements as bare strings: `{Name, Value}` objects would pair by key and never exercise
  // positional array descent.
  it('does NOT map arrays positionally for an AWS readback (#1900 ordering)', () => {
    const source = { Env: [EXPR_PLAIN, 'public'] };
    const observed = { Env: ['public', SHARED] };
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PLAIN]]);

    const redacted = redactSecretsForState(observed, secrets, source, TEMPLATE_SOURCED_RULES) as {
      Env: string[];
    };

    expect(redacted.Env[1]).toBe(EXPR_PLAIN);
    expect(redacted.Env[0]).toBe('public');
    expect(JSON.stringify(redacted)).not.toContain(SHARED);
  });

  it('DOES position a reordered readback when its elements carry an identity', () => {
    const source = {
      Env: [
        { Name: 'SECRET', Value: EXPR_PLAIN },
        { Name: 'PLAIN', Value: 'public' },
      ],
    };
    const observed = {
      Env: [
        { Name: 'PLAIN', Value: 'public' },
        { Name: 'SECRET', Value: SHARED },
      ],
    };

    // The empty secrets map is deliberate: only keyed pairing can then redact the leaf.
    const redacted = redactSecretsForState(observed, new Map(), source, TEMPLATE_SOURCED_RULES) as {
      Env: Array<Record<string, string>>;
    };

    expect(redacted.Env[1]!['Value']).toBe(EXPR_PLAIN);
    expect(redacted.Env[0]!['Value']).toBe('public');
  });

  it('does NOT trust a template source just because the BAG is an AWS readback', () => {
    const PUBLIC_EXPR = '{{resolve:ssm:/app/public-host}}';
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PLAIN]]);

    const record = {
      properties: { SSM_VALUE: 'public-host', PASSWORD: SHARED },
      observedProperties: { SSM_VALUE: 'public-host', PASSWORD: SHARED },
    };

    const scrubbed = scrubResourceRecord(record, secrets, {
      SSM_VALUE: PUBLIC_EXPR,
      PASSWORD: EXPR_PLAIN,
    });

    expect(scrubbed.properties['SSM_VALUE']).toBe('public-host');
    expect(scrubbed.observedProperties!['SSM_VALUE']).toBe('public-host');
    expect(scrubbed.properties['PASSWORD']).toBe(EXPR_PLAIN);
    expect(scrubbed.observedProperties!['PASSWORD']).toBe(EXPR_PLAIN);
    expect(JSON.stringify(scrubbed)).not.toContain(SHARED);
  });

  it('still redacts an unchanged resource observed bag from its own properties (#1900)', () => {
    const record = {
      properties: { PASSWORD: EXPR_PLAIN },
      observedProperties: { PASSWORD: SHARED },
    };

    const scrubbed = scrubResourceRecord(record, new Map());

    expect(scrubbed.observedProperties!['PASSWORD']).toBe(EXPR_PLAIN);
    expect(JSON.stringify(scrubbed)).not.toContain(SHARED);
  });

  it('does NOT whole-leaf substitute a MIXED source leaf', () => {
    const PUBLIC_EXPR = '{{resolve:ssm:/app/public-host}}';
    const mixedSource = `${PUBLIC_EXPR}-${EXPR_PLAIN}`;
    const secrets: RecordedSecretValues = new Map([[SHARED, EXPR_PLAIN]]);

    const redacted = redactSecretsForState(
      { Url: `public-host-${SHARED}` },
      secrets,
      { Url: mixedSource }
    ) as { Url: string };

    expect(redacted.Url).toBe(`public-host-${EXPR_PLAIN}`);
    expect(redacted.Url).not.toContain(PUBLIC_EXPR);
  });

  it('still value-scans a subtree the source cannot position (embedded Fn::Sub)', () => {
    const map: RecordedSecretValues = new Map([[SHARED, EXPR_PLAIN]]);
    const redacted = redactSecretsForState(
      { Url: `pw=${SHARED}/db` },
      map,
      { Url: { 'Fn::Sub': `pw=${EXPR_PLAIN}/db` } }
    ) as { Url: string };

    expect(redacted.Url).toBe(`pw=${EXPR_PLAIN}/db`);
  });
});
