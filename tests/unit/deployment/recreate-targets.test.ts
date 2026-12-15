/**
 * Unit tests for the #615 `--recreate-via-cc-api` pre-flight validator.
 *
 * Covers:
 *   - Unknown logical ids (template typo)
 *   - Logical ids absent from state (fresh-deploy case — recreate is N/A)
 *   - Ambiguous intent (--recreate-via-cc-api + --allow-unsupported-properties
 *     overlap on the same Type:Prop)
 *   - Stateful guard refusal without --force-stateful-recreation
 *   - Stateful guard bypass with --force-stateful-recreation
 *   - Duplicate logical id deduplication
 *   - Error-message rendering
 */

import { describe, it, expect, vi } from 'vite-plus/test';
import {
  validateRecreateTargets,
  renderRecreateTargetsErrors,
  probeStatefulRecreateTargetsAsync,
  probeAndRevalidateStateful,
  type RecreateTarget,
} from '../../../src/deployment/recreate-targets.js';
import type { CloudFormationTemplate, ResourceProvider } from '../../../src/types/resource.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { loadProviderClasses, registerAllProviders } from '../../../src/provisioning/register-providers.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { NoSuchBucket, NotFound, type S3Client } from '@aws-sdk/client-s3';
import {
  ResourceNotFoundException,
  type CloudWatchLogsClient,
} from '@aws-sdk/client-cloudwatch-logs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const providerClasses = await loadProviderClasses();

function res(
  resourceType: string,
  partial: Partial<ResourceState> = {}
): ResourceState {
  return {
    physicalId: 'pid',
    resourceType,
    properties: {},
    attributes: {},
    dependencies: [],
    ...partial,
  };
}

function st(stackName: string, resources: Record<string, ResourceState>): StackState {
  return {
    version: 7,
    stackName,
    region: 'us-east-1',
    resources,
    outputs: {},
    lastModified: 0,
  };
}

describe('validateRecreateTargets (#615)', () => {
  it('returns a clean validation when every named id is in template + state + non-stateful', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyLambda: {
          Type: 'AWS::Lambda::Function',
          Properties: { FunctionName: 'foo' },
        },
      },
    };
    const state = st('S', { MyLambda: res('AWS::Lambda::Function', { physicalId: 'foo' }) });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.targets).toEqual([
      {
        logicalId: 'MyLambda',
        resourceType: 'AWS::Lambda::Function',
        physicalId: 'foo',
        statefulReason: null,
        direction: 'to-cc-api',
      },
    ]);
    expect(v.unknownLogicalIds).toEqual([]);
    expect(v.missingFromState).toEqual([]);
    expect(v.ambiguousIntent).toEqual([]);
    expect(v.blockedStatefulTargets).toEqual([]);
    expect(v.blockedMultiRegionTargets).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('reports unknown logical ids (typo in --recreate-via-cc-api)', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
      },
    };
    const state = st('S', { MyLambda: res('AWS::Lambda::Function') });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['Typo'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.unknownLogicalIds).toEqual(['Typo']);
    expect(v.targets).toEqual([]);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('Typo');
    expect(error).toMatch(/not present in the synth template/);
  });

  it('reports missing-from-state ids (fresh-deploy case — recreate is N/A)', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        NewLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
      },
    };
    const state = st('S', {}); // empty
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['NewLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.missingFromState).toEqual(['NewLambda']);
    expect(v.targets).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toMatch(/fresh CREATEs on the next deploy/);
  });

  /**
   * The PREMISE of the precondition `validateRecreateTargets` states at its
   * row read (go-to-k/cdkd#3202), pinned so it cannot silently stop being
   * true: this validator alone reads a `null` row as ABSENT, and the renderer
   * then tells the operator the resource is a fresh CREATE and to drop the flag
   * for it — the wrong remedy over a record that holds a row for it. That is
   * why `deploy.ts` refuses the bag and the rows of this same record BEFORE
   * calling here (`tests/unit/cli/deploy-recreate-malformed-state-refusal.test.ts`).
   * If this case ever fails, the validator learned to tell the two apart and
   * the precondition note should say so.
   */
  it('PREMISE: reads a `null` row as missing from state, which is why the caller refuses first', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
      },
    };
    const state = st('S', { MyLambda: null as unknown as ReturnType<typeof res> });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.missingFromState).toEqual(['MyLambda']);
    expect(renderRecreateTargetsErrors(v)).toMatch(/fresh CREATEs on the next deploy/);
  });

  it('deduplicates duplicate logical ids in the input', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', { MyLambda: res('AWS::Lambda::Function') });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda', 'MyLambda', 'MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.targets).toHaveLength(1);
    expect(v.targets[0]!.logicalId).toBe('MyLambda');
  });

  describe('ambiguous-intent overlap with --allow-unsupported-properties', () => {
    it('reports overlap when the same Type:Prop is in both flags AND template uses the property', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyApi: {
            Type: 'AWS::ApiGatewayV2::Api',
            Properties: {
              Name: 'foo',
              Body: { openapi: '3.0.1' }, // SDK-unwired property
            },
          },
        },
      };
      const state = st('S', { MyApi: res('AWS::ApiGatewayV2::Api') });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyApi'],
        allowUnsupportedProperties: new Set(['AWS::ApiGatewayV2::Api:Body']),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([
        { logicalId: 'MyApi', resourceType: 'AWS::ApiGatewayV2::Api', property: 'Body' },
      ]);
      const error = renderRecreateTargetsErrors(v);
      expect(error).toContain('Ambiguous intent');
      expect(error).toContain('Body');
      expect(error).toMatch(/pick ONE strategy per resource/);
    });

    it('does NOT report overlap when --allow-unsupported-properties names a different property than the template uses', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyApi: {
            Type: 'AWS::ApiGatewayV2::Api',
            Properties: { Name: 'foo', Body: { openapi: '3.0.1' } },
          },
        },
      };
      const state = st('S', { MyApi: res('AWS::ApiGatewayV2::Api') });
      // Allow-set covers Name, not Body — the template's
      // actual SDK-unwired property is Body, so no overlap fires.
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyApi'],
        allowUnsupportedProperties: new Set(['AWS::ApiGatewayV2::Api:Name']),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([]);
    });

    it('does NOT report overlap when the template has no SDK-unwired property at all (override is a no-op)', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          PlainApi: {
            Type: 'AWS::ApiGatewayV2::Api',
            Properties: { Name: 'foo' /* no Body */ },
          },
        },
      };
      const state = st('S', { PlainApi: res('AWS::ApiGatewayV2::Api') });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['PlainApi'],
        allowUnsupportedProperties: new Set(['AWS::ApiGatewayV2::Api:Body']),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([]);
    });
  });

  describe('stateful guard', () => {
    it('blocks stateful targets without --force-stateful-recreation', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyDB: { Type: 'AWS::RDS::DBInstance', Properties: { DBInstanceIdentifier: 'foo' } },
        },
      };
      const state = st('S', {
        MyDB: res('AWS::RDS::DBInstance', { physicalId: 'foo' }),
      });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyDB'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
      expect(v.blockedStatefulTargets).toHaveLength(1);
      expect(v.blockedStatefulTargets[0]!.logicalId).toBe('MyDB');
      expect(v.blockedStatefulTargets[0]!.statefulReason).toBe('always');
      const error = renderRecreateTargetsErrors(v);
      expect(error).toMatch(/--force-stateful-recreation/);
      expect(error).toMatch(/MyDB \(AWS::RDS::DBInstance\)/);
    });

    it('passes stateful targets through when --force-stateful-recreation is set', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyDB: { Type: 'AWS::RDS::DBInstance', Properties: {} },
        },
      };
      const state = st('S', { MyDB: res('AWS::RDS::DBInstance') });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyDB'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: true,
      });
      expect(v.blockedStatefulTargets).toEqual([]);
      expect(v.targets).toHaveLength(1);
      expect(v.targets[0]!.statefulReason).toBe('always');
      expect(renderRecreateTargetsErrors(v)).toBeNull();
    });

    it('LogGroup is conditional at SYNC time: retention blocks, no retention DEFERS to the probe', () => {
      // The `null` on `UnprobedLogs` is a DEFERRAL, not a pass: this validator
      // is the sync first-cut, and `probeAndRevalidateStateful` decides that
      // target's fate a few lines later in `deploy.ts` (issue #2558 — an unset
      // retention is CloudWatch Logs' never-expire, never "nothing to lose").
      // The name says `Unprobed`, not `Ephemeral`, for exactly that reason.
      const template: CloudFormationTemplate = {
        Resources: {
          KeptLogs: { Type: 'AWS::Logs::LogGroup', Properties: {} },
          UnprobedLogs: { Type: 'AWS::Logs::LogGroup', Properties: {} },
        },
      };
      const state = st('S', {
        KeptLogs: res('AWS::Logs::LogGroup', {
          properties: { RetentionInDays: 30 },
        }),
        UnprobedLogs: res('AWS::Logs::LogGroup', { properties: {} }),
      });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['KeptLogs', 'UnprobedLogs'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
      // Only KeptLogs is decided from the bag; UnprobedLogs awaits the probe.
      expect(v.blockedStatefulTargets).toHaveLength(1);
      expect(v.blockedStatefulTargets[0]!.logicalId).toBe('KeptLogs');
      expect(v.blockedStatefulTargets[0]!.statefulReason).toBe('has-retention');
      const unprobed = v.targets.find((t) => t.logicalId === 'UnprobedLogs');
      expect(unprobed?.statefulReason).toBe(null);
    });

    it('LogGroup at SYNC time reads BOTH recorded bags, and coerces the value (#2521)', () => {
      // The pre-flight's own wiring of the guard's two inputs, which the case
      // above cannot see: it hands `recordedResource.properties` alone, so an
      // out-of-band retention -- one set by the console or by
      // `aws logs put-retention-policy`, hence present only in what the last
      // deploy READ BACK -- never produced the cheap `has-retention` positive
      // and the group was probed on every pre-flight instead.
      //
      // `StringRetLogs` is the coercion half in the same table: a
      // CloudFormation-legal `'30'`, which the old `typeof === 'number'` test
      // answered `null` for, so an EMPTY log group with a string retention was
      // allowed through where a numeric one was refused.
      //
      // `NeitherLogs` is the negative control: without it a guard that
      // answered `has-retention` for every log group would satisfy the two
      // positives, and this validator's whole point is that the condition is
      // still conditional.
      const template: CloudFormationTemplate = {
        Resources: {
          ObservedRetLogs: { Type: 'AWS::Logs::LogGroup', Properties: {} },
          StringRetLogs: { Type: 'AWS::Logs::LogGroup', Properties: {} },
          NeitherLogs: { Type: 'AWS::Logs::LogGroup', Properties: {} },
        },
      };
      const state = st('S', {
        ObservedRetLogs: res('AWS::Logs::LogGroup', {
          properties: { LogGroupName: '/x' },
          observedProperties: { LogGroupName: '/x', RetentionInDays: 90 },
        }),
        StringRetLogs: res('AWS::Logs::LogGroup', {
          properties: { LogGroupName: '/y', RetentionInDays: '30' },
          // The provider's never-expire placeholder in the observed bag, so
          // this row ALSO pins that a zero observed retention cannot veto the
          // positive the recorded bag proves.
          observedProperties: { LogGroupName: '/y', RetentionInDays: 0 },
        }),
        NeitherLogs: res('AWS::Logs::LogGroup', {
          properties: { LogGroupName: '/z' },
          observedProperties: { LogGroupName: '/z', RetentionInDays: 0 },
        }),
      });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['ObservedRetLogs', 'StringRetLogs', 'NeitherLogs'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
      expect(v.blockedStatefulTargets.map((b) => b.logicalId).sort()).toEqual([
        'ObservedRetLogs',
        'StringRetLogs',
      ]);
      for (const blocked of v.blockedStatefulTargets) {
        expect(blocked.statefulReason, blocked.logicalId).toBe('has-retention');
      }
      expect(v.targets.find((x) => x.logicalId === 'NeitherLogs')?.statefulReason).toBe(null);
    });

    it('S3 bucket is deferred to the async probe (sync target.statefulReason is null)', () => {
      // The sync map cannot judge S3 emptiness — it defers to the
      // deploy engine's live ListObjectsV2 probe. The sync result is
      // null here, NOT in blockedStatefulTargets.
      const template: CloudFormationTemplate = {
        Resources: { MyBucket: { Type: 'AWS::S3::Bucket', Properties: {} } },
      };
      const state = st('S', {
        MyBucket: res('AWS::S3::Bucket', { physicalId: 'bucket-pid' }),
      });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyBucket'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
      expect(v.targets).toHaveLength(1);
      expect(v.targets[0]!.statefulReason).toBe(null);
      // Sync validation lets this pass — async probe is responsible.
      expect(v.blockedStatefulTargets).toEqual([]);
    });
  });

  describe('multi-region refusal (design §8 — out of scope for v1)', () => {
    it('refuses AWS::DynamoDB::GlobalTable outright (no --force bypass)', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyGlobalTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} },
        },
      };
      const state = st('S', { MyGlobalTable: res('AWS::DynamoDB::GlobalTable') });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyGlobalTable'],
        allowUnsupportedProperties: new Set(),
        // Even with --force-stateful-recreation, multi-region is structurally refused.
        forceStatefulRecreation: true,
      });
      expect(v.blockedMultiRegionTargets).toHaveLength(1);
      expect(v.blockedMultiRegionTargets[0]!.logicalId).toBe('MyGlobalTable');
      const error = renderRecreateTargetsErrors(v);
      expect(error).toMatch(/refuses to operate on 1 multi-region resource/);
      expect(error).toMatch(/No --force-stateful-recreation bypass/);
    });

    it('still lists multi-region targets in targets[] so callers see them (the refusal is separate from inclusion)', () => {
      const template: CloudFormationTemplate = {
        Resources: {
          MyGlobalTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} },
        },
      };
      const state = st('S', { MyGlobalTable: res('AWS::DynamoDB::GlobalTable') });
      const v = validateRecreateTargets({
        template,
        state,
        recreateViaCcApi: ['MyGlobalTable'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: true,
      });
      // The target is added to targets[] AND blockedMultiRegionTargets[].
      // renderRecreateTargetsErrors returning non-null is what causes the
      // deploy command to abort BEFORE the engine sees the targets set.
      expect(v.targets.map((t) => t.logicalId)).toEqual(['MyGlobalTable']);
      expect(v.blockedMultiRegionTargets.map((t) => t.logicalId)).toEqual(['MyGlobalTable']);
    });
  });

  it('aggregates multiple distinct failure categories into one rendered error block', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyDB: { Type: 'AWS::RDS::DBInstance', Properties: {} },
        MyApi: {
          Type: 'AWS::ApiGatewayV2::Api',
          Properties: { Body: { openapi: '3.0.1' } },
        },
        // Declared but never deployed → missingFromState
        FreshResource: { Type: 'AWS::ApiGatewayV2::Api', Properties: {} },
        Topic: { Type: 'AWS::SNS::Topic', Properties: {} },
        MyGlobalTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} },
      },
    };
    const state = st('S', {
      MyDB: res('AWS::RDS::DBInstance'),
      MyApi: res('AWS::ApiGatewayV2::Api'),
      Topic: res('AWS::SNS::Topic'),
      MyGlobalTable: res('AWS::DynamoDB::GlobalTable'),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyDB', 'MyApi', 'NotInTemplate', 'FreshResource', 'MyGlobalTable', 'Topic'],
      allowUnsupportedProperties: new Set(['AWS::ApiGatewayV2::Api:Body']),
      forceStatefulRecreation: false,
    });
    expect(v.unknownLogicalIds).toEqual(['NotInTemplate']);
    expect(v.missingFromState).toEqual(['FreshResource']);
    expect(v.blockedStatefulTargets.map((t) => t.logicalId).sort()).toEqual([
      'MyDB',
      'MyGlobalTable',
      'Topic',
    ]);
    expect(v.blockedMultiRegionTargets.map((t) => t.logicalId)).toEqual(['MyGlobalTable']);
    expect(v.ambiguousIntent.map((a) => a.logicalId)).toEqual(['MyApi']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('not present in the synth template');
    expect(error).toContain('fresh CREATEs on the next deploy');
    expect(error).toContain('Ambiguous intent');
    expect(error).toContain('Recreate can lose data');
    expect(error).not.toContain('Recreate loses ALL data');
    expect(error).toContain('--force-stateful-recreation');
    expect(error).toContain('multi-region resource');
  });
});

