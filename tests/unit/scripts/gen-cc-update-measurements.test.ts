import { describe, it, expect } from 'vite-plus/test';
import {
  buildReport,
  findProblems,
  importedPatchModules,
  parseHelperTypes,
  reachablePatchModules,
  updatePathHelperModules,
  renderMarkdown,
  type HelperTexts,
} from '../../../scripts/gen-cc-update-measurements.ts';
import {
  CC_UPDATE_FIX_MODULES,
  type CcUpdateMeasurement,
} from '../../../scripts/cc-update-measurements.ts';

const row = (over: Partial<CcUpdateMeasurement>): CcUpdateMeasurement => ({
  type: 'AWS::A::B',
  probe: 'p',
  result: 'clean',
  issue: 1,
  measured: '2026-11-20',
  ...over,
});

const texts: HelperTexts = {
  'cc-read-back-empty-keys':
    "export const CC_READ_BACK_EMPTY_KEYS: Readonly<Record<string, readonly string[]>> = {\n  'AWS::DataSync::Task': ['Schedule'],\n};\n",
  'cc-read-back-default-paths':
    "export const CC_READ_BACK_DEFAULT_PATHS: Readonly<Record<string, readonly X[]>> = {\n  'AWS::OpenSearchService::Domain': [\n    { path: ['AdvancedOptions'], value: { 'AWS::No::Nest': 1 } },\n  ],\n};\n",
  'cc-read-back-exclusive-keys':
    "export const CC_READ_BACK_EXCLUSIVE_KEYS: Readonly<\n  Record<string, readonly X[]>\n> = {\n  'AWS::StepFunctions::StateMachineAlias': [\n    { readBack: 'RoutingConfiguration', writtenAs: ['DeploymentPreference'] },\n  ],\n};\n",
  'cc-read-back-respelled-strings':
    "export const CC_READ_BACK_RESPELLED_KEYS: Readonly<Record<string, readonly string[]>> = {\n  'AWS::Amplify::App': ['CustomHeaders'],\n};\n",
  'cc-read-back-shape-keys':
    "export const CC_READ_BACK_SHAPE_KEYS: Readonly<Record<string, readonly X[]>> = {\n  'AWS::RDS::DBInstance': [{ marker: 'Domain', readBack: ['DomainFqdn'] }],\n};\n",
  'guardduty-detector-patch': "const DETECTOR_TYPE = 'AWS::GuardDuty::Detector';\n",
  'elbv2-attributes-patch': "const LB_TYPE = 'AWS::ELBv2::LoadBalancer';\nconst LISTENER_TYPE = 'AWS::ELBv2::Listener';\n",
  'elbv2-listener-rule-patch': "const LISTENER_RULE_TYPE = 'AWS::ELBv2::ListenerRule';\n",
  'rds-option-group-patch': "const OPTION_GROUP_TYPE = 'AWS::RDS::OptionGroup';\n",
};
const good: CcUpdateMeasurement[] = [
  row({ type: 'AWS::OpenSearchService::Domain', result: 'refuses', fix: 'cc-read-back-default-paths' }),
  row({ type: 'AWS::DataSync::Task', result: 'refuses', fix: 'cc-read-back-empty-keys' }),
  row({
    type: 'AWS::StepFunctions::StateMachineAlias',
    result: 'refuses',
    fix: 'cc-read-back-exclusive-keys',
  }),
  row({ type: 'AWS::Amplify::App', result: 'refuses', fix: 'cc-read-back-respelled-strings' }),
  row({ type: 'AWS::RDS::DBInstance', result: 'refuses', fix: 'cc-read-back-shape-keys' }),
  row({ type: 'AWS::GuardDuty::Detector', result: 'refuses', fix: 'guardduty-detector-patch' }),
  row({ type: 'AWS::ELBv2::LoadBalancer', result: 'refuses', fix: 'elbv2-attributes-patch' }),
  row({ type: 'AWS::ELBv2::Listener', sharesFixWith: 'AWS::ELBv2::LoadBalancer' }),
  row({ type: 'AWS::ELBv2::ListenerRule', result: 'refuses', fix: 'elbv2-listener-rule-patch' }),
  row({ type: 'AWS::RDS::OptionGroup', result: 'refuses', fix: 'rds-option-group-patch' }),
];

