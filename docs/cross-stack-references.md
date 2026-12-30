---
title: "Use Another Stack's Outputs"
description: "How cdkd resolves Fn::ImportValue and Fn::GetStackOutput: values come from cdkd's state rather than CloudFormation, so a cross-account role needs S3 access, cdkd itself refuses a producer's destroy or a deploy that would change an imported export, and a CloudFormation-managed producer can still be read."
---

# Use Another Stack's Outputs

cdkd supports both cross-stack intrinsics CloudFormation has, with the same
meaning, so a CDK app's references within one account work unchanged:

- **`Fn::ImportValue`** is a strong reference. While a consumer imports from
  the producer, the producer cannot be destroyed, and a deploy cannot change
  or remove the exports the consumer imports.
- **`Fn::GetStackOutput`** is a weak reference. Nothing protects the producer,
  and it can read from another region or another account.

```text diagram=guide-cross-stack
                      Producer stack
                     publishes outputs
               │                          │
        Fn::ImportValue           Fn::GetStackOutput
               ▼                          ▼
        Strong reference           Weak reference
        cdkd records the import    the producer can be destroyed
        destroying the producer,   at any time; the consumer then
        or changing what it        fails the next time it resolves
        imports, is refused        the value
```

AWS documents the two intrinsics in
[Fn::ImportValue](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/intrinsic-function-reference-importvalue.html)
and
[Fn::GetStackOutput](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/intrinsic-function-reference-getstackoutput.html).
This page covers what is different because cdkd, not CloudFormation, holds
the outputs.

## What is different in cdkd

| | CloudFormation | cdkd |
| --- | --- | --- |
| Where a value is read from | The stack's exports and outputs in CloudFormation | The producer's state record in cdkd's state bucket |
| What a cross-account `RoleArn` needs | `cloudformation:DescribeStacks` | Read access to the producer account's cdkd state bucket |
| A cross-account reference CDK generates for you | Read through the role CDK generates | Read through the producer account's CDK lookup role |
| Who refuses a producer's destroy, or a deploy that changes or removes an imported export | CloudFormation | cdkd, from the imports it recorded in each consumer's state |
| A producer the other engine manages | Not readable | Readable from CloudFormation, as a weak reference |

Each row is explained below.

## Which reference your CDK app gets

cdkd deploys the template your CDK app synthesizes, so the CDK app decides
which kind a reference is. When you pass one stack's attribute to another
stack in the same account and region, CDK generates a strong
`Fn::ImportValue`; that is CDK's default. Set the feature flag
`@aws-cdk/core:defaultCrossStackReferences` to `weak` in `cdk.json` and CDK
generates `Fn::GetStackOutput` instead. `cdk.Fn.getStackOutput()` writes a
weak reference explicitly, whatever the flag says.

## A refused destroy

When a consumer deploys, cdkd records each `Fn::ImportValue` in the
consumer's state. `cdkd destroy` of the producer reads those records and
refuses while any consumer still imports:

```text
Cannot destroy stack 'ProducerStack' (us-east-1): the following stacks still import its outputs via Fn::ImportValue:
  - ConsumerStack (us-east-1): imports export 'BucketArn'

This matches CloudFormation's strong-reference semantics — exports are
protected as long as a consumer references them.

To proceed:
  1. Destroy the consumer first: cdkd destroy '<consumer-stack>'
  2. Or remove the Fn::ImportValue from the consumer's template
     (e.g. inline the value, or refactor) and re-deploy the consumer,
     then retry this destroy.

Note: cdkd's Fn::GetStackOutput intrinsic is a weak alternative that
does NOT protect the producer — use it when you intentionally want
the producer to be deletable independently of consumers.
```

The command exits `2` and deletes nothing. There are two ways forward.

A consumer whose first deploy failed and was rolled back holds nothing, so it
does not count, although its state record still lists the import. It counts
again if it, or a nested stack in it, kept anything: a resource, an orphaned
or superseded copy, an output, or an operation its rollback still has to
revert or look up. It also counts while a deploy holds its lock, and when no
rollback journal shows that its first deploy failed and was rolled back
(earlier versions did not always leave one), or when it had created an EFS, FSx
or CloudFront origin access identity resource: destroy such a consumer first. A
first deploy that failed under `--no-rollback` keeps counting until it is
rolled back or destroyed, as in CloudFormation.