describe('nested-stack scope of the flags (#2567)', () => {
  const NESTED_TYPE = 'AWS::CloudFormation::Stack';

  /** A parent template with one nested child and one ordinary resource. */
  function parentTemplate(): CloudFormationTemplate {
    return {
      Resources: {
        MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
        ChildStack: { Type: NESTED_TYPE, Properties: {} },
      },
    };
  }

  it('records the template\'s nested-stack logical ids', () => {
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.nestedStackLogicalIds).toEqual(['ChildStack']);
  });

  it('is EMPTY for a flat stack — so an ordinary typo keeps the plain message', () => {
    const v = validateRecreateTargets({
      template: { Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } } },
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['Typo'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.nestedStackLogicalIds).toEqual([]);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toMatch(/not present in the synth template/);
    // The hint is the whole point of carrying the ids; it must not fire where
    // there is no nested stack to explain.
    expect(error).not.toMatch(/nested stack/);
  });

  it('an id that lives only in a CHILD is refused at pre-flight, and the refusal says why', () => {
    // This is what a "genuinely nested target" does today: the child's
    // resources are not in the parent's template, so the flag never reaches
    // the deploy at all. Scoping the target set (#2567) therefore removes no
    // capability — the ONLY ids that used to reach a child engine were ones
    // validated for the PARENT that collided by accident.
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['BucketInsideTheChild'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.unknownLogicalIds).toEqual(['BucketInsideTheChild']);
    expect(v.targets).toEqual([]);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toMatch(/resources inside a nested stack are NOT addressable/);
    // It names the nested stack(s) the user can see in their own template.
    expect(error).toContain('ChildStack');
  });

  it('names EVERY nested stack in the hint, not just the first', () => {
    const v = validateRecreateTargets({
      template: {
        Resources: {
          MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
          ChildStack: { Type: NESTED_TYPE, Properties: {} },
          SecondChild: { Type: NESTED_TYPE, Properties: {} },
        },
      },
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['Typo'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.nestedStackLogicalIds).toEqual(['ChildStack', 'SecondChild']);
    // The rendered join is what the user reads; a per-id assertion would pass
    // on a renderer that printed only one of them.
    // The FULL needle, not just the join: `verify.sh` greps
    // `nested stack(s) (Child)` on the real CLI output, and a wording drift
    // that kept the parenthesised list would leave that grep silently
    // unsatisfied with nothing here to catch it.
    expect(renderRecreateTargetsErrors(v)).toContain('nested stack(s) (ChildStack, SecondChild)');
  });

  it('REFUSES the nested stack row itself as a target, in both directions', () => {
    // The hint above NAMES these ids to the user. Naming them while accepting
    // them would be an invitation: honoring one routes the whole child stack
    // through the replacement path, so `NestedStackProvider.delete` tears down
    // every resource the child owns with no per-resource confirmation.
    for (const direction of ['recreateViaCcApi', 'recreateViaSdkProvider'] as const) {
      const v = validateRecreateTargets({
        template: parentTemplate(),
        state: st('S', {
          ChildStack: res(NESTED_TYPE, { physicalId: 'arn:cdkd-local:stack/S~ChildStack' }),
        }),
        recreateViaCcApi: direction === 'recreateViaCcApi' ? ['ChildStack'] : [],
        recreateViaSdkProvider: direction === 'recreateViaSdkProvider' ? ['ChildStack'] : [],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
      expect(v.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['ChildStack']);
      const error = renderRecreateTargetsErrors(v);
      expect(error).toMatch(/refuses to operate on 1 nested-stack resource/);
      expect(error).toContain('ChildStack');
      expect(error).toMatch(/DELETE the whole child stack/);
    }
  });

  it('refuses on the STATE type when the template disagrees', () => {
    // The harm case: state records `AWS::CloudFormation::Stack` (so
    // `NestedStackProvider` owns the row and its delete tears down the whole
    // child) while the template has since been edited to something else. A
    // template-keyed check accepts that target and the destroy still runs off
    // the state type. Measured: keying the check on `templateResource.Type`
    // left all 81 cases in this file green before this one existed.
    const v = validateRecreateTargets({
      template: {
        Resources: {
          // Same logical id, now declared as an ordinary resource.
          ChildStack: { Type: 'AWS::SNS::Topic', Properties: {} },
        },
      },
      state: st('S', { ChildStack: res(NESTED_TYPE, { physicalId: 'child-arn' }) }),
      recreateViaCcApi: ['ChildStack'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['ChildStack']);
    expect(renderRecreateTargetsErrors(v)).toMatch(/refuses to operate on 1 nested-stack resource/);
  });

  it('the multi-stack note renders for a FLAT template — the audience it addresses', () => {
    // The reachability, not the wording. This note was gated on
    // `nestedStackLogicalIds.length > 0` in an earlier revision, which made the
    // "belongs to a different stack" explanation invisible to exactly the users
    // who hit it: a plain multi-stack app with no nested stacks anywhere.
    const v = validateRecreateTargets({
      template: { Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } } },
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['LivesInAnotherStack'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('validates this WHOLE flag list against its OWN template');
    // And it must NOT drag the nesting note along — that one stays gated.
    expect(error).not.toMatch(/nested stack/);
  });

  it('the multi-stack note describes NO run orchestration at all', () => {
    // The class, not one wording. Three rounds produced three different wrong
    // descriptions of what the run does after this refusal — it is cancelled;
    // only the refusers stop; the owner still deploys — each false in its own
    // way, because the flag list is run-global while every stack validates it
    // against its OWN template, and `WorkGraph` skips a node whose dependency
    // failed. The message now says which stack to name the id in and stops.
    // This case fences the CLASS so a fourth attempt cannot land.
    const v = validateRecreateTargets({
      template: { Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } } },
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['LivesInStackB'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    const error = renderRecreateTargetsErrors(v) ?? '';
    // The whole LINE, equal — not merely contained.
    //
    // Two instruments failed here before this one. A `not.toMatch` alternation
    // of the wordings already rejected let a fourth wrong description through
    // in new words. Replacing it with `toContain` of the correct sentence was
    // STRICTLY WEAKER: appending that same rejected claim after the pinned
    // sentence passed 86/86, because containment bounds the sentence and says
    // nothing about the paragraph. Equality on the rendered line bounds both.
    const noteLine = error
      .split('\n')
      .find((l) => l.startsWith('  Note: each stack of this deploy'));
    expect(noteLine, 'the multi-stack note is not rendered at all').toBeDefined();
    expect(
      noteLine,
      'the multi-stack note was rewritten or extended. Every previous attempt to describe ' +
        "what the RUN does after this refusal was false (see the comment at the note's " +
        'lines.push site): the flag list is run-global while each stack validates it against ' +
        'its OWN template, so every stack not declaring the id refuses, and WorkGraph skips ' +
        'any stack depending on one of those. Say which stack to name the id in and stop.'
    ).toBe(
      '  Note: each stack of this deploy validates this WHOLE flag list against its OWN ' +
        'template, so an id declared by a different stack of the same run is reported here ' +
        'as unknown. Name it in a deploy of only that stack.'
    );
  });

  it('renders BOTH `Note:` paragraphs for a nested template, in order', () => {
    // The RENDERED block, not source order: an earlier spelling compared
    // `indexOf` positions in the emitter and stayed green with the nesting note
    // gated off entirely. Two paragraphs both opening `Note:` is a readability
    // choice that only exists in the output.
    const v = validateRecreateTargets({
      template: {
        Resources: {
          MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
          ChildStack: { Type: NESTED_TYPE, Properties: {} },
        },
      },
      state: st('S', { MyLambda: res('AWS::Lambda::Function') }),
      recreateViaCcApi: ['Typo'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    const error = renderRecreateTargetsErrors(v) ?? '';
    const multiStack = error.indexOf('Note: each stack of this deploy validates');
    const nesting = error.indexOf('Note: resources inside a nested stack');
    expect(multiStack, 'the multi-stack note is not rendered').toBeGreaterThan(-1);
    expect(nesting, 'the nesting note is not rendered').toBeGreaterThan(-1);
    expect(
      multiStack,
      'the nesting note now renders BEFORE the multi-stack one'
    ).toBeLessThan(nesting);
  });

  it('prints the PLAIN row when state and template agree — the common nested case', () => {
    // The rendered row has two shapes and only one was pinned. Measured:
    // relaxing the combined-form condition to `templateType !== undefined`
    // stayed 86/86 green while shipping "AWS::CloudFormation::Stack in state,
    // AWS::CloudFormation::Stack in the template" for every ordinary nested
    // row — the case a user actually hits.
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { ChildStack: res(NESTED_TYPE, { physicalId: 'arn:child' }) }),
      recreateViaCcApi: ['ChildStack'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    const error = renderRecreateTargetsErrors(v) ?? '';
    expect(error).toContain('- ChildStack (AWS::CloudFormation::Stack)');
    expect(error).not.toMatch(/in state,.*in the template/);
  });

  it('REFUSES when only the TEMPLATE says nested — the delete routes on that type', () => {
    // This case was pinned the OTHER way for one round, on a reviewer's
    // reasoning that `NestedStackProvider` does not own a row the state records
    // as ordinary, so no cascade could happen. A later security review measured
    // the opposite and the code agrees: a Type change emits an UPDATE carrying
    // `resourceType: desiredResource.Type` (`analyzer/diff-calculator.ts`), the
    // engine binds `const resourceType = change.resourceType`, and
    // `oldDeleteProvider` resolves from THAT — so the delete goes to
    // `NestedStackProvider.delete` and destroys `<parent>~<logicalId>` whole.
    // Refusing on either type is what closes both destructive paths.
    const v = validateRecreateTargets({
      template: { Resources: { WasOrdinary: { Type: NESTED_TYPE, Properties: {} } } },
      state: st('S', { WasOrdinary: res('AWS::SNS::Topic', { physicalId: 'arn:topic' }) }),
      recreateViaCcApi: ['WasOrdinary'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['WasOrdinary']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toMatch(/refuses to operate on 1 nested-stack resource/);
    // The row names BOTH types, because refusing a target the state calls an
    // SNS topic reads like a mistake without the template half.
    expect(error).toContain('AWS::SNS::Topic in state, AWS::CloudFormation::Stack in the template');
  });

  it('the nested-stack refusal has NO --force-stateful-recreation bypass', () => {
    // The multi-region category is the precedent: a structural refusal, not a
    // data-loss confirmation, so the consent flag must not clear it.
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { ChildStack: res(NESTED_TYPE) }),
      recreateViaCcApi: ['ChildStack'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: true,
    });
    expect(v.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['ChildStack']);
    expect(renderRecreateTargetsErrors(v)).toMatch(/no --force-stateful-recreation bypass/);
  });

  it('leaves an ORDINARY target unrefused — the guard is keyed on the type, not on nesting', () => {
    // The other direction of the fence: a stack WITH nested children can still
    // recreate its own top-level resources.
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { MyLambda: res('AWS::Lambda::Function', { physicalId: 'foo' }) }),
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedNestedStackTargets).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('a top-level id that a child SHARES is still a valid target — for the parent only', () => {
    // The collision case from the issue. The pre-flight validates it against
    // the parent, and the engine honours it only in the parent
    // (`deploy-engine-recreate-targets-stack-scope.test.ts` pins that half).
    const v = validateRecreateTargets({
      template: parentTemplate(),
      state: st('S', { MyLambda: res('AWS::Lambda::Function', { physicalId: 'foo' }) }),
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.targets.map((t) => t.logicalId)).toEqual(['MyLambda']);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });
});

describe('validateRecreateTargets — #651 reverse direction (--recreate-via-sdk-provider)', () => {
  it('rejects --recreate-via-sdk-provider on a resource currently provisionedBy: sdk (no-op)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'sdk' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.blockedAlreadySdk.map((t) => t.logicalId)).toEqual(['MyLambda']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('reverse migration is a no-op');
    expect(error).toContain('already SDK-managed');
  });

  it('rejects --recreate-via-sdk-provider on a resource with no provisionedBy field (legacy state, treated as SDK)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function'), // no provisionedBy → legacy SDK
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.blockedAlreadySdk.map((t) => t.logicalId)).toEqual(['MyLambda']);
  });

  it('accepts --recreate-via-sdk-provider on a resource currently provisionedBy: cc-api', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.blockedAlreadySdk).toEqual([]);
    expect(v.targets.map((t) => t.logicalId)).toEqual(['MyLambda']);
    expect(v.targets[0]!.direction).toBe('to-sdk');
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('rejects --recreate-via-sdk-provider on a type with no SDK provider (Tier 2 CC-only)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyTier2: { Type: 'AWS::Tier2::Type', Properties: {} } },
    };
    const state = st('S', { MyTier2: res('AWS::Tier2::Type', { provisionedBy: 'cc-api' }) });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyTier2'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: (rt) => rt !== 'AWS::Tier2::Type',
    });
    expect(v.blockedNoSdkProvider.map((t) => t.logicalId)).toEqual(['MyTier2']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('no SDK provider for');
    expect(error).toContain('AWS::Tier2::Type');
  });

  it('inverse ambiguous-intent: refuses --recreate-via-sdk-provider when template uses an SDK-unwired property NOT in --allow-unsupported-properties', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyApi: {
          Type: 'AWS::ApiGatewayV2::Api',
          Properties: { Body: { openapi: '3.0.1' } },
        },
      },
    };
    const state = st('S', {
      MyApi: res('AWS::ApiGatewayV2::Api', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyApi'],
      // Body NOT in --allow-unsupported-properties → next deploy
      // would auto-route the recreated SDK resource back to CC.
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.ambiguousIntentSdk.map((a) => a.logicalId)).toEqual(['MyApi']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('IMMEDIATELY be re-routed back to Cloud Control');
    expect(error).toContain('Body');
  });

  it('inverse ambiguous-intent: PASSES when the SDK-unwired property IS in --allow-unsupported-properties', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        MyApi: {
          Type: 'AWS::ApiGatewayV2::Api',
          Properties: { Body: { openapi: '3.0.1' } },
        },
      },
    };
    const state = st('S', {
      MyApi: res('AWS::ApiGatewayV2::Api', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyApi'],
      allowUnsupportedProperties: new Set(['AWS::ApiGatewayV2::Api:Body']),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.ambiguousIntentSdk).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  // Issue #3713: an unrecognized key routes the REPLACEMENT only when it
  // differs from the record (`replaceDecision` passes the record as its
  // baseline), so both ambiguous-intent checks must compare against it too.
  describe('unrecognized keys are judged against the record (#3713)', () => {
    const TYPE = 'AWS::SQS::Queue';
    const UNKNOWN = 'CdkdTotallyNewPropertyFromTheFuture';
    const templateWith = (value: string): CloudFormationTemplate => ({
      Resources: { Q: { Type: TYPE, Properties: { QueueName: 'q', [UNKNOWN]: value } } },
    });
    const stateOn = (provisionedBy: 'sdk' | 'cc-api') =>
      st('S', {
        Q: res(TYPE, { provisionedBy, properties: { QueueName: 'q', [UNKNOWN]: 'same' } }),
      });

    it('to-cc-api: an allow-listed key held unchanged is NOT an ambiguous intent', () => {
      const v = validateRecreateTargets({
        template: templateWith('same'),
        state: stateOn('sdk'),
        recreateViaCcApi: ['Q'],
        allowUnsupportedProperties: new Set([`${TYPE}:${UNKNOWN}`]),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([]);
    });

    it('to-cc-api: the same key CHANGED is one', () => {
      const v = validateRecreateTargets({
        template: templateWith('changed'),
        state: stateOn('sdk'),
        recreateViaCcApi: ['Q'],
        allowUnsupportedProperties: new Set([`${TYPE}:${UNKNOWN}`]),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([
        { logicalId: 'Q', resourceType: TYPE, property: UNKNOWN },
      ]);
    });

    it('to-sdk: a key held unchanged does not bounce the recreate back to Cloud Control', () => {
      const v = validateRecreateTargets({
        template: templateWith('same'),
        state: stateOn('cc-api'),
        recreateViaCcApi: [],
        recreateViaSdkProvider: ['Q'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
        hasSdkProvider: () => true,
      });
      expect(v.ambiguousIntentSdk).toEqual([]);
    });

    it('to-sdk: the same key CHANGED does', () => {
      const v = validateRecreateTargets({
        template: templateWith('changed'),
        state: stateOn('cc-api'),
        recreateViaCcApi: [],
        recreateViaSdkProvider: ['Q'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
        hasSdkProvider: () => true,
      });
      expect(v.ambiguousIntentSdk).toEqual([
        { logicalId: 'Q', resourceType: TYPE, property: UNKNOWN },
      ]);
    });

    /**
     * The template bag here is RAW, so an intrinsic-valued key cannot be
     * compared with the record's resolved value. The validator REFUSES on a
     * route-driving key, so it counts the key as changed: the resolved dispatch
     * may route it, and letting the recreate through would silently land it on
     * Cloud Control against the flag.
     */
    it('to-cc-api: an allow-listed intrinsic-valued key counts as changed, so it is an ambiguous intent', () => {
      const v = validateRecreateTargets({
        template: {
          Resources: {
            Q: { Type: TYPE, Properties: { QueueName: 'q', [UNKNOWN]: { Ref: 'SomeParam' } } },
          },
        },
        state: stateOn('sdk'),
        recreateViaCcApi: ['Q'],
        allowUnsupportedProperties: new Set([`${TYPE}:${UNKNOWN}`]),
        forceStatefulRecreation: false,
      });
      expect(v.ambiguousIntent).toEqual([{ logicalId: 'Q', resourceType: TYPE, property: UNKNOWN }]);
    });

    it('to-sdk: an intrinsic-valued key counts as changed, so the recreate is refused', () => {
      const v = validateRecreateTargets({
        template: {
          Resources: {
            Q: { Type: TYPE, Properties: { QueueName: 'q', [UNKNOWN]: { Ref: 'SomeParam' } } },
          },
        },
        state: stateOn('cc-api'),
        recreateViaCcApi: [],
        recreateViaSdkProvider: ['Q'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
        hasSdkProvider: () => true,
      });
      expect(v.ambiguousIntentSdk).toEqual([
        { logicalId: 'Q', resourceType: TYPE, property: UNKNOWN },
      ]);
    });
  });

  it('rejects a logical id named in BOTH --recreate-via-cc-api AND --recreate-via-sdk-provider', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', { MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'cc-api' }) });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      recreateViaSdkProvider: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.conflictingDirections).toEqual(['MyLambda']);
    // The conflicting id is NOT added to targets — caller must pick a side.
    expect(v.targets).toEqual([]);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('Conflicting recreate direction');
    expect(error).toContain('pick ONE direction per resource');
  });

  it('multi-region refusal fires for the reverse direction too', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyGlobalTable: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} } },
    };
    const state = st('S', {
      MyGlobalTable: res('AWS::DynamoDB::GlobalTable', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyGlobalTable'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: true,
      hasSdkProvider: () => true,
    });
    expect(v.blockedMultiRegionTargets.map((t) => t.logicalId)).toEqual(['MyGlobalTable']);
  });

  it('mixes both directions in a single call (cc-api + sdk-provider non-overlapping)', () => {
    const template: CloudFormationTemplate = {
      Resources: {
        FwdLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
        BackLambda: { Type: 'AWS::Lambda::Function', Properties: {} },
      },
    };
    const state = st('S', {
      FwdLambda: res('AWS::Lambda::Function', { provisionedBy: 'sdk' }),
      BackLambda: res('AWS::Lambda::Function', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['FwdLambda'],
      recreateViaSdkProvider: ['BackLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.targets.map((t) => ({ id: t.logicalId, dir: t.direction }))).toEqual([
      { id: 'FwdLambda', dir: 'to-cc-api' },
      { id: 'BackLambda', dir: 'to-sdk' },
    ]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });
});

describe('validateRecreateTargets — #665 symmetric forward refusal (--recreate-via-cc-api on already-cc-api)', () => {
  it('rejects --recreate-via-cc-api on a resource currently provisionedBy: cc-api (no-op)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedAlreadyCcApi.map((t) => t.logicalId)).toEqual(['MyLambda']);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('ALREADY sticky on Cloud Control API');
    expect(error).toContain('migration is a no-op');
    expect(error).toContain('Fix: drop these logical ids from --recreate-via-cc-api.');
  });

  it('accepts --recreate-via-cc-api on a resource currently provisionedBy: sdk (legitimate forward migration)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'sdk' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedAlreadyCcApi).toEqual([]);
    expect(v.targets.map((t) => t.logicalId)).toEqual(['MyLambda']);
    expect(v.targets[0]!.direction).toBe('to-cc-api');
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('accepts --recreate-via-cc-api on a resource with no provisionedBy field (legacy pre-v7 state, treated as SDK)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function'), // no provisionedBy
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedAlreadyCcApi).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('refuses --recreate-via-cc-api of a type with no SDK provider, whatever its record says (go-to-k/cdkd#4706)', () => {
    // A scalable target has no SDK provider: `cdkd import` now records it
    // `cc-api`, the layer `getProviderFor` chose, and a record an earlier
    // import wrote says `sdk`. Either way it is managed through Cloud
    // Control, so the recreate is the no-op this refusal names -- and it
    // deregistered the target, deleting every scaling policy state kept.
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const hasSdkProvider = (rt: string) => registry.getProviderType(rt) === 'sdk';
    const target = 'AWS::ApplicationAutoScaling::ScalableTarget';
    expect(registry.getProviderFor({ resourceType: target }).provisionedBy).toBe('cc-api');
    const validate = (
      type: string,
      provisionedBy: 'sdk' | 'cc-api',
      withRegistry = true
    ): ReturnType<typeof validateRecreateTargets> =>
      validateRecreateTargets({
        template: { Resources: { R: { Type: type, Properties: {} } } },
        state: st('S', { R: res(type, { provisionedBy }) }),
        recreateViaCcApi: ['R'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
        ...(withRegistry && { hasSdkProvider }),
      });
    for (const provisionedBy of ['cc-api', 'sdk'] as const) {
      const v = validate(target, provisionedBy);
      expect(v.blockedAlreadyCcApi.map((t) => t.logicalId), provisionedBy).toEqual(['R']);
      expect(renderRecreateTargetsErrors(v), provisionedBy).toContain(
        'ALREADY sticky on Cloud Control API'
      );
    }
    // An SDK-provider type recorded `sdk` is the legitimate forward migration.
    const lambda = validate('AWS::Lambda::Function', 'sdk');
    expect(lambda.blockedAlreadyCcApi).toEqual([]);
    expect(renderRecreateTargetsErrors(lambda)).toBeNull();
    // A caller passing no `hasSdkProvider` keeps the record-only check.
    expect(validate(target, 'sdk', false).blockedAlreadyCcApi).toEqual([]);
    // Exemptions: a custom resource (no SDK provider, but no Cloud Control
    // either), and a nested-stack row (refused for its own reason).
    expect(validate('Custom::Foo', 'sdk').blockedAlreadyCcApi).toEqual([]);
    // An oracle answering "no SDK provider" for it too, so only the
    // nested-stack exemption keeps it out.
    const nested = validateRecreateTargets({
      template: { Resources: { R: { Type: 'AWS::CloudFormation::Stack', Properties: {} } } },
      state: st('S', { R: res('AWS::CloudFormation::Stack', { provisionedBy: 'sdk' }) }),
      recreateViaCcApi: ['R'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => false,
    });
    expect(nested.blockedAlreadyCcApi).toEqual([]);
    expect(nested.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['R']);
    // Both halves count: a record of a Cloud Control-only type whose template
    // now names an SDK-provider type is a real move, not refused as a no-op.
    const typeChange = validateRecreateTargets({
      template: { Resources: { R: { Type: 'AWS::Lambda::Function', Properties: {} } } },
      state: st('S', { R: res(target, { provisionedBy: 'sdk' }) }),
      recreateViaCcApi: ['R'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider,
    });
    expect(typeChange.blockedAlreadyCcApi).toEqual([]);
    // ...nor the reverse: an SDK-provider record whose template now names a
    // Cloud Control-only type (deleted through the SDK, created through Cloud
    // Control).
    const reverse = validateRecreateTargets({
      template: { Resources: { R: { Type: target, Properties: {} } } },
      state: st('S', { R: res('AWS::Lambda::Function', { provisionedBy: 'sdk' }) }),
      recreateViaCcApi: ['R'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider,
    });
    expect(reverse.blockedAlreadyCcApi).toEqual([]);
    // A type Cloud Control cannot create either (an escape-hatch type with no
    // SDK provider) is refused once, with that reason, not also as a no-op.
    const noHandlers = 'AWS::AppMesh::Mesh';
    expect(hasSdkProvider(noHandlers)).toBe(false);
    const unroutable = validate(noHandlers, 'sdk');
    expect(unroutable.blockedNoCcRoute.map((t) => t.logicalId)).toEqual(['R']);
    expect(unroutable.blockedAlreadyCcApi).toEqual([]);
    // A Cloud Control-only record whose template now names a custom resource
    // is a type change, not a no-op.
    const toCustom = validateRecreateTargets({
      template: { Resources: { R: { Type: 'Custom::Foo', Properties: {} } } },
      state: st('S', { R: res(target, { provisionedBy: 'sdk' }) }),
      recreateViaCcApi: ['R'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider,
    });
    expect(toCustom.blockedAlreadyCcApi).toEqual([]);
  });

  it('blockedAlreadyCcApi does NOT fire for the reverse direction (--recreate-via-sdk-provider on cc-api is the intended path)', () => {
    const template: CloudFormationTemplate = {
      Resources: { MyLambda: { Type: 'AWS::Lambda::Function', Properties: {} } },
    };
    const state = st('S', {
      MyLambda: res('AWS::Lambda::Function', { provisionedBy: 'cc-api' }),
    });
    const v = validateRecreateTargets({
      template,
      state,
      recreateViaCcApi: [],
      recreateViaSdkProvider: ['MyLambda'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
      hasSdkProvider: () => true,
    });
    expect(v.blockedAlreadyCcApi).toEqual([]);
    // The reverse direction PASSES this case — this is exactly the user's goal.
    expect(v.targets[0]!.direction).toBe('to-sdk');
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });
});

/**
 * A validation carrying only the stateful slice, for the rendering assertions.
 * Every other category is empty, so the rendered block is unambiguously the
 * stateful refusal.
 */
function emptyValidation(
  blocked: Array<RecreateTarget & { statefulReason: Exclude<RecreateTarget['statefulReason'], null> }>
): Parameters<typeof renderRecreateTargetsErrors>[0] {
  return {
    targets: [...blocked],
    unknownLogicalIds: [],
    missingFromState: [],
    ambiguousIntent: [],
    ambiguousIntentSdk: [],
    blockedStatefulTargets: blocked,
    blockedMultiRegionTargets: [],
    blockedAlreadySdk: [],
    blockedAlreadyCcApi: [],
    blockedNoSdkProvider: [],
    blockedNoCcRoute: [],
    blockedCcBroken: [],
    conflictingDirections: [],
    nestedStackLogicalIds: [],
    blockedNestedStackTargets: [],
  };
}

/**
 * A CloudWatch Logs client for validations that contain no log-group target.
 * Throwing rather than no-op'ing: a probe reaching it would mean the arm fired
 * for a type it does not own.
 */
function noLogGroupTargets(): CloudWatchLogsClient {
  return {
    send: vi.fn(() => {
      throw new Error('no log-group target in this validation');
    }),
  } as unknown as CloudWatchLogsClient;
}

describe('probeStatefulRecreateTargetsAsync (#648)', () => {
  function s3Target(overrides: Partial<RecreateTarget> = {}): RecreateTarget {
    return {
      logicalId: 'MyBucket',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'bucket-pid',
      statefulReason: null,
      direction: 'to-cc-api',
      ...overrides,
    };
  }

  /**
   * A CloudWatch Logs client that FAILS the test if it is ever used.
   *
   * Every case in this describe is about the S3 arm, so a log-group probe
   * firing here would mean the type dispatch stopped discriminating — and
   * since the log-group arm fails CLOSED, a stray call would silently promote
   * a target rather than error. Throwing a distinctive message makes the
   * mis-dispatch visible instead.
   */
  function forbiddenLogsClient(): CloudWatchLogsClient {
    return {
      send: vi.fn(() => {
        throw new Error('the S3 arm must not touch the CloudWatch Logs client');
      }),
    } as unknown as CloudWatchLogsClient;
  }

  function mockS3({
    versions,
    deleteMarkers,
    throws,
    throwsOnce,
    truncation,
    omitArrays,
  }: {
    versions?: number;
    deleteMarkers?: number;
    throws?: Error;
    /** Thrown on the FIRST call only, so a retry can succeed. */
    throwsOnce?: Error;
    /** Which continuation shape the page carries, if any. */
    truncation?: 'isTruncated' | 'nextKeyMarker' | 'nextVersionIdMarker';
    /**
     * Omit `Versions` / `DeleteMarkers` entirely rather than sending empty
     * arrays. This is what real S3 does for an empty collection (measured
     * 2026-09-05: a bucket with versions and no delete markers answered with
     * `DeleteMarkers` absent), so it is the shape an EMPTY bucket produces --
     * the case that must keep reading as empty.
     */
    omitArrays?: boolean;
  }): { client: S3Client; sentCommands: unknown[] } {
    const sentCommands: unknown[] = [];
    let calls = 0;
    const send = vi.fn(async (cmd: unknown) => {
      sentCommands.push(cmd);
      calls += 1;
      if (throwsOnce && calls === 1) throw throwsOnce;
      if (throws) throw throws;
      return {
        ...(omitArrays
          ? {}
          : {
              Versions: Array.from({ length: versions ?? 0 }, (_, i) => ({
                Key: `k${i}`,
                VersionId: `v${i}`,
              })),
              DeleteMarkers: Array.from({ length: deleteMarkers ?? 0 }, (_, i) => ({
                Key: `d${i}`,
                VersionId: `dv${i}`,
              })),
            }),
        ...(truncation === 'isTruncated' && { IsTruncated: true }),
        ...(truncation === 'nextKeyMarker' && { NextKeyMarker: 'k-next' }),
        ...(truncation === 'nextVersionIdMarker' && { NextVersionIdMarker: 'v-next' }),
      };
    });
    return { client: { send } as unknown as S3Client, sentCommands };
  }

  /** A throttle shaped the way the SDK surfaces one. */
  function throttleError(): Error {
    const e = new Error('Rate exceeded');
    e.name = 'ThrottlingException';
    return e;
  }

  /** Injected so the retry's backoff costs no wall-clock. */
  const noSleep = async (): Promise<void> => {};

  function silentLogger() {
    return {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  }

  it('promotes statefulReason to has-objects when the bucket has at least one current version', async () => {
    const { client } = mockS3({ versions: 1 });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.statefulReason).toBe('has-objects');
  });

  it('promotes statefulReason to has-objects when the bucket has only delete-markers (versioned bucket where current keys are soft-deleted)', async () => {
    const { client } = mockS3({ versions: 0, deleteMarkers: 1 });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe('has-objects');
  });

  it('leaves statefulReason at null when ListObjectVersions returns no versions and no delete-markers', async () => {
    const { client } = mockS3({ versions: 0, deleteMarkers: 0 });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe(null);
  });

  it('soft-fails on probe error — logs a warn and leaves the sync result in place', async () => {
    const { client } = mockS3({ throws: new Error('AccessDenied') });
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      logger
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warnArg = logger.warn.mock.calls[0]![0] as string;
    expect(warnArg).toContain('live S3 probe failed');
    expect(warnArg).toContain('MyBucket');
    expect(warnArg).toContain('AccessDenied');
  });

  it('passes through non-S3 targets without probing', async () => {
    const { client, sentCommands } = mockS3({ versions: 5 });
    const out = await probeStatefulRecreateTargetsAsync(
      [
        {
          logicalId: 'MyLambda',
          resourceType: 'AWS::Lambda::Function',
          physicalId: 'fn-pid',
          statefulReason: null,
          direction: 'to-cc-api',
        },
      ],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(sentCommands).toHaveLength(0);
  });

  it('passes through S3 targets whose sync reason is already non-null without probing', async () => {
    const { client, sentCommands } = mockS3({ versions: 99 });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target({ statefulReason: 'always' })],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe('always');
    expect(sentCommands).toHaveLength(0);
  });

  // Issue #2578. Both polarities of the continuation half, plus the control
  // that stops the fix from overshooting into an unconditional refusal.
  for (const truncation of ['isTruncated', 'nextKeyMarker', 'nextVersionIdMarker'] as const) {
    it(`promotes to has-objects when an entry-less page carries ${truncation} — the listing is unfinished, so this page's emptiness is not the bucket's`, async () => {
      const logger = silentLogger();
      const { client } = mockS3({ versions: 0, deleteMarkers: 0, truncation });
      const out = await probeStatefulRecreateTargetsAsync(
        [s3Target()],
        { s3: client, cloudWatchLogs: forbiddenLogsClient() },
        logger
      );
      expect(out[0]!.statefulReason).toBe('has-objects');
      // Warned, not silently refused: the refusal alone would not say the API
      // answered without answering.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(logger.warn.mock.calls[0]![0])).toContain('without settling it');
    });
  }

  it('promotes WITHOUT the unsettled warning when a truncated page also carries an entry — the ordinary MaxKeys=1 answer for a non-empty bucket', async () => {
    const logger = silentLogger();
    // This is the COMMON real response, not an edge case: MaxKeys=1 against a
    // non-empty bucket returns one entry AND IsTruncated: true. Only the
    // branch ORDER keeps the "without settling it" warning off every
    // non-empty bucket, so the order needs its own test.
    const { client } = mockS3({ versions: 1, truncation: 'isTruncated' });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      logger
    );
    expect(out[0]!.statefulReason).toBe('has-objects');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('leaves statefulReason at null when the page OMITS both arrays and is not truncated — S3 omits an empty collection, so absence is how an empty bucket answers', async () => {
    const logger = silentLogger();
    const { client } = mockS3({ omitArrays: true });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      logger
    );
    // The control for #2578: requiring a PRESENT empty pair here — the shape
    // the log-group arm requires — would refuse EVERY empty bucket and turn
    // this conditional arm into an unconditional one.
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('still promotes an omitted-array page that IS truncated', async () => {
    const { client } = mockS3({ omitArrays: true, truncation: 'isTruncated' });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe('has-objects');
  });

  // Issue #2566.
  it('retries a THROTTLED S3 probe and uses the retry’s answer', async () => {
    const { client, sentCommands } = mockS3({
      versions: 1,
      throwsOnce: throttleError(),
    });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient(), sleep: noSleep },
      silentLogger()
    );
    expect(sentCommands).toHaveLength(2);
    // Without the retry this fell into the fail-OPEN catch and stayed null,
    // silently widening the hole the guard exists to close.
    expect(out[0]!.statefulReason).toBe('has-objects');
  });

  it('gives up after a bounded number of attempts on a PERSISTENT throttle, and degrades to the S3 arm’s open failure', async () => {
    const { client, sentCommands } = mockS3({ throws: throttleError() });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient(), sleep: noSleep },
      silentLogger()
    );
    // 3 retries = 4 attempts. Pinned so the budget cannot grow silently on a
    // path where a user is waiting, and so the published "three retries"
    // figure has something watching it.
    expect(sentCommands).toHaveLength(4);
    // Exhaustion lands in the SAME arm the pre-retry code reached on the
    // first throttle — the retry buys attempts, it does not change the
    // failure posture.
    expect(out[0]!.statefulReason).toBe(null);
  });

  it('does NOT retry a non-throttle S3 failure — the probe keeps its open failure arm', async () => {
    const logger = silentLogger();
    const { client, sentCommands } = mockS3({ throws: new Error('AccessDenied') });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: client, cloudWatchLogs: forbiddenLogsClient(), sleep: noSleep },
      logger
    );
    // One attempt, not four: the classifier is throttle-only, deliberately
    // narrower than the shared transient table.
    expect(sentCommands).toHaveLength(1);
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // Issue #2595: the verdict stays null (fail OPEN, unchanged) but the
    // target now CARRIES that nothing was established, which is what lets the
    // confirm prompt distinguish it from a bucket measured empty.
    expect(out[0]!.probeUnresolved).toBe(true);
  });

  for (const [label, err] of [
    ['NoSuchBucket', Object.assign(new Error('The specified bucket does not exist'), { name: 'NoSuchBucket' })],
    ['NotFound', Object.assign(new Error('Not Found'), { name: 'NotFound' })],
  ] as const) {
    it(`treats a typed ${label} as an ANSWER, not an unknown — a gone bucket provably holds nothing`, async () => {
      // Shaped by prototype, not by name: the production check is
      // `instanceof`, so a name-only fake would pass the test while the real
      // error took the other branch (or vice versa).
      const typed = Object.create(
        label === 'NoSuchBucket' ? NoSuchBucket.prototype : NotFound.prototype
      ) as Error;
      Object.assign(typed, err);
      const logger = silentLogger();
      const { client } = mockS3({ throws: typed });
      const out = await probeStatefulRecreateTargetsAsync(
        [s3Target()],
        { s3: client, cloudWatchLogs: forbiddenLogsClient(), sleep: noSleep },
        logger
      );
      expect(out[0]!.statefulReason).toBe(null);
      // The discriminating half: an ordinary probe failure sets the flag and
      // warns. A not-found must do NEITHER, or the plan tells the user cdkd
      // does not know about a bucket AWS just said is gone.
      expect(out[0]!.probeUnresolved).toBeUndefined();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  }

  it('does NOT mark probeUnresolved when the probe ANSWERED — the flag distinguishes unknown from measured', async () => {
    // Both measured outcomes, in one case, because the flag's whole job is to
    // separate them from the failure above: a flag set unconditionally, or
    // never set, is invisible to a test that only ever probes one of them.
    const empty = mockS3({ versions: 0, deleteMarkers: 0 });
    const nonEmpty = mockS3({ versions: 1 });
    const emptyOut = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: empty.client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    const nonEmptyOut = await probeStatefulRecreateTargetsAsync(
      [s3Target()],
      { s3: nonEmpty.client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(emptyOut[0]!.statefulReason).toBe(null);
    expect(emptyOut[0]!.probeUnresolved).toBeUndefined();
    expect(nonEmptyOut[0]!.statefulReason).toBe('has-objects');
    expect(nonEmptyOut[0]!.probeUnresolved).toBeUndefined();
  });

  it('does NOT mark probeUnresolved on a target whose sync reason was already non-null — it never reaches the probe', async () => {
    const { client } = mockS3({ throws: new Error('AccessDenied') });
    const out = await probeStatefulRecreateTargetsAsync(
      [s3Target({ statefulReason: 'always' })],
      { s3: client, cloudWatchLogs: forbiddenLogsClient() },
      silentLogger()
    );
    expect(out[0]!.statefulReason).toBe('always');
    expect(out[0]!.probeUnresolved).toBeUndefined();
  });
});

describe('probeStatefulRecreateTargetsAsync — AWS::Logs::LogGroup arm (#2558)', () => {
  function logGroupTarget(overrides: Partial<RecreateTarget> = {}): RecreateTarget {
    return {
      logicalId: 'MyLogGroup',
      resourceType: 'AWS::Logs::LogGroup',
      physicalId: '/aws/lambda/my-fn',
      // The sync predicate DEFERS for a log group whose recorded bag carries no
      // positive retention — that deferral is what this probe resolves.
      statefulReason: null,
      direction: 'to-cc-api',
      ...overrides,
    };
  }

  function mockLogs({
    streams,
    throws,
    throwsOnce,
  }: {
    streams?: number;
    throws?: Error;
    /** Thrown on the FIRST call only, so a retry can succeed. */
    throwsOnce?: Error;
  }): {
    client: CloudWatchLogsClient;
    sentCommands: Array<{ logGroupName?: string; limit?: number }>;
  } {
    const sentCommands: Array<{ logGroupName?: string; limit?: number }> = [];
    let calls = 0;
    const send = vi.fn(async (cmd: { input?: { logGroupName?: string; limit?: number } }) => {
      sentCommands.push(cmd.input ?? {});
      calls += 1;
      if (throwsOnce && calls === 1) throw throwsOnce;
      if (throws) throw throws;
      return {
        logStreams: Array.from({ length: streams ?? 0 }, (_, i) => ({
          logStreamName: `stream-${i}`,
          // The field the probe must NOT read: AWS reports `storedBytes` as
          // zero for every log STREAM since June 2019, so a byte-count probe
          // would call this non-empty group empty.
          storedBytes: 0,
        })),
      };
    });
    return { client: { send } as unknown as CloudWatchLogsClient, sentCommands };
  }

  /** An S3 client the log-group arm must never touch. */
  function forbiddenS3Client(): S3Client {
    return {
      send: vi.fn(() => {
        throw new Error('the LogGroup arm must not touch the S3 client');
      }),
    } as unknown as S3Client;
  }

  function silentLogger() {
    return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  const probe = async (
    target: RecreateTarget,
    logs: { client: CloudWatchLogsClient },
    logger = silentLogger()
  ): Promise<RecreateTarget[]> =>
    probeStatefulRecreateTargetsAsync(
      [target],
      { s3: forbiddenS3Client(), cloudWatchLogs: logs.client },
      logger
    );

  it('promotes to has-log-events when the log group has at least one log stream', async () => {
    const logs = mockLogs({ streams: 1 });
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), logs, logger);
    expect(out[0]!.statefulReason).toBe('has-log-events');
    // Probed by NAME with a single-page limit — the recorded physical id IS the
    // log group name, and a full listing on a busy group would be pointless.
    expect(logs.sentCommands).toEqual([{ logGroupName: '/aws/lambda/my-fn', limit: 1 }]);
    // SILENT: a stream is an ANSWER, so this arm must not emit the non-answer
    // warning. Without this pin, collapsing the found-a-stream arm into the
    // non-answer `else` would tell a user whose group demonstrably has a
    // stream that the API "answered without settling it" — the same verdict
    // reached by a wrong and misleading route, with nothing red.
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('leaves the deferral at null when the log group has no log streams', async () => {
    // The polarity that keeps the condition CONDITIONAL: a genuinely disposable
    // log group is still recreatable with no consent flag. Every event belongs
    // to a stream, so zero streams proves the group holds none.
    const logs = mockLogs({ streams: 0 });
    const out = await probe(logGroupTarget(), logs);
    expect(out[0]!.statefulReason).toBe(null);
  });

  it('fails CLOSED on probe error — warns AND promotes, unlike the S3 arm', async () => {
    // The divergence from `ListObjectVersions`'s soft-fail is the point of
    // issue #2558: an unprovable emptiness must not read as empty for a type
    // whose default configuration is "never expire".
    const logs = mockLogs({ throws: new Error('AccessDeniedException') });
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), logs, logger);
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warnArg = logger.warn.mock.calls[0]![0] as string;
    expect(warnArg).toContain('MyLogGroup');
    expect(warnArg).toContain('/aws/lambda/my-fn');
    expect(warnArg).toContain('AccessDeniedException');
    expect(warnArg).toContain('--force-stateful-recreation');
  });

  it('treats a MISSING log group as provably empty — the one error that is an answer', async () => {
    // `ResourceNotFoundException` is not a failure to learn whether the group
    // holds events; it IS the answer, so the fail-CLOSED rule does not apply
    // and no warning is emitted. Constructed through the SDK's own class, since
    // production narrows with `instanceof` — a plain `Error` carrying the same
    // message must NOT take this arm, which the next assertion pins.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const logs = mockLogs({ throws: notFound });
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), logs, logger);
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('refuses the not-found inference when the record DIVERGED from its key (go-to-k/cdkd#3328)', async () => {
    // The case the mismatch arm below can no longer reach from `deploy.ts`:
    // `getState` now normalizes a record's `region` to its key's, so
    // `expectedRegion` equals the client region by construction and that
    // compare always passes. Before the normalization a divergent body WAS the
    // mismatch and the guard fired; this arm is what keeps the data guard on
    // rather than letting a not-found clear it.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const regionProbe = vi.fn(() => Promise.resolve('us-east-1'));
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      // AGREES with `expectedRegion` — that is the point: the compare is
      // satisfied and the record is still untrustworthy. A `vi.fn` because the
      // SKIP is the second half of the arm and needs its own observable: an
      // earlier cut asserted `config.region` was DEFINED, which holds whether
      // or not it was called.
      config: { region: regionProbe },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      {
        s3: forbiddenS3Client(),
        cloudWatchLogs: client,
        expectedRegion: 'us-east-1',
        expectedRegionDiverged: true,
      },
      logger
    );
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warned = logger.warn.mock.calls[0]![0] as string;
    expect(warned).toContain('not the one its S3 key holds');
    // The client's region round trip is SKIPPED — the compare could only pass,
    // so spending it would say nothing. This is the arm's SECOND use of the
    // flag, and it was unfenced until this assertion: a probe reverting
    // `expectedRegionDiverged ? undefined : foldRegion(...)` was green.
    expect(regionProbe).not.toHaveBeenCalled();
  });

  it('does NOT refuse on the same inputs without the divergence flag (the control)', async () => {
    // Without this the case above is satisfied by a guard that refuses every
    // not-found, which is the pre-#648 behaviour it must not be.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'us-east-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('refuses the not-found inference when the client is in the WRONG region', async () => {
    // `region-check.ts`'s whole purpose: a `ResourceNotFoundException` from a
    // client pointed elsewhere says nothing about the recorded resource. The
    // probe cannot throw (that is the delete path's answer), so it falls back
    // to the fail-CLOSED arm and says why.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('eu-west-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'us-east-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // Both regions named: the warning is only actionable if the user can see
    // WHICH two disagree.
    const warned = logger.warn.mock.calls[0]![0] as string;
    expect(warned).toContain('eu-west-1');
    expect(warned).toContain('us-east-1');
  });

  it('prints the recorded region FOLDED, not as stored', async () => {
    // The message compares two values, so it has to show the two values that
    // were compared: printing the raw record next to the folded client region
    // renders `(  US-EAST-1 )` and reads as a difference the check did not
    // actually make.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('eu-west-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: '  US-EAST-1 ' },
      logger
    );
    const warned = logger.warn.mock.calls[0]![0] as string;
    expect(warned).toContain('(us-east-1)');
    expect(warned).not.toContain('US-EAST-1');
  });

  it('skips the region check entirely for a whitespace-only recorded region', async () => {
    // A blank record carries no information, so it must read as ABSENT (the
    // documented back-compat no-op) rather than as a region to compare
    // against — which is what `CloudControlProvider` does with its own.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    // A spy, not just a rejecting stub: the rejection would only prove there
    // was no observable CONSEQUENCE of consulting the client, while the claim
    // in this case's name is that it is not consulted at all.
    const regionFn = vi.fn(() => Promise.reject(new Error('config.region() must not be consulted')));
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: regionFn },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: '   ' },
      logger
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(regionFn).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not THROW when the client region cannot be resolved — it fails closed', async () => {
    // The probe's contract is that it never throws, and the only thing making
    // that true for a rejecting `config.region()` is that the `await` sits
    // INSIDE the try. Hoisting it out — the natural "resolve the region once"
    // refactor — leaves every other case green, so this is the one that pins
    // it. Measured: without the pin, that refactor passed the whole file.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.reject(new Error('Region is missing')) },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'us-east-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    // The remedy has to match the CAUSE: nothing established a mismatch here,
    // so the message must not tell the user to fix one.
    const warned = logger.warn.mock.calls[0]![0] as string;
    expect(warned).toMatch(/region could not be resolved/);
    expect(warned).not.toMatch(/does not match/);
  });

  it('reports an EMPTY client region as unresolved, not as a mismatch', async () => {
    // `assertRegionMatch`'s unknown-region branch keys on falsiness, so `''`
    // takes the same path a rejection does — and `??` would have printed
    // `the client region ()`.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'us-east-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn.mock.calls[0]![0] as string).toMatch(/region could not be resolved/);
  });

  it('accepts a recorded region carrying stray whitespace', async () => {
    // `canonicalizeRegion` only lower-cases; the trim is the other half of the
    // fold `CloudControlProvider` applies, and without it a padded state record
    // refuses a log group AWS says is gone.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: '  us-east-1 ' },
      logger
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts a region that differs only in CASE from the recorded one', async () => {
    // A CDK manifest may spell the region `US-EAST-1` while the SDK resolves
    // `us-east-1`, and `assertRegionMatch` compares with `!==`. Without the
    // canonicalization an absent log group would be refused, and the refusal's
    // remedy is the flag that clears the data guard for the whole run.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'US-EAST-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('honours the not-found inference when the client region MATCHES the state region', async () => {
    // The other polarity of the same guard — without it, a mutation that made
    // the check always refuse would pass the case above.
    const notFound = new ResourceNotFoundException({
      message: 'The specified log group does not exist.',
      $metadata: {},
    });
    const client = {
      send: vi.fn(() => {
        throw notFound;
      }),
      config: { region: () => Promise.resolve('us-east-1') },
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      { s3: forbiddenS3Client(), cloudWatchLogs: client, expectedRegion: 'us-east-1' },
      logger
    );
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does NOT take the not-found arm for a look-alike message on a plain Error', async () => {
    // The discriminator is the TYPE, not the wording: a permission error
    // phrased "... does not exist" must still fail closed. Without this, a
    // future switch to a substring match would pass the case above.
    const logs = mockLogs({ throws: new Error('The specified log group does not exist.') });
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), logs, logger);
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('refuses to read an ABSENT logStreams field as empty', async () => {
    // The SDK types `logStreams` optional
    // (`DescribeLogStreamsResponse.logStreams?: LogStream[]`), so an omitted
    // field is a legal response — and it says NOTHING about the group's
    // contents. An earlier revision read it as zero streams via `?.length ?? 0`
    // and passed the target through, which is the same "an unprovable
    // emptiness reads as empty" mistake #2558 exists to retire, one shape over.
    const client = {
      send: vi.fn(async () => ({})),
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), { client }, logger);
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warned = String(logger.warn.mock.calls[0]![0]);
    expect(warned).toContain('no logStreams field in the response');
    // ACTIONABLE, to the same bar as the sibling probe-error warning below:
    // which resource, which log group, and the flag that clears the guard. A
    // warning naming only the shape leaves the user with no next step.
    expect(warned).toContain('MyLogGroup');
    expect(warned).toContain('/aws/lambda/my-fn');
    expect(warned).toContain('--force-stateful-recreation');
  });

  it('refuses to read an EMPTY PAGE carrying a continuation token as empty', async () => {
    // A `nextToken` means the listing is not finished, so this page's
    // emptiness is not the GROUP's emptiness. `limit: 1` makes this unlikely
    // in practice, but "unlikely" is not the standard a data guard gets to
    // use, and the API contract permits it.
    const client = {
      send: vi.fn(async () => ({ logStreams: [], nextToken: 'more-pages' })),
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), { client }, logger);
    expect(out[0]!.statefulReason).toBe('has-log-events');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warned = String(logger.warn.mock.calls[0]![0]);
    expect(warned).toContain('an empty page carrying a continuation token');
    expect(warned).toContain('MyLogGroup');
    expect(warned).toContain('/aws/lambda/my-fn');
    expect(warned).toContain('--force-stateful-recreation');
  });

  it('clears the guard ONLY for a present, empty list with no continuation token', async () => {
    // The one proof shape, pinned next to the two non-answers above so the
    // pair cannot both be satisfied by a blanket "always promote". Without
    // this the fix would be indistinguishable from an unconditional refuse.
    const client = {
      send: vi.fn(async () => ({ logStreams: [], nextToken: undefined })),
    } as unknown as CloudWatchLogsClient;
    const logger = silentLogger();
    const out = await probe(logGroupTarget(), { client }, logger);
    expect(out[0]!.statefulReason).toBe(null);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('passes a has-retention log group through without probing', async () => {
    // The recorded bag already settled it, and the probe may not WEAKEN a
    // positive verdict — an empty-but-retaining group must stay refused, which
    // is the pre-#2558 behaviour this fix does not relax.
    const logs = mockLogs({ streams: 0 });
    const out = await probe(logGroupTarget({ statefulReason: 'has-retention' }), logs);
    expect(out[0]!.statefulReason).toBe('has-retention');
    expect(logs.sentCommands).toEqual([]);
  });

  it('renders the refusal for a promoted log group', async () => {
    const logs = mockLogs({ streams: 1 });
    const out = await probe(logGroupTarget(), logs);
    const validation = emptyValidation([
      out[0]! as RecreateTarget & { statefulReason: 'has-log-events' },
    ]);
    const error = renderRecreateTargetsErrors(validation);
    expect(error).toContain('MyLogGroup');
    expect(error).toContain('log group is not provably empty');
    // Pins the HEDGE, not a contrast with the bucket: since issue #2615 both
    // conditional reasons are hedged, so `log group is non-empty` is a wording
    // no arm emits. This reason also renders where nothing was probed at all.
    expect(error).not.toContain('log group is non-empty');
  });

  it('renders NO refusal for an empty log group — the allow-arm, end to end', async () => {
    // The offline twin of the integ fixture's phase 4
    // (`tests/integration/loggroup-never-expire-guard/verify.sh`), which
    // asserts exactly this pair against real AWS: no refusal text, and the
    // target still present so the recreate plan can name it. It is the
    // assertion that separates "the guard became conditional" from "the guard
    // refuses every log group", and a refuse-everything regression would
    // satisfy every other test in this describe block.
    const logs = mockLogs({ streams: 0 });
    // `emptyValidation` derives `targets` from the BLOCKED list, so the
    // un-blocked target is threaded in explicitly.
    const validated = await probeAndRevalidateStateful({
      validation: { ...emptyValidation([]), targets: [logGroupTarget()] },
      clients: { s3: forbiddenS3Client(), cloudWatchLogs: logs.client },
      forceStatefulRecreation: false,
    });
    expect(validated.blockedStatefulTargets).toEqual([]);
    expect(validated.targets.map((t) => t.logicalId)).toEqual(['MyLogGroup']);
    expect(renderRecreateTargetsErrors(validated)).toBeNull();
  });

  // Issue #2566. This arm fails CLOSED, so an unretried throttle does not
  // widen a hole — it REFUSES a deploy the user asked for, on a condition a
  // second call clears.
  it('retries a THROTTLED log-group probe and uses the retry’s answer', async () => {
    const throttle = new Error('Rate exceeded');
    throttle.name = 'ThrottlingException';
    const logs = mockLogs({ streams: 0, throwsOnce: throttle });
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      {
        s3: forbiddenS3Client(),
        cloudWatchLogs: logs.client,
        sleep: async (): Promise<void> => {},
      },
      silentLogger()
    );
    expect(logs.sentCommands).toHaveLength(2);
    // The retry's answer is a PROVABLY EMPTY group, so the guard clears.
    // Pre-fix the throttle reached the catch and refused with
    // `has-log-events`.
    expect(out[0]!.statefulReason).toBe(null);
  });

  it('gives up after a bounded number of attempts on a PERSISTENT throttle, and degrades to the log group’s CLOSED failure', async () => {
    const throttle = new Error('Rate exceeded');
    throttle.name = 'ThrottlingException';
    const logs = mockLogs({ throws: throttle });
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      {
        s3: forbiddenS3Client(),
        cloudWatchLogs: logs.client,
        sleep: async (): Promise<void> => {},
      },
      silentLogger()
    );
    expect(logs.sentCommands).toHaveLength(4);
    // The opposite posture to the S3 twin above, and deliberately so.
    expect(out[0]!.statefulReason).toBe('has-log-events');
  });

  it('does NOT retry a non-throttle log-group failure', async () => {
    const logs = mockLogs({ throws: new Error('AccessDeniedException') });
    const out = await probeStatefulRecreateTargetsAsync(
      [logGroupTarget()],
      {
        s3: forbiddenS3Client(),
        cloudWatchLogs: logs.client,
        sleep: async (): Promise<void> => {},
      },
      silentLogger()
    );
    expect(logs.sentCommands).toHaveLength(1);
    // Still the fail-CLOSED arm, unchanged.
    expect(out[0]!.statefulReason).toBe('has-log-events');
  });
});

describe('probeAndRevalidateStateful (#648)', () => {
  function s3Target(overrides: Partial<RecreateTarget> = {}): RecreateTarget {
    return {
      logicalId: 'MyBucket',
      resourceType: 'AWS::S3::Bucket',
      physicalId: 'bucket-pid',
      statefulReason: null,
      direction: 'to-cc-api',
      ...overrides,
    };
  }

  it('promotes the blockedStatefulTargets list when the probe finds objects', async () => {
    const send = vi.fn(async () => ({
      Versions: [{ Key: 'k', VersionId: 'v' }],
      DeleteMarkers: [],
    }));
    const s3 = { send } as unknown as S3Client;
    const validation = {
      targets: [s3Target()],
      unknownLogicalIds: [],
      missingFromState: [],
      ambiguousIntent: [],
      ambiguousIntentSdk: [],
      blockedStatefulTargets: [],
      blockedMultiRegionTargets: [],
      blockedAlreadySdk: [],
      blockedAlreadyCcApi: [],
      blockedNoSdkProvider: [],
      blockedNoCcRoute: [],
      blockedCcBroken: [],
      conflictingDirections: [],
      nestedStackLogicalIds: [],
      blockedNestedStackTargets: [],
    };
    const out = await probeAndRevalidateStateful({
      validation,
      clients: { s3, cloudWatchLogs: noLogGroupTargets() },
      forceStatefulRecreation: false,
    });
    expect(out.blockedStatefulTargets).toHaveLength(1);
    expect(out.blockedStatefulTargets[0]!.statefulReason).toBe('has-objects');
    // Rendering proves the new error block surfaces the bucket name.
    const error = renderRecreateTargetsErrors(out);
    expect(error).toContain('MyBucket');
    expect(error).toContain('S3 bucket is not provably empty');
  });

  it('composes the log-group promotion into blockedStatefulTargets and the rendered error', async () => {
    // The S3 case above covers the composition for the older type only; this
    // is the same walk for `AWS::Logs::LogGroup` end to end — probe promotes,
    // the blocked list picks it up, and the refusal names the resource and the
    // reason a user acts on.
    const s3 = {
      send: vi.fn(() => {
        throw new Error('no S3 target in this validation');
      }),
    } as unknown as S3Client;
    const cloudWatchLogs = {
      send: vi.fn(async () => ({ logStreams: [{ logStreamName: 'seeded' }] })),
    } as unknown as CloudWatchLogsClient;
    const target: RecreateTarget = {
      logicalId: 'MyLogGroup',
      resourceType: 'AWS::Logs::LogGroup',
      physicalId: '/aws/lambda/my-fn',
      statefulReason: null,
      direction: 'to-cc-api',
    };
    // An empty validation must issue no call at all — the surviving
    // `--force-stateful-recreation` case skips for a different reason, so
    // nothing else covers this one.
    const empty = await probeAndRevalidateStateful({
      validation: emptyValidation([]),
      clients: { s3, cloudWatchLogs },
      forceStatefulRecreation: false,
    });
    expect(empty.blockedStatefulTargets).toEqual([]);
    expect(vi.mocked(cloudWatchLogs.send)).not.toHaveBeenCalled();

    const withTarget = { ...emptyValidation([]), targets: [target] };
    const promotedOut = await probeAndRevalidateStateful({
      validation: withTarget,
      clients: { s3, cloudWatchLogs },
      forceStatefulRecreation: false,
    });
    expect(promotedOut.blockedStatefulTargets).toHaveLength(1);
    expect(promotedOut.blockedStatefulTargets[0]!.statefulReason).toBe('has-log-events');
    const error = renderRecreateTargetsErrors(promotedOut);
    expect(error).toContain('MyLogGroup');
    expect(error).toContain('log group is not provably empty');
  });

  it('returns validation untouched when --force-stateful-recreation is true (no AWS round-trip)', async () => {
    const send = vi.fn();
    const s3 = { send } as unknown as S3Client;
    const validation = {
      targets: [s3Target()],
      unknownLogicalIds: [],
      missingFromState: [],
      ambiguousIntent: [],
      ambiguousIntentSdk: [],
      blockedStatefulTargets: [],
      blockedMultiRegionTargets: [],
      blockedAlreadySdk: [],
      blockedAlreadyCcApi: [],
      blockedNoSdkProvider: [],
      blockedNoCcRoute: [],
      blockedCcBroken: [],
      conflictingDirections: [],
      nestedStackLogicalIds: [],
      blockedNestedStackTargets: [],
    };
    const out = await probeAndRevalidateStateful({
      validation,
      clients: { s3, cloudWatchLogs: noLogGroupTargets() },
      forceStatefulRecreation: true,
    });
    expect(out).toBe(validation);
    expect(send).not.toHaveBeenCalled();
  });
});

// Wiring pin — same shape as the resource-timeout registry pin in
// tests/unit/provisioning/resource-timeout-registry.test.ts.
//
// Both probes are only as correct as the CLIENTS they are handed, and nothing
// in this file's mocks can see that: every case above constructs its own
// doubles, so passing a wrong-REGION client (the state-bucket client instead of
// the deploy-region one) or wiring the wrong SERVICE leaves all of them green
// and is caught only by a real-AWS run. The S3 half was unpinned before issue
// #2558 too; the log-group client doubles the surface, so it is pinned here.
describe('deploy.ts hands the probes the DEPLOY-region clients (source-level pin)', () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  // `deploy.ts` split into `deploy/` (go-to-k/cdkd#5835): the probes are
  // called in the per-stack deploy, and `stackAwsClients` is built by the
  // handler that hands it there. Each module is read on its own.
  const live = (file: string): string =>
    readFileSync(join(repoRoot, 'src', 'cli', 'commands', 'deploy', file), 'utf8')
      // Live lines only: a commented-out spelling must fail this pin, not
      // satisfy it — the failure mode a whole-file `toContain` walks straight into.
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'))
      .join('\n');
  const liveLines = live('stack-deploy.ts');
  const handlerLiveLines = live('command.ts');

  // Issue #3887: without this argument only the NON_PROVISIONABLE fallback
  // refuses, and a provider opting out via `disableCcApiFallback`
  // (AWS::EMR::InstanceGroupConfig) is deleted and never recreated.
  it("hands validateRecreateTargets the registry's ccRouteUnavailableReason", () => {
    const callIdx = liveLines.indexOf('validateRecreateTargets({');
    expect(callIdx, 'live validateRecreateTargets call not found').toBeGreaterThan(-1);
    const call = liveLines.slice(callIdx, liveLines.indexOf('});', callIdx));
    expect(call).toContain(
      'ccRouteUnavailableReason: (rt) => stackProviderRegistry.ccRouteUnavailableReason(rt)'
    );
  });

  it('calls probeAndRevalidateStateful with both stack-region clients', () => {
    const callIdx = liveLines.indexOf('probeAndRevalidateStateful({');
    expect(callIdx, 'live probeAndRevalidateStateful call not found').toBeGreaterThan(-1);
    // Bound the window to the call itself, so a matching spelling elsewhere in
    // this 1000-line command cannot satisfy the pin.
    const call = liveLines.slice(callIdx, callIdx + 400);
    expect(call).toContain('s3: stackAwsClients.s3');
    expect(call).toContain('cloudWatchLogs: stackAwsClients.cloudWatchLogs');
    // And the state region, without which the probe's not-found-means-gone
    // inference runs unguarded (`region-check.ts`).
    expect(call).toContain('expectedRegion: stateForRecreateCheck?.state.region');
  });

  it('stackAwsClients is built for the STACK region, not the state-bucket region', () => {
    // The discriminator: `stackAwsClients` must be constructed with
    // `stackRegion`. A probe issued against `baseRegion` would report an
    // us-east-1 log group empty while the stack deploys to another region.
    const ctorIdx = handlerLiveLines.indexOf('const stackAwsClients = new AwsClients({');
    expect(ctorIdx, 'stackAwsClients construction not found').toBeGreaterThan(-1);
    expect(handlerLiveLines.slice(ctorIdx, ctorIdx + 200)).toContain('region: stackRegion');
  });
});

describe('--recreate-via-cc-api on a type Cloud Control cannot create (#3887)', () => {
  // The REAL registry's predicate, as deploy.ts wires it.
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  const viaRegistry = (rt: string): string | undefined => registry.ccRouteUnavailableReason(rt);

  function validate(
    templateType: string,
    stateType: string,
    opts: {
      direction?: 'to-cc-api' | 'to-sdk';
      withRegistry?: boolean;
      provisionedBy?: 'sdk' | 'cc-api';
    } = {}
  ) {
    const direction = opts.direction ?? 'to-cc-api';
    return validateRecreateTargets({
      template: { Resources: { Target: { Type: templateType, Properties: {} } } },
      state: st('S', {
        Target: res(stateType, { physicalId: 'phys', provisionedBy: opts.provisionedBy ?? 'sdk' }),
      }),
      recreateViaCcApi: direction === 'to-cc-api' ? ['Target'] : [],
      recreateViaSdkProvider: direction === 'to-sdk' ? ['Target'] : [],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: true,
      ...(opts.withRegistry !== false && { ccRouteUnavailableReason: viaRegistry }),
    });
  }

  it('refuses a NON_PROVISIONABLE SDK type, naming why and that nothing was changed', () => {
    const v = validate('AWS::FSx::FileSystem', 'AWS::FSx::FileSystem');
    expect(v.blockedNoCcRoute.map((t) => [t.logicalId, t.templateType])).toEqual([
      ['Target', 'AWS::FSx::FileSystem'],
    ]);
    const error = renderRecreateTargetsErrors(v);
    expect(error).toContain('--recreate-via-cc-api named 1 resource(s) of types Cloud Control API cannot create:');
    expect(error).toContain(
      '  - Target (AWS::FSx::FileSystem) — ProvisioningType: NON_PROVISIONABLE — Cloud Control has no handlers for it'
    );
    expect(error).toContain('None of these resources was touched.');
    expect(error).toContain('There is no bypass flag.');
  });

  it('refuses it even when the caller passes no registry predicate', () => {
    const v = validate('AWS::IAM::Policy', 'AWS::IAM::Policy', { withRegistry: false });
    expect(v.blockedNoCcRoute.map((t) => t.logicalId)).toEqual(['Target']);
    expect(v.blockedNoCcRoute[0]!.reason).toContain('NON_PROVISIONABLE');
  });

  it('refuses a provisionable type whose provider opts out of Cloud Control, via the registry predicate', () => {
    // No registered provider opts a provisionable type out today but the
    // nested stack, which has its own refusal, so the opt-out is a stub
    // registered over a provisionable type: only the registry knows.
    const optedOut = new ProviderRegistry();
    optedOut.register('AWS::SQS::Queue', {
      disableCcApiFallback: true,
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as unknown as ResourceProvider);
    const run = (withRegistry: boolean) =>
      validateRecreateTargets({
        template: { Resources: { Target: { Type: 'AWS::SQS::Queue', Properties: {} } } },
        state: st('S', { Target: res('AWS::SQS::Queue', { physicalId: 'phys', provisionedBy: 'sdk' }) }),
        recreateViaCcApi: ['Target'],
        recreateViaSdkProvider: [],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: true,
        ...(withRegistry && {
          ccRouteUnavailableReason: (rt: string) => optedOut.ccRouteUnavailableReason(rt),
        }),
      });
    expect(run(false).blockedNoCcRoute).toEqual([]);
    const v = run(true);
    expect(v.blockedNoCcRoute.map((t) => t.logicalId)).toEqual(['Target']);
    expect(v.blockedNoCcRoute[0]!.reason).toContain('disableCcApiFallback');
  });

  it.each(['AWS::Scheduler::Schedule', 'AWS::RDS::DBProxyTargetGroup', 'AWS::Lambda::EventInvokeConfig'])(
    'refuses a cc-broken type %s, which routing keeps on its SDK provider (issue #4119)',
    (type) => {
      const v = validate(type, type);
      expect(v.blockedNoCcRoute).toEqual([]);
      expect(v.blockedCcBroken.map((t) => [t.logicalId, t.templateType])).toEqual([
        ['Target', type],
      ]);
      const error = renderRecreateTargetsErrors(v);
      expect(error).toContain(
        "--recreate-via-cc-api named 1 resource(s) of types cdkd never runs on Cloud Control (Cloud Control's handler cannot manage this type correctly):"
      );
      expect(error).toContain(`  - Target (${type})`);
      expect(error).toContain('None of these resources was touched.');
    }
  );

  it('gives a cc-api record of a cc-broken type only the cc-broken reason, not "already on Cloud Control"', () => {
    const v = validate('AWS::Scheduler::Schedule', 'AWS::Scheduler::Schedule', {
      provisionedBy: 'cc-api',
    });
    expect(v.blockedCcBroken.map((t) => t.logicalId)).toEqual(['Target']);
    expect(v.blockedAlreadyCcApi).toEqual([]);
  });

  it('does not refuse a cc-broken type on --recreate-via-sdk-provider', () => {
    const v = validate('AWS::Scheduler::Schedule', 'AWS::Scheduler::Schedule', {
      direction: 'to-sdk',
      provisionedBy: 'cc-api',
    });
    expect(v.blockedCcBroken).toEqual([]);
  });

  it('accepts a type Cloud Control can create', () => {
    const v = validate('AWS::Lambda::Function', 'AWS::Lambda::Function');
    expect(v.blockedNoCcRoute).toEqual([]);
    expect(renderRecreateTargetsErrors(v)).toBeNull();
  });

  it('judges the TEMPLATE type, which the Cloud Control create runs on', () => {
    expect(validate('AWS::FSx::FileSystem', 'AWS::Lambda::Function').blockedNoCcRoute.map((t) => t.templateType)).toEqual(['AWS::FSx::FileSystem']);
    expect(validate('AWS::Lambda::Function', 'AWS::FSx::FileSystem').blockedNoCcRoute).toEqual([]);
  });

  it('does not apply to --recreate-via-sdk-provider, whose create runs on the SDK provider', () => {
    const v = validate('AWS::FSx::FileSystem', 'AWS::FSx::FileSystem', {
      direction: 'to-sdk',
      provisionedBy: 'cc-api',
    });
    expect(v.blockedNoCcRoute).toEqual([]);
  });

  it('leaves a nested-stack row to its own refusal rather than listing it twice', () => {
    const v = validate('AWS::CloudFormation::Stack', 'AWS::CloudFormation::Stack');
    expect(v.blockedNestedStackTargets.map((t) => t.logicalId)).toEqual(['Target']);
    expect(v.blockedNoCcRoute).toEqual([]);
  });
});

describe('a protected stateful target says the flag alone cannot remove it (#2610 site 11)', () => {
  const NOTE_MARKER = 'cdkd deploy has no --remove-protection flag to clear it';
  const validate = (
    properties: Record<string, unknown>,
    extra: { observed?: Record<string, unknown>; updateReplacePolicy?: 'Retain' } = {}
  ) =>
    validateRecreateTargets({
      template: {
        Resources: {
          MyDB: {
            Type: 'AWS::RDS::DBInstance',
            Properties: {},
            ...(extra.updateReplacePolicy !== undefined && {
              UpdateReplacePolicy: extra.updateReplacePolicy,
            }),
          },
        },
      },
      state: st('S', {
        MyDB: res('AWS::RDS::DBInstance', {
          physicalId: 'db-1',
          properties,
          ...(extra.observed !== undefined && { observedProperties: extra.observed }),
        }),
      }),
      recreateViaCcApi: ['MyDB'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });

  it('renders the note under the target when its record carries the flag', () => {
    const v = validate({ DeletionProtection: true });
    expect(v.blockedStatefulTargets[0]!.protectionEvidence).toBe(
      "cdkd's recorded properties for this resource carry DeletionProtection: true"
    );
    const error = renderRecreateTargetsErrors(v)!;
    const lines = error.split('\n');
    const at = lines.findIndex((l) => l.startsWith('  - MyDB (AWS::RDS::DBInstance)'));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(lines[at + 1]).toMatch(/^ {4}cdkd's recorded properties for this resource carry /);
    expect(lines[at + 1]).toContain(NOTE_MARKER);
    expect(lines[at + 1]).toContain(
      'so --force-stateful-recreation alone does not remove the old resource'
    );
  });

  it('reads the observed bag too', () => {
    const v = validate({}, { observed: { DeletionProtection: true } });
    expect(v.blockedStatefulTargets[0]!.protectionEvidence).toBe(
      'the AWS read-back cdkd stored for this resource carries DeletionProtection: true'
    );
  });

  it('renders no note when the record says protection is off', () => {
    const v = validate({ DeletionProtection: false });
    expect(v.blockedStatefulTargets).toHaveLength(1);
    expect(v.blockedStatefulTargets[0]!.protectionEvidence).toBeUndefined();
    expect(renderRecreateTargetsErrors(v)).not.toContain(NOTE_MARKER);
  });

  it('renders no note under UpdateReplacePolicy: Retain, where the recreate deletes nothing', () => {
    const v = validate({ DeletionProtection: true }, { updateReplacePolicy: 'Retain' });
    expect(v.blockedStatefulTargets).toHaveLength(1);
    expect(v.blockedStatefulTargets[0]!.protectionEvidence).toBeUndefined();
    expect(renderRecreateTargetsErrors(v)).not.toContain(NOTE_MARKER);
  });

  it('keeps the evidence through the live-probe revalidation', async () => {
    const v = validate({ DeletionProtection: true });
    expect(v.blockedStatefulTargets[0]!.protectionEvidence).toBeDefined();
    const revalidated = await probeAndRevalidateStateful({
      validation: v,
      clients: {} as never,
      forceStatefulRecreation: false,
    });
    expect(revalidated.blockedStatefulTargets[0]!.protectionEvidence).toBe(
      v.blockedStatefulTargets[0]!.protectionEvidence
    );
  });

  it('keeps the evidence on a log group the live probe PROMOTES to stateful', async () => {
    // No recorded retention: the sync verdict defers, and only the
    // DescribeLogStreams probe makes it `has-log-events` — a promotion path
    // the RDS cases above never take.
    const v = validateRecreateTargets({
      template: { Resources: { Logs: { Type: 'AWS::Logs::LogGroup', Properties: {} } } },
      state: st('S', {
        Logs: res('AWS::Logs::LogGroup', {
          physicalId: '/my/group',
          properties: { LogGroupName: '/my/group', DeletionProtectionEnabled: true },
        }),
      }),
      recreateViaCcApi: ['Logs'],
      allowUnsupportedProperties: new Set(),
      forceStatefulRecreation: false,
    });
    expect(v.blockedStatefulTargets).toEqual([]);
    expect(v.targets[0]!.protectionEvidence).toBeDefined();
    const send = vi.fn().mockResolvedValue({ logStreams: [{ logStreamName: 's' }] });
    const revalidated = await probeAndRevalidateStateful({
      validation: v,
      clients: { s3: {} as never, cloudWatchLogs: { send } as never, sleep: async () => {} },
      forceStatefulRecreation: false,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(revalidated.blockedStatefulTargets).toHaveLength(1);
    expect(revalidated.blockedStatefulTargets[0]!.statefulReason).toBe('has-log-events');
    expect(revalidated.blockedStatefulTargets[0]!.protectionEvidence).toBe(
      "cdkd's recorded properties for this resource carry DeletionProtectionEnabled: true"
    );
    expect(renderRecreateTargetsErrors(revalidated)).toContain(NOTE_MARKER);
  });

  it("reads a global table's replica flags, a cross-region one included (go-to-k/cdkd#5355)", () => {
    const validateGlobal = (region: string) =>
      validateRecreateTargets({
        template: {
          Resources: { GT: { Type: 'AWS::DynamoDB::GlobalTable', Properties: {} } },
        },
        state: {
          ...st('S', {
            GT: res('AWS::DynamoDB::GlobalTable', {
              physicalId: 'gt',
              properties: {
                Replicas: [
                  { Region: 'us-east-1', DeletionProtectionEnabled: false },
                  { Region: 'eu-west-1', DeletionProtectionEnabled: true },
                ],
              },
            }),
          }),
          region,
        },
        recreateViaCcApi: ['GT'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      });
    // A protected cross-region replica blocks the delete as the deploy
    // region's own guard does (AWS refuses that replica's drop), so the
    // evidence holds from either region.
    for (const region of ['eu-west-1', 'us-east-1']) {
      expect(validateGlobal(region).targets[0]!.protectionEvidence).toBe(
        "cdkd's recorded properties for this resource carry DeletionProtectionEnabled on the " +
          'table or a replica: true'
      );
    }
  });

  it('the header points at the per-resource note only when a target is protected', () => {
    const header = (props: Record<string, unknown>) =>
      renderRecreateTargetsErrors(validate(props))!.split('\n')[0]!;
    expect(header({ DeletionProtection: true })).toContain(
      'A resource carrying deletion protection needs more than that flag: see the note under it.'
    );
    expect(header({ DeletionProtection: false })).not.toContain('deletion protection');
  });
});
