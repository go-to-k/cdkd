import { describe, expect, it, vi } from 'vite-plus/test';
import { liveHoldsFreshLeaves } from '../../../src/deployment/deploy-value-equality.js';
import { markSameGenerationBag, maskReadbackAtCoordinates, maskWholeValue, noEchoComparison, noEchoCoordinatesOf, readbackPathFor } from '../../../src/deployment/secret-redaction.js';
import { captureObservedForImportedResources, ObservedBaselineRefusals } from '../../../src/cli/commands/import.js';
import { refreshObservedForStack } from '../../../src/cli/commands/state/refresh-observed-stack.js';
import { applyNoEchoPersist, NoEchoRunState } from '../../../src/deployment/deploy-engine/noecho.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import { redactOperationsForJournal } from '../../../src/deployment/deploy-engine/rollback/adopt-orphans.js';
import { methodChildCalls } from '../../../src/provisioning/providers/apigateway/shared.js';
import { replayFailedOperations, replayRollback, type RollbackExecutorContext } from '../../../src/deployment/rollback-executor.js';
import { ObservedCapture } from '../../../src/deployment/deploy-engine/observed-capture.js';
import { STATE_SCHEMA_VERSION_CURRENT, type StackState } from '../../../src/types/state.js';
import { driftBaselineOf, maskMarkedNoEchoBaseline, partitionNoEchoParameterChanges } from '../../../src/cli/commands/drift/redaction.js';
import { applyScrubNoEcho, planScrubNoEcho } from '../../../src/cli/commands/scrub/noecho.js';
import { planScrubStoredNoEcho } from '../../../src/cli/commands/scrub/noecho-stored.js';
import { maskRestoredNoEchoRecord, substituteMarkedNoEchoLeaves } from '../../../src/deployment/rollback-executor/replay-noecho.js';
import { preserveLiveValuesAtMaskedLeaves } from '../../../src/cli/commands/drift/revert-live-values.js';
import type { ResourceState } from '../../../src/types/state.js';

const method = 'AWS::ApiGateway::Method';
const mask = '***';
const mime = 'application/json';
const codes = ['200', '400', '500'];
const orders = codes.flatMap((first) => {
  const rest = codes.filter((code) => code !== first);
  return [[first, ...rest], [first, ...rest.reverse()]];
});
const shapes = [
  { path: ['MethodResponses'], member: 'ResponseModels' },
  { path: ['Integration', 'IntegrationResponses'], member: 'ResponseTemplates' },
];

it('distinguishes a bare conditional attribute from an embedding outside the response lists', () => {
  const get = { 'Fn::GetAtt': ['Source', 'Token'] };
  const bag = (value: unknown) => ({ Integration: { RequestTemplates: { [mime]: value } } });
  const sources = { parameters: new Set<string>(), resourceType: method, attributeIsNoEcho: () => true };
  const embedded = (value: unknown) => noEchoCoordinatesOf(
    bag({ 'Fn::If': ['Show', value, { Ref: 'AWS::NoValue' }] }), bag(mask), sources, undefined,
    { maskedAt: bag(mask), only: true });
  expect(embedded(get)).toEqual([]);
  expect(embedded({ 'Fn::Join': ['', ['prefix-', get]] })).toEqual([['Integration', 'RequestTemplates', mime]]);
});

function wrap(path: string[], list: unknown[]): Record<string, unknown> {
  return path.reduceRight<unknown>((child, key) => ({ [key]: child }), list) as Record<string, unknown>;
}