### Destroy the consumer first

```bash
cdkd destroy ConsumerStack
cdkd destroy ProducerStack    # now succeeds
```

### Remove the reference, then redeploy the consumer

```ts
// Before
new lambda.Function(this, 'Handler', {
  // ...
  environment: { BUCKET_ARN: cdk.Fn.importValue('BucketArn') },
});

// After: inline the value, or switch to Fn.getStackOutput
new lambda.Function(this, 'Handler', {
  // ...
  environment: { BUCKET_ARN: 'arn:aws:s3:::known-bucket' },
});
```

```bash
cdkd deploy ConsumerStack     # the consumer no longer records the import
cdkd destroy ProducerStack    # now succeeds
```

Inlining the same value works even when no resource needs an update. For
that shortcut, cdkd must be able to rule out the old import in the consumer's
template. For example, an unresolved import name, a nested stack or a
cross-region reference can keep the producer protected until a successful
consumer deploy with resource changes. This can also happen after a resource
was removed, renamed or moved, or on an older stack without an instance ID.
After a move, deploy the destination first so it records the imports it uses.

### Do not use `cdkd state orphan` for this

`cdkd state orphan ConsumerStack` would also clear the refusal, but at too
high a cost. It removes the consumer from cdkd's state entirely, so cdkd
stops tracking every resource in that stack, only to break one reference.
Use one of the two ways above.

## A refused deploy

cdkd also refuses a producer deploy that would change or remove an export a
consumer still imports, as CloudFormation refuses it. An export changes when
the deploy replaces, deletes or newly creates the resource its output reads,
or reads an attribute the deploy's update may move, or when the output's value
resolves differently. It is removed when no output declares it any more. The
refusal comes before any resource change and the command exits `1`:

```text
Cannot deploy stack 'ProducerStack' (us-east-1): this deploy would change or remove exports that other stacks may still import via Fn::ImportValue.
  - ConsumerStack (us-east-1): imports export 'ProducerStack:ExportsOutputFnGetAttQueueArn', which this deploy would change
```

An export that reads an output of a nested stack the deploy updates is judged by
that nested stack's own plan: an edit inside it that leaves the output's value
alone goes through. It is still refused when cdkd cannot tell before the deploy,
for example when the output reads a custom resource the nested stack updates,
when it reads an attribute another resource can move (an instance's `PublicIp`,
which an Elastic IP takes over),
when the nested stack is passed a value the same deploy creates or changes, when
it reads Parameter Store while the deploy changes something else, when a
`{{resolve:...}}` reference is involved, when state holds the output only as a
mask, or under `--replace`. Deploy the importing stacks in the same run then. If the
value does change although the plan kept it, the deploy warns, naming the export
and the importing stacks.

An export that reads a custom resource the deploy updates in place is checked
after that update instead, as CloudFormation checks it: only the handler knows
what it returns. This applies only when the deploy deletes and replaces nothing
and updates no nested stack; otherwise the export is refused up front, before
anything is changed, because a later refusal could not restore what was
deleted. If the handler returns the published value, the deploy goes
through. If the value changed, the deploy fails with the same refusal and is
rolled back, which re-runs the handler with the previous properties. Under
`--no-rollback` the update stays; `cdkd rollback` reverts it. `--dry-run` runs no handler, so it
cannot report this case.

An export of an attribute cdkd has no record of being fixed or moving, such as
one of a private registry type, is not refused up front for that reason. Its value
is compared after the update, unless state holds it only as a mask. A changed
value fails the deploy in the same way. When the deploy cannot be rolled back
cleanly (it also deletes something, replaces or may replace something, or changes
a nested stack, or runs with `--replace` or `--force-stateful-recreation`), it is
a warning naming the export and the importing stacks instead: deploy those again
to pass the new value on.

Without the refusal, the consumer would keep a value naming a resource the
deploy had deleted. `cdkd drift` cannot see that, because the consumer still
matches its own state.

A consumer deployed in the same run is not refused when the run deploys it
after the producer, so it picks up the new value. With CDK's references it
does, so these go through:

```bash
cdkd deploy ProducerStack ConsumerStack
cdkd deploy --all
```

The same holds when the import is in a nested stack of the consumer, which
deploys with it. If the deploy leaves that nested stack as it was, the old copy
is kept as for a consumer that did not deploy. An `Fn::ImportValue` name in a nested stack's template orders
nothing by itself: CDK's references add the dependency, and a hand-written
import needs `addDependency`.

