import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';

const REPO_ROOT = join(import.meta.dirname, '../../..');
const RECREATE_TARGETS = [
  'src/deployment/recreate-targets.ts',
  ...readdirSync(join(REPO_ROOT, 'src/deployment/recreate-targets'))
    .filter((f) => f.endsWith('.ts'))
    .sort()
    .map((f) => `src/deployment/recreate-targets/${f}`),
]
  .map((rel) => readFileSync(join(REPO_ROOT, rel), 'utf8'))
  .join('\n');
const VERIFY_SH = readFileSync(
  join(REPO_ROOT, 'tests/integration/recreate-nested-logical-id-collision/verify.sh'),
  'utf8'
);

describe('the recreate-nested-logical-id-collision fixture greps strings cdkd still emits (#2567)', () => {
  it('the unknown-id refusal still says `not present in the synth template`', () => {
    expect(
      RECREATE_TARGETS,
      'the unknown-id refusal reworded — update phase 4 of ' +
        'tests/integration/recreate-nested-logical-id-collision/verify.sh'
    ).toContain('logical id(s) not present in the synth template:');
    expect(VERIFY_SH).toContain("grep -qF 'not present in the synth template'");
  });

  it('the nesting note still says `resources inside a nested stack are NOT addressable`', () => {
    expect(
      RECREATE_TARGETS,
      'the nested-stack note reworded — update phase 4 of the fixture'
    ).toContain('resources inside a nested stack are NOT addressable');
    expect(VERIFY_SH).toContain("grep -qF 'resources inside a nested stack are NOT addressable'");
  });

  it("the nesting note still renders the list as `nested stack(s) (<ids>)`", () => {
    // Grep the rendered list, not the bare id: the refusal's `- ChildOnlyParam` line also contains
    // "Child".
    expect(
      RECREATE_TARGETS,
      "the nested-stack list is no longer rendered as `nested stack(s) (<ids>)` — " +
        "phase 4's grep in the fixture would silently stop discriminating"
    ).toContain("template's nested stack(s) (");
    expect(VERIFY_SH).toContain("grep -qF 'nested stack(s) (Child)'");
  });

  it('the nested-row refusal still says `refuses to operate on N nested-stack resource(s)`', () => {
    // Pin both halves: the fixture's needle spans the interpolation.
    expect(
      RECREATE_TARGETS,
      'the nested-stack-row refusal reworded its prefix — update phase 4b of the fixture'
    ).toContain('${FLAG_UMBRELLA} refuses to operate on ');
    expect(
      RECREATE_TARGETS,
      'the nested-stack-row refusal reworded its tail — update phase 4b of the fixture'
    ).toContain('nested-stack resource(s):');
    expect(VERIFY_SH).toContain("grep -qF 'refuses to operate on 1 nested-stack resource'");
  });

  it('the nested-row refusal still states `DELETE the whole child stack`', () => {
    expect(
      RECREATE_TARGETS,
      'the nested-stack-row refusal no longer states its consequence — update phase 4b'
    ).toContain('DELETE the whole child stack');
    expect(VERIFY_SH).toContain("grep -qF 'DELETE the whole child stack'");
  });

  it('phase 4b still PASSES --force-stateful-recreation, so the no-bypass property is measured', () => {
    // Pin the invocation line: the fixture's header comment also carries the flag.
    expect(
      RECREATE_TARGETS,
      'the nested-stack refusal no longer states that no consent flag clears it'
    ).toContain('no --force-stateful-recreation bypass');
    expect(
      VERIFY_SH,
      "phase 4b no longer passes --force-stateful-recreation on its deploy line — it now " +
        'measures only that the row is refused, not that the consent flag fails to clear it'
    ).toMatch(/^ {2}--force-stateful-recreation \\$/m);
  });
});
