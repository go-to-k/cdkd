---
title: "cdkd deploy: strictness and approval flags"
description: "Control pipeline behavior with --strict-getatt, --allow-unaddressed, --no-cfn-fallback, --require-approval and --allow-change."
---

# cdkd deploy: strictness and approval flags

These flags determine when `cdkd deploy` fails or asks for approval.
Use them in pipelines to catch problems that would otherwise produce only a
warning and to pre-approve expected changes.

```bash
# fail on a guessed Fn::GetAtt value
cdkd deploy MyStack --strict-getatt

# exit 0 when a resource was left alive
cdkd deploy MyStack --allow-unaddressed

# resolve cross-stack references from cdkd state only
cdkd deploy MyStack --no-cfn-fallback

# ask before replacing or deleting anything
cdkd deploy --require-approval=destructive
```

| Flag | Without it | With it |
| --- | --- | --- |
| [`--strict-getatt`](#strict-getatt-deploy) | A guessed attribute value warns | The deploy fails |
| [`--allow-unaddressed`](#allow-unaddressed-deploy) | A resource left alive exits `2` | Exits `0` |
| [`--no-cfn-fallback`](#no-cfn-fallback-deploy-diff) | A missing reference is looked up in CloudFormation, and a dependency stack it manages is left alone | The reference is not found, and the dependency stack is deployed |
| [`--require-approval`](#require-approval-deploy) | cdkd deploys without asking | cdkd asks first |
| [`--allow-change`](#allow-change) | The selected check covers all changes | Matching changes are pre-approved |

This page is part of
[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md).

## `--strict-getatt` (deploy)

`--strict-getatt` fails the deploy when cdkd would have to guess the value of
an `Fn::GetAtt`, and when it cannot resolve a stack Output. Use it in CI so a
guessed value never ships unnoticed.

```bash
cdkd deploy MyStack --strict-getatt
```

### What cdkd does without the flag

`Fn::GetAtt` asks for an attribute of a resource, such as a queue's ARN. cdkd
normally finds the attribute in the resource's state record or constructs it.
When it can do neither, it reads the resource from AWS once and uses the value
if the read supplies it.

If the attribute is still missing, cdkd substitutes the resource's physical
ID. That guess can be wrong, and what happens next depends on the attribute's
name:

| Attribute | The guess | Result |
| --- | --- | --- |
| Ends in `Arn` | Is not `arn:`-shaped | The deploy fails |
| Ends in `Url` | Is not an http(s) URL | The deploy fails |
| Not a property of the type's schema (`PrimaryNetworkInterfaceId` on an instance) | Any value | The deploy fails, as CloudFormation fails it |
| Defined by CloudFormation for the type, on a resource cdkd's SDK provider created, and not the resource's own identifier or ARN | Any value | The deploy fails |
| A writable property the type does not list as an attribute (an instance's `ImageId`), on a resource cdkd's SDK provider created, when neither the record nor a read of the resource holds a value for it | Any value | The deploy fails |
| A property of the type's schema other than the resource's own identifier, on a resource Cloud Control provisioned, when the record does not hold it and the read of the resource failed or its value had to be withheld | Any value | The deploy fails |
| Anything else | Any value | A warning; the deploy continues |

A failure names the resource and the attribute. The
warning reads
`Unknown attribute X for resource type Y, returning physical ID`.

An attribute CloudFormation defines for the type (a read-only attribute of its
schema) fails rather than warns: measured against CloudFormation, the physical
ID was the wrong value for almost every such attribute. The few whose value
really is the physical ID are still served: the resource's own identifier
(such as a secret's `Id`), its own ARN when the physical ID is that ARN, and a
few measured ones such as an EFS mount target's `Id`. A resource provisioned
through Cloud Control keeps the warning when cdkd read the resource and Cloud
Control reports no such attribute. When that read failed, for example on
throttling that outlasted cdkd's retries, the deploy fails instead: nothing
shows what the value is. The [SDK attribute coverage matrix](_generated/sdk-attr-coverage.md)
lists most of the attributes cdkd cannot answer yet.

A name the type's schema does not declare fails on either route: a
CloudFormation deploy of the same template stops with `Requested attribute ...
does not exist in schema`. The few attribute names the resource specification
lists beyond the schema, and types whose schema cdkd does not carry (a
`Custom::` type, a custom resource's `Data`), keep the warning.

A writable property, or a member of one (`MetadataOptions.HttpTokens`),
resolves to the property's value under CloudFormation (measured on
`AWS::EC2::Instance`; other types follow the same rule unmeasured). cdkd
answers it from the state record: the declared value, else the value AWS
reported at the deploy, else, for a property the type does not list as an
attribute, a read of the resource (the one `cdkd drift` makes). A write-only
or redacted value is never served. Only when none of these holds the value
does such a property fail.

Other attribute names only warn because cdkd cannot tell a wrong value from a
right one by its shape.

A summary line counts the guesses, once per distinct place and per stack. A
nested stack counts its own.

```text
2 attribute resolution(s) fell back to the physical ID (potentially wrong values); re-run with --strict-getatt to fail on these
```

An Output that cdkd cannot resolve is warned about and skipped. cdkd stores no
value for it and exports nothing, and the deploy exits `0`.

### What the flag changes

With `--strict-getatt`, every substituted physical ID is an error, whatever
the attribute's name. That includes a substitute that happens to look like an
ARN for an attribute ending in `Arn` or `ARN`.

An Output that cannot be resolved also fails the deploy. Without the flag it
would break other stacks' `Fn::ImportValue` with "export not found" long after
this deploy exited `0`.

The Output failure comes after every resource operation has succeeded, so cdkd
saves state first. Created and updated resources are recorded, earlier outputs
are kept, and no rollback runs. A following `cdkd deploy` or `cdkd destroy`
sees everything.

Nested stacks inherit the flag from the parent deploy. Leave the flag off when
you know a substitute is right, for instance on a type whose physical ID is
the attribute's value.

### Attributes that are never guessed

Some attributes cdkd always reads from AWS, and it never substitutes the
physical ID for them:

- an EC2 instance's `PrivateIp`, `PublicIp`, `PrivateDnsName`, `PublicDnsName`
  and `AvailabilityZone`;
- a VPC's `DefaultSecurityGroup`;
- a CloudFront distribution's `DomainName`;
- a security group's `VpcId`;
- a subnet's `Ipv6CidrBlocks`, `NetworkAclAssociationId`,
  `BlockPublicAccessStates`, `OutpostArn`, `AvailabilityZone`,
  `AvailabilityZoneId`, `CidrBlock` and `VpcId`.

When AWS has not assigned the value yet, as for an instance still `pending`
under `--no-wait`, when it reports no value, as for the `OutpostArn` of a
subnet not on an Outpost, or when the read fails, cdkd refuses to resolve the
reference. The message names the resource, the attribute, what cdkd observed
and the remedy. [`cdkd deploy`](cli-deploy.md) describes the effect under
`--no-wait`. A subnet with no IPv6 block is not such a case: its
`Ipv6CidrBlocks` resolves to `[]`, as in CloudFormation.

An RDS `DBProxy` or `DBProxyEndpoint` `VpcId` that is missing from the state
record is refused the same way.

The same rules apply inside `Fn::Sub`. A `${LogicalId.Attribute}` placeholder
that would fail as a resource property fails there too. A variable that does
not exist warns and keeps its `${...}` text.

## `--allow-unaddressed` (deploy)

A deploy that applied the template can still leave a resource alive in AWS
that cdkd was responsible for: a delete it skipped, or a resource removed from
the template that its cleanup phase kept: a delete AWS refused, an interrupted
one, one past its `--resource-timeout`, or one the interrupted cleanup never
reached. That outcome exits `2`, as `cdkd destroy` does
for the same case. `--allow-unaddressed` makes it exit `0`.

```bash
# exit 2 if a resource was left alive
cdkd deploy MyStack

# exit 0 for the same run
cdkd deploy MyStack --allow-unaddressed
```

The flag changes only the exit code and the run-level error. The summary rows,
each resource's own warning and the banner are still printed, although the
banner's closing sentence differs. `cdkd events` still records the `skipped`
figure and a `RUN_FINISHED` record with `result: 'FAILED'`. So the log still
says a resource survived.

With the flag cdkd does not raise the `PartialFailureError` message. That
message carries the run-level advice and the number of stacks that were
cancelled, so in CI the per-resource warnings become your way to the cause.

### When to use it

Use it for a leftover resource you cannot act on yet. The common case is an
ACM certificate replacement where another stack, often a CloudFront
distribution, still uses the old certificate. The delete succeeds once
`DescribeCertificate.InUseBy` is empty. Until then the pipeline would be red
for a cause it cannot fix.

Prefer the flag to a shell test on the exit code. `cdkd deploy` also exits `2`
for `MacroExpansionError` and `ResourceUpdateNotSupportedError`, so
`cdkd deploy || [ $? -eq 2 ]` would hide those failures.

### Which resources count

The deploy summary reports three kinds of leftover:

| Summary row | What was left |
| --- | --- |
| `Skipped (not deleted): N` | A resource cdkd should have deleted and could not |
| `of which left an orphaned predecessor: N` | The old resource of a replacement |
| `Left an orphaned predecessor in a nested stack: N` | The same, inside a nested stack at any depth |

An **orphaned predecessor** is the old resource of a replacement that was not
deleted. Either the provider could not delete it, or
`UpdateReplacePolicy: Retain` kept it. State now points at the new resource,
so the next deploy does not retry. Delete the old resource by hand.

A resource inside a nested stack, at any depth, counts toward the exit code
exactly as one in the stack you deployed. The nested stack prints its own
warning and a `partial (…)` or `skipped (…)` row that names the resource. The
`Updated:` total counts only the deployed stack's own resources.

### A delete that was skipped

One cause of `Skipped (not deleted)` is a resource you removed from the
template whose delete cdkd could not issue. That happens when the physical ID
in the resource's state record is malformed, missing, empty, whitespace or not
a string. The row prints `skipped (state record has no physical id)`, and cdkd
makes no AWS call.

cdkd keeps the state record, so the next `cdkd deploy` retries the delete.
Inside a nested stack a plain re-deploy retries it even when the nested
template is unchanged, and every deploy exits `2` until the delete succeeds.

To give up on the delete, remove the resource by hand and drop its record with
the command the warning prints last:

```bash
cdkd state orphan MyStack --stack-region us-east-1 --resource MyQueue
```

> [!CAUTION]
> Never run `cdkd state orphan` on the deployed stack without `--resource`.
> That drops every resource's record, and the next deploy re-creates or
> collides with all of them.

#### Edge cases

- **A nested stack's own row.** The delete is not skipped for it unless its
  record names Cloud Control. When it is skipped, the command names the child
  stack's own record, `'<stack>~<logicalId>'`, with no `--resource`. Dropping
  that record untracks everything the child still holds, so delete those
  resources first. `cdkd state show '<stack>~<logicalId>' --show-nested` lists
  them.
- **The child stack's destroy was interrupted.** The warning says to re-run
  `cdkd deploy`, which resumes it.
- **The template changes a resource whose record has no usable physical ID.**
  The deploy fails on that resource before anything is sent
  (`STATE_RESOURCES_MALFORMED`) and rolls back unless `--no-rollback` is set.
  Repair the `physicalId` in `state.json` and re-run. cdkd does not touch a
  record the template leaves unchanged.

### A resource a failed CREATE left behind

The other cause of `Skipped (not deleted)` is a create that made its resource
in AWS and then failed. Such a resource has no state record. It is known only
to the rollback journal, a file in the state bucket that lists what a failed
deploy did.

A later successful deploy deletes the resource when it can. When the delete
fails, the deploy is interrupted, or a record cannot be read, cdkd keeps the
journal entry and the next successful deploy retries.

cdkd does not delete the resource when a state record may own it, or when cdkd
cannot prove the resource is the one it made. The deploy then warns with the
physical ID and drops the journal entry, so nothing retries. Delete the
resource by hand if it is not in use. See
[Failed CREATEs that made their resource](cli-rollback-failed-operations.md#failed-creates-that-made-their-resource).

## `--no-cfn-fallback` (deploy / diff)

By default, a cross-stack reference that cdkd's state does not hold is looked
up in CloudFormation. That lets a stack deployed by cdkd consume a stack
CloudFormation still manages. `--no-cfn-fallback` turns the lookup off, so the
reference resolves from cdkd state only.

```bash
cdkd deploy MyStack --no-cfn-fallback   # resolve from cdkd state only
cdkd diff MyStack --no-cfn-fallback     # preview with the same rule
```

Pass the flag to keep IAM permissions minimal, or to make a typo in an export
name fail instead of matching an unrelated CloudFormation export. Nested
stacks inherit the flag. `cdkd diff` honours it, so the preview and the deploy
resolve alike.

Under the flag, `cdkd deploy MyStack` also deploys every stack `MyStack`
depends on, including one CloudFormation manages, which creates a second copy
of its resources. Add `-e` to deploy only the stacks you name. See
[Both stacks in one CDK app](mixed-estates.md#both-stacks-in-one-cdk-app).

### How the fallback works

| Intrinsic | Where cdkd looks |
| --- | --- |
| `Fn::ImportValue` | CloudFormation `ListExports` in the consumer's region |
| `Fn::GetStackOutput` | CloudFormation `DescribeStacks` outputs in the target region, same account only |

- **cdkd state wins.** The fallback runs only after cdkd state has no match,
  so a name that exists in both resolves to the cdkd export.
- **Nothing protects the CloudFormation producer.** cdkd records the read in
  the consumer's state under the CloudFormation stack's name, but it cannot
  stop CloudFormation deleting that stack, and deleting it breaks the
  consumer's next deploy. Once the producer moves to cdkd under the same name,
  an `Fn::ImportValue` read protects it from `cdkd destroy`; a nested stack's
  read is recorded as `<root>~<logicalId>`, the migrated record's name.
- **A failed lookup is not an error of its own.** Without
  `cloudformation:ListExports` or `cloudformation:DescribeStacks`, cdkd warns
  and reports the original not-found error.

[Use Another Stack's Outputs](cross-stack-references.md) covers the design.

## `--require-approval` (deploy)

`--require-approval` asks for confirmation before cdkd deploys a stack's
changes, like `cdk deploy --require-approval`. cdkd also reads the level from
`"requireApproval"` in `cdk.json`, and the flag wins over it.

| Level | cdkd asks when the stack has |
| --- | --- |
| `never` (default) | Nothing; cdkd deploys without asking |
| `any-change` | Any change, including one to Outputs only |
| `broadening` | A change that broadens IAM permissions or security-group rules |
| `destructive` | A change that replaces, deletes or orphans an existing resource |

cdkd's default stays `never`, unlike the AWS CDK CLI's `broadening`: set the
level to have cdkd ask.

`destructive` uses the same classification as
[`cdkd diff --fail-on=destructive`](cli-diff.md), and counts a
`--recreate-via-*` target as a replacement. It also counts an old resource an
earlier deploy replaced and kept in state, which the deploy deletes even when
nothing else changed (`any-change` asks about it too, in the same question as
an Outputs change). It lists the affected
resources before the question:

```console
$ cdkd deploy --require-approval=destructive
```

The output:

```text
...
Destructive changes:
  MyStack: AWS::DynamoDB::Table MyStack/MyTable MyTable794EDED1 will be orphaned

Stack MyStack: 0 to create, 1 to update, 0 to delete, 1 to orphan.
Stack includes destructive updates and "--require-approval" is set to 'destructive'.
Do you wish to deploy these changes? (y/n)
```

If you answer no, that stack's deploy fails with nothing changed, and cdkd
exits `1`.

### A question during the deploy

Some replacements are known only once cdkd has resolved a value, such as the
ARN of a renamed role inside a Batch compute environment's `ComputeResources`,
or whether a hidden value differs from the one AWS holds. cdkd also asks when
it cannot confirm a hidden value read from another resource, and when AWS
rejects an update and only a replacement can make the change. Under `any-change` and `destructive`, cdkd
asks about them when it reaches the resource, unless the question before the
deploy already listed them. If you answer no, or there is no
terminal:

| What moved | Result |
| --- | --- |
| A value cdkd can read | The deploy fails and that resource is left as it was; the other changes are rolled back as after any failure |
| A hidden value (`NoEcho`) read from another resource | The same |
| Nothing, but AWS rejects the update, or cannot make it without replacing the resource | The deploy fails and the resource is not replaced |
| A hidden value the resource takes from its own parameter | The resource is kept with a warning, and the next deploy asks again |

To approve such a replacement beforehand, as a deploy without a terminal needs,
write an `--allow-change` rule for the whole resource that names the level in
force: `destructive=MyStack/MyTopic`, or `any-change=MyStack/MyTopic` under
`any-change`. A rule without that prefix, or for one property, approves only
what cdkd can foresee before the deploy.

A few replacements inside one update are not asked about:

- a custom resource whose handler returns a new ID, which cdkd learns only
  afterwards;
- a Route 53 record set whose type or set identifier changes, which one request
  swaps;
- a wait condition handle recorded by an old cdkd version, which gets a new URL
  while nothing is deleted.

The same happens at every level, without a question, when another state prefix
also records the stack: cdkd refuses the replacement.

### `--allow-change`

Use [the same selectors as diff](cli-diff.md#allow-change) to pre-approve
expected changes. The full plan still runs and other safeguards still apply.

The prompt counts each resource unless the allowed list covers its whole
change. A move hint can still point to a pre-approved destination. If you
move a permission and pre-approve only its removal, `broadening` asks about
the addition and explains why the two changes no longer cancel out.

```bash
cdkd deploy MyStack --require-approval=any-change --allow-change 'AWS::Lambda::Function#Code'
```

cdkd checks its direct deployment plan. It creates no CloudFormation change
set. If all resource changes are allowed, `any-change` still asks when Outputs
or exports change or cdkd cannot prove they stay the same, including dynamic
references and attributes that may change during deployment. Explicit
recreation keeps its own checks, and so does a replacement discovered during
the deployment, unless [a rule names it](#a-question-during-the-deploy).
A rule cannot pre-approve removal or replacement of a nested stack under
`destructive`, because its children would be deleted without a separate prompt.

### `broadening`

`broadening` asks when a change adds an IAM statement, a managed-policy
attachment, an `AWS::Lambda::Permission`, or a security-group ingress or
egress rule. cdkd decides it with the same rules as the AWS CDK CLI's security diff, and
prints the same table before the question:

```text
Security Group Changes
┌───┬───────────────┬─────┬──────────┬─────────────────┬────────────┐
│   │ Group         │ Dir │ Protocol │ Peer            │ Defined in │
├───┼───────────────┼─────┼──────────┼─────────────────┼────────────┤
│ + │ ${Sg.GroupId} │ In  │ TCP 22   │ Everyone (IPv4) │ MyStack/Sg │
└───┴───────────────┴─────┴──────────┴─────────────────┴────────────┘
(NOTE: There may be security-related changes not in this list. See https://github.com/aws/aws-cdk/issues/1299)

Stack MyStack: 1 to create, 0 to update, 0 to delete.
Stack includes security-sensitive updates and "--require-approval" is set to 'broadening'.
Do you wish to deploy these changes? (y/n)
```

The AWS CDK CLI compares the template CloudFormation holds with the new one.
cdkd keeps no deployed template, so it compares what its state records with
the change it is about to make:

- A created resource is compared as the template declares it.
- A changed property is compared as the recorded value against the new value,
  resolved as far as `cdkd diff` resolves it. A property that only reads a
  parameter or another stack's output can therefore count as changed when that
  value moved, where the AWS CDK CLI sees no change.
- A value another resource of the stack changes in the same deploy, such as an
  SSM parameter's `Value`, is compared as its new value.
- A reference to a replaced resource is not a change, as in the AWS CDK CLI.

Some values are known only during the deploy, such as a custom resource's
attribute or an output of a nested stack that the deploy updates. cdkd judges
those just before it updates the resource that reads them, and asks then if they
grant more than the first table showed. The question names the resource and the
property, not the value. Without a terminal, or when declined, the deploy fails
at that resource and rolls back. A `broadening=<construct path>` rule in
[`--allow-change`](#allow-change) approves it in advance.

A `NoEcho` value is recorded masked, so cdkd cannot tell whether one that a
custom resource returns has changed: a permission that reads it is asked about
whenever the custom resource is updated. A changed `NoEcho` parameter that a
permission reads through another resource is not asked about.

A value that holds a secret, such as a `NoEcho` parameter's value in a policy
condition, is shown as `***` in the table; the decision to ask still reads it.
When a masked value in a policy or a security-group rule changed, cdkd cannot
tell whether the change broadens anything, so it asks, and names the resource
and property without the value.

### Edge cases

- **`--dry-run`** never asks.
- **No terminal, as in CI.** The deploy fails instead of asking. Let expected
  changes through with [`allowChange`](#allow-change); `--yes` approves
  everything.
- **A nested stack** asks for its own changes when the parent reaches it.
  For `broadening` this is stricter than the AWS CDK CLI, whose deploy checks the
  root template only.
  Until each nested stack has asked, the parent changes only the resources
  that nested stack reads from (its parameters and dependencies), so declining
  leaves the parent's other resources untouched; the nested stack fails and
  the parent rolls back what did change. No revert is advised for the nested
  stack, which changed nothing, and `cdkd rollback --revert-failed` skips it. The nested stack's
  `--resource-timeout` clock stops while its question is open.
- **Under `any-change`**, the parent leaves updates inside a nested stack
  to the child. The parent asks about changes to the nested stack's
  `DeletionPolicy` and `UpdateReplacePolicy` because the child cannot see them.
- **Stacks deployed in parallel** ask one at a time.
- **Under `broadening`**, a replacement decided only once a value is read
  back during the deploy is not asked about: it changes no permission.
- **The security diff fails** (an unreadable change): the deploy fails before
  anything changes, rather than deploying without asking.

## Related

- [Stop on Destructive Changes](destructive-changes.md): `--require-approval`
  with `cdkd diff --fail-on=destructive`, as a guide
- [cdkd deploy: safety & compatibility flags](cli-deploy-safety.md): what each
  refusal means, and the exit codes
- [`cdkd rollback`](cli-rollback.md): the rollback journal and failed creates
- [`cdkd diff`](cli-diff.md): `--fail-on=destructive` and `--no-cfn-fallback`
  in a preview
- [Use Another Stack's Outputs](cross-stack-references.md): the design behind the
  CloudFormation fallback
