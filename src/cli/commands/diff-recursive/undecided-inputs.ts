import { movedValueReader, type MovedInputs } from '../../../analyzer/cross-stack-preview.js';
import type { DiffCalculator } from '../../../analyzer/diff-calculator.js';
import {
  calculatorOverUndecided,
  markMovedProviderReplacements,
  markUndecidedReplacements,
  mayLeaveWith,
} from '../../../analyzer/undecided-gates.js';
import type { ResourceChange, StackState } from '../../../types/state.js';
import type { ComputeStackDiffOptions, ParentRowInputs, StackDiffResult } from './types.js';
import { childParametersReading } from './child-parameters.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../types/resource.js';
import {
  conditionsWithout,
  parametersOverResolvedText,
  unknownConditionNames,
  warnConditionsOverResolvedText,
  warnMovedConditions,
} from './parameters-conditions.js';

export interface UndecidedInputs {
  /** The inputs whose value, or verdict, only the deploy knows. */
  movedInputs: MovedInputs | undefined;
  /** Whether a template value reads an unread parameter or an undecided condition. */
  readsUndecided: ((value: unknown) => boolean) | undefined;
  calculatorOver: (calculator: DiffCalculator) => DiffCalculator;
  /** The outputs that depend on some such value, but for the `shown` ones. */
  outputsBeside: (shown: ReadonlyArray<{ name: string }>) => string[];
  /** Marks each property change that replaces the resource only by some such value. */
  markReplacements: (
    changes: ReadonlyMap<string, ResourceChange>,
    calculator: DiffCalculator
  ) => void;
  /** Without an undecided one, as for a condition that could not be evaluated at all. */
  conditions: Record<string, boolean> | undefined;
  /** Keeps every resource behind an undecided condition. */
  effectiveTemplate: CloudFormationTemplate;
}

export async function undecidedInputsOf(args: {
  template: CloudFormationTemplate;
  stackName: string;
  options: Parameters<typeof parametersOverResolvedText>[0] &
    Pick<ComputeStackDiffOptions, 'replaceResources'>;
  /** Parameters fed by a value that the parent's or an earlier stack's deploy moves. */
  moved: Iterable<string>;
  bound: {
    /** Parameters this diff could not bind, for a stack the deploy binds. */
    unread: ReadonlySet<string>;
    /** Conditions without a verdict to trust, whatever their parameters hold. */
    undecided: ReadonlySet<string>;
    /** Conditions without a verdict of this diff's own or a recorded one. */
    stillUnknown: string[];
    /** Conditions whose verdict the deploy may still change. */
    unsettledConditions: ReadonlySet<string>;
    conditions: Record<string, boolean> | undefined;
    effectiveTemplate: CloudFormationTemplate;
    pruneBy: (conditions: Record<string, boolean>) => Promise<CloudFormationTemplate>;
  };
  isDeployed: boolean;
}): Promise<UndecidedInputs> {
  const { template, stackName, bound, isDeployed } = args;
  const { conditions, effectiveTemplate } = bound;
  if (isDeployed) {
    const resolvedText = parametersOverResolvedText(args.options);
    warnConditionsOverResolvedText(template, bound.stillUnknown, resolvedText, stackName);
  }
  const parameters = new Set([...args.moved, ...bound.unread]);
  const names = unknownConditionNames(template, parameters, bound.undecided);
  if (parameters.size === 0 && names.size === 0) {
    return {
      movedInputs: undefined,
      readsUndecided: undefined,
      calculatorOver: (calculator) => calculator,
      outputsBeside: () => [],
      markReplacements: (changes) =>
        markMovedProviderReplacements(
          changes,
          template,
          movedValueReader({
            changes,
            template,
            ...(conditions && { settledConditions: conditions }),
          })
        ),
      conditions,
      effectiveTemplate,
    };
  }
  if (isDeployed) warnMovedConditions(template, names, stackName);
  const movedInputs = { parameters, conditions: names };
  const settled =
    conditions &&
    conditionsWithout(conditions, (name) => names.has(name) || bound.unsettledConditions.has(name));
  const reader = (
    inputs: MovedInputs,
    changes: ReadonlyMap<string, ResourceChange> = new Map()
  ): ((value: unknown) => boolean) =>
    movedValueReader({
      changes,
      template,
      movedInputs: inputs,
      ...(settled && { settledConditions: settled }),
    });
  const readsUndecided =
    bound.unread.size === 0 && names.size === 0
      ? undefined
      : reader({ parameters: bound.unread, conditions: names });
  const readsMoved = reader(movedInputs);
  const reads = readsUndecided ?? ((): boolean => false);
  const over = {
    movedInputs,
    readsUndecided,
    calculatorOver: (calculator: DiffCalculator) =>
      calculatorOverUndecided(calculator, reads, readsMoved),
    outputsBeside: (shown: ReadonlyArray<{ name: string }>) =>
      undecidedOutputsOf(template, settled, movedInputs, readsUndecided, shown),
    markReplacements: (
      changes: ReadonlyMap<string, ResourceChange>,
      { replacementRules }: DiffCalculator
    ): void => {
      markMovedProviderReplacements(changes, template, reader(movedInputs, changes));
      markUndecidedReplacements(
        changes,
        template,
        replacementRules,
        reads,
        readsMoved,
        args.options.replaceResources
      );
    },
  };
  if (conditions === undefined || !Object.keys(conditions).some((name) => names.has(name))) {
    return { ...over, conditions, effectiveTemplate };
  }
  const decided = conditionsWithout(conditions, (name) => names.has(name));
  return { ...over, conditions: decided, effectiveTemplate: await bound.pruneBy(decided) };
}

/** What a nested stack is told about its row. */
export function parentRowInputs(
  logicalId: string,
  row: TemplateResource,
  { undecidedGates, readsUndecided }: Pick<StackDiffResult, 'undecidedGates' | 'readsUndecided'>,
  state: StackState,
  { unprovenRows }: { unprovenRows: ReadonlySet<string> }
): Pick<ParentRowInputs, 'mayRun' | 'undecided' | 'unread' | 'record'> {
  return {
    record: state.resources[logicalId],
    mayRun: unprovenRows.has(logicalId),
    undecided: mayLeaveWith(logicalId, undecidedGates, state),
    ...(readsUndecided && { unread: childParametersReading(row, readsUndecided) }),
  };
}

/** What is undecided now stays so in a comparison over other bindings: a guess may hide a change. */
export function undecidedAs<
  T extends { unread: ReadonlySet<string>; undecided: ReadonlySet<string> },
>(other: T, { unread, undecided }: Pick<T, 'unread' | 'undecided'>): T {
  return { ...other, unread, undecided };
}

/** An output whose export name reads such a value takes its whole section out of the diff. */
function undecidedOutputsOf(
  template: CloudFormationTemplate,
  conditions: Readonly<Record<string, boolean>> | undefined,
  movedInputs: MovedInputs | undefined,
  readsUndecided: ((value: unknown) => boolean) | undefined,
  shown: ReadonlyArray<{ name: string }>
): string[] {
  if (readsUndecided === undefined) return [];
  const listed = new Set(shown.map(({ name }) => name));
  return Object.entries(template.Outputs ?? {})
    .filter(([name, output]) => {
      const { Condition, Value, Export } = output as unknown as Record<string, unknown>;
      return (
        !listed.has(name) &&
        !(typeof Condition === 'string' && conditions?.[Condition] === false) &&
        ((typeof Condition === 'string' && movedInputs?.conditions.has(Condition) === true) ||
          readsUndecided(Value) ||
          readsUndecided(Export))
      );
    })
    .map(([name]) => name);
}