cdkd orders a consumer after a producer when the consumer depends on it
(`addDependency`), or when the `Fn::ImportValue` name matches the producer's
`Export.Name`. Either name may be a literal, or an `Fn::Sub` / `Fn::Join` over
parameter defaults, `AWS::StackName`, and `AWS::Region` of a stack with an
explicit env. When either name is computed, only an import in the properties
of a resource with no `Condition`, outside `Fn::If`, orders the pair; the
export's output must have no `Condition`; and the name must leave one producer
once cdkd prefers producers in the consumer's region. A name that needs anything else (an attribute, an SSM parameter, a
dynamic reference, `AWS::AccountId`, the region of an env-agnostic stack) gives
no order. A consumer
of the run that nothing orders after the producer would deploy at the same time
and could keep the old value, so the deploy refuses it as it refuses one
outside the run, adding `(it deploys in this run, but nothing orders it after
this stack)` to its line.

That leaves the case where the consumer drops its reference and the
producer drops the resource in the same change, which CloudFormation cannot
deploy in one step: a consumer whose template no longer imports the export is
not refused, ordered or not. That holds only when cdkd can read every import
name left in the consumer's template, and the consumer has no nested stacks;
otherwise it may still import the export, and an unordered one is refused. If the consumer's own deploy then fails, it keeps the old
value until you deploy it again. Otherwise, remove the `Fn::ImportValue` from
the consumer and deploy it first, as for a refused destroy.

When the producer replaces a resource (a renamed queue an export names), it
keeps the old copy until every stack of the run that imports its outputs has
deployed, and deletes it then. This holds every old copy the producer's deploy
would delete, not only the ones an export names. If one of those stacks
fails, is cancelled or never runs, its rollback (or its unchanged state) may
still name an old copy, so cdkd keeps them, says so in one line, and records
them in the producer's state. A later deploy deletes a kept copy only once no
stack importing the producer's outputs names it in its records any more: a
deploy of the producer alone keeps it, and says which stack still uses it,
while the consumer stays rolled back. The next deploy of both stacks deletes
it. Checking costs that deploy one read of every stack's state, made only
while such a copy is kept. `cdkd diff` and `--require-approval` count the copy as
that deploy does: kept, naming the stack that uses it, when that stack is
outside the deploy's run (the stacks named plus their dependencies), and
deleted when it is in it.

