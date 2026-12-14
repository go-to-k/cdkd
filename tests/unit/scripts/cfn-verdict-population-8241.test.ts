/**
 * The population of the CloudFormation verdict ledger (`scripts/cfn-verdicts.ts`,
 * go-to-k/cdkd#8006), derived from the code rather than from how a comment is
 * worded (go-to-k/cdkd#8241).
 *
 * `cfn-verdicts.test.ts` finds a verdict by its prose ("CloudFormation refuses
 * the same"). A refusal table whose comment says it otherwise ("CloudFormation
 * itself REJECTS", "measured to REFUSE") escaped it, and two dated tables had
 * no row, so the weekly staleness issue never listed them. Here:
 *
 * - every file naming a CloudFormation refusal in CODE (an identifier such as
 *   `CFN_REFUSED_*` / `cfnRefusesRemoval`, or a literal such as
 *   `'refuse-cfn-fails'` / `'cfn-refuses'`) carries a `cfn-verdict:` marker, or
 *   is listed in {@link NOT_A_ROW} with its reason and exact token count;
 * - outside NOT_A_ROW, each DECLARATION of such a name claims its own marker
 *   within reach, so a second table, even beside the first, needs its own;
 * - every module of `CC_TOP_LEVEL_REMOVALS` holding a `refuse-cfn-fails` row
 *   has a ledger row dated at its oldest such measurement. The modules are
 *   found by file name, so a new batch cannot hide in the main module's
 *   remainder as it can in `cc-top-level-removals-population.test.ts`'s
 *   hand-listed batches.
 *
 * No CI clock: staleness stays in `.github/workflows/cfn-verdict-staleness.yml`.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CFN_VERDICTS, VERDICT_MARKER } from '../../../scripts/cfn-verdicts.ts';
import {
  CC_TOP_LEVEL_REMOVALS,
  type CcRemovalMeasurement,
} from '../../../src/provisioning/cc-top-level-removals.js';
import { MARKER_REACH, ROOT, verdictScanFiles } from './_cfn-verdict-scan.ts';

/**
 * A CloudFormation refusal named in code: an identifier or a kebab literal
 * joining a `CFN` / `cfn` part with a refuse / reject / enforce / fail part,
 * in either order (`CFN_REFUSED_*`, `refuseCfnUnresolvableZoneName`).
 */
const REFUSAL_IDENTIFIER = String.raw`\w*(?:CFN|Cfn|cfn)\w*?(?:REFUS|REJECT|ENFORC|FAIL|Refus|Reject|Enforc|Fail)\w*|\w*?(?:REFUS|REJECT|ENFORC|FAIL|Refus|Reject|Enforc|Fail|refus|reject|enforc|fail)\w*?(?:CFN|Cfn)\w*`;
const REFUSAL_TOKEN = new RegExp(
  [
    String.raw`\b(?:${REFUSAL_IDENTIFIER})`,
    String.raw`'[a-z0-9-]*\bcfn-[a-z0-9-]*(?:refus|reject|enforc|fail)[a-z0-9-]*'`,
    String.raw`'[a-z0-9-]*(?:refus|reject|enforc|fail)[a-z0-9-]*-cfn\b[a-z0-9-]*'`,
  ].join('|'),
  'g'
);

function refusalTokens(text: string): string[] {
  return [...text.matchAll(REFUSAL_TOKEN)].map((m) => m[0]);
}

/** A declaration of a refusal-named binding: the table or check a marker belongs beside. */
const REFUSAL_DECLARATION = new RegExp(
  String.raw`\b(?:const|let|var|function|class|type|interface|enum)\s+(${REFUSAL_IDENTIFIER})\b`,
  'g'
);

/**
 * Files naming a CloudFormation refusal in code without being the site of a
 * dated verdict, with the exact number of tokens each holds: a new token in a
 * listed file fails until it is marked or the count is raised on purpose.
 */