/** The (g) problems except the every-fix-reached check, which these fixtures do not satisfy. */
const reachProblems = (problems: readonly string[]): string[] =>
  problems.filter((p) => !p.includes('does not reach the registered fix'));

describe('gen-cc-update-measurements findProblems', () => {
  it('refuses a fix whose table only names the type in a comment', () => {
    const commented: HelperTexts = {
      ...texts,
      'cc-read-back-empty-keys':
        "export const CC_READ_BACK_EMPTY_KEYS: Readonly<Record<string, readonly string[]>> = {\n  // 'AWS::DataSync::Task': ['Schedule'],\n  'AWS::Other::Type': ['K'],\n};\n",
    };
    expect(findProblems(good, commented).join('\n')).toContain(
      'AWS::DataSync::Task: fix module cc-read-back-empty-keys.ts does not name the type'
    );
  });

  it('reads no keys from an empty table, not those of a later object', () => {
    expect(
      parseHelperTypes(
        'cc-read-back-empty-keys',
        "export const CC_READ_BACK_EMPTY_KEYS = {};\nconst other = {\n  'AWS::Later::Type': 1,\n};\n"
      )
    ).toEqual([]);
  });

  it('refuses a patch helper update.ts imports that is in neither registry', () => {
    const update =
      "import { a } from '../guardduty-detector-patch.js';\nimport { b } from '../apigwv2-body-import-patch.js';\nimport { c } from '../sqs-queue-patch.js';\nimport { d } from '../write-only-properties.js';\n";
    expect(importedPatchModules(update)).toEqual([
      'guardduty-detector-patch.ts',
      'apigwv2-body-import-patch.ts',
      'sqs-queue-patch.ts',
    ]);
    expect(reachProblems(findProblems(good, texts, update))).toEqual([
      'cloud-control/update.ts reaches sqs-queue-patch.ts (directly or transitively): register it in CC_UPDATE_FIX_MODULES or NOT_READ_MODEL_FIX_MODULES',
    ]);
    expect(findProblems(good, texts, 'nothing here').join('\n')).toContain(
      'parsed zero patch-helper imports'
    );
  });

  it('reads a sibling ./ patch helper import too, but no other ./ module', () => {
    const update =
      "import { a } from './sqs-queue-patch.js';\nimport { b } from './codedeploy-alias-update.js';\n";
    expect(importedPatchModules(update)).toEqual(['sqs-queue-patch.ts']);
  });

  it('pairs a helper update.ts reaches only through another module (go-to-k/cdkd#8168)', () => {
    const files: Record<string, string> = {
      'provisioning/cloud-control/update.ts':
        "import { a } from '../cc-retry.js';\nimport { b } from './shared.js';\nimport { c } from '../../utils/x.js';\n",
      'provisioning/cc-retry.ts':
        "import { t } from './cc-read-back-unregistered.js';\nimport { r } from './cc-read-back-respelled-strings.js';\nimport { u } from './cloud-control/update.js';\n",
      'provisioning/cloud-control/shared.ts':
        "const m = await import(\n  '../sqs-queue-patch.js'\n);\nimport './side-effect-patch.js';\nimport { q } from \"../quoted-patch.js\";\n",
      'utils/x.ts':
        "import { o } from '../../outside-patch.js';\n// see from './ghost-patch.js'\nconst s = \"import './x-patch.js'\";\n",
      'provisioning/cc-read-back-respelled-strings.ts': '',
      'provisioning/cc-read-back-unregistered.ts': '',
      'provisioning/cloud-control/side-effect-patch.ts': '',
      'provisioning/quoted-patch.ts': '',
      'provisioning/sqs-queue-patch.ts': '',
    };
    const reached = reachablePatchModules('provisioning/cloud-control/update.ts', (p) => files[p]);
    expect([...reached].sort()).toEqual([
      'provisioning/cc-read-back-respelled-strings.ts',
      'provisioning/cc-read-back-unregistered.ts',
      'provisioning/cloud-control/side-effect-patch.ts',
      'provisioning/quoted-patch.ts',
      'provisioning/sqs-queue-patch.ts',
    ]);
    const unregistered = (m: string): string =>
      `cloud-control/update.ts reaches ${m} (directly or transitively): register it in CC_UPDATE_FIX_MODULES or NOT_READ_MODEL_FIX_MODULES`;
    expect(reachProblems(findProblems(good, texts, reached)).sort()).toEqual(
      [
        'provisioning/cc-read-back-unregistered.ts',
        'provisioning/cloud-control/side-effect-patch.ts',
        'provisioning/quoted-patch.ts',
        'provisioning/sqs-queue-patch.ts',
      ].map(unregistered)
    );
    // The registered table reached through the retry is held to its rows.
    const noRow = good.filter((r) => r.type !== 'AWS::Amplify::App');
    expect(findProblems(noRow, texts, reached).join('\n')).toContain(
      "AWS::Amplify::App: registered in cc-read-back-respelled-strings.ts but has no 'refuses' row"
    );
  });

  it('a same-named helper outside src/provisioning/ is not the registered one (go-to-k/cdkd#8168)', () => {
    const files: Record<string, string> = {
      'provisioning/cloud-control/update.ts': "import { a } from './cc-read-back-default-paths.js';\n",
      'provisioning/cloud-control/cc-read-back-default-paths.ts': '',
    };
    const reached = reachablePatchModules('provisioning/cloud-control/update.ts', (p) => files[p]);
    expect(reached).toEqual(['provisioning/cloud-control/cc-read-back-default-paths.ts']);
    expect(reachProblems(findProblems(good, texts, reached))).toEqual([
      'cloud-control/update.ts reaches provisioning/cloud-control/cc-read-back-default-paths.ts, named like the registered src/provisioning/cc-read-back-default-paths.ts but not it: rename it or register it',
    ]);
    expect(
      reachProblems(findProblems(good, texts, ['provisioning/cc-read-back-default-paths.ts']))
    ).toEqual([]);
  });

  it('--check reads the real update path transitively and reaches every registered fix module', () => {
    // updatePathHelperModules is what main() hands to findProblems (g).
    const reached = updatePathHelperModules();
    const modules = Object.values(CC_UPDATE_FIX_MODULES);
    expect(modules.length).toBeGreaterThanOrEqual(7);
    for (const file of modules) expect(reached, file).toContain(`provisioning/${file}`);
  });

  it('(g) fails when a registered fix is off the update path, as a direct-imports-only read is (go-to-k/cdkd#8168)', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const updateText = readFileSync(
      resolve(import.meta.dirname, '../../../src/provisioning/cloud-control/update.ts'),
      'utf-8'
    );
    // update.ts imports the respelled-strings table only through the retry.
    expect(findProblems(good, texts, updateText)).toContain(
      'cloud-control/update.ts does not reach the registered fix cc-read-back-respelled-strings.ts'
    );
    expect(findProblems(good, texts, updatePathHelperModules())).toEqual([]);
  });

  it('passes a consistent table', () => {
    expect(findProblems(good, texts)).toEqual([]);
  });

  it('(b) refuses a refuses row with neither fix nor exemption', () => {
    const rows = [...good, row({ type: 'AWS::X::Y', result: 'refuses' })];
    expect(findProblems(rows, texts).join('\n')).toContain('AWS::X::Y: refuses but has neither');
  });

  it('(b) refuses a refuses row with both fix and exemption', () => {
    const rows = [
      row({ type: 'AWS::DataSync::Task', result: 'refuses', fix: 'cc-read-back-empty-keys', exemption: 'x' }),
      ...good.slice(1),
    ];
    expect(findProblems(rows, texts).join('\n')).toContain('AWS::DataSync::Task: refuses with both');
  });

  it('(b) accepts an exemption alone', () => {
    const rows = [...good, row({ type: 'AWS::X::Y', result: 'refuses', exemption: 'why' })];
    expect(findProblems(rows, texts)).toEqual([]);
  });

  it('(c) refuses a fix module that does not name the type', () => {
    const rows = [...good, row({ type: 'AWS::X::Y', result: 'refuses', fix: 'guardduty-detector-patch' })];
    expect(findProblems(rows, texts).join('\n')).toContain('AWS::X::Y: fix module');
  });

  it('(d) refuses a helper-registered type with no refuses row', () => {
    const rows = good.filter((r) => r.type !== 'AWS::DataSync::Task');
    expect(findProblems(rows, texts).join('\n')).toContain('AWS::DataSync::Task: registered in');
    const clean = [row({ type: 'AWS::DataSync::Task' }), ...good.slice(1)];
    expect(findProblems(clean, texts).join('\n')).toContain('AWS::DataSync::Task: registered in');
  });

  it('only permits a measured clean control tied to a refusal in the same helper', () => {
    const lb = 'AWS::ELBv2::LoadBalancer';
    const listener = 'AWS::ELBv2::Listener';
    expect(findProblems(good, texts)).toEqual([]);
    for (const sharesFixWith of [listener, 'AWS::ELBv2::ListenerRule', 'AWS::Missing::Type']) {
      const rows = good.map((r) => r.type === listener ? { ...r, sharesFixWith } : r);
      expect(findProblems(rows, texts).join('\n')).toContain('a clean control');
    }
    const withoutRefusal = good.map((r) => r.type === lb ? row({type:lb}) : r);
    expect(findProblems(withoutRefusal, texts).join('\n')).toContain('a clean control');
    const unmeasured = good.map((r) => r.type === listener ? { ...r, measured: '' } : r);
    expect(findProblems(unmeasured, texts).join('\n')).toContain('a clean control');
    const unrelated = row({type: 'AWS::Other::Type', sharesFixWith: lb});
    expect(findProblems([...good, unrelated], texts).join('\n')).toContain('a clean control');
  });

  it('(e) refuses a duplicate type', () => {
    expect(findProblems([...good, good[0]!], texts).join('\n')).toContain(
      'AWS::OpenSearchService::Domain: duplicate row'
    );
  });

  it('(f) refuses zero rows and a helper with zero parsed types', () => {
    expect(findProblems([], texts).join('\n')).toContain('no measurement rows');
    const empty = { ...texts, 'guardduty-detector-patch': '// nothing' };
    expect(findProblems(good, empty).join('\n')).toContain('guardduty-detector-patch.ts: parsed zero');
  });
});

describe('gen-cc-update-measurements parse and render', () => {
  it('parses the default-paths table keys', () => {
    expect(parseHelperTypes('cc-read-back-default-paths', texts['cc-read-back-default-paths'])).toEqual([
      'AWS::OpenSearchService::Domain',
    ]);
  });

  it('parses only the object keys, not mentions elsewhere', () => {
    const text = "// 'AWS::Doc::Mention'\nexport const CC_READ_BACK_EMPTY_KEYS = {\n  'AWS::A::B': ['K'],\n};\nconst x = 'AWS::C::D';\n";
    expect(parseHelperTypes('cc-read-back-empty-keys', text)).toEqual(['AWS::A::B']);
  });

  it('sorts rows, counts results, and escapes cells', () => {
    const report = buildReport([row({ type: 'AWS::Z::Z', note: 'a|b' }), row({ type: 'AWS::A::A', result: 'not-measured' })]);
    expect(report.rows.map((r) => r.type)).toEqual(['AWS::A::A', 'AWS::Z::Z']);
    expect(report.summary.clean).toBe(1);
    expect(renderMarkdown(report)).toContain('a\\|b');
  });
});
