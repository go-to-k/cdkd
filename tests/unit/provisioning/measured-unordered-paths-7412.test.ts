/**
 * go-to-k/cdkd#7412: a Cloud Control-routed `AWS::CodeDeploy::DeploymentGroup`
 * reported `AutoRollbackConfiguration.Events` drift on an untouched group,
 * because GetDeploymentGroup returns the events in a different order on each
 * read (measured: three reads, three orders) and the registry schema leaves the
 * list positional (`uniqueItems: true`, no `insertionOrder`). `Alarms` comes
 * back in a fixed order other than the one sent. CloudFormation drift detection
 * reports the group IN_SYNC.
 */
import { describe, it, expect } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import {
  measuredUnorderedPaths,
  registryDriftUnorderedPaths,
} from '../../../src/provisioning/registry-unordered-paths.js';
import { UNORDERED_PATHS_SNAPSHOT } from '../../../src/provisioning/unordered-paths-snapshot.generated.js';
import {
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from '../../../src/analyzer/drift-normalize.js';

const DG = 'AWS::CodeDeploy::DeploymentGroup';
const provider = new CloudControlProvider();

/** The model the deploy-time read recorded. */
const recorded = {
  ApplicationName: 'app',
  DeploymentConfigName: 'CodeDeployDefault.LambdaLinear10PercentEvery1Minute',
  AutoRollbackConfiguration: {
    Enabled: true,
    Events: ['DEPLOYMENT_STOP_ON_REQUEST', 'DEPLOYMENT_FAILURE', 'DEPLOYMENT_STOP_ON_ALARM'],
  },
  AlarmConfiguration: {
    Enabled: true,
    IgnorePollAlarmFailure: true,
    Alarms: [{ Name: 'zz-a' }, { Name: 'aa-b' }, { Name: 'mm-c' }],
  },
};
/** A later read of the same, untouched group (the orders measured live). */
const live = {
  ...recorded,
  AutoRollbackConfiguration: {
    Enabled: true,
    Events: ['DEPLOYMENT_FAILURE', 'DEPLOYMENT_STOP_ON_REQUEST', 'DEPLOYMENT_STOP_ON_ALARM'],
  },
  AlarmConfiguration: {
    ...recorded.AlarmConfiguration,
    Alarms: [{ Name: 'zz-a' }, { Name: 'mm-c' }, { Name: 'aa-b' }],
  },
};

/** What `calculateResourceDrift` adds on its own for the record's type (#7274). */
const drift = (state: Record<string, unknown>, aws: Record<string, unknown>) =>
  calculateResourceDrift(state, aws, { resourceType: DG });

describe('measured unordered lists (go-to-k/cdkd#7412)', () => {
  it('reads a reorder of Events or Alarms as no drift, on either side', () => {
    expect(drift(recorded, live)).toEqual([]);
    expect(drift(live, recorded)).toEqual([]);
  });

  it('declares them through the Cloud Control provider too (the revert check and convergence)', () => {
    const declared = provider.getDriftUnorderedPaths(DG);
    expect(declared).toEqual(
      expect.arrayContaining(['AutoRollbackConfiguration.Events[]', 'AlarmConfiguration.Alarms[]'])
    );
    const paths = ['AutoRollbackConfiguration', 'AlarmConfiguration'];
    expect(sentDiffPaths(recorded, live, paths, provider, DG, recorded)).toEqual([]);
  });

  it('still reports an added or removed event and a changed alarm', () => {
    const fewer = {
      ...recorded,
      AutoRollbackConfiguration: { Enabled: true, Events: ['DEPLOYMENT_FAILURE'] },
    };
    expect(drift(recorded, fewer).map((d) => d.path)).toEqual(['AutoRollbackConfiguration.Events']);
    const swapped = {
      ...recorded,
      AlarmConfiguration: {
        ...recorded.AlarmConfiguration,
        Alarms: [{ Name: 'zz-a' }, { Name: 'aa-b' }, { Name: 'other' }],
      },
    };
    expect(drift(recorded, swapped).map((d) => d.path)).toEqual(['AlarmConfiguration.Alarms']);
  });

  it('is positional without the declaration (the pass comes from the table)', () => {
    expect(
      calculateResourceDrift(recorded, live, { unorderedPaths: [] }).map((d) => d.path)
    ).toEqual(['AutoRollbackConfiguration.Events', 'AlarmConfiguration.Alarms']);
  });

  it('every measured entry is leaf-only, outside the schema snapshot and not order-significant', () => {
    const table = Object.entries(measuredUnorderedPaths());
    expect(table.length).toBeGreaterThan(0);
    for (const [type, paths] of table) {
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        expect(path.endsWith('[]')).toBe(true);
        // A schema-unordered path needs no measured entry; a duplicate means
        // the schema caught up and the entry can go.
        expect(UNORDERED_PATHS_SNAPSHOT.get(type) ?? []).not.toContain(path);
        expect(matchesPathPrefix(path.slice(0, -2), orderSignificantIdArrayPaths(type))).toBe(false);
        expect(registryDriftUnorderedPaths(type)).toContain(path);
      }
    }
  });
});