const NOT_A_ROW: Readonly<Record<string, { readonly tokens: number; readonly reason: string }>> = {
  'scripts/gen-closed-object-members.ts': {
    tokens: 3,
    reason: 'Generates the measured closed-member set; dated at undeclared-nested-types.',
  },
  'scripts/gen-nested-required.ts': {
    tokens: 5,
    reason: 'Generates the measured nested-required sets; dated at nested-required-types and nested-required-paths.',
  },
  'scripts/gen-property-shape.ts': {
    tokens: 3,
    reason: 'Generates the measured property-shape set; dated at property-shape.',
  },
  'scripts/gen-top-level-required.ts': {
    tokens: 2,
    reason: 'Generates the measured top-level sets; dated at top-level-required-types and undeclared-top-level-types.',
  },
  'scripts/refresh-registry-create-only-paths.ts': {
    tokens: 3,
    reason: 'Reads the generated measured sets to refresh the registry captures; refuses nothing.',
  },
  'scripts/gen-sdk-attr-coverage.ts': {
    tokens: 4,
    reason: 'Reads CFN_REJECTED_GETATT_ATTRIBUTES to leave it out of a coverage report; dated at getatt-cfn-rejected-attributes.',
  },
  'scripts/refresh-cfn-schemas.mjs': {
    tokens: 2,
    reason: 'Names the measured nested-required sets in its refresh guidance; dated at nested-required-types and nested-required-paths.',
  },
  'scripts/held-key-creates.ts': {
    tokens: 3,
    reason: 'Safety guard: CloudFormation refusing a name held outside the stack is a takeover guard, not a handler verdict.',
  },
  'scripts/gen-held-key-creates.ts': {
    tokens: 1,
    reason: 'Checks the held-key-creates.ts guards; a takeover guard, not a handler verdict.',
  },
  'src/cli/commands/export.ts': {
    tokens: 1,
    reason: 'Calls the import refusal; dated at export-import-refused-despite-registry.',
  },
  'src/cli/commands/export/composite-physical-id.ts': {
    tokens: 1,
    reason: 'Names the import refusal in a comment; dated at export-import-refused-despite-registry.',
  },
  'src/cli/commands/export/import-plan.ts': {
    tokens: 2,
    reason: 'Calls the import refusal; dated at export-import-refused-despite-registry.',
  },
  'src/cli/commands/import/deployed-properties.ts': {
    tokens: 3,
    reason: '`cfnFailureText` renders a CloudFormation stack\'s own failure events; not a verdict.',
  },
  'src/cli/commands/import/locked-import.ts': {
    tokens: 2,
    reason: '`cfnFailureText` renders a CloudFormation stack\'s own failure events; not a verdict.',
  },
  'src/cli/commands/retire-cfn-stack.ts': {
    tokens: 1,
    reason: '`cfnFailureText` renders a CloudFormation stack\'s own failure events; not a verdict.',
  },
  'src/cli/commands/retire-cfn-stack/delete-stack.ts': {
    tokens: 2,
    reason: '`cfnFailureText` renders a CloudFormation stack\'s own failure events; not a verdict.',
  },
  'src/cli/commands/retire-cfn-stack/failure-text.ts': {
    tokens: 2,
    reason: '`cfnFailureText` renders a CloudFormation stack\'s own failure events; not a verdict.',
  },
  'src/provisioning/providers/fsx-filesystem/shared.ts': {
    tokens: 3,
    reason:
      '`cfnRefusesRemoval` only decides whether the kept-on-removal warning claims CloudFormation keeps the value; cdkd keeps it either way and refuses nothing.',
  },
  'src/provisioning/providers/route53/record-set.ts': {
    tokens: 2,
    reason: 'Calls the zone-name refusal; dated at route53-hosted-zone-name-spelling.',
  },
  'src/provisioning/providers/route53/record-set-group.ts': {
    tokens: 2,
    reason: 'Calls the group-shape refusal; dated at route53-record-set-group-shapes.',
  },
  'src/cli/commands/local-start-api/state.ts': {
    tokens: 2,
    reason: 'Refuses `--from-cfn-stack` with several stacks: a CLI argument check, not a CloudFormation verdict.',
  },
  'src/cli/commands/local-state-source.ts': {
    tokens: 2,
    reason: 'Refuses `--from-cfn-stack` with several stacks: a CLI argument check, not a CloudFormation verdict.',
  },
  'src/provisioning/providers/s3-bucket/effective-items.ts': {
    tokens: 1,
    reason: 'Names CFN_ENFORCED_TYPES in a comment; dated at nested-required-types.',
  },
};