for (const { path, member } of shapes) {
  describe(path.join('.'), () => {
    const leaf = (index: number) => [...path, index, member, mime];
    const responses = (order: string[], masked: boolean) =>
      order.map((StatusCode) => ({
        StatusCode,
        [member]: { [mime]: StatusCode === '500' ? 'public' : masked ? mask : 'live-' + StatusCode },
      }));
    const properties = wrap(path, responses(codes, true));
    const marked = [leaf(0), leaf(1)];
    const record = { properties, resourceType: method, physicalId: 'api|root|GET', noEchoLeaves: marked } satisfies ResourceState;

    it('confirms fresh leaves by code and never skips a swap that matches by index', () => {
      const desired = wrap(path, responses(['400', '200'], false));
      const leaves = ['400', '200'].map((code, i) => ({ path: leaf(i).slice(1), plaintext: 'live-' + code }));
      const held = (order: string[], values: string[], type = method) => liveHoldsFreshLeaves(
        wrap(path, responses(order, false).map((item, i) => ({ ...item, [member]: { [mime]: 'live-' + values[i] } }))),
        { resolvedProps: desired, resourceType: type }, path[0]!, leaves);
      expect(held(['200', '400'], ['200', '400'])).toBe(true);
      expect(held(['200', '400'], ['400', '200'])).toBe(false);
      expect(held(['200', '200'], ['400', '200'])).toBe(false);
      expect(held(['200', '500'], ['400', '200'])).toBe(false);
      expect(held(['200', '400'], ['400', '200'], 'Custom::Json')).toBe(true);
    });

    it('pairs each secret by code across every template and read-back permutation', () => {
      for (const order of orders) {
        const source = wrap(path, responses(order, true));
        const coordinates = ['200', '400'].map((code) => leaf(order.indexOf(code)));
        for (const readOrder of orders) {
          const read = wrap(path, responses(readOrder, false));
          const expected = wrap(path, responses(readOrder, true));
          expect(maskReadbackAtCoordinates(read, source, coordinates, method)).toEqual(expected);
          expect(readbackPathFor(read, source, coordinates[0]!, method)).toEqual(leaf(readOrder.indexOf('200')));
          expect(read).toEqual(wrap(path, responses(readOrder, false)));
        }
      }
    });

    it('produces the same precise baseline at deploy, deploy-start refresh, import and state refresh', async () => {
      const order = ['500', '200', '400'];
      const read = wrap(path, responses(order, false));
      const expected = wrap(path, responses(order, true));
      const run = new NoEchoRunState();
      run.constructPathTemplate = { Resources: {} };
      const captured = { ...record, observedProperties: read };
      const deps = { perResourceSecrets: () => new Map(), perResourceResolvedType: () => new Map() };
      expect(applyNoEchoPersist(run, deps as never, 'M', captured, captured, undefined, { M: captured }).observedProperties).toEqual(expected);
      const provider = { readCurrentState: async () => structuredClone(read) };
      const capture = new ObservedCapture({ options: { captureObservedState: true } } as never);
      capture.kickOffObservedCapture(provider as never, 'M', record.physicalId, method, properties, undefined, undefined,
        { properties, coordinates: marked });
      expect(await capture.observedCaptureTasks.get('M')).toEqual(expected);

      const registry = {
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getProvider: () => provider, shouldSkipResource: () => false,
      } as never;
      const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } as never;
      const state = (): StackState => ({
        version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'App', region: 'us-east-1',
        resources: { M: structuredClone(record) }, outputs: {}, lastModified: 0,
      });
      const imported = state();
      await captureObservedForImportedResources(imported, registry, logger, new ObservedBaselineRefusals(), new Set(['M']), 'reconcile-with-aws');
      expect(imported.resources['M']!.observedProperties).toEqual(expected);

      const saved: StackState[] = [];
      const backend = {
        getState: async () => ({ state: state(), etag: 'e' }),
        saveState: async (_s: string, _r: string, write: StackState) => { saved.push(write); return 'e2'; },
      };
      const locks = { acquireLock: async () => true, releaseLock: async () => undefined, getLockInfo: async () => null };
      await refreshObservedForStack('App', 'us-east-1', backend as never, locks as never, registry, { dryRun: false, logger });
      expect(saved.at(-1)?.resources['M']?.observedProperties).toEqual(expected);
    });

    it('uses only the recorded masked template for an old, wholly masked list of the same shape', () => {
      const old = { ...record, observedProperties: { ...wrap(path, responses([...codes].reverse(), true).map(maskWholeValue)), Extra: true } };
      expect(driftBaselineOf(old)).toEqual({ ...properties, Extra: true });
      expect(driftBaselineOf({ ...old, observedMaskedLeaves: [leaf(2)] })).toBe(old.observedProperties);
      expect(driftBaselineOf({ ...old, properties: wrap(path, responses(codes, false)) })).toBe(old.observedProperties);
      expect(driftBaselineOf({ ...old, properties: wrap(path, responses(['200', '200', '500'], true)) })).toBe(old.observedProperties);
      expect(driftBaselineOf({ ...old, resourceType: 'Custom::Document' })).toBe(old.observedProperties);
      const changed = wrap(path, responses(['400', '200'], true).map(maskWholeValue));
      expect(driftBaselineOf({ ...record, observedProperties: changed })).toBe(changed);
      const accepted = wrap(path, responses(['400', '200', '500'], true));
      expect(driftBaselineOf({ ...record, observedProperties: accepted })).toBe(accepted);
    });

    it('keeps the public response comparable after scrub and both drift writes', () => {
      const order = ['500', '200', '400'];
      const read = wrap(path, responses(order, false));
      const expected = wrap(path, responses(order, true));
      const scrubbed = applyScrubNoEcho({ ...record, observedProperties: read }, record, { leaves: marked, stored: [], attributeNames: [] });
      expect(scrubbed.observedProperties).toEqual(expected);
      for (const observed of [true, false]) {
        expect(maskMarkedNoEchoBaseline(read, record, observed)).toEqual(expected);
      }
      const change = { path: path.join('.'), stateValue: responses(codes, true), awsValue: responses(codes, false) };
      expect(partitionNoEchoParameterChanges([change], record, properties).kept).toEqual([]);
      change.awsValue[2]![member] = { [mime]: 'changed' };
      expect(partitionNoEchoParameterChanges([change], record, properties).kept).toEqual([change]);
    });

    it('reads rollback values in template order, then re-masks a reordered provider result', async () => {
      const read = wrap(path, responses(['400', '200', '500'], false));
      const readCurrentState = vi.fn().mockResolvedValue(read);
      const out = await substituteMarkedNoEchoLeaves({
        op: { secretMoves: {} },
        desired: properties, baseline: record, live: { ...record, properties: read }, logicalId: 'Method',
        ctx: { region: 'us-east-1', providerRegistry: { getProviderFor: () => ({ provider: { readCurrentState } }) } } as never,
        secrets: new Map(), routedVia: ['sdk'], stackName: 'App',
      });
      const masked = wrap(path, responses(['400', '200', '500'], true));
      expect(readCurrentState.mock.calls[0]![3]).toEqual(masked);
      expect(out.desired).toEqual(wrap(path, responses(codes, false)));
      const asMethod = (bag: Record<string, unknown>) => member === 'ResponseModels' ? bag :
        { Integration: { Type: 'MOCK', ...bag.Integration as object } };
      for (const order of orders) {
        const previous = out.onPreviousSide(wrap(path, responses(order, true)))!;
        expect(previous).toEqual(wrap(path, responses(order, false)));
        expect(methodChildCalls({ restApiId: 'api', resourceId: 'root', httpMethod: 'GET' },
          asMethod(out.desired!), asMethod(previous))).toEqual([]);
      }
      const ambiguous = wrap(path, responses(['200', '200', '500'], true));
      expect(() => out.onPreviousSide(ambiguous)).toThrow(/StatusCode/);
      const numeric = wrap(path, [{ StatusCode: 200 }, { StatusCode: 400 }]);
      expect(out.onPreviousSide(numeric)).toEqual(numeric);
      expect(() => out.onPreviousSide(wrap(path, [{ StatusCode: 200 }, { StatusCode: '200' }]))).toThrow(/StatusCode/);
      const restored = maskRestoredNoEchoRecord({ ...record, properties: read }, record);
      expect(restored.properties).toEqual(masked);
      expect(restored.noEchoLeaves).toEqual(marked);
    });

    it('refuses a masked delete target before updating either completed or failed operations', async () => {
      for (const pending of [true, false]) {
        for (const failed of [true, false]) {
          const update = vi.fn().mockResolvedValue({ physicalId: record.physicalId, wasReplaced: false });
          const readCurrentState = vi.fn().mockResolvedValue(wrap(path, responses(['200', '400'], false)));
          const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };
          const ctx = {
            logger, region: 'us-east-1', recordEvent: vi.fn(),
            providerRegistry: { getProviderFor: () => ({ provider: { update, readCurrentState }, provisionedBy: 'sdk' }) },
          } as unknown as RollbackExecutorContext;
          const previousState = { ...record, properties: wrap(path, responses(['200'], pending)), noEchoLeaves: pending ? [leaf(0)] : [] };
          const op = { logicalId: 'M', changeType: 'UPDATE' as const, resourceType: method, physicalId: record.physicalId, previousState };
          const current = wrap(path, [...responses(['200'], pending), { StatusCode: mask }]);
          const state = { M: failed ? previousState :
            { ...record, properties: current, noEchoLeaves: [...previousState.noEchoLeaves, [...path, 1, 'StatusCode']] } };
          const result = failed
            ? await replayFailedOperations([{ ...op, attemptedProperties: current }], state, 'App', ctx, {})
            : await replayRollback([op], state, 'App', ctx);
          expect.soft(update).not.toHaveBeenCalled();
          expect.soft(result.failures).toBe(1);
          expect.soft(JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls])).toContain('StatusCode');
          if (!failed) expect.soft(JSON.stringify(logger.info.mock.calls)).not.toContain('Rollback: Restoring M');
        }
      }
    });

    it('never restores a whole masked response list from the updated method', async () => {
      for (const failed of [false, true]) {
        for (const order of [['200', '400'], ['400'], ['200']]) {
          const update = vi.fn();
          const readCurrentState = vi.fn().mockResolvedValue(wrap(path, responses(order, false)));
          const logger = { debug: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn(), child: () => logger };
          const ctx = {
            logger, region: 'us-east-1', recordEvent: vi.fn(),
            providerRegistry: { getProviderFor: () => ({ provider: { update, readCurrentState }, provisionedBy: 'sdk' }) },
          } as unknown as RollbackExecutorContext;
          const previousState = { ...record, properties: wrap(path, [{ StatusCode: mask }]), noEchoLeaves: [path] };
          const op = { logicalId: 'M', changeType: 'UPDATE' as const, resourceType: method, physicalId: record.physicalId, previousState };
          const current = wrap(path, responses(order, false));
          const result = failed
            ? await replayFailedOperations([{ ...op, attemptedProperties: current }], { M: previousState }, 'App', ctx, {})
            : await replayRollback([op], { M: { ...record, properties: current, noEchoLeaves: [] } }, 'App', ctx);
          expect(result.failures).toBe(1);
          expect(JSON.stringify([logger.error.mock.calls, logger.warn.mock.calls])).toContain('StatusCode');
          expect(update).not.toHaveBeenCalled();
        }
      }
    });

    it('records the actual secret positions when effectiveProperties moves the public response', () => {
      const run = new NoEchoRunState();
      run.constructPathTemplate = { Parameters: { Token: { Type: 'String', NoEcho: true } }, Resources: {} };
      const template = wrap(path, responses(codes, true).map((item) => item.StatusCode === '500'
        ? item : { ...item, [member]: { [mime]: { Ref: 'Token' } } }));
      const deps = { perResourceSecrets: () => new Map(), perResourceResolvedType: () => new Map() };
      for (const order of orders) {
        const actual = markWrittenFromDeployedTemplate(wrap(path, responses(order, false)));
        const expected = wrap(path, responses(order, true));
        const positions = order.flatMap((code, i) => code === '500' ? [] : [leaf(i)]);
        const updated = { ...record, properties: actual, observedProperties: wrap(path, responses(codes, false)) };
        const saved = applyNoEchoPersist(run, deps as never, 'M', updated, updated, template, { M: updated });
        const restored = maskRestoredNoEchoRecord({ ...record, properties: actual }, record);
        for (const result of [restored, saved]) {
          expect.soft(result.properties).toEqual(expected);
          expect.soft(result.noEchoLeaves).toEqual(positions);
        }
        expect.soft(saved.observedProperties).toEqual(properties);
        const [journal] = redactOperationsForJournal({
          noEchoRun: () => run,
          secretsRun: () => ({ perResourceSecrets: new Map(), perResourceTemplateProps: new Map([['M', template]]) }),
        } as never, [{ logicalId: 'M', resourceType: method, changeType: 'UPDATE', properties: actual }]);
        expect.soft(journal!.properties).toEqual(expected);
      }
    });

    it('recovers missing scrub positions from a template or a differently ordered active record', () => {
      const template = wrap(path, responses(codes, true).map((item) => item.StatusCode === '500'
        ? item : { ...item, [member]: { [mime]: { Ref: 'Token' } } }));
      const definition = {
        Parameters: { Token: { Type: 'String', NoEcho: true } },
        Resources: { M: { Type: method, Properties: template } },
      };
      for (const order of orders) {
        const positions = order.flatMap((code, i) => code === '500' ? [] : [leaf(i)]);
        const legacy = {
          ...record, properties: wrap(path, responses(order, false)),
          observedProperties: wrap(path, responses(codes, false)), noEchoLeaves: [],
        };
        const state: StackState = {
          version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'App', region: 'us-east-1',
          resources: { M: legacy }, outputs: {}, lastModified: 0,
        };
        const active = planScrubNoEcho(state, definition, new Map([['M', template]]), {});
        const stored = planScrubStoredNoEcho(state, [
          { key: '0', kind: 'orphan record', logicalId: 'M', state: legacy },
        ], definition, active.sources, active.needleSources);
        const superseded = planScrubStoredNoEcho({ resources: { M: record } }, [
          { key: 'superseded:0', kind: 'superseded record', logicalId: 'M', state: legacy },
        ], { Resources: {} }, active.sources, active.needleSources);
        for (const plan of [active.byLogicalId.get('M')!, stored.byKey.get('0')!, superseded.byKey.get('superseded:0')!]) {
          expect.soft(plan.leaves).toEqual(positions);
          expect.soft(plan.stored.map((s) => s.needle)).toEqual([true, true]);
          expect.soft(plan.stored.map((s) => s.value).sort()).toEqual(['live-200', 'live-400']);
          expect.soft(applyScrubNoEcho(legacy, legacy, plan).observedProperties).toEqual(properties);
        }
      }
    });

    it('masks an unpairable template list without treating public members as secret evidence', () => {
      const read = wrap(path, responses(['500', '400', '200'], false));
      const legacy = { ...record, noEchoLeaves: [], properties: read, observedProperties: read };
      const state: StackState = {
        version: STATE_SCHEMA_VERSION_CURRENT, stackName: 'App', region: 'us-east-1',
        resources: { M: legacy }, outputs: {}, lastModified: 0,
      };
      for (const code of [{ Ref: 'Code' }, '201', '400']) {
        const template = wrap(path, [{ StatusCode: code, [member]: { [mime]: { Ref: 'Token' } } },
          ...responses(['400', '500'], false)]);
        const definition = {
          Parameters: { Token: { Type: 'String', NoEcho: true }, Code: { Type: 'String' } },
          Resources: { M: { Type: method, Properties: template } },
        };
        const active = planScrubNoEcho(state, definition, new Map([['M', template]]), {});
        const stored = planScrubStoredNoEcho(state, [
          { key: '0', kind: 'orphan record', logicalId: 'M', state: legacy },
        ], definition, active.sources, active.needleSources);
        for (const plan of [active.byLogicalId.get('M')!, stored.byKey.get('0')!]) {
          expect(plan.leaves).toEqual([path]);
          expect(plan.stored.map((entry) => entry.needle)).toEqual([false]);
          const scrubbed = applyScrubNoEcho(legacy, legacy, plan);
          expect(scrubbed.properties).toEqual(maskWholeValue(read));
          expect(scrubbed.observedProperties).toEqual(maskWholeValue(read));
        }
      }
    });

    it('masks the whole observed list when a status code itself is secret', () => {
      const read = wrap(path, responses(codes, false));
      expect(maskReadbackAtCoordinates(read, read, [[...path, 1, 'StatusCode']], method)).toEqual(maskWholeValue(read));
      expect(maskReadbackAtCoordinates(read, read, [[...path, 1]], method)).toEqual(maskWholeValue(read));
    });

    it('uses resolver order only for the resolved generation, including a nested NoEcho attribute', () => {
      const template = wrap(path, [{ StatusCode: { Ref: 'Code' }, [member]: { [mime]: { 'Fn::GetAtt': ['Source', 'Token'] } } },
        ...responses(['500'], false)]);
      const sources = { parameters: new Set<string>(), attributeIsNoEcho: (id: string, name: string) => id === 'Source' && name === 'Token' };
      const actual = wrap(path, [{ StatusCode: '200', [member]: { [mime]: 'q7z' } }, ...responses(['500'], false)]);
      expect(noEchoCoordinatesOf(template, actual, { ...sources, resourceType: method })).toEqual([path]);
      const run = new NoEchoRunState();
      run.constructPathTemplate = { Resources: {} };
      run.noEchoAttributeResources.set('Source', new Set(['Token']));
      const current = { ...record, properties: markWrittenFromDeployedTemplate(markSameGenerationBag(actual)) };
      const deps = { perResourceSecrets: () => new Map(), perResourceResolvedType: () => new Map() };
      const saved = applyNoEchoPersist(run, deps as never, 'M', current, current, template, { M: current });
      expect(saved.noEchoLeaves).toEqual([leaf(0)]);
      expect(saved.properties).toEqual(wrap(path, responses(['200', '500'], true)));
      const journal = (source: Record<string, unknown>) => {
        const op = { logicalId: 'M', resourceType: method, changeType: 'UPDATE' as const };
        const deps = {
          noEchoRun: () => run,
          secretsRun: () => ({ perResourceSecrets: new Map(), perResourceTemplateProps: new Map([['M', source]]) }),
        };
        return [
          redactOperationsForJournal(deps as never, [{ ...op, properties: actual }])[0]!.properties,
          redactOperationsForJournal(deps as never, [{ ...op, attemptedProperties: structuredClone(actual) }])[0]!.attemptedProperties,
        ];
      };
      for (const bag of journal(template)) expect(bag).toEqual(saved.properties);
      const shorter = wrap(path, [
        { 'Fn::If': ['Include', { StatusCode: '400' }, { Ref: 'AWS::NoValue' }] },
        { StatusCode: '200', [member]: { [mime]: { 'Fn::GetAtt': ['Source', 'Token'] } } },
        ...responses(['500'], false),
      ]);
      const shrunk = applyNoEchoPersist(run, deps as never, 'M', current, current, shorter, { M: current });
      expect.soft(shrunk.noEchoLeaves).toEqual([path]);
      for (const bag of [shrunk.properties, ...journal(shorter)]) expect.soft(bag).toEqual(maskWholeValue(actual));
      const compare = noEchoComparison({ sources, values: {}, minNeedleLength: 4 });
      const result = compare({ resourceType: method, templateProperties: shorter, current: shrunk.properties, desired: actual });
      expect(result?.desired).toEqual(shrunk.properties);
      expect(result?.current).toEqual(shrunk.properties);
    });

    it('does not treat a whole ambiguous orphan list as evidence for masking copies of public values', () => {
      const orphan = { ...record, noEchoLeaves: [], properties: wrap(path, responses(['200', '200', '500'], false)) };
      const sources = { parameters: new Set<string>() };
      const plan = planScrubStoredNoEcho({ resources: { M: record } }, [
        { key: '0', kind: 'orphan record', logicalId: 'M', state: orphan },
      ], { Resources: {} }, sources, sources).byKey.get('0')!;
      expect(plan.leaves).toEqual([path]);
      expect(plan.stored.map((entry) => entry.needle)).toEqual([false]);
      expect(applyScrubNoEcho(orphan, orphan, plan).properties).toEqual(maskWholeValue(orphan.properties));
    });

    it('masks the list if either side lacks unambiguous codes or a marked code has no match', () => {
      const good = responses(codes, false);
      const named = good.map((item, i) => ({ ...item, Name: String(i), Key: String(i) }));
      const ambiguous = named.map((item) => ({ ...item, StatusCode: '200' }));
      expect(maskReadbackAtCoordinates(wrap(path, ambiguous), wrap(path, named), marked, method)).toEqual(
        wrap(path, ambiguous.map(maskWholeValue))
      );
      for (const code of [undefined, '', 200, '400', mask, '{{resolve:ssm:/code}}', '201']) {
        const bad = [{ ...good[0], StatusCode: code }, ...good.slice(1)];
        for (const [live, desired] of [[bad, good], [good, bad]] as const) {
          expect(maskReadbackAtCoordinates(wrap(path, live), wrap(path, desired), marked, method)).toEqual(
            wrap(path, live.map(maskWholeValue))
          );
        }
      }
    });

    it('never grants identity to another type, nested list or dotted key', () => {
      for (const [type, keys] of [
        ['AWS::StepFunctions::StateMachine', path],
        [method, ['Wrapper', ...path]],
        [method, ['Integration.IntegrationResponses']],
      ] as const) {
        const live = wrap([...keys], responses(['500', '400', '200'], false));
        const source = wrap([...keys], responses(codes, true));
        expect(maskReadbackAtCoordinates(live, source, [[...keys, 0, member, mime]], type)).toEqual(maskWholeValue(live));
        expect(preserveLiveValuesAtMaskedLeaves(source, live, new Map(), source, undefined, type).unpreservablePaths).not.toEqual([]);
      }
    });
  });
}
