import { describe, it, expect } from 'vite-plus/test';

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { readResolverFamily } from '../_resolver-family.js';
import { readScrubSource } from './_scrub-source.js';

const scrubSource = readScrubSource();
const resolverSource = readResolverFamily();

/** Patterns are read from the source: a copy here would silently drift. */
function shippedPatterns(): RegExp[] {
  const block = scrubSource.match(
    /const TEMPLATE_SHAPE_FAILURE_PATTERNS = \[([\s\S]*?)\] as const;/
  );
  expect(block, 'TEMPLATE_SHAPE_FAILURE_PATTERNS was renamed or removed').not.toBeNull();
  const literals = [...block![1]!.matchAll(/^\s*\/(.+)\/,\s*$/gm)].map((m) => m[1]!);
  // Exact entry count, not a floor: a pattern this regex cannot parse would otherwise be silently
  // dropped.
  const entries = block![1]!
    .split('\n')
    .filter((line) => line.includes('/')).length;
  expect(
    literals.length,
    `parsed ${literals.length} pattern literals out of ${entries} entries in ` +
      'TEMPLATE_SHAPE_FAILURE_PATTERNS. An entry this parser cannot read is an exclusion ' +
      'this suite never checks.'
  ).toBe(entries);
  expect(entries, 'the constant is empty — nothing is excluded').toBeGreaterThanOrEqual(2);
  return literals.map((l) => new RegExp(l));
}

const excluded = (message: string): boolean => shippedPatterns().some((p) => p.test(message));