describe('cfn-verdict population: refusals named in code (#8241)', () => {
  const files = verdictScanFiles();
  const tokensByFile = new Map(
    files.flatMap((file) => {
      const tokens = refusalTokens(readFileSync(join(ROOT, file), 'utf8'));
      return tokens.length > 0 ? [[file, tokens] as const] : [];
    })
  );
  const marked = new Set(
    files.filter((file) => [...readFileSync(join(ROOT, file), 'utf8').matchAll(VERDICT_MARKER)].length > 0)
  );

  it('sees both token shapes in both trees', () => {
    const all = [...tokensByFile.values()].flat();
    expect(all.filter((t) => t.startsWith("'")).length).toBeGreaterThan(20);
    expect(all.filter((t) => /^CFN_REFUSED_/.test(t)).length).toBeGreaterThan(10);
    expect(all.filter((t) => /^cfn[A-Z]/.test(t)).length).toBeGreaterThan(10);
    expect([...tokensByFile.keys()].filter((f) => f.startsWith('src/')).length).toBeGreaterThan(20);
    expect([...tokensByFile.keys()].filter((f) => f.startsWith('scripts/')).length).toBeGreaterThan(5);
  });

  it('finds a cfn-verdict marker in every file naming a CloudFormation refusal in code', () => {
    const unrowed = [...tokensByFile]
      .filter(([file]) => !marked.has(file) && !(file in NOT_A_ROW))
      .map(([file, tokens]) => `${file}: ${[...new Set(tokens)].join(', ')}`);
    expect(
      unrowed,
      'Each file names a CloudFormation refusal in code. If cdkd refuses or fails there because a CloudFormation A/B did, add a dated row to scripts/cfn-verdicts.ts and a "cfn-verdict: <id>" comment at the site. Otherwise list the file in NOT_A_ROW with the reason and its token count.'
    ).toEqual([]);
  });

  it('finds a marker within reach of every declaration of a refusal-named table or check', () => {
    const unmarked: string[] = [];
    let declarations = 0;
    for (const file of files) {
      if (file in NOT_A_ROW) continue;
      const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
      // Each declaration claims the nearest marker no other declaration has
      // claimed, so two tables within reach of one marker cannot share it.
      const free = new Set(lines.flatMap((line, i) => (line.match(VERDICT_MARKER) ? [i] : [])));
      lines.forEach((line, i) => {
        for (const m of line.matchAll(REFUSAL_DECLARATION)) {
          declarations += 1;
          const near = [...free]
            .filter((k) => Math.abs(k - i) <= MARKER_REACH)
            .sort((a, b) => Math.abs(a - i) - Math.abs(b - i))[0];
          if (near === undefined) unmarked.push(`${file}:${i + 1}: ${m[1]}`);
          else free.delete(near);
        }
      });
    }
    expect(declarations).toBeGreaterThan(10);
    expect(
      unmarked,
      'Each refusal table or check needs its own marker, even beside another: put "cfn-verdict: <id>" next to the declaration.'
    ).toEqual([]);
  });

  it('pins each NOT_A_ROW file to its exact token count, and lists none that carries a marker', () => {
    const counts = Object.fromEntries(Object.keys(NOT_A_ROW).map((file) => [file, tokensByFile.get(file)?.length ?? 0]));
    const pinned = Object.fromEntries(Object.entries(NOT_A_ROW).map(([file, entry]) => [file, entry.tokens]));
    expect(counts).toEqual(pinned);
    expect(Object.keys(NOT_A_ROW).filter((file) => marked.has(file))).toEqual([]);
  });

  it('matches the token shapes it claims and leaves prose alone', () => {
    expect(refusalTokens("CFN_REFUSED_PROPERTY_SHAPES cfnRefusesRemoval verdict: 'refuse-cfn-fails' kind: 'cfn-refuses'")).toEqual([
      'CFN_REFUSED_PROPERTY_SHAPES',
      'cfnRefusesRemoval',
      "'refuse-cfn-fails'",
      "'cfn-refuses'",
    ]);
    expect(refusalTokens('refuseCfnUnresolvableZoneName REFUSED_BY_CFN')).toEqual(['refuseCfnUnresolvableZoneName', 'REFUSED_BY_CFN']);
    expect(refusalTokens("CloudFormation fails it too; 'kept-cfn-parity' CFN_KEEPS_ON_REMOVAL cfn-verdict: x")).toEqual([]);
  });
});

