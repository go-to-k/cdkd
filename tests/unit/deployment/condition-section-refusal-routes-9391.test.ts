/**
 * go-to-k/cdkd#9391: a Conditions section CloudFormation refuses is refused by the routes that act
 * on the template (deploy, and diff / validate previewing it), and evaluated as before by those
 * reading what an earlier deploy recorded (scrub, import, the nested sent-text check): refusing
 * there leaves every condition unknown, so an Fn::If's other branch goes unread. Every caller of
 * `evaluateConditions` / `evaluateDeployConditions` in `src/` is classified here; a new one fails
 * until it is.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const OPT_IN = 'evaluateRefusedConditionSection';

type Route = 'refuses' | 'evaluates' | 'forwards';

/** `file` -> how each of its calls treats a refused section, with the reason. */
const ROUTES: Readonly<Record<string, { route: Route; calls: number; why: string }>> = {
  'src/deployment/deploy-engine/deploy-flow.ts': {
    route: 'refuses',
    calls: 1,
    why: 'the deploy acts on the template',
  },
  'src/deployment/deploy-engine/earlier-run.ts': {
    route: 'refuses',
    calls: 1,
    why: 'the deploy, after its own evaluation already refused',
  },
  'src/cli/commands/diff-recursive/parameters-conditions.ts': {
    route: 'refuses',
    calls: 1,
    why: 'diff / validate preview what the deploy does',
  },
  'src/deployment/deploy-engine/deploy-flow/conditions.ts': {
    route: 'forwards',
    calls: 1,
    why: "evaluateDeployConditions: its caller's option decides",
  },
  'src/cli/commands/scrub/stack.ts': {
    route: 'evaluates',
    calls: 1,
    why: 'scrub removes plaintext an earlier deploy recorded',
  },
  'src/cli/commands/import/resolve-properties.ts': {
    route: 'evaluates',
    calls: 1,
    why: 'import records what an earlier deploy left in AWS',
  },
  'src/cli/commands/import/nested-preflight.ts': {
    route: 'evaluates',
    calls: 1,
    why: "import's nested pre-check, over the same records",
  },
  'src/deployment/deploy-engine/outputs/imported-record.ts': {
    route: 'evaluates',
    calls: 1,
    why: "import's outputs pass",
  },
  'src/cli/commands/export/row-conditions.ts': {
    route: 'evaluates',
    calls: 1,
    why: 'export adopts what an earlier deploy left in AWS',
  },
  'src/deployment/nested-outside-reads.ts': {
    route: 'evaluates',
    calls: 1,
    why: "compares a nested child's recorded state; the child's own run refuses",
  },
  'src/deployment/nested-unsent-references.ts': {
    route: 'evaluates',
    calls: 1,
    why: "reads a nested child's recorded state; the child's own run refuses",
  },
};

const CALL = /\b(?:evaluateConditions|evaluateDeployConditions)\(/g;
const DEFINITION = /(?:function|export async function) evaluate(?:Deploy)?Conditions\(|evaluateConditions\(context: ResolverContext\)/;

function callers(): Map<string, number[]> {
  const files = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => `src/${path.split('\\').join('/')}`);
  const found = new Map<string, number[]>();
  for (const file of files) {
    const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (DEFINITION.test(line) || /^\s*(\*|\/\/)/.test(line)) return;
      for (const _ of line.matchAll(CALL)) found.set(file, [...(found.get(file) ?? []), i]);
    });
  }
  return found;
}

/** The call's own lines, and the context object built just above it. */
function callWindow(file: string, line: number): string {
  const lines = readFileSync(join(ROOT, file), 'utf8').split('\n');
  return lines.slice(Math.max(0, line - 12), line + 12).join('\n');
}

describe('every caller decides how a refused Conditions section is treated (#9391)', () => {
  const found = callers();

  it('reads every caller', () => {
    expect([...found.values()].flat().length).toBeGreaterThanOrEqual(9);
  });

  it('classifies every caller, at its call count', () => {
    for (const [file, sites] of found) {
      expect(ROUTES[file], `${file} calls evaluateConditions but is not classified`).toBeDefined();
      expect(sites.length, `${file}: call count`).toBe(ROUTES[file]!.calls);
    }
    for (const file of Object.keys(ROUTES)) {
      expect(found.has(file), `${file} is classified but no longer calls it`).toBe(true);
    }
  });

  it('opts in exactly where the route reads recorded state', () => {
    for (const [file, sites] of found) {
      const { route } = ROUTES[file]!;
      for (const line of sites) {
        const window = callWindow(file, line);
        if (route === 'evaluates') {
          expect(window, `${file}:${line + 1} must opt in`).toContain(`${OPT_IN}: true`);
        } else if (route === 'refuses') {
          expect(window, `${file}:${line + 1} must not opt in`).not.toContain(OPT_IN);
        } else {
          // Only the caller's option sets it: an unguarded assignment would opt every deploy in.
          expect(window, `${file}:${line + 1} must forward its caller's option`).toContain(
            `if (${OPT_IN}) context.${OPT_IN} = true;`
          );
        }
      }
    }
  });
});
