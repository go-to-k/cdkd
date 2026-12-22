---
description: cdkd analyzer layer (intrinsic resolution, dependency analysis, DAG)
paths:
  - 'src/analyzer/**'
  - 'src/deployment/intrinsic-resolver/ref-values.ts'
  - 'src/deployment/intrinsic-resolver/refs.ts'
---

# Analyzer

## Intrinsic function resolution

`IntrinsicFunctionResolver` lives in
`src/deployment/intrinsic-function-resolver.ts`, none under `src/analyzer/`; a
new intrinsic extends its `resolveValue()`.

`Ref` resolves to the CFn `Ref` value (`cfnRefValueFromPhysicalId` holds the
exceptions; `refStateLookupFromResource` recovers a few from a STATE KEY). That
lookup's `SECRET_MASK` skip is **OPT-IN**: without an `onMaskedValue` callback
it returns the mask, since the fall-through emits a raw physical id no guard
recognises (a Glue table's is a first-`|` guess). Only `resolveRefValue` (`refs.ts`) opts in, when
`context.redactedAttributeReads` exists, so `deploy` refuses while `diff` /
`scrub` / `import` are unchanged.

## `Condition:` exclusion

`TemplateParser.filterResourcesByCondition` prunes `Condition: false` resources
right after `evaluateConditions`, so later stages see the CFn-effective set. A
pruned resource in state takes the diff's DELETE path; an UNKNOWN condition is
KEPT (absent is not `=== false`).

## Dependency analysis

`DagBuilder` scans `Ref` / `Fn::GetAtt` / `DependsOn` and topologically sorts a
graphlib graph. On top:

- **Role-policy edge** — an IAM policy on a Custom Resource's handler role,
  or on a `ROLE_POLICY_DEPENDENT_TYPES` resource's role (#7652), gets an edge
  to it: nothing runs before the grant. Skipped for a policy the resource
  already reaches (a `DependsOn` chain of `AwsCustomResource`s sharing a
  handler): a cycle CloudFormation lacks.
- **Lambda `VpcConfig` edge** (`lambda-vpc-deps.ts`) — subnets and SGs in
  `VpcConfig` get edges to the Lambda, so the reversed delete removes the
  Lambda first and the async ENI detach finishes before EC2 refuses.
- **WaitCondition signaller edge** (#6704) — every resource referencing a
  `WaitCondition`'s `Handle` gets an edge to it, so a small `--concurrency`
  cannot run the wait before the instance that signals it. Skipped for a
  resource the wait already reaches.
- **Alias `UpdatePolicy` edge** — `--update-policy` only: an alias depends on
  what its `CodeDeployLambdaAliasUpdate` names (#6437).
- **Delete type pairs** (`implicit-delete-deps.ts`: VPC after Subnet) are
  ADVISORY: one closing a cycle is dropped (#7888). Never pair a type any
  resource can depend on (Lambda).
- **Per-resource delete edges** — `IMPLICIT_DELETE_EDGE_KINDS` (a composite
  alarm before the alarms its `AlarmRule` names, a VPC Lambda before its
  `VpcConfig` subnets / SGs, a band alarm before each anomaly detector,
  #8608; an access key before the user its RECORDED (resolved) `UserName` names, #8902;
  a literal one is also a create edge in `dag-builder.ts` and a recorded dependency), each
  cycle-safe.
- **CDK-defensive `DependsOn` relaxation, default ON**
  (`cdk-defensive-deps.ts`) — an allowlist of type pairs CDK adds defensively
  for VPC-Lambda egress; `--no-aggressive-vpc-parallel` opts out. Only
  allowlisted pairs drop.