/** The modules `CC_TOP_LEVEL_REMOVALS` is assembled from, each with its exported batch rows. */
async function ccRemovalModules(): Promise<Map<string, ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>>> {
  const dir = 'src/provisioning';
  const batchFiles = readdirSync(join(ROOT, dir))
    .filter((name) => /^cc-top-level-removals-.+\.ts$/.test(name))
    .map((name) => `${dir}/${name}`);
  const out = new Map<string, ReadonlyMap<string, Readonly<Record<string, CcRemovalMeasurement>>>>();
  const claimed = new Set<string>();
  for (const file of batchFiles) {
    const mod: Record<string, unknown> = await import(/* @vite-ignore */ pathToFileURL(join(ROOT, file)).href);
    const rows = new Map<string, Readonly<Record<string, CcRemovalMeasurement>>>();
    for (const value of Object.values(mod)) {
      if (!Array.isArray(value)) continue;
      for (const entry of value as unknown[]) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
        rows.set(entry[0], entry[1] as Readonly<Record<string, CcRemovalMeasurement>>);
        claimed.add(entry[0]);
      }
    }
    expect(rows.size, `${file} exports no [type, rows] tuples this check can read`).toBeGreaterThan(0);
    out.set(file, rows);
  }
  // The first batch is the main module's own, unexported rows: the remainder.
  out.set(
    `${dir}/cc-top-level-removals.ts`,
    new Map([...CC_TOP_LEVEL_REMOVALS].filter(([type]) => !claimed.has(type)))
  );
  return out;
}

describe('cfn-verdict population: CC_TOP_LEVEL_REMOVALS refusals (#8241)', () => {
  it('dates each module holding a refuse-cfn-fails row at its oldest such measurement', async () => {
    const modules = await ccRemovalModules();
    expect(modules.size).toBeGreaterThanOrEqual(8);
    let refusals = 0;
    const wrong: string[] = [];
    for (const [file, rows] of modules) {
      for (const [type, byProperty] of rows) {
        expect(CC_TOP_LEVEL_REMOVALS.get(type), `${file}: ${type} is not in CC_TOP_LEVEL_REMOVALS as this module exports it`).toBe(byProperty);
      }
      const dates = [...rows.values()]
        .flatMap((byProperty) => Object.values(byProperty))
        .filter((m) => m.verdict === 'refuse-cfn-fails')
        .map((m) => m.measuredOn)
        .sort();
      refusals += dates.length;
      if (dates.length === 0) continue;
      const ledger = CFN_VERDICTS.filter((row) => row.file === file)
        .map((row) => row.measuredOn ?? '')
        .sort();
      if (ledger.length === 0) wrong.push(`${file}: ${dates.length} refuse-cfn-fails rows and no ledger row`);
      else if (ledger[0] !== dates[0]) wrong.push(`${file}: ledger dated ${ledger[0]}, oldest refuse-cfn-fails row ${dates[0]}`);
    }
    expect(refusals).toBeGreaterThan(100);
    expect(wrong).toEqual([]);
  });
});
