import { readdirSync, readFileSync } from 'node:fs';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';
import { preserveLiveValuesAtUnresolvedTokens } from '../../../src/cli/commands/drift.js';
import {
  DYNAMIC_REFERENCE_INNER,
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  dynamicReferenceTokens,
  isSingleDynamicReferenceToken,
  scrubResourceRecord,
  WHOLE_DYNAMIC_REFERENCE_PATTERN,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { redactSecretsForState } from '../../../src/deployment/secret-redaction/redact-state.js';
import {
  STATE_SOURCED_CROSS_GENERATION_RULES,
  STATE_SOURCED_READBACK_RULES,
} from '../../../src/deployment/secret-redaction/rules.js';

/** The `{` must stay unbalanced: the resolver's `[^}]+` ends a balanced `my{key}` early. */
const BRACED_EXPRESSION = '{{resolve:secretsmanager:app/db:SecretString:my{key}}';

const BRACED_PLAINTEXT = 'hunter2-the-actual-database-password';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*');
    })
    .join('\n');
}

describe('the dynamic-reference token pattern agrees with the resolver (issue #1936)', () => {
  it('is byte-identical to the resolver’s own scan capture', () => {
    // Read from the resolver's source: it does not export the pattern, and a copy here would be
    // one more spelling.
    const resolverSource = readFileSync(
      `${REPO_ROOT}src/deployment/intrinsic-resolver/dynamic-refs/log-twin-pass.ts`,
      'utf8'
    );
    const authority = /\/\\\{\\\{resolve:\(([^)]+)\)\\\}\\\}\/g/.exec(resolverSource);
    expect(authority, 'resolveDynamicReferences’ scan pattern moved or changed shape').not.toBe(
      null
    );
    expect(authority![1]).toBe(DYNAMIC_REFERENCE_INNER);
  });

  it('builds the anchored whole-token pattern from that class', () => {
    // Not a timing test: a synchronous regex blowup wedges the worker instead of failing.
    expect(WHOLE_DYNAMIC_REFERENCE_PATTERN.source).toBe('^\\{\\{resolve:[^}]+\\}\\}$');
    expect(WHOLE_DYNAMIC_REFERENCE_PATTERN.global).toBe(false);
  });

  it('accepts a reference whose inner text contains an opening brace', () => {
    expect(isSingleDynamicReferenceToken(BRACED_EXPRESSION)).toBe(true);
  });

  it('still refuses the shapes the strict spelling was thought to guard', () => {
    expect(isSingleDynamicReferenceToken('{{resolve:a}}{{resolve:b}}')).toBe(false);
    expect(isSingleDynamicReferenceToken('pre{{resolve:ssm:/public}}post')).toBe(false);
    expect(isSingleDynamicReferenceToken('{{resolve:}}')).toBe(false);
    expect(isSingleDynamicReferenceToken('not a reference at all')).toBe(false);
  });

  it('builds the token pattern in exactly three places, the resolver and secret-redaction', () => {
    // Matches only regex spellings (escaped braces); plain `includes('{{resolve:')` substring
    // checks are deliberately not counted.
    const CONSTRUCTS_TOKEN_PATTERN = /\\+\{\\+\{resolve/g;
    const OWNERS: Record<string, number> = {
      'src/deployment/intrinsic-resolver/dynamic-refs/log-twin-pass.ts': 1,
      'src/deployment/secret-redaction/rules.ts': 1,
      'src/deployment/secret-redaction/redact-path/reference-tokens.ts': 1,
    };

    for (const [relative, expected] of Object.entries(OWNERS)) {
      const sites = (
        stripComments(readFileSync(`${REPO_ROOT}${relative}`, 'utf8')).match(
          CONSTRUCTS_TOKEN_PATTERN
        ) ?? []
      ).length;
      expect(sites, `${relative} must build the token pattern exactly ${expected}x`).toBe(expected);
    }

    const others = readdirSync(`${REPO_ROOT}src`, { recursive: true, encoding: 'utf8' })
      .filter((entry: string) => entry.endsWith('.ts'))
      .map((entry: string) => `src/${entry.split(sep).join('/')}`)
      .filter((relative: string) => !(relative in OWNERS));
    expect(others.length, 'the source glob matched nothing — the fence would pass vacuously')
      .toBeGreaterThan(50);
    for (const relative of others) {
      const code = stripComments(readFileSync(`${REPO_ROOT}${relative}`, 'utf8'));
      expect(
        code.match(CONSTRUCTS_TOKEN_PATTERN) ?? [],
        `${relative} rebuilds the token pattern — import dynamicReferenceTokens / ` +
          'isSingleDynamicReferenceToken from secret-redaction.ts instead'
      ).toHaveLength(0);
    }
  });

  it('keeps the shared scan GLOBAL, so a multi-token leaf yields every token', () => {
    expect(DYNAMIC_REFERENCE_TOKEN_SCAN.global).toBe(true);

    const publicFirst = '{{resolve:ssm:/app/stage}}-{{resolve:notaservice:/db/pw}}';
    expect(dynamicReferenceTokens(publicFirst)).toEqual([
      '{{resolve:ssm:/app/stage}}',
      '{{resolve:notaservice:/db/pw}}',
    ]);
  });
});

describe('a braced reference is not persisted as plaintext (issue #1936)', () => {
  it('takes the source expression on cdkd scrub’s empty-map walk', () => {
    const record = {
      physicalId: 'db-1',
      resourceType: 'AWS::RDS::DBInstance',
      properties: { MasterUserPassword: BRACED_PLAINTEXT },
      observedProperties: { MasterUserPassword: BRACED_PLAINTEXT },
    };
    const template = { MasterUserPassword: BRACED_EXPRESSION };

    const scrubbed = scrubResourceRecord(
      record,
      new Map() as RecordedSecretValues,
      template,
      'state-cross-generation'
    );

    expect(scrubbed.properties['MasterUserPassword']).toBe(BRACED_EXPRESSION);
    expect(scrubbed.observedProperties?.['MasterUserPassword']).toBe(BRACED_EXPRESSION);
    expect(JSON.stringify(scrubbed)).not.toContain(BRACED_PLAINTEXT);
  });

  it('takes the source expression on the cross-generation observed walk directly', () => {
    // Cross-generation rules on purpose: they skip refuseUncertifiedReadbackPositions, which would
    // mask a broken token arm.
    const redacted = redactSecretsForState(
      { Password: BRACED_PLAINTEXT },
      new Map() as RecordedSecretValues,
      { Password: BRACED_EXPRESSION },
      STATE_SOURCED_CROSS_GENERATION_RULES
    );

    expect(redacted).toEqual({ Password: BRACED_EXPRESSION });
  });
});

describe('drift.ts reads the same predicate (issue #1936)', () => {
  it('preserves the live value at a braced look-alike token', () => {
    const token = '{{resolve:notaservice:/db/pw{v}}';
    expect(/^\{\{resolve:[^}]+\}\}$/.test(token), 'braced: the resolver matches').toBe(true);
    expect(/^\{\{resolve:[^{}]*\}\}$/.test(token), 'braced: the old class does NOT').toBe(false);
    const live = 'the-live-value-at-that-position';

    // Empty survivor set and map on purpose: a survivor would let the embedded arm copy `live` and
    // pass anyway.
    const send = preserveLiveValuesAtUnresolvedTokens(
      { MasterUserPassword: token },
      { MasterUserPassword: live },
      new Set<string>(),
      new Map()
    );

    expect(send['MasterUserPassword']).toBe(live);
  });
});

describe('a braced PUBLIC reference keeps its resolved value (issue #2088)', () => {
  it('KEEPS a resolved public ssm value in a braced MIXED leaf when a map exists', () => {
    const PUBLIC_TOKEN = '{{resolve:ssm:/app/env/{stage}}';
    expect(/^\{\{resolve:[^}]+\}\}$/.test(PUBLIC_TOKEN), 'braced: the resolver matches').toBe(
      true
    );
    expect(/^\{\{resolve:[^{}]*\}\}$/.test(PUBLIC_TOKEN), 'braced: the old class does NOT').toBe(
      false
    );
    const PUBLIC_VALUE = 'production';
    const secrets = new Map([[BRACED_PLAINTEXT, BRACED_EXPRESSION]]) as RecordedSecretValues;

    const bag = { ConnectionString: `postgres://app@host/${PUBLIC_VALUE}` };
    const source = { ConnectionString: `postgres://app@host/${PUBLIC_TOKEN}` };

    const out = redactSecretsForState(bag, secrets, source, STATE_SOURCED_READBACK_RULES);

    expect(out['ConnectionString']).toBe(`postgres://app@host/${PUBLIC_VALUE}`);
    expect(out['ConnectionString']).not.toBe(source['ConnectionString']);
  });
});