describe('scrub abandoned-scan origin (go-to-k/cdkd#3160)', () => {
  describe('cdkd-authored template-shape failures are EXCLUDED', () => {
    const OWNED: ReadonlyArray<readonly [string, string, string]> = [
      // The needle is the throw expression: the message alone also matches a log line above the
      // throw.
      [
        'a Ref to something not in state',
        'Ref MyBucket not found',
        'throw markNonRetryable(new Error(`Ref ${loggedLogicalId} not found`))',
      ],
      [
        'a Fn::GetAtt to a resource not in state',
        'Resource MyBucket not found for Fn::GetAtt',
        '`Resource ${displayMasked(resolver, logicalId, context)} not found for Fn::GetAtt`',
      ],
      [
        'a parameter with no Default and no supplied value',
        'Parameter DbName is required but no value was provided and no default exists',
        '`Parameter ${maskInherited(name)} is required but no value was provided and no default exists`',
      ],
    ];

    for (const [label, message, resolverSpelling] of OWNED) {
      it(`excludes ${label}`, () => {
        expect(
          excluded(message),
          `"${message}" is cdkd's own refusal to resolve a template SHAPE, not a failure to ` +
            'fetch a dynamic reference. Counting it reds `--dry-run --fail` on a healthy stack.'
        ).toBe(true);
      });

      it(`and the resolver still THROWS the message behind ${label}`, () => {
        const needle = resolverSpelling.replace(/^`|`$/g, '');
        expect(
          resolverSource.includes(needle),
          `the resolver family no longer builds "${needle}". The exclusion above is ` +
            'now matching a string nothing raises, so the real throw for this case is being ' +
            'COUNTED again. Re-derive the pattern from the current throw site.'
        ).toBe(true);
      });
    }

    it('a HOSTILE or PADDED logical id now takes the same exclusion — the go-to-k/cdkd#3426 delta', () => {
      const ESC = String.fromCharCode(0x1b);
      expect(
        excluded(`Ref Prod${ESC}[2K\rEvil not found`),
        'the PRE-sanitization spelling: whitespace in the id keeps it out of the pattern'
      ).toBe(false);
      expect(
        excluded('Ref Prod[2KEvil not found'),
        'the spelling the sanitized render actually produces — now excluded, i.e. WARN not COUNT'
      ).toBe(true);
      expect(excluded('Ref   Padded   not found'), 'padded, as raised before the trim').toBe(false);
      expect(excluded('Ref Padded not found'), 'padded, as the builder renders it').toBe(true);
    });

    it('a HOSTILE or PADDED logical id takes the Fn::GetAtt exclusion too — the go-to-k/cdkd#3432 delta', () => {
      const ESC = String.fromCharCode(0x1b);
      expect(
        excluded(`Resource Prod${ESC}[2K\rEvil not found for Fn::GetAtt`),
        'the PRE-sanitization spelling: whitespace in the id keeps it out of the pattern'
      ).toBe(false);
      expect(
        excluded('Resource Prod[2KEvil not found for Fn::GetAtt'),
        'the spelling the sanitized render actually produces — now excluded, i.e. WARN not COUNT'
      ).toBe(true);
      expect(
        excluded('Resource   Padded   not found for Fn::GetAtt'),
        'padded, as raised before the trim'
      ).toBe(false);
      expect(
        excluded('Resource Padded not found for Fn::GetAtt'),
        'padded, as the builder renders it'
      ).toBe(true);
    });

    it("and the Fn::GetAtt spelling is the RESOLVER's own, not one this test assumed", async () => {
      const ESC = String.fromCharCode(0x1b);
      const template: CloudFormationTemplate = { Resources: {} };
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      const err = await resolver
        .resolve({ 'Fn::GetAtt': [`Prod${ESC}[2K\rEvil`, 'Arn'] }, { template, resources: {} })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );
      const message = err instanceof Error ? err.message : String(err ?? '');

      expect(message, 'the Fn::GetAtt refusal did not fire').toMatch(
        /^Resource .* not found for Fn::GetAtt$/
      );
      expect(message, 'a raw ESC survived into the thrown message').not.toContain(ESC);
      expect(excluded(message), 'the message the resolver really raises is the excluded one').toBe(
        true
      );
    });

    it('a HOSTILE or PADDED parameter name takes the third exclusion too', () => {
      const ESC = String.fromCharCode(0x1b);
      expect(
        excluded(`Parameter Prod${ESC}[2K\rEvil is required but no value was provided`),
        'the PRE-sanitization spelling: whitespace in the name keeps it out of the pattern'
      ).toBe(false);
      expect(
        excluded('Parameter Prod[2KEvil is required but no value was provided'),
        'the spelling the sanitized render actually produces — now excluded, i.e. WARN not COUNT'
      ).toBe(true);
      expect(
        excluded('Parameter   Padded   is required but no value was provided'),
        'padded, as raised before the trim'
      ).toBe(false);
      expect(
        excluded('Parameter Padded is required but no value was provided'),
        'padded, as the builder renders it'
      ).toBe(true);
    });

    it("and the spelling is the RESOLVER's own, not one this test assumed", async () => {
      const ESC = String.fromCharCode(0x1b);
      const template: CloudFormationTemplate = { Resources: {} };
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      const err = await resolver
        .resolve({ Ref: `Prod${ESC}[2K\rEvil` }, { template, resources: {} })
        .then(
          () => undefined,
          (e: unknown) => e as Error
        );
      const message = err instanceof Error ? err.message : String(err ?? '');

      expect(message, 'the Ref refusal did not fire').toMatch(/^Ref .* not found$/);
      expect(message, 'a raw ESC survived into the thrown message').not.toContain(ESC);
      expect(excluded(message), 'the message the resolver really raises is the excluded one').toBe(
        true
      );
    });
  });

  describe('AWS-authored rejections are NOT excluded', () => {
    const FOREIGN: ReadonlyArray<readonly [string, string]> = [
      ['ParameterNotFound', 'Parameter /deleted not found.'],
      ['ResourceNotFoundException', "Secrets Manager can't find the specified secret."],
      [
        'AccessDeniedException',
        'User is not authorized to perform secretsmanager:GetSecretValue',
      ],
      [
        'InvalidRequestException',
        "You can't perform this operation on the secret because it was marked for deletion.",
      ],
      ['DecryptionFailure', 'Secrets Manager cannot decrypt the protected secret text.'],
      ['the resolver ssm-secure refusal', 'Refusing to resolve ssm-secure against a String parameter'],
      [
        'the resolver 200-with-no-Value prose',
        "Dynamic reference: SSM parameter '/p' not found or has no value",
      ],
    ];

    for (const [label, message] of FOREIGN) {
      it(`counts ${label}`, () => {
        expect(
          excluded(message),
          `"${message}" was EXCLUDED. It is a failure to fetch a reference, so the leaf's ` +
            'remaining tokens recorded no needle and a plaintext behind them would survive ' +
            'under `No plaintext secrets found`, exit 0.'
        ).toBe(false);
      });
    }
  });

  it('is a CONJUNCTION — position alone does not count', () => {
    const calls = [...scrubSource.matchAll(/abandonedScanVerdict\(([^)]*)\)/g)]
      .map((m) => m[1]!)
      .filter((args) => !args.includes(':')); // skip the declaration
    expect(calls.length, 'no call sites found — the counter was renamed').toBe(4);
    for (const args of calls) {
      expect(
        args.split(',').length,
        `a call site passes only \`${args}\`. Without the error the verdict is positional ` +
          'again, and an ordinary `Ref` failure over a secret-bearing bag reds the CI gate.'
      ).toBe(2);
    }
  });

  it('decides SILENCE on reference PRESENCE alone, never on fetchability', () => {
    const body = scrubSource.match(
      /function abandonedScanVerdict\([^)]*\): [^{]*\{([\s\S]*?)\n\}/
    );
    expect(body, 'abandonedScanVerdict was renamed or reshaped').not.toBeNull();
    const lines = body![1]!
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const silent = lines.find((l) => l.includes("return 'silent'"));
    expect(silent, "no `return 'silent'` arm").toBeDefined();
    expect(
      silent,
      'the silence decision consults something other than `carriesDynamicReference`. Only ' +
        '"did this bag hold a reference at all" may decide SILENCE -- fetchability and the ' +
        'error class decide the EXIT CODE, and using either to silence hides the abandoned ' +
        'scan entirely (go-to-k/cdkd#3178 round 5).'
    ).toContain('!carriesDynamicReference(source)');
    expect(silent, 'fetchability is deciding silence again').not.toContain('Fetchable');
  });

  it('applies the SAME silence rule to the per-unit verdict', () => {
    const body = scrubSource.match(
      /function abandonedUnitVerdict\([^)]*\): [^{]*\{([\s\S]*?)\n\}/
    );
    expect(body, 'abandonedUnitVerdict was renamed or reshaped').not.toBeNull();
    const lines = body![1]!
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const silentArms = lines.filter((l) => l.includes("return 'silent'"));
    expect(silentArms, "no `return 'silent'` arm in abandonedUnitVerdict").not.toHaveLength(0);
    expect(
      silentArms,
      'abandonedUnitVerdict grew a SECOND silence arm. Only "did this unit hold a reference at ' +
        'all" may decide silence; a second condition is how the go-to-k/cdkd#3178 round-5 ' +
        'near-miss returns.'
    ).toHaveLength(1);
    const silent = silentArms[0];
    expect(
      silent,
      'the per-unit silence decision consults something other than whether the unit carried a ' +
        'reference. Only "did THIS unit hold a reference at all" may decide SILENCE — ' +
        'fetchability and the error class decide the EXIT CODE, and silencing on either hides ' +
        'the abandoned unit entirely (go-to-k/cdkd#3178 round 5, on the go-to-k/cdkd#3181 twin).'
    ).toContain('!entry.carriedDynamicReference');
    expect(silent, 'fetchability is deciding silence again').not.toContain('Fetchable');
  });
});
