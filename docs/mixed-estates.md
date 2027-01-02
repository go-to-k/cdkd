---
title: Run Beside CloudFormation
description: "A stack deployed with cdkd can read the outputs of a stack CloudFormation still manages, with no change to that stack, through a CloudFormation fallback for Fn::ImportValue and Fn::GetStackOutput."
---

# Run Beside CloudFormation

A mixed estate is an AWS account where some stacks are deployed with
`cdk deploy`, through CloudFormation, and others with cdkd. A common split
keeps shared infrastructure such as the VPC, domains and IAM on the AWS CDK
CLI, and uses cdkd for the dev and test application stacks you redeploy
often.

In such an account, a cdkd stack can read the outputs of a stack that
CloudFormation manages. You change nothing on the CloudFormation side, and
you write the same CDK code you would write between two CloudFormation
stacks.

## Example: use a shared VPC

`SharedStack` stays on CloudFormation and exports the VPC's ID. It is the
**producer**, the stack that publishes a value:

```ts
// SharedStack, deployed with `cdk deploy`
new cdk.CfnOutput(this, 'SharedVpcId', {
  value: vpc.vpcId,
  exportName: 'SharedVpcId',
});
```

`AppStack` imports the value and is deployed with cdkd. It is the
**consumer**:

```ts
// AppStack, deployed with `cdkd deploy`
const vpcId = cdk.Fn.importValue('SharedVpcId');
```

Deploy each stack with its own tool:

```bash
cdk deploy SharedStack
cdkd deploy AppStack
```

## Both stacks in one CDK app

`cdkd deploy AppStack` also deploys the stacks `AppStack` depends on, when they
are in the same app. A stack CloudFormation manages is the exception: cdkd
leaves it alone and prints a line that says so.

```text
SharedStack (us-east-1) stays with CloudFormation, which manages it: ...
```

This applies to a stack that meets all three conditions:

- It is only added as a dependency. You did not name it, and `--all` did not
  select it.
- cdkd holds nothing of it: it has no cdkd state, or only the empty record that
  a rolled-back first deploy leaves.
- CloudFormation has it in that stack's region, and the stack was created
  successfully or is being created.

`cdkd diff AppStack` and `cdkd validate AppStack` leave it out in the same way.

The stacks that only `SharedStack` depends on are left alone too. Deploy
`SharedStack` with `cdk deploy` before `AppStack` when both change.

> [!WARNING]
> `cdkd deploy SharedStack` and `cdkd deploy --all` still deploy it with cdkd,
> which creates a second copy of its resources. The stacks that import from it
> then read the copy's values. To move the stack to cdkd without a copy, use
> [`cdkd import --migrate-from-cloudformation`](import.md).

If cdkd cannot ask CloudFormation, it prints a warning and deploys the
dependency. Pass `-e` to deploy only the stacks you name.

### What an unfinished deploy left

The line can add that an earlier `cdkd deploy` of the producer may not have
finished. Its run history shows what that deploy started:

```bash
cdkd events SharedStack                  # find the run
cdkd events SharedStack --run '<runId>'
```

Look for a create with no outcome, or one the rollback did not undo, also in a
nested stack. A run that was killed can miss its last two seconds. Before you
delete a resource by hand, check that it is not CloudFormation's own. Repeat the command for each nested
stack it lists:

```bash
aws cloudformation list-stack-resources --stack-name SharedStack
```

> [!WARNING]
> Do not run `cdkd deploy SharedStack` to clean up. It makes a second copy of
> the stack's resources.

### If cdkd already made a second copy

An older cdkd deployed the producer whenever a consumer needed it. You have a
second copy when both of these answer for the same stack:

```bash
cdkd state resources SharedStack
aws cloudformation describe-stacks --stack-name SharedStack
```

The consumers cdkd deployed read the copy's values, and go on doing so while
cdkd has state for the producer. Free them before you destroy the copy:

- `cdkd destroy SharedStack` also destroys every deployed stack that declares a
  dependency on it, which the CDK adds when one stack uses a value of another.
- `cdkd destroy SharedStack -e` destroys only the copy, and is refused while a
  consumer still imports from it with `Fn::ImportValue`.

If the consumer can be deleted and created again, destroy both. This also takes
every other deployed stack that declares a dependency on either; the command
lists them before it asks. Deploy those again too.

```bash
cdkd destroy AppStack SharedStack   # deletes the consumer, then cdkd's copy
cdkd deploy AppStack                # reads CloudFormation's values
```

To keep the consumer's resources:

1. In the CDK code of `AppStack`, replace each value it takes from
   `SharedStack` with the literal value of CloudFormation's stack, from
   `Outputs` in the `describe-stacks` answer.
2. Run `cdkd deploy AppStack -e`. The consumer now uses CloudFormation's
   resources, and its state no longer imports from the copy.
3. Run `cdkd destroy SharedStack -e`. It deletes only the copy. Without `-e` it
   would delete `AppStack` too. Free every other consumer the same way first.
4. Restore the CDK code and run `cdkd deploy AppStack`. It reads the same
   values from CloudFormation.

