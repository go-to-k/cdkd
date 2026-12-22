export type ReplacementEvidenceKind =
  | 'cfn-measured'
  | 'cfn-handler'
  | 'cfn-docs'
  | 'aws-api'
  | 'cc-measured'
  | 'element-refused'
  | 'cannot-probe'
  | 'schema-nested'
  | 'deviation'
  | 'single-value'
  | 'refused'
  | 'open-divergence';

export type ReplacementVerdict = 'replace' | 'update' | 'conditional' | 'nested';

export interface ReplacementEvidence {
  readonly unmeasurable?: string;
  readonly verdict: ReplacementVerdict;
  readonly kind: ReplacementEvidenceKind;
  readonly refs: readonly number[];
  /**
   * While the name is kept, CloudFormation's replacement fails and loses no data; the refusal says
   * so.
   */
  readonly cfnKeepsName?: string;
}

const row =
  (verdict: ReplacementVerdict) =>
  (kind: ReplacementEvidenceKind, ...refs: number[]): ReplacementEvidence => ({
    verdict,
    kind,
    refs,
  });
export const unmeasurable = (why: string, ...refs: number[]): ReplacementEvidence => ({
  verdict: 'update',
  kind: 'cfn-docs',
  refs: [...refs, 7048],
  unmeasurable: why,
});
export const cannotProbe = (why: string, ...refs: number[]): ReplacementEvidence => ({
  verdict: 'update',
  kind: 'cannot-probe',
  refs: [...refs, 7083],
  unmeasurable: why,
});
export const replace = row('replace');
export const update = row('update');
export const conditional = row('conditional');
export const nested = row('nested');