`cdkd diff ConsumerStack` includes the producer and previews the same run: the consumer
reads the export as the producer's deploy will publish it, shown as
`(known after deploy)` when it comes from a resource the producer creates or
replaces, or from an attribute an in-place update of the producer can change
(an SSM parameter's `Value`, a launch template's `LatestVersionNumber`, a
custom resource's data) or that a sibling's change moves (an Elastic IP
association moving an instance's `PublicIp`), as a reader of that attribute in
the producer itself is marked `[attribute propagated]`. So `--fail-on
destructive` and `--fail-on broadening` see a consumer resource the new value
replaces, or an IAM statement it widens. With `-e`, the
diff of the consumer reads the producer's current state.

When the consumer depends on the producer, an import of an export the
producer's deploy removes, or an `Fn::GetStackOutput` of an output it removes,
is shown unresolved, and the diff warns that the deploy fails on it. An export
another stack also publishes still resolves.

An export a nested stack publishes is previewed for a stack that depends on the
nested stack's parent, with `--recursive` or `--fail-on destructive` /
`broadening`, which walk nested stacks. So are the SSM parameters below.

A stack whose state cannot be read might import the export, so cdkd refuses
in that case too and names the stack.

A deploy reads the other stacks' state to find consumers only when it changes
or removes one of the stack's exports, so the everyday deploy does not pay for
the check.

### Values handed over through SSM

A value one stack writes to an `AWS::SSM::Parameter` and another reads by name,
with `ssm.StringParameter.valueForStringParameter` or a
`{{resolve:ssm:...}}` reference, is previewed the same way, if the reader
depends on the writer:

```typescript
readerStack.addDependency(writerStack);
```

| What the writer's deploy does to the parameter | The reader in the diff |
| --- | --- |
| Writes a value the diff can compute | Reads the new value |
| Writes a value only the deploy knows, or a secret one | `(known after deploy)` |
| Runs a custom resource that may write it (`AwsCustomResource` with `putParameter`) | `(known after deploy)` |
| Deletes or renames it | A warning that the deploy fails to read it. For a template parameter, exit code `3`, unless another resource of the run may still write it |

Without that dependency the deploy may run both stacks at the same time, and
nothing decides which value the reader gets, so the diff reads the value AWS
holds. The same goes for a parameter of another account. A reference that pins a
version (`{{resolve:ssm:/name:3}}`) keeps naming that version.

## Reading from another account

> [!WARNING]
> For a producer in another account, CDK synthesizes `Fn::GetStackOutput`
> with a `RoleArn` naming a role it adds to the producer stack. That role
> trusts only the consumer account's CloudFormation execution role and allows
> only `cloudformation:DescribeStacks`, so cdkd cannot use it. cdkd recognizes
> the reference and reads the producer's state through the producer account's
> CDK lookup role instead, which needs two things:
>
> - The producer account bootstrapped with
>   `cdk bootstrap --trust-for-lookup <consumer-account>` (or `--trust`), so
>   the identity running cdkd can assume the lookup role.
> - The consumer account CDK-bootstrapped too: the generated role trusts the
>   consumer's CloudFormation execution role, and IAM refuses a trust policy
>   naming a role that does not exist (`MalformedPolicyDocument: Invalid
>   principal in policy`), so deploying the producer needs that role to exist.
>
> When the lookup role cannot be used, cdkd refuses the reference and names
> both remedies: bootstrap as above, or write the reference yourself with
> `cdk.Fn.getStackOutput()`, naming a role set up as below. cdkd never reads
> it with its own credentials.

`Fn::GetStackOutput` with a `RoleArn` reads the producer's output from cdkd's
state in the producer's account, not from CloudFormation. cdkd assumes the
role and reads the producer account's state bucket, `cdkd-state-<accountId>`:

```ts
const vpcId = cdk.Fn.getStackOutput(
  'PlatformVpc',
  'SharedVpcId',
  'us-east-1',
  'arn:aws:iam::111122223333:role/cdkd-state-reader',
);
```

Three rules apply:

- The role needs `s3:GetBucketLocation` on the producer's state bucket and
  `s3:GetObject` on the state files in it, and its trust policy must allow
  the identity that runs cdkd. A role made for CloudFormation's
  `cloudformation:DescribeStacks` is not enough. The policy to attach is
  under [IAM permissions](cross-stack-internals.md#iam-permissions).
- The `RoleArn` must be a literal string. cdkd rejects a `Ref` or `Fn::Sub`
  there, and accepts CDK's own `Fn::Join` form only for the reference CDK
  generates.
- cdkd refuses to read an output that holds a secret this way. Export the
  secret's ARN instead, and resolve the secret in the consumer.

A read from another region in the same account needs no role: cdkd reads the
producer's record for that region from the same state bucket.

## A producer managed by CloudFormation

Both kinds of reference can also read from a stack that CloudFormation
manages. When cdkd finds no matching value in its own state, it asks
CloudFormation: `ListExports` for `Fn::ImportValue`, and the stack's outputs
for `Fn::GetStackOutput`. For `Fn::ImportValue` it also asks before it takes
an export from another region, as CloudFormation binds the export of the
consumer's own region. This works within one account only. A read with a
`RoleArn` never asks CloudFormation.

A value found this way is always a weak reference, even when the consumer
uses `Fn::ImportValue`, because cdkd cannot protect a producer it does not
manage. `--no-cfn-fallback` on `cdkd deploy` and `cdkd diff` turns the
CloudFormation lookup off. [Run Beside CloudFormation](mixed-estates.md)
covers this case in full.

## Export names and output names share one namespace

In cdkd, the export names and the output names of one stack share one
namespace. If one output's export name equals another output's name in the
same stack, cdkd skips the export and keeps the output. It prints a warning
when the producer deploys.

## Related

- [Read Stack Outputs](stack-outputs.md): declaring the values a consumer reads
- [Run Beside CloudFormation](mixed-estates.md): consuming a CloudFormation-managed
  producer
- [Cross-stack reference internals](cross-stack-internals.md): how
  references are resolved and checked, for contributors
- [`cdkd destroy`](cli-destroy.md): the other things that stop a destroy
