import { withRepeatedPropertiesMasked } from '../../../deployment/secret-redaction/repeated-property.js';
import { mentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { credentialValueJudgeOf } from '../../../provisioning/nested-output-credentials.js';
import {
  maskCreateOnlyCredentialCopiesCounted,
  maskCreateOnlyCredentialOutputs,
} from '../../../deployment/secret-redaction/create-only-credential-copies.js';
import { withoutLapsedStaleShapeStamp } from '../../../deployment/intrinsic-resolver/getatt-stale-shape.js';
import { isSupersededResourceRecord } from '../../../deployment/superseded-resources.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import { cdkdRemedy } from '../../../utils/pasteable-command.js';
import { describeAwsFailure, verboseAwareText } from '../../../utils/aws-failure-text.js';
import {
  scrubResourceRecord,
  keepTemplateLiteralLeaves,
  redactForState,
  printingCorpusOf,
  maskSecretsInText,
  storedRecordFinisher,
  carriesSubFloorEvidence,
  storedNoEchoInputsKnown,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { keepHeldTokenProvenance } from '../../../deployment/reference-provenance-record.js';
// Export names and index errors are template-controlled: print only through the control-byte
// strip.
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import type { StackState } from '../../../types/state.js';
import { stackInstanceIdCarriedFrom } from '../../../types/state.js';
import {
  exportAliasCollisionScrubWarning,
  secretBearingStateKeyWarning,
  secretBearing,
  secretSafeKeyDisplay,
} from '../../../deployment/outputs-export-alias.js';
import { isReadableBag } from '../../../state/malformed-resources-bag.js';
import { renderStateKeyForLine } from './errors.js';
import { saveScrubbedState } from './save-state.js';
import { positionTwinReferences, withObservedTwinsPositioned } from './twin-references.js';
import {
  NESTED_STACK_TYPE,
  type NestedChildScrubInput,
  type NestedChildScrubTarget,
  nestedChildRefusal,
  nestedChildParameters,
  publicParameterTest,
  publicRowParameters,
} from './nested.js';
import {
  allRecordedSecrets,
  redactUnaccountedOutputs,
  planUnnamedOutputDrop,
  knownExportNamesOf,
  addStoredStringLeaves,
  type DroppedOutputReader,
  readConsumerRecords,
  findDroppedOutputReaders,
} from './outputs.js';
import { repairCrossStackReadNames } from './cross-stack-read-names.js';
import { resolvedStackNameOf, stateRecordReader } from '../../../state/nested-stack-name.js';
import { type ScrubStackResult, exportNameDisplayOver } from './stack-result.js';
import type { ScrubStackRewriteInput } from './stack.js';
import {
  planScrubNoEcho,
  scrubMigrationNeedles,
  maskScrubNoEchoOutputs,
  applyScrubNoEcho,
  noEchoFilledRowParameters,
} from './noecho.js';
import { planScrubStoredNoEcho, scrubStoredRecord, storedNoEchoRows } from './noecho-stored.js';
import { maskUnpositionedRecord, planUnpositionedMasks } from './unpositioned.js';

export async function scrubStackRewritePass({
  stack,
  region,
  stateBackend,
  opts,
  logger,
  shownStack,
  nestedInput,
  perResourceSecrets,
  outputSecrets,
  orphanSecrets,
  prePassFindings,
  unverifiableLeaves,
  emitAbandonedScanNotes,
  purgeExaminedHistory,
  loaded,
  state,
  malformedResources,
  malformedResourceRows,
  malformedOutputs,
  malformedOrphans,
  malformedOrphanRows,
  perResourceTemplateProps,
  perResourceResolvedProps,
  outputsTemplateSource,
  conditions,
  templateResources,
  accountedOutputKeys,
  collisions,
  outputsSourceUntrusted,
  everyExportAliasReproduced,
  declaredAliasOf,
  nestedRowParameters,
}: ScrubStackRewriteInput): Promise<ScrubStackResult> {
  for (const [name, exportName] of collisions) {
    logger.warn(exportAliasCollisionScrubWarning(name, exportName, outputSecrets));
  }

  // Keys holding plaintext are reported, never renamed; only `outputSecrets` here, since widening
  // would fail `--fail` builds on findings no scrub can fix.
  const secretBearingKeys: string[] = [];
  for (const key of Object.keys(state.outputs ?? {})) {
    const display = secretSafeKeyDisplay(key, outputSecrets);
    if (!secretBearing(display)) continue;
    secretBearingKeys.push(key);
    logger.warn(secretBearingStateKeyWarning(stack.stackName, display));
  }

  // A leaf now served from `NoEcho` is stored `***`; plaintext still there becomes a needle for a
  // second scrub of that record alone.
  const stackPseudoName = await resolvedStackNameOf(
    stack.stackName,
    state,
    stateRecordReader(stateBackend, region)
  ).catch(() => undefined);
  const pseudoValues: ReadonlyMap<string, string> = new Map([
    ['AWS::Region', region],
    ...(stackPseudoName === undefined ? [] : [['AWS::StackName', stackPseudoName] as const]),
  ]);
  const noEchoPlans = planScrubNoEcho(
    state,
    stack.template,
    perResourceTemplateProps,
    conditions,
    nestedInput?.noEchoParameters ?? [],
    nestedInput?.noEchoConditionalParameters ?? [],
    pseudoValues
  );
  const storedRows = storedNoEchoRows(state.orphans, state.supersededResources);
  const storedNoEcho = planScrubStoredNoEcho(
    state,
    storedRows,
    stack.template,
    noEchoPlans.sources,
    noEchoPlans.needleSources
  );
  const unpositioned = planUnpositionedMasks(
    storedRows,
    storedNoEcho.unverifiable,
    opts,
    logger,
    shownStack
  );

  const nestedChildren: NestedChildScrubTarget[] = [];
  const nestedRowIds = new Set<string>();
  for (const [logicalId, resource] of Object.entries(templateResources)) {
    if (resource?.Type === NESTED_STACK_TYPE) nestedRowIds.add(logicalId);
  }
  for (const [logicalId, record] of Object.entries(state.resources ?? {})) {
    if (record?.resourceType === NESTED_STACK_TYPE) nestedRowIds.add(logicalId);
  }
  for (const logicalId of nestedRowIds) {
    const childStackName = `${stack.stackName}~${logicalId}`;
    const refuse = (cause: string, remedy: string): void => {
      nestedChildren.push({
        logicalId,
        stackName: childStackName,
        refusal: nestedChildRefusal(childStackName, cause, remedy),
      });
    };
    if (templateResources[logicalId]?.Type !== NESTED_STACK_TYPE) {
      refuse(
        `${shownStack}'s template no longer declares the nested-stack row it belongs to, so ` +
          `scrub has no template to learn its secrets from`,
        `Deploying ${shownStack} destroys a nested stack its template dropped, record included.`
      );
      continue;
    }
    if (!Object.hasOwn(state.resources ?? {}, logicalId)) {
      refuse(
        `${shownStack}'s state has no record of the nested-stack row that deploys it, so the ` +
          `parameters it was deployed with are unknown`,
        `Deploy ${shownStack} so it records the row, then re-run ${cdkdRemedy('cdkd scrub')}; if its ` +
          `Condition keeps the row out of the deploy, the child record is left over — ` +
          `remove it with ${cdkdRemedy('cdkd state destroy')}.`
      );
      continue;
    }
    const resolved = nestedRowParameters.get(logicalId);
    const parameters =
      resolved?.complete === true ? nestedChildParameters(resolved.value) : undefined;
    if (parameters === undefined) {
      refuse(
        `the Parameters ${shownStack} passes it could not be resolved to the values a deploy ` +
          `would hand it, so what it inherited is unknown`,
        verboseAwareText(
          `Re-run ${cdkdRemedy('cdkd scrub')} with --verbose to see which value failed to resolve, and fix that.`,
          'The debug output above shows which value failed to resolve; fix that.'
        )
      );
      continue;
    }
    nestedChildren.push({
      logicalId,
      stackName: childStackName,
      input: {
        parameters,
        // Pass the row's OWN secrets bag, as `withCurrentResourceSecrets` binds it on deploy.
        inheritedSecrets: perResourceSecrets.get(logicalId) ?? new Map<string, string>(),
        publicParameters: publicRowParameters(
          templateResources[logicalId]?.Properties,
          publicParameterTest(stack.template, nestedInput)
        ),
        ...((): Pick<NestedChildScrubInput, 'noEchoParameters' | 'noEchoConditionalParameters'> => {
          const filled = noEchoFilledRowParameters(
            templateResources[logicalId]?.Properties,
            noEchoPlans.sources,
            noEchoPlans.needleSources
          );
          return {
            noEchoParameters: filled.names,
            ...(filled.conditional.length > 0 && {
              noEchoConditionalParameters: filled.conditional,
            }),
          };
        })(),
      },
    });
  }

  // Call-time closure; `outputRewrites` is keyed by expression because two expressions can share
  // one plaintext, and the bags keep only one.
  const outputRewrites = new Map<string, string>();
  const resolveRecordedExpressions = (value: unknown): unknown => {
    const plaintextByExpression = new Map<string, string>();
    const bags: RecordedSecretValues[] = [
      outputSecrets,
      ...perResourceSecrets.values(),
      ...orphanSecrets.values(),
    ];
    const pairs: Array<readonly [string, string]> = [
      ...bags.flatMap((bag) =>
        [...bag].map(([plaintext, expression]) => [expression, plaintext] as const)
      ),
      ...outputRewrites,
    ];
    for (const [expression, plaintext] of pairs) {
      if (!plaintextByExpression.has(expression)) plaintextByExpression.set(expression, plaintext);
    }
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') {
        let out = v;
        for (const [expression, plaintext] of plaintextByExpression) {
          if (out.includes(expression)) out = out.split(expression).join(plaintext);
        }
        return out;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v !== null && typeof v === 'object') {
        const out: Record<string, unknown> = nullPrototypeRecord();
        for (const [k, inner] of Object.entries(v as Record<string, unknown>)) {
          out[k] = walk(inner);
        }
        return out;
      }
      return v;
    };
    return walk(value);
  };
  const holdsRecordedPlaintext = (value: unknown): boolean => {
    const needles = new Map([
      ...allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets),
      ...outputSecrets,
    ]);
    return (
      JSON.stringify(redactForState(value, { provenance: 'value-scan', secrets: needles })) !==
      JSON.stringify(value)
    );
  };

  const noEchoPublicTokens: ReadonlySet<string> = new Set([region, stack.stackName]);
  const finishStored = storedRecordFinisher(stack.template, noEchoPublicTokens, stack.stackName);
  const storedInput = <S>(logicalId: string, state: S) => ({
    logicalId,
    state,
    resolved: perResourceResolvedProps.get(logicalId),
    templateProps: perResourceTemplateProps.get(logicalId),
  });
  const finishRepairsAny = (): boolean =>
    [
      ...Object.entries(state.resources ?? {}).map(([logicalId, record]) => ({
        logicalId,
        state: record,
      })),
      ...(state.orphans ?? []),
      ...(Array.isArray(state.supersededResources)
        ? state.supersededResources.filter(isSupersededResourceRecord)
        : []),
    ].some((row) => {
      const stored = storedInput(row.logicalId, row.state);
      return (
        storedNoEchoInputsKnown(row.state, stored) &&
        finishStored(row.state, undefined, stored) !== row.state
      );
    });

  const credentialCopies = maskCreateOnlyCredentialCopiesCounted(state).masked;
  const totalSecrets =
    credentialCopies +
    outputSecrets.size +
    [...perResourceSecrets.values()].reduce((n, m) => n + m.size, 0) +
    // Orphan needles must count, or a stack whose only secret is in an orphan record reports clean
    // without examining it.
    [...orphanSecrets.values()].reduce((n, m) => n + m.size, 0);
  // Sub-floor marks matter even with no needle: they mask reads of short secrets.
  const subFloorEvidence = [
    outputSecrets,
    ...perResourceSecrets.values(),
    ...orphanSecrets.values(),
  ].some(carriesSubFloorEvidence);
  if (
    totalSecrets === 0 &&
    !subFloorEvidence &&
    !noEchoPlans.changesAny &&
    !storedNoEcho.changesAny &&
    unpositioned.masked.size === 0 &&
    !finishRepairsAny()
  ) {
    // Not a blanket "nothing found": `unverifiableReads` and `unverifiableLeaves` can be non-zero
    // with zero needles.
    emitAbandonedScanNotes();
    const zeroSecretPurge = await purgeExaminedHistory(loaded.migrationPending);
    return {
      ...zeroSecretPurge,
      recordsChanged: 0,
      secretsFound: 0,
      secretBearingKeys: secretBearingKeys.length,
      unverifiableReads: prePassFindings.unverifiable.length,
      unverifiableProducerRecords: prePassFindings.damagedProducerRecords.length,
      unverifiableLeaves,
      unrepairedReadNames: 0,
      ...(unpositioned.unverifiable > 0 && {
        unverifiableNoEchoRecords: unpositioned.unverifiable,
      }),
      ...(malformedResources ? { malformedResources } : {}),
      ...(malformedResourceRows ? { malformedResourceRows } : {}),
      ...(malformedOutputs ? { malformedOutputs } : {}),
      ...(malformedOrphans ? { malformedOrphans } : {}),
      ...(malformedOrphanRows ? { malformedOrphanRows } : {}),
      outputs: state.outputs,
      holdsCredential: credentialValueJudgeOf(state),
      exportNameDisplay: exportNameDisplayOver(outputSecrets),
      resolveRecordedExpressions,
      holdsRecordedPlaintext,
      nestedChildren,
    };
  }

  let recordsChanged = 0;
  const newResources: StackState['resources'] = {};
  for (const [logicalId, record] of Object.entries(state.resources ?? {})) {
    const secrets = perResourceSecrets.get(logicalId);
    const templateProps = perResourceTemplateProps.get(logicalId);
    // Template-sourced, cross-generation rules: state may differ in shape, and an existing
    // `{{resolve:}}` token must not be overwritten from today's template.
    const ownSecrets = secrets ?? new Map<string, string>();
    const positioned = templateProps
      ? {
          ...record,
          properties: positionTwinReferences(
            record.properties,
            redactForState(record.properties, {
              provenance: 'template-sourced',
              secrets: ownSecrets,
              source: templateProps,
              generation: 'unproven',
            }),
            templateProps,
            ownSecrets,
            perResourceResolvedProps.get(logicalId)
          ) as typeof record.properties,
        }
      : record;
    // Pass cross-generation rules explicitly: `positioned` now holds TODAY's expressions, which
    // must not rewrite the drift baseline (`drift --revert` pushes it).
    const walked =
      secrets || templateProps
        ? withObservedTwinsPositioned(
            scrubResourceRecord(positioned, ownSecrets, undefined, 'state-cross-generation', {
              properties: 'unproven',
              observed: 'unproven',
              propertiesPositioned: templateProps !== undefined,
            }),
            record,
            templateProps && positioned.properties,
            ownSecrets
          )
        : record;
    // The value scan can mask a template's own public literal; put such leaves back.
    const scrubbed =
      templateProps && record.observedProperties && walked.observedProperties
        ? {
            ...walked,
            observedProperties: keepTemplateLiteralLeaves(
              walked.observedProperties,
              record.observedProperties,
              templateProps,
              ownSecrets
            ) as Record<string, unknown>,
          }
        : walked;
    // Migration needles stay in their own map: never add them to `perResourceSecrets` (stack-wide
    // passes union it) or to the record's own bag.
    const plan = noEchoPlans.byLogicalId.get(logicalId);
    const migrationNeedles = scrubMigrationNeedles(plan, noEchoPublicTokens);
    const migrated =
      migrationNeedles === undefined
        ? scrubbed
        : scrubResourceRecord(scrubbed, migrationNeedles, undefined, 'state-cross-generation', {
            properties: 'unproven',
            observed: 'unproven',
          });
    const rewritten = finishStored(
      withRepeatedPropertiesMasked(
        record,
        keepHeldTokenProvenance(applyScrubNoEcho(migrated, record, plan))
      ),
      new Map([...ownSecrets, ...(migrationNeedles ?? [])]),
      storedInput(logicalId, record)
    );
    const written =
      JSON.stringify(rewritten) === JSON.stringify(record)
        ? rewritten
        : withoutLapsedStaleShapeStamp(rewritten);
    if (JSON.stringify(written) !== JSON.stringify(record)) recordsChanged++;
    newResources[logicalId] = written;
  }

  // Needles need both the record's own derivation and `allRecordedSecrets`: each finds plaintext
  // the other misses.
  const rewriteStoredRecord = <
    R extends { logicalId: string; state: StackState['resources'][string] },
  >(
    key: string,
    row: R
  ): R => {
    const needles = new Map(allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets));
    for (const [plaintext, expression] of orphanSecrets.get(key) ?? []) {
      needles.set(plaintext, expression);
    }
    const stored = storedInput(row.logicalId, row.state);
    const finished = scrubStoredRecord(
      row.state,
      needles,
      storedNoEcho.byKey.get(key),
      noEchoPublicTokens,
      (record, bag) => finishStored(record, bag, stored)
    );
    const scrubbed = unpositioned.masked.has(key)
      ? maskUnpositionedRecord(finished).record
      : finished;
    if (JSON.stringify(scrubbed) === JSON.stringify(row.state)) return row;
    recordsChanged++;
    return { ...row, state: withoutLapsedStaleShapeStamp(scrubbed) };
  };
  const newOrphans = (state.orphans ?? []).map((record, orphanIndex) =>
    rewriteStoredRecord(String(orphanIndex), record)
  );
  const newSuperseded = Array.isArray(state.supersededResources)
    ? state.supersededResources.map((entry, supersededIndex) =>
        isSupersededResourceRecord(entry)
          ? rewriteStoredRecord(`superseded:${supersededIndex}`, entry)
          : entry
      )
    : undefined;
  const { newImports, newOutputReads, unrepairedReadNames, changed } = repairCrossStackReadNames({
    state,
    outputSecrets,
    perResourceSecrets,
    orphanSecrets,
    prePassFindings,
    logger,
    shownStack,
  });
  recordsChanged += changed;

  // Template-sourced, not derived, rules: stored arrays are an older generation, so positional
  // descent would write wrong expressions consumers re-apply.
  const positionedOutputs =
    outputSecrets.size > 0 || carriesSubFloorEvidence(outputSecrets)
      ? redactForState(
          state.outputs,
          outputsSourceUntrusted
            ? { provenance: 'value-scan', secrets: outputSecrets }
            : {
                provenance: 'template-sourced',
                secrets: outputSecrets,
                source: outputsTemplateSource,
                generation: 'unproven',
              }
        )
      : state.outputs;
  const redactedOutputs = redactUnaccountedOutputs(
    positionedOutputs,
    state.outputs,
    accountedOutputKeys,
    // Orphan needles are included on purpose: unaccounted keys are redacted by value.
    allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets)
  );
  const noEchoMaskedOutputs = maskScrubNoEchoOutputs(
    redactedOutputs,
    noEchoPlans.outputKeys,
    new Set(Object.keys(stack.template.Outputs ?? {})),
    declaredAliasOf,
    {
      templateOutputs: stack.template.Outputs ?? {},
      sources: noEchoPlans.sources,
      pseudo: pseudoValues,
    }
  );
  emitAbandonedScanNotes();
  // A stored key the template can't name and no pass rewrote is dropped, unless another stack
  // reads it or readers can't be checked; both are findings.
  let newOutputs = noEchoMaskedOutputs;
  let newExportNames: unknown = state.exportNames;
  let droppedOutputKeys = 0;
  let keptReadOutputKeys = 0;
  let keptAliasOutputKeys = 0;
  let droppedOutputReadersUnverified = false;
  const droppedDisplayCorpus: RecordedSecretValues = new Map();
  const withheldOutputKeys = new Set<string>();
  // Use the NoEcho-masked bag from here: rebuilding from the unmasked one writes plaintext back.
  if (isReadableBag(state.outputs) && isReadableBag(noEchoMaskedOutputs)) {
    const stored = state.outputs as Record<string, unknown>;
    const plan = planUnnamedOutputDrop({
      stored,
      rewritten: noEchoMaskedOutputs as Record<string, unknown>,
      accountedKeys: accountedOutputKeys,
      reportedKeys: new Set(secretBearingKeys),
      exportNames: state.exportNames,
      everyExportAliasReproduced,
    });
    if (plan.drop.length > 0 || plan.keep.length > 0) {
      // Print keys, never values. Mask a key containing any plaintext this run recorded or the
      // stored value of any key in the plan: a key may embed a secret.
      const corpus: RecordedSecretValues = new Map(
        printingCorpusOf(allRecordedSecrets(outputSecrets, perResourceSecrets, orphanSecrets))
      );
      for (const key of [...plan.drop, ...plan.keep]) addStoredStringLeaves(stored[key], corpus);
      for (const [value, expression] of corpus) droppedDisplayCorpus.set(value, expression);
      // Withhold alias-shaped keys: an older binary may have resolved a secret into the name that
      // no corpus here holds.
      const knownExports = knownExportNamesOf(state.exportNames);
      const aliasShaped = (key: string): boolean =>
        (knownExports === undefined || knownExports.has(key)) && /[^A-Za-z0-9]/.test(key);
      for (const key of [...plan.drop, ...plan.keep]) {
        if (aliasShaped(key)) withheldOutputKeys.add(key);
      }
      const shownKeys = (keys: Iterable<string>): string =>
        [...keys]
          .map((key) =>
            aliasShaped(key)
              ? '(name withheld: an export name, which may carry a secret)'
              : renderStateKeyForLine(
                  secretSafeKeyDisplay(key, corpus),
                  'it may contain a stored secret value'
                )
          )
          .join(', ');
      let dropping = new Set(plan.drop);
      if (dropping.size > 0) {
        let readers: DroppedOutputReader[] | undefined;
        try {
          readers = findDroppedOutputReaders(
            stack.stackName,
            region,
            dropping,
            await (opts.readConsumerRecords ?? (() => readConsumerRecords(stateBackend, region)))()
          );
        } catch (err) {
          droppedOutputReadersUnverified = true;
          logger.warn(
            safeMsg`${shownStack}'s template no longer declares output key(s) ${shownKeys(dropping)}, ` +
              `but the other stacks' state could not be read to confirm none of them still ` +
              safeMsg`reads one (${maskSecretsInText(describeAwsFailure(err).detail, corpus)}), ` +
              `so NONE was dropped and this stack is not reported clean. Fix the read and ` +
              safeMsg`re-run ${cdkdRemedy('cdkd scrub')}.`
          );
          dropping = new Set();
        }
        if (readers !== undefined && readers.length > 0) {
          // A read with a redacted name can't be matched to one key, so it keeps them all.
          const read = readers.some((r) => r.key === undefined)
            ? new Set(dropping)
            : new Set(readers.map((r) => r.key!));
          keptReadOutputKeys = read.size;
          const lines = readers.map(
            (r) =>
              safeMsg`${displayStackName(maskSecretsInText(r.consumerStack, corpus))} (${displayIdent(r.consumerRegion)}) ` +
              (r.key === undefined
                ? r.legacy
                  ? `records no ${r.intrinsic} reads (written before cdkd recorded them), so it may read one`
                  : r.damaged
                    ? `reads an entry whose name is not a string (a damaged record), which cannot be compared, via ${r.intrinsic}`
                    : `reads a name stored redacted, which cannot be compared, via ${r.intrinsic}`
                : safeMsg`reads ${shownKeys([r.key])} via ${r.intrinsic}`)
          );
          logger.warn(
            safeMsg`${shownStack}'s template no longer declares output key(s) ${shownKeys(read)}, ` +
              safeMsg`but another stack still reads them: ${lines.join('; ')}. They were NOT ` +
              `dropped, since that read would break, and this stack is not reported clean: ` +
              `a value left beside the references scrub writes can be printed by cdkd diff. ` +
              `Stop the consumer reading it (or declare the output again), or redeploy a ` +
              safeMsg`consumer whose record predates the reads, then re-run ${cdkdRemedy('cdkd scrub')}.`
          );
          dropping = new Set([...dropping].filter((key) => !read.has(key)));
        }
      }
      if (dropping.size > 0) {
        droppedOutputKeys = dropping.size;
        newOutputs = Object.fromEntries(
          Object.entries(noEchoMaskedOutputs as Record<string, unknown>).filter(
            ([key]) => !dropping.has(key)
          )
        );
        if (Array.isArray(state.exportNames)) {
          newExportNames = (state.exportNames as unknown[]).filter(
            (name) => !(typeof name === 'string' && dropping.has(name))
          );
        }
        logger.info(
          safeMsg`${opts.dryRun ? 'Would drop' : 'Dropped'} ${dropping.size} output key(s) from ` +
            safeMsg`${shownStack} that its template no longer declares: ${shownKeys(dropping)}. ` +
            `Their values are not printed: scrub could not identify them as a secret's ` +
            `plaintext, and left beside the references it writes, cdkd diff would print ` +
            `them. A deploy of today's template does not write them either.`
        );
      }
      if (plan.keep.length > 0) {
        keptAliasOutputKeys = plan.keep.length;
        logger.warn(
          safeMsg`${plan.keep.length} output key(s) in ${shownStack} that its template does not ` +
            safeMsg`declare were LEFT as they are: ${shownKeys(plan.keep)}. Each may be a live ` +
            `export alias whose Export.Name this run could not reproduce (scrub resolves ` +
            `with template defaults and takes no --parameters), so it is not dropped. If it ` +
            `is a deleted output's, its value is still stored and cdkd diff can print it, ` +
            safeMsg`so ${shownStack} is not reported clean; deploying it rewrites the outputs.`
        );
      }
    }
  }
  const outputsChanged = JSON.stringify(newOutputs) !== JSON.stringify(state.outputs);
  if (isReadableBag(state.outputs) && isReadableBag(newOutputs)) {
    const before = state.outputs as Record<string, unknown>;
    const after = newOutputs as Record<string, unknown>;
    for (const key of Object.keys(after)) {
      const was = before[key];
      const now = after[key];
      if (
        typeof was === 'string' &&
        typeof now === 'string' &&
        mentionsDynamicReference(now) &&
        !mentionsDynamicReference(was)
      ) {
        outputRewrites.set(now, was);
      }
    }
  }
  if (outputsChanged) recordsChanged++;
  if (credentialCopies > 0) recordsChanged++;

  if (recordsChanged > 0 && !opts.dryRun) {
    // Drop `skippedOutputs`: rewriting stored values can change what outputs resolve to.
    const { skippedOutputs: _droppedByScrub, ...carriedState } = state;
    const nextState: StackState = {
      ...carriedState,
      ...stackInstanceIdCarriedFrom(state),
      resources: newResources,
      ...(state.orphans !== undefined && { orphans: newOrphans }),
      ...(newSuperseded !== undefined && { supersededResources: newSuperseded }),
      ...(newImports !== undefined && { imports: newImports }),
      ...(newOutputReads !== undefined && { outputReads: newOutputReads }),
      // Do not add `outputs: {}` to a record that has none.
      outputs: newOutputs as StackState['outputs'],
      ...(newExportNames !== state.exportNames && { exportNames: newExportNames as string[] }),
      lastModified: Date.now(),
    };
    await saveScrubbedState(stateBackend, stack.stackName, region, nextState, loaded);
  }
  const examinedPurge =
    recordsChanged > 0 ? {} : await purgeExaminedHistory(loaded.migrationPending);

  return {
    ...examinedPurge,
    recordsChanged,
    secretsFound: totalSecrets,
    secretBearingKeys: secretBearingKeys.length,
    droppedOutputKeys,
    keptReadOutputKeys,
    keptAliasOutputKeys,
    ...(droppedOutputReadersUnverified && { droppedOutputReadersUnverified: true as const }),
    unverifiableReads: prePassFindings.unverifiable.length,
    unverifiableProducerRecords: prePassFindings.damagedProducerRecords.length,
    unverifiableLeaves,
    unrepairedReadNames: unrepairedReadNames.length,
    ...(unpositioned.unverifiable > 0 && {
      unverifiableNoEchoRecords: unpositioned.unverifiable,
    }),
    ...(malformedResources ? { malformedResources } : {}),
    ...(malformedOutputs ? { malformedOutputs } : {}),
    ...(malformedOrphans ? { malformedOrphans } : {}),
    ...(malformedOrphanRows ? { malformedOrphanRows } : {}),
    ...(malformedResourceRows ? { malformedResourceRows } : {}),
    // Mask outputs as the save does, so the exports index converges onto `***`.
    outputs: maskCreateOnlyCredentialOutputs(newOutputs),
    holdsCredential: credentialValueJudgeOf(state),
    exportNameDisplay: exportNameDisplayOver(
      outputSecrets,
      droppedDisplayCorpus,
      withheldOutputKeys
    ),
    resolveRecordedExpressions,
    holdsRecordedPlaintext,
    nestedChildren,
  };
}