> [!WARNING]
> Data written to the copy, such as messages in a queue or rows in a table, is
> deleted with it. Move it before you destroy the copy. A change of value can
> also replace a consumer's resource: check with `cdkd diff AppStack`.

## How cdkd finds the value

cdkd looks for the value in its own state first, and asks CloudFormation only
when it is not there, or when the producer's record holds nothing:

```text diagram=guide-mixed-estates
  Fn::ImportValue / Fn::GetStackOutput in a stack cdkd deploys
        │
        ▼
  cdkd state                  found: the value is used
        │ not found
        ▼
  CloudFormation              found: the value is used, as a weak
    ListExports               reference recorded under the
    DescribeStacks            CloudFormation stack's name
        │ not found
        ▼
  The deploy fails: not found
```

The CloudFormation lookup depends on how the consumer refers to the value.
For `Fn::ImportValue`, which is what `cdk.Fn.importValue` produces, cdkd
calls `ListExports`. For `Fn::GetStackOutput`, which reads an output by stack
name, cdkd reads the stack's outputs with `DescribeStacks`.
[Use Another Stack's Outputs](cross-stack-references.md) explains both.

cdkd resolves each reference separately. One stack can therefore read some
values from stacks cdkd deployed and others from CloudFormation stacks. If a
cdkd stack and a CloudFormation stack export the same name in one region, cdkd
uses the one from the cdkd stack. A CloudFormation export in the consumer's
region still outranks a cdkd export of another region.

## Nothing protects the CloudFormation producer

> [!WARNING]
> You can delete a CloudFormation producer while cdkd stacks still read from
> it, and nothing stops you. The consumer then fails the next time it
> resolves the value. Check for cdkd consumers before you delete a producer.

Between two CloudFormation stacks, CloudFormation refuses to delete a stack
whose export is in use. That protection does not reach a cdkd consumer:
CloudFormation cannot see stacks that cdkd deployed. cdkd records the read in
the consumer's state, under the CloudFormation stack's name, but it has no say
over a delete that CloudFormation runs. A reference that nothing protects like
this is called a weak reference.

The record matters once the producer moves to cdkd. After
`cdkd import <producer> --migrate-from-cloudformation`, which keeps the stack's
name, `cdkd destroy <producer>` and `cdkd state destroy <producer>` refuse
while the consumer still reads the export through `Fn::ImportValue`, as for a
producer cdkd deployed. An export declared in a nested stack of the producer
is recorded under the name its migrated record takes, `<producer>~<logicalId>`,
so it is protected the same way. A producer an older cdkd imported, whose
record lists no exports, is protected after its first `cdkd deploy` or a new
import.

## Edge cases

### The deploy role lacks CloudFormation permissions

The credentials that deploy the consumer need `cloudformation:ListExports`
and `cloudformation:DescribeStacks`. Without them, cdkd prints a warning and
then fails with the same not-found error it gives for a value that does not
exist. Without `cloudformation:DescribeStacks`, cdkd also cannot tell that a
dependency in the same app is managed by CloudFormation, and deploys it. A
value read from a nested stack also needs `cloudformation:DescribeStackResources`
on its parent, to learn the record name, and `cloudformation:ListStackResources`
when the nested stack is past the parent's first 100 resources. Without them, cdkd warns and records the
nested stack's own CloudFormation name, which no migrated record carries.

### The producer is in another account

`Fn::GetStackOutput` with a `RoleArn` reads cdkd's state in the producer's
account. It never asks CloudFormation, so the producer in that account must
be a cdkd stack.

### A stack you moved to CloudFormation with `cdkd export`

After you export a cdkd stack to CloudFormation, the stacks that consume its
outputs keep working. They now find the values through the CloudFormation
lookup, and follow them when CloudFormation changes them. The same holds after
`cdkd state orphan`, once a CloudFormation stack exports the name.

If an older cdkd exported or orphaned the stack, a consumer's
`Fn::ImportValue` can still get the value cdkd recorded before. Run
`cdkd state orphan <producer>` once to clear it.

An `Fn::ImportValue` from another region fails after the export, because
CloudFormation exports are regional.

## Turn the CloudFormation lookup off: `--no-cfn-fallback`

```bash
cdkd deploy AppStack --no-cfn-fallback
cdkd diff AppStack --no-cfn-fallback
```

With `--no-cfn-fallback`, cdkd resolves cross-stack references from its own
state only. There are two reasons to use it:

- The deploy role can do without the two CloudFormation permissions.
- A mistyped export name fails immediately. Without the flag, the mistyped
  name could match an unrelated CloudFormation export.

The flag also stops cdkd from checking whether CloudFormation manages a
dependency, so `cdkd deploy AppStack --no-cfn-fallback` deploys every stack
`AppStack` depends on. Add `-e` to leave them out.

Pass the flag to `cdkd diff` as well, so that the preview and the deploy
resolve references the same way.

## Related

- [Use Another Stack's Outputs](cross-stack-references.md): strong and weak
  references between stacks
- [Import Existing Resources](import.md): moving a CloudFormation stack
  into cdkd
- [Hand a Stack to CloudFormation](export.md): moving one back out
