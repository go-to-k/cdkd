import { describe, expect, it } from 'vite-plus/test';
import { readResolverFamily } from '../_resolver-family.js';
import { readScrubSource } from './_scrub-source.js';

/** A separate copy on purpose: it is compared against the declared marker list. */
const MARKERS = ['PARAMETER_NAME is required', 'SECRET_ID is required'] as const;

function namelessRequiredThrows(resolver: string): string[] {
  const matches = resolver.matchAll(
    /(?:new Error\(\s*)[`'"](Dynamic reference:[^`'"]*?is required)[`'"]/g
  );
  return [...matches].map((m) => m[1] as string);
}

describe('scrub keys on the resolver nameless-dynamic-reference messages', () => {
  it('DYNAMIC_REFERENCE_PREFIX is the prefix the throws actually carry', () => {
    const resolver = readResolverFamily();
    const declared = resolver.match(
      /const DYNAMIC_REFERENCE_PREFIX = '([^']*)'/
    )?.[1];
    expect(declared, 'the resolver no longer declares DYNAMIC_REFERENCE_PREFIX').toBeDefined();

    const throws = namelessRequiredThrows(resolver);
    expect(throws.length).toBeGreaterThanOrEqual(2);
    const missingPrefix = throws.filter((message) => !message.includes(declared as string));
    expect(
      missingPrefix,
      `the resolver raises ${missingPrefix.length} nameless throw(s) that do NOT carry ` +
        `'${declared}': ${JSON.stringify(missingPrefix)}. Both predicates that gate on this ` +
        `prefix would stop matching them, silently.`
    ).toHaveLength(0);
  });

  it('every nameless-required throw in the resolver is matched by a marker', () => {
    const resolver = readResolverFamily();
    const throws = namelessRequiredThrows(resolver);

    expect(
      throws.length,
      `found ${throws.length} nameless-required dynamic-reference throws in the resolver; ` +
        `at least two exist (ssm-secure's PARAMETER_NAME, secretsmanager's SECRET_ID), so a ` +
        `lower count means this fence's own extractor stopped matching and is asserting ` +
        `nothing.`
    ).toBeGreaterThanOrEqual(2);

    const unmatched = throws.filter((message) => !MARKERS.some((m) => message.includes(m)));
    expect(
      unmatched,
      `the resolver raises ${unmatched.length} nameless-dynamic-reference failure(s) that ` +
        `scrub's predicate does not match: ${JSON.stringify(unmatched)}. The token loop has no ` +
        `per-token \`try\`, so each aborts every remaining {{resolve:...}} token in the leaf — ` +
        `a real secret after it records no needle and \`cdkd scrub\` reports the stack CLEAN ` +
        `over surviving plaintext (go-to-k/cdkd#2692). Add the literal to ` +
        `NAMELESS_DYNAMIC_REFERENCE_MARKERS in src/cli/commands/scrub.ts and to MARKERS here, ` +
        `or type the throw.`
    ).toEqual([]);
  });

  it("the marker set is EXACTLY what scrub declares — no re-widening", () => {
    const resolver = readResolverFamily();
    const block = resolver.match(
      /const NAMELESS_DYNAMIC_REFERENCE_MARKERS = \[([\s\S]*?)\] as const;/
    );
    expect(
      block,
      'the resolver no longer declares NAMELESS_DYNAMIC_REFERENCE_MARKERS as an array'
    ).not.toBeNull();
    const declared = [...(block?.[1] ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1] as string);
    expect(
      [...declared].sort(),
      `the resolver declares ${JSON.stringify(declared)} but this fence pins ${JSON.stringify([...MARKERS])}. ` +
        `If the set GREW, check the new entry is a structurally-broken reference and not a ` +
        `RESOLUTION failure: scrub resolves with template defaults and no --parameters, so ` +
        `refusing on a resolution failure refuses HEALTHY stacks (measured — widening to the ` +
        `whole 'Dynamic reference:' family reddened ` +
        `tests/unit/cli/commands/scrub-cross-region-secret.test.ts). See go-to-k/cdkd#3160.`
    ).toEqual([...MARKERS].sort());
  });

  it('the SIBLING resolution failures are NOT matched by the predicate', () => {
    const SIBLINGS = [
      "Dynamic reference: SSM parameter '/p' not found or has no value",
      "Dynamic reference: secret 'x' does not contain a SecretString value",
      "Dynamic reference: key 'k' not found in secret 'x'",
      "Dynamic reference: secret 'x' is not valid JSON but JSON_KEY 'k' was specified",
    ];
    const resolver = readResolverFamily();
    for (const sibling of SIBLINGS) {
      const stem = sibling.slice(0, sibling.indexOf("'"));
      expect(
        resolver.includes(stem),
        `the resolver no longer raises anything starting '${stem}'; this case is asserting ` +
          `about a message that does not exist.`
      ).toBe(true);
      expect(
        MARKERS.some((m) => sibling.includes(m)),
        `'${sibling}' is now matched by scrub's nameless predicate. It is a RESOLUTION failure ` +
          `that scrub reaches on HEALTHY stacks, because it resolves with template defaults — ` +
          `refusing on it refuses those stacks. See go-to-k/cdkd#3160.`
      ).toBe(false);
    }
  });

  it('scrub still CONSUMES the marker list, wherever it is declared', () => {
    // Assert an import, not a mention: a local re-declaration would satisfy a substring check.
    const scrub = readScrubSource();
    const importsFromResolver = /import \{[^}]*\bisNamelessDynamicReferenceError\b[^}]*\} from '[^']*intrinsic-function-resolver\.js';/s.test(
      scrub
    );
    expect(
      importsFromResolver,
      `src/cli/commands/scrub.ts no longer imports isNamelessDynamicReferenceError from the ` +
        `resolver. Either it stopped consulting the markers — and a nameless reference reports ` +
        `CLEAN again — or it re-spelled the predicate locally, which is the drift ` +
        `go-to-k/cdkd#3181 removed by moving BOTH the list and the conjunction over it beside ` +
        `the throws.`
    ).toBe(true);
    expect(
      scrub.includes('const NAMELESS_DYNAMIC_REFERENCE_MARKERS = ['),
      'scrub re-declared its own marker list beside the imported predicate.'
    ).toBe(false);
    expect(
      /NAMELESS_DYNAMIC_REFERENCE_MARKERS\.some/.test(scrub),
      'scrub re-spelled the marker CONJUNCTION locally; it must delegate to the resolver arm.'
    ).toBe(false);
  });

  it('each marker is specific enough to be worth matching on', () => {
    for (const marker of MARKERS) {
      expect(marker.split(/\s+/).length, `marker '${marker}' is too short`).toBeGreaterThanOrEqual(
        3
      );
    }
  });

  it('scrub applies the predicate at EVERY best-effort re-raise, not just one', () => {
    const scrub = readScrubSource();
    const guarded = scrub.split('isNamelessDynamicReferenceFailure(err)').length - 1;
    const ambiguous = scrub.split('isRegionAmbiguousRefusal(err)').length - 1;
    expect(
      guarded,
      `${guarded} of scrub's best-effort catches re-raise a nameless dynamic reference, but ` +
        `${ambiguous} re-raise the region-ambiguous refusal. The two travel together — a catch ` +
        `that is loud for one and silent for the other reports a partial scrub as clean.`
    ).toBe(ambiguous);

    // The floor is needed: both predicates share a line, so deleting a guard drops both counts and
    // stays equal.
    const verdictMentions = scrub.split('abandonedScanVerdict(').length - 1;
    const bestEffortCatches = verdictMentions - 1; // the declaration is not a catch
    expect(
      guarded,
      `${guarded} re-raise guards for ${bestEffortCatches} best-effort catches. A catch that ` +
        'lost its guard swallows a refusal that must abort the stack, and the equality above ' +
        'cannot see it because both predicates share a line and shrink together.'
    ).toBe(bestEffortCatches);
  });
});
