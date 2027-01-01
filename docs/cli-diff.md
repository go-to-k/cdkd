---
title: cdkd diff
description: "Preview what the next cdkd deploy would create, update and delete, and gate CI on the result."
---

# cdkd diff

`cdkd diff` shows what the next `cdkd deploy` would do: which resources it
would create, update or delete. It changes nothing, in AWS or in cdkd state,
so it is safe to run at any time.

```bash
# the single stack in the app
cdkd diff

# one stack by name, and the stacks it depends on
cdkd diff MyStack

# that stack alone
cdkd diff MyStack --exclusively

# every stack under a stage
cdkd diff 'MyStage/*'

# every top-level stack in the app
cdkd diff --all

# descend into nested stacks
cdkd diff ParentStack --recursive

# CI gate: exit 1 on any change
cdkd diff --all --fail

# CI gate: exit 1 only on a replace / delete / orphan
cdkd diff --all --fail-on=destructive

# CI gate: exit 1 only on an IAM / security-group broadening
cdkd diff --all --fail-on=broadening

# only the security changes of stacks that broaden permissions
cdkd diff --all --security-only

# machine-readable payload
cdkd diff MyStack --json
```

## What diff compares

Diff compares your CDK app with cdkd state. It synthesizes the app into a
template, reads the state file the last deploy wrote, and lists the
differences.

```text diagram=diff-compares
 Synthesized template            cdkd state (S3)
 what the app declares now       what the last deploy recorded
            │                              │
            └──────────────┬───────────────┘
                           ▼
                       cdkd diff
              reads both, writes neither
                           │
                           ▼
          [+] create    [~] update    [-] delete
          what the next cdkd deploy would apply
```

Diff does not look at the resources in AWS. A change someone made in the AWS
console therefore does not show up here. To compare state with what AWS
actually holds, use [`cdkd drift`](cli-drift.md).

## Reading the output

Each stack with changes gets a block. The block has the stack's name, one
entry per changed resource, and a line of totals:

```text
Stack MyStack:
  [+] AssetsBucket (AWS::S3::Bucket)
  [~] ApiFunction (AWS::Lambda::Function)
      - Timeout:
          old: 3
          new: 30
  [-] LegacyTopic (AWS::SNS::Topic)

1 to create, 1 to update, 1 to delete
```

- `[+]` marks a resource the deploy would create.
- `[~]` marks a resource the deploy would update. Each changed property is
  listed under it with its old and new value.
- `[-]` marks a resource the deploy would delete.
- `[-] ... [orphan: its DeletionPolicy keeps it in AWS]` marks a removed
  resource whose `DeletionPolicy` is `Retain` or `RetainExceptOnCreate`
  (`RemovalPolicy.RETAIN` / `RETAIN_ON_UPDATE_OR_DELETE` in CDK). The deploy
  stops managing it and leaves it in AWS. The totals count it under a separate
  `to orphan` term, for example `0 to create, 1 to update, 1 to delete, 2 to orphan`.

Resources that would not change are not listed. A stack with nothing to do
prints one line and no block:

```text
✓ No changes detected for stack MyStack
```

### Notes on a property line

A changed property can carry a note after it. The notes tell you how the
deploy will treat that property.

- `[requires replacement]`: AWS cannot change this property in place, so the
  deploy replaces the whole resource.
- `[requires replacement: <reason>; deleted, then created again]`: printed
  under the resource line rather than a property. The change looks like an
  update, but the deploy deletes the resource and creates it again. An SNS
  subscription is replaced this way when its `FilterPolicy` and
  `FilterPolicyScope` change in one deploy, or when its `SubscriptionRoleArn`
  is removed (a removed `DeliveryPolicy` or `ReplayPolicy` is cleared in
  place). The subscription gets a
  new ARN, messages published in between are not delivered, and an email or
  HTTP(S) endpoint has to confirm the subscription again. A Route 53 record
  set is replaced this way when its `Name` changes: the old record is deleted
  and the new one created in one change batch. A `Type` or `SetIdentifier`
  change uses the same batch but is shown as an update, as CloudFormation
  shows it, since the name keeps resolving throughout. When the same record
  also reads a resource this deploy replaces (its hosted zone), the line adds
  `or created first if a value marked "may require replacement" moves`: the
  deploy then replaces the record itself, creating the new one first. An IAM role or managed
  policy is replaced this way when an earlier deploy named it with the
  stack-name prefix and this one does not; there the line reads `created
  under the new name, then the old one deleted`, since the new copy is created
  first. See
  [Names prefixed with the stack name](#names-prefixed-with-the-stack-name).
  Since the old resource is gone before the deploy succeeds, the line ends
  `— a failed deploy's rollback does not restore what AWS held for it beyond
  its recorded properties`. Under `UpdateReplacePolicy: Retain` a Route 53
  record set's renamed record keeps the old one instead; the line does not say
  so.
- `[requires replacement: AWS cannot update this resource type in place; ...]`:
  Cloud Control manages the resource and its type has no update handler, so any
  change replaces it. The rest of the line says when the old one is deleted. `may require replacement` means that only the deploy can tell whether
  anything changes.
- `(known after deploy)`: the new value refers to a resource this deploy will
  create, so the value does not exist yet. On an output, it reads something this
  deploy changes. A value this diff could not read,
  such as a missing SSM parameter, prints the same way.
- `[metadata only, no AWS API call]`: a `DeletionPolicy` or
  `UpdateReplacePolicy` changed. cdkd records it in state and does not call
  AWS.
- `[masked input or expression changed]`: the property is stored as `***`
  because it carries a secret. Both sides print `***`, and the deploy sends
  the property again. See
  [cdkd diff: secrets and NoEcho values](cli-diff-secrets.md#a-property-stored-as).

### Properties that change because another resource changes

Some properties are listed although their text in the template is the same as
before. They refer to another resource, and that resource is changing.

- `[replacement propagated]`: the property refers to a resource that is being
  replaced, so the physical ID or ARN it points at will be different.
- `[attribute propagated]`: the property reads an attribute or the physical ID
  of a resource that is being updated, or an attribute that another resource
  being created, updated or deleted changes (a listener that forwards to a
  target group changes its `LoadBalancerArns`; an Elastic IP associated with
  an instance changes its `PublicIp`). The value may or may not move. The
  deploy sends this update only if it did. It does not wait for that other
  resource unless the reader `DependsOn` it, so the reader can keep the
  earlier value in this deploy, as a CloudFormation reader without
  `DependsOn` can; a later cdkd deploy updates it.
- `[read value moved upstream]`: the property holds a value read from another
  resource, stack output or nested-stack parameter that came from a secret, and
  the version of the secret it was deployed with is no longer the one the
  resource it reads records (that resource was replaced or updated in an
  earlier deploy). The deploy sends the update when the value it reads now
  differs.
- `[reads a resource this deploy changes]`: the property's own text changed
  too, and it also reads a resource that is being replaced or updated. Its
  `new:` side is the template value marked `(known after deploy)`, because the
  value it reads is known only once that resource has changed. Its `old:` side
  is the recorded value in full.
- `[may require replacement]`: appears on a propagated line when the property
  cannot change in place. If the value it reads moves, the deploy replaces
  this resource.

A changed nested stack or custom resource produces many `[attribute
propagated]` lines. Every resource that reads one of its outputs, attributes
or its physical ID is listed, because only the deploy learns the new values.
The deploy skips each one whose value did not move. The same holds for an
attribute cdkd has no record of being fixed, such as any attribute of a private
registry type.

### `[via CC API: ...]`: routing

cdkd creates and updates most resources by calling the AWS service directly.
For some properties it sends the resource through the AWS Cloud Control API
instead. A create or update line names the properties that cause this:

```text
  [~] HttpApi (AWS::ApiGatewayV2::Api) [via CC API: Body]
```

A resource that was deployed through Cloud Control stays on it for its next
update, and its line reads `[via CC API: sticky]`. A resource the deploy
replaces is routed like a new one, so its line never says `sticky`. Delete
lines carry no routing note.

On a type Cloud Control cannot serve, a property cdkd's SDK provider does not
handle gets no routing note, because there is no such route. The diff warns
instead: see [exit `3`](#exit-3-the-deploy-would-refuse).

### `[adopted from a rollback orphan]`

```text
  [~] Bucket (AWS::S3::Bucket) [adopted from a rollback orphan]
```

This line means the resource already exists in AWS, left there by an earlier
failed deploy. That deploy rolled back, and the rollback kept the resource
because its `DeletionPolicy` is `Retain`. The next deploy takes the existing
resource back into state and does not create a second one. That is why the
line is an update and not a create.

Only a stack first deployed before generated names carried a suffix adopts a
rollback orphan this way. On any other stack, nothing that left the stack is
taken back implicitly, as in CloudFormation: the row stays a create, the deploy
creates a new resource under a new name beside the kept one, and
[`cdkd import`](import.md) adopts the kept one if you want it back.

When the adopted resource needs no property change, it has no line of its
own. The totals name it instead:

```text
0 to create, 0 to update, 0 to delete
1 resource(s) to adopt from a previous rollback: Bucket
```

A stack like this has a pending change, so it does not print "No changes
detected", and `--fail` counts the adoption.

Before it shows an adoption, the diff checks two things in AWS: that the
resource still exists under the recorded physical ID, and that no other cdkd
stack claims it. If another stack does claim it, the diff reports the problem
under `Blocking` and exits `3`.

### An old resource an earlier deploy replaced

```text
0 to create, 0 to update, 0 to delete
1 old resource(s) an earlier deploy replaced, to delete: Role1ABCC5F0 (AWS::IAM::Role)
```

A replacement creates the new resource first and deletes the old one after the
deploy succeeds. When that deploy fails first (under `--no-rollback`), or the
delete fails, cdkd keeps the old resource in state, and the next deploy deletes
it, even when nothing else changed. The diff names each such resource on this
line. It counts for `--fail` and for `--fail-on=destructive`
(`will be destroyed`), and `cdkd deploy --require-approval=destructive` or
`any-change` asks before deleting it. A resource the stack holds again (a
rollback took it back) is dropped from state without a delete, so it is not
listed. A nested stack's old copies are deleted by a deploy that runs that
nested stack, so the diff lists them only when the deploy runs it (its row is
created, changes a property, [passes a key to an SSM-typed
parameter, or reads an outside value that
changed](cli-diff-nested-stacks.md#parameters-passed-to-a-nested-stack))
or removes it, which deletes them with it. An
old copy a deploy could not delete keeps its nested stack's row changed (its
record counts it pending), so the next deploy runs that nested stack, and the
diff lists it, until the delete succeeds.

A replacement that asks for the name such an old resource still holds cannot
be created while it exists: the usual case is reverting a rename after a
`--no-rollback` deploy that renamed a resource failed. The deploy stops at that
replacement, before or at its create, and the error says that state keeps the
old resource. To go back to it, run `cdkd rollback`, which takes it back and
deletes the new one; do not delete it by hand, since it is the resource as it
was before that deploy.

The diff prints a warning first when the template re-creates the old resource
exactly, every property as recorded, and the type is one of these:

- `AWS::CloudWatch::Alarm`, `AWS::Lightsail::Alarm`
- `AWS::ECS::Cluster`
- `AWS::Events::Rule`
- `AWS::Logs::LogGroup`
- `AWS::S3::Bucket`
- `AWS::SNS::Topic`, `AWS::SQS::Queue`
- `AWS::StepFunctions::StateMachine`

For any other type, a DynamoDB table for example, the diff prints no warning.
If the name is taken, only the deploy reports it. The warning does not change
the exit code, since only the deploy reads whether the old resource still
exists.

```text
  Warning: NamedQ051E0205 (AWS::SQS::Queue) is replaced under a name an old copy of it in this stack's state holds, ...
```

```text
1 old resource(s) an earlier deploy replaced, kept, not deleted: Q63C6E3AB (AWS::SQS::Queue), still used by ConsumerStack
```

An old copy a [refused consumer](cross-stack-references.md#a-refused-deploy)
may still use is kept by a deploy while a stack outside that deploy's run
(the stacks named, plus the stacks they depend on, without those the deploy
leaves [to CloudFormation](mixed-estates.md#both-stacks-in-one-cdk-app)) names it, so the diff of
the same stacks shows it on this line, with the stacks that still use it,
instead of on the line above. It is no
change: `--fail` and `--fail-on=destructive` ignore it, and
`--require-approval` does not ask about it. A diff whose run also takes in
those stacks lists it to delete, as a deploy of them all deletes it. Pass `-e`
to the diff when you deploy with `-e`. The diff reads
the other stacks' state only while such a copy is kept; one it cannot read
leaves the copy listed to delete.

### Names prefixed with the stack name

```text
  [~] NamedRole (AWS::IAM::Role)
      [requires replacement: its name drops the stack-name prefix an earlier --prefix-user-supplied-names deploy gave it; created under the new name first, the old one deleted once the deploy succeeds, or kept under UpdateReplacePolicy: Retain]
```

A stack deployed with `--prefix-user-supplied-names`, or with a cdkd older
than v0.94.0, holds `MyStack-my-role` for a role you named `my-role`. A deploy
without the flag renames such an IAM role or managed policy when it updates
it: it creates `my-role` first and deletes `MyStack-my-role` once every other
change succeeded, as CloudFormation replaces a renamed resource. The diff
previews the same naming as the deploy, so each such row shows as a
replacement, counts for `--fail-on=destructive` and is listed in `--json`'s
`destructiveChanges`. Its readers show as updated, since the name they read
changes.

Pass `--prefix-user-supplied-names` to preview the deploy that keeps the
prefix: it shows the opposite rename for a role or policy recorded under the
bare name. `cdkd diff` reads `CDKD_PREFIX_USER_SUPPLIED_NAMES=true` and
`cdk.json` `context.cdkd.prefixUserSuppliedNames` too, as `cdkd deploy` does.
A prefixed resource the deploy does not change is not renamed, and the other
types keep their prefixed name. See
[cdkd deploy: names prefixed before v0.94.0](cli-deploy-tuning-name-migration.md).

### `(moved to ...)`: a rename `cdkd refactor` would keep

```text
  [-] OldTable (AWS::DynamoDB::Table) (moved to MyStack.NewTable, run 'cdkd refactor' to keep it)
```

The resource is removed under one logical ID and added under another, with the
same type and the same properties, so it is most likely the same resource
renamed or moved. A deploy would delete it and create a new one;
[`cdkd refactor`](cli-refactor.md) keeps it instead. The note appears only
when the pair is unambiguous: one removal and one addition match each other
and nothing else. A pair whose added side references a resource the deploy
changes gets no note: as in `cdk refactor`, that is a new resource. A CDK
`fn.currentVersion` after a code change and an API Gateway deployment after a
method change both get a new logical ID while their own properties stay the
same. A move between stacks is noted when both stacks are in the
diff (`cdkd diff OldStack NewStack`, or `--all`), deploy to the same account
and region, and already have cdkd state: `cdkd refactor` never moves a
resource into a stack that was never deployed. A nested stack's rows get no
note. The `--fail-on=destructive` list and the `cdkd deploy` approval prompt
carry the same note; the prompt sees only the stack being deployed, so it
notes renames within that stack.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The diff was computed. |
| `1` | `--fail-on` matched a change, or the command failed. |
| `3` | The diff was computed, and `cdkd deploy` would refuse to start. |

Exit `0` does not mean "no changes". Without `--fail` or `--fail-on`, a diff
that lists changes still exits `0`.

Exit `1` has two meanings, and the output tells them apart. A run that failed
on `--fail-on` prints the full report first. A command that failed prints an
error. The command fails on:

- a crash while synthesizing the app,
- an AWS authentication error,
- a stack pattern that matches nothing,
- an app with more than one stack when none was selected,
- a cyclic nested template.

`cdkd diff` never exits `2`. When both exit `3` and `--fail` apply, the run
exits `3`.

### Exit `3` — the deploy would refuse

Exit `3` means the diff found something that makes `cdkd deploy` of that stack
stop before it changes anything. The preview is printed in full first, and the reasons
follow under a heading:

```text
Blocking (cdkd deploy will refuse):
```

Running the diff again does not clear exit `3`. One of these has to be fixed:

| Condition | What to do |
| --- | --- |
| A resource to adopt from a rollback is claimed by another cdkd stack | Remove it from the stack that should not own it. |
| The resource holding the name of one to adopt from a rollback is not the one cdkd created | Adopt it with `cdkd import` if it belongs in this stack; otherwise free the name. |
| Part of the state record cannot be read | Repair the state record. |
| The record of a resource to adopt from a rollback is damaged | Repair the state record. |
| A resource's `Type` changes to or from `AWS::CloudFormation::Stack` | Give the new resource a different logical ID, or remove it in one deploy and add the replacement in the next. |
| A custom resource's `ServiceToken` changes | Give the custom resource a new logical ID. |
| The template fails a check `cdkd deploy` runs on it before anything else: a custom resource passing a secure dynamic reference, mutually exclusive properties, a missing required property or member, a value of the wrong kind or scalar type, a property its type does not declare | Fix the template as the reason says. |
| A template parameter has no value: the SSM parameter behind an `AWS::SSM::Parameter::Value<...>` does not exist or a stack this run deploys first deletes it, or the parameter has no `Default` and nothing supplies it | Create or keep the SSM parameter, or fix the path; give the parameter a `Default`. |
| A parameter value breaks the parameter's constraints, a template `Rules` assertion fails, or an output evaluates to `AWS::NoValue` | Fix the value or the template as the reason says. |
| A condition selects past the end of a list, or resources depend on each other in a circle | Fix the template as the reason says. |
| A removed property AWS cannot remove, on a type cdkd has measured (an `AWS::VpcLattice::ServiceNetworkVpcAssociation`'s `SecurityGroupIds`) | Follow the next step the reason names, e.g. keep at least one security group. See [Per-Type Behaviour Notes](supported-resources-type-notes.md#vpc-lattice-removing-every-security-group-from-a-vpc-association). |

In CDK, a new logical ID means a new construct ID or a call to
`overrideLogicalId`. The second and third rows are described under
[cdkd diff: incomplete or malformed state](cli-diff-state-records.md#when-the-state-record-is-malformed).

Nine cases are warnings and do not exit `3`:

- An SSM parameter behind an `AWS::SSM::Parameter::Value<...>` does not exist,
  and another stack of the run, or a nested stack or its parent, may write it
  first: a resource there mentions its name, declares an
  `AWS::SSM::Parameter` with a computed name, or is an `AwsCustomResource`
  calling `putParameter` with a computed name that can match.

- A `ServiceToken` that refers to a resource this deploy creates or replaces
  is not known until that resource exists. The diff warns, and the deploy
  refuses it at that point. See
  [a changed custom-resource ServiceToken](cli-deploy-custom-resources.md#a-changed-custom-resource-servicetoken).
- A damaged state record on a nested stack gets a warning. A deploy skips a
  nested stack that did not change, so the damage does not always stop it.
  The other three conditions exit `3` on any stack the diff visits.
- A property cdkd's SDK provider does not handle, on a type Cloud Control
  cannot serve. A deploy refuses it unless
  [`--prefer-sdk-route`](cli-deploy-safety-routing.md#prefer-sdk-route-deploy)
  names it, and the diff does not take that flag.
- A pre-flight refusal a deploy flag would lift: a resource type cdkd does not
  support (`--allow-unsupported-types`), or an undeclared property the SDK
  provider does not write (`--prefer-sdk-route`). The diff takes neither flag;
  the warning names it. Also a pre-flight refusal that depends on a condition
  the diff could not settle. Anything else exits `3`.
- A template change that replaces a
  [stateful resource](cli-deploy-safety.md#stateful-resource-guard). The deploy
  refuses it before anything is changed, and the warning names what lifts it:
  `--force-stateful-recreation`, which the diff does not take, and for a
  resource whose declared name the replacement would reuse, or one with
  deletion protection on, a change to the template or the resource as well.
- An `Fn::ImportValue`, an `Fn::GetStackOutput` or a `{{resolve:ssm:...}}`
  reference reads something another stack of the run removes first. The deploy
  starts, and the reader fails. The diff shows the reference unresolved. See
  [deploying across stacks](cross-stack-references.md).
- An SSM parameter the diff could not read for a reason other than its absence,
  such as a missing `ssm:GetParameter` permission. The deploy may run with
  credentials that can read it.
- Any refusal above, of a resource whose `Condition` the diff could not
  settle (it reads a parameter the diff cannot bind, or a secret). The deploy
  skips such a resource when the condition is false, so the warning starts
  with `If condition <name> holds on deploy:`, or for a circle with
  `Depending on a condition this diff could not settle:`. A `Fn::Select` past
  the end of a list only the deploy settles gets a warning too.

The full rules are in
[cdkd diff internals](cli-diff-internals.md#exit-3-the-conditions-and-the-nodes-that-raise-them).

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--all` | off | Diff every top-level stack in the app. Use `'**'` to include Stage stacks. |
| `--stack <name>` | — | A single stack name, as an alternative to the positional argument. |
| `--output <path>` | `cdk.out` | Synthesis output directory. |
| `-e`, `--exclusively` | off | Diff only the stacks you name, not the stacks they depend on. |
| `--recursive` | off | Diff every nested stack against its own state. See [`--recursive`](#recursive-nested-stacks). |
| `--allow-change <selector>` | `cdk.json` | Exclude expected changes from [the selected check](#allow-change). Repeatable. |
| `--fail-on <kind>` | `never` | Exit `1` on `any-change`, `broadening` or `destructive` changes. See [`--fail-on`](#fail-on). |
| `--fail` / `--no-fail` | off | Aliases for `--fail-on=any-change` / `--fail-on=never`. Cannot be combined with `--fail-on`. |
| `--security-only` | off | Print only the security changes of stacks that broaden permissions. See [`--security-only`](#security-only). |
| `--json` | off | Emit the diff as JSON. See [cdkd diff: JSON output](cli-diff-json.md). |
| `--use-cdk-bootstrap-assets` | off | Compare against the CDK bootstrap asset destinations verbatim, skipping cdkd's asset-storage redirection. |
| `--no-cfn-fallback` | fallback on | Do not fall back to CloudFormation when a cross-stack reference is missing from cdkd state, and diff a dependency stack CloudFormation manages. See [`--no-cfn-fallback` (deploy / diff)](cli-deploy-safety-ci-flags.md#no-cfn-fallback-deploy-diff). |
| `--update-policy`, `--no-update-policy` | skipped | Preview the `UpdatePolicy` attributes `cdkd deploy --update-policy` honors: an Auto Scaling group's `AutoScalingReplacingUpdate` shows as a replacement. Per-app: `cdk.json` `context.cdkd.updatePolicy`. See [`UpdatePolicy` is opt-in](supported-features.md#updatepolicy-is-opt-in). |
| `--replace-resource <logicalId>` | — | Deprecated, removed in v1.0.0. Preview `cdkd deploy --replace-resource`: the named resource shows as the replacement that deploy plans, its readers updated or replaced, with the same refusals. Repeatable. See [`--replace-resource`](cli-deploy-safety.md#replace-resource-deploy). |
| `--prefix-user-supplied-names` | off | Preview `cdkd deploy --prefix-user-supplied-names`: keep the stack-name prefix on declared names. Without it, a role or managed policy an earlier deploy prefixed shows as the replacement the deploy makes when it updates it. Also read from `CDKD_PREFIX_USER_SUPPLIED_NAMES` and `cdk.json`. See [Names prefixed with the stack name](#names-prefixed-with-the-stack-name). |
| `-t`, `--tags <key=value>` | the stack's tags | Preview with these tags in place of each stack's own, as `cdkd deploy --tags` applies them. Repeatable. Also read from `tags` in `cdk.json`. See [Stack tags](cli-deploy.md#stack-tags). |
| `--region <region>` | AWS profile / `AWS_REGION` | The region for a stack without `env.region`. See [Region resolution](cli-reference-region.md). |

`cdkd diff` also accepts the flags every command shares: `--app`,
`--state-bucket`, `--state-prefix`, `--context`, `--lookups` /
`--no-lookups`, `--profile`, `--role-arn`,
`--verbose`. See the [CLI Reference](cli-reference.md).

## Stack selection

You choose stacks the same way as for `cdkd deploy` and `cdkd destroy`.

| You pass | Selects |
| --- | --- |
| Nothing | The app's only stack. |
| A name | The stack with that CDK path or physical name. |
| Several names | All of them, each once. |
| `'*'`, `'MyStage/*'` | The top-level stacks, or one Stage's stacks. |
| `'**'` | Every stack. |
| `--all` | The top-level stacks. |

Some details:

- With no argument and more than one stack in the app, cdkd lists the stacks
  and exits `1`.
- A name matches a CDK display path such as `MyStage/Api`, or exactly a
  physical name such as `MyStage-Api`.
- A `*` matches within one `/` segment of the path.
- `--all` selects what the AWS CDK CLI selects. cdkd names any Stage stacks it
  left out.
- Quote wildcards so that the shell does not expand them.

A pattern that matches nothing is an error. cdkd names the patterns it tried
and lists the stacks the app contains. A CDK Stage that fails to load stops
the diff whatever was selected; see
[the failed-Stage note](cli-deploy-safety-assembly-checks.md#a-pre-synthesized-assembly-is-trusted-input).
More detail is under [stack selection](cli-list.md#selecting-stacks).

## `--fail-on`

`--fail-on` makes `cdkd diff` exit `1` when the diff contains a kind of change
you choose. It is how you use diff as a CI check. The flag matches
`cdk diff --fail-on`.

```bash
# fail when anything would change
cdkd diff --all --fail-on=any-change

# fail only when a resource would be lost
cdkd diff --all --fail-on=destructive

# fail only when a permission would be granted
cdkd diff --all --fail-on=broadening
```

| Value | Exits `1` when |
| --- | --- |
| `any-change` | Anything changed. `--fail` is an alias. |
| `broadening` | A change broadens IAM permissions or security-group rules. |
| `destructive` | A change replaces, deletes or orphans an existing resource. |
| `never` (default) | Never. `--no-fail` is an alias. |

`--fail-on` can be given only once, and it cannot be combined with `--fail` or
`--no-fail`.

### `any-change`

`any-change` fails on every reported difference outside the [allowed set](#allow-change). Three kinds are easy
to miss:

- a change to stack outputs alone,
- a resource to adopt from a rollback,
- a part of the state record the diff could not read.

Changes inside nested stacks count only when you also pass `--recursive`:

```bash
cdkd diff ParentStack --recursive --fail-on=any-change
```

### `destructive`

`destructive` fails only when a change would lose an existing resource.
Additions and updates in place pass. The two common causes are a property
change that requires replacement, and a refactor that changed the logical ID
of a resource that holds data.

This mode always checks nested stacks, as if `--recursive` were given.

Each destructive change is listed after the diff:

```console
$ cdkd diff --fail-on=destructive MyStack
...
❌  Found 2 destructive change(s) (--fail-on=destructive):
  MyStack: AWS::S3::Bucket MyStack/MyBucket MyBucketF68F3FF0 will be replaced
  MyStack: AWS::DynamoDB::Table MyStack/MyTable MyTable794EDED1 will be orphaned
```

Each line gives the stack, the resource type, the construct path, the logical
ID, and the impact. The impact is one of:

| Impact | When |
| --- | --- |
| `will be replaced` | A create-only property changes, the resource's `Type` changes, or Cloud Control manages the resource and AWS cannot update its type at all. |
| `may be replaced` | Whether the resource is replaced depends on a value only the deploy can resolve. |
| `will be destroyed` | The resource leaves the template. |
| `will be orphaned` | The resource leaves the template with `DeletionPolicy: Retain` or `RetainExceptOnCreate`. |
| `may be destroyed` / `may be orphaned` | The resource's `Condition` reads a value only the deploy knows, and the deploy removes the resource when the condition is false. `cdkd diff` only. |

An orphaned resource stays in AWS, and cdkd stops managing it. The `may be`
impacts fail the check too. `AWS::CDK::Metadata` is never reported.

A replacement that deletes the old resource before the deploy succeeds adds
when it does so, and that a failed deploy's rollback does not restore what AWS
held for the old resource beyond its recorded properties:

```text
MyStack: AWS::SNS::Subscription MyStack/Sub SubF2C4E4F8 will be replaced — the deploy deletes the old resource before creating its replacement, so a failed deploy's rollback does not restore what AWS held for it beyond its recorded properties
```

The diff notes an SNS subscription, a renamed Route 53 record set, or an IAM
role or managed policy losing its stack-name prefix, which its provider
re-creates, and a resource Cloud Control manages whose type AWS cannot update at
all; the `cdkd deploy` approval prompt notes a
`--recreate-via-*` target too. Every other replacement creates the new
resource first and deletes the old one after the deploy succeeds. The cases
only the deploy can see are not noted:
[Reversing a replacement](cli-rollback-limitations.md#reversing-a-replacement)
lists them.

The construct path of a removed resource comes from state, where the last
deploy recorded it. Older cdkd releases did not record paths. A stack one of
them last saved lists a removed resource by logical ID only, until the next
deploy that writes state.

### Conditions the diff cannot decide

A condition can read a value the diff does not know, most often an SSM-typed
parameter (`AWS::SSM::Parameter::Value<...>`) that the identity running the
diff has no `ssm:GetParameter` permission for. The diff does not guess such a
condition:

- A property with an `Fn::If` on it is listed as `(known after deploy)`. If the
  property can replace the resource, the resource `may be replaced`.
- A deployed resource gated on it is listed after the changes as one that
  `may be destroyed` or `may be orphaned`.
- A gated resource that is not deployed is listed as one to create.
- An output whose condition, value or export name depends on it is listed as
  one the deploy may add, change or remove. It counts for `any-change` only.

Every resource inside a nested stack whose row is gated on such a condition is
treated the same way, unless the deployed row is retained. `any-change` counts all of these. `destructive` counts
the possible replacements, deletions and orphans. `broadening` fails when
permissions could widen either with the gated resources or without them. A
check can therefore fail on an app that did not change. Grant the identity `ssm:GetParameter` on the
parameter, or let the change through with
[`--allow-change`](#allow-change).

### `broadening`

`broadening` fails only when a change grants something new: an added IAM
statement, a managed-policy attachment, an `AWS::Lambda::Permission`, or a
security-group ingress or egress rule. Removing a permission passes. The
verdict follows the AWS CDK CLI's security diff rules and is computed only for
this value.

This mode always checks nested stacks, as if `--recursive` were given.

Each stack that broadens is reported after the diff, with the AWS CDK CLI's
security table:

```console
$ cdkd diff --fail-on=broadening MyStack
...
❌  Stack MyStack broadens permissions (--fail-on=broadening):
Security Group Changes
┌───┬───────────────┬─────┬──────────┬─────────────────┬────────────┐
│   │ Group         │ Dir │ Protocol │ Peer            │ Defined in │
├───┼───────────────┼─────┼──────────┼─────────────────┼────────────┤
│ + │ ${Sg.GroupId} │ In  │ TCP 22   │ Everyone (IPv4) │ MyStack/Sg │
└───┴───────────────┴─────┴──────────┴─────────────────┴────────────┘
```

cdkd compares its state with the new template rather than two templates, so a
property that only reads a parameter or another stack's output can count as
changed when that value moved. A secret value is shown as `***`, and a masked
policy or rule that changed fails the check, since whether it broadens cannot
be told.

A rule or policy that reads a value the same deploy changes is judged by the
new value, also when it passes through nested stacks. Some values are known
only during the deploy, such as an attribute a custom resource returns. The
diff prints a warning that names the permissions that read one, and does not
fail on them; `cdkd deploy --require-approval=broadening` asks when it learns
the value. [`--require-approval`](cli-deploy-safety-ci-flags.md#broadening)
explains the comparison.

## `--allow-change`

Keep an expected change in the diff and leave it out of the exit-code check.
The same rules apply to [deployment approval](cli-deploy-safety-ci-flags.md#require-approval-deploy).

```bash
cdkd diff MyStack --fail-on=any-change --allow-change 'AWS::Lambda::Function#Code'
cdkd diff MyStack --fail-on=destructive --allow-change AWS::ApiGateway::Deployment
cdkd deploy MyStack --require-approval=broadening --allow-change 'MyStack/MyFunction/**'
```

Each selector has the form `[CHECKS=]RESOURCE[#PROPERTY]`.

| Part | Meaning |
| --- | --- |
| `CHECKS` | Comma-separated `any-change`, `broadening`, or `destructive`. Omit for all three. |
| `RESOURCE` | A resource type containing `::` or a construct path starting with the stack. A trailing `Resource` or `Default` child is optional. |
| `PROPERTY` | A dot-separated property path such as `Code.S3Key`. Omit to allow the whole resource, including creation and removal. |

Both paths and types accept globs. Use `*` within one component and `**` across
components. For example, `**#Tags` matches the Tags property of resources with
a known path. Copy paths from the resource lines or the **Defined in** column
of the IAM statement, managed policy and security group tables. Logical IDs
are unsupported. A type rule must match both types when the type changes.

A property rule covers updates only. If `Code.S3Key` and `Code.S3Bucket` both
change, both must be allowed to exclude `Code`. A property rule cannot cover
a change to `DeletionPolicy`. If a changed property contains a masked value,
cover the masked field explicitly or allow its parent. Two masks cannot
establish that the value stayed the same. CDK asset metadata is outside cdkd's resource
plan, so a Lambda asset update needs only a rule for its code.
A replacement caused solely by allowed properties passes the destructive check.

### Project defaults

Repeat the option for multiple selectors. Any CLI values replace the entire
top-level `allowChange` array in `cdk.json`. Limit project rules to the checks
where they belong to avoid pre-approving unrelated deployments.

```json
{
  "allowChange": [
    "destructive=AWS::ApiGateway::Deployment",
    "any-change,destructive=MyStack/MyFunction#Code"
  ]
}
```

cdkd lists allowed changes and warns when a CLI selector matches no resource
in the selected stacks. With `--json`, the full diff stays on stdout.
With `--security-only`, applicable CLI rules are an error. Applicable project
rules produce a warning and the check runs without them.

Resource rules cannot waive a deploy refusal, a change to Outputs, or cleanup
of old copies from a previous deployment. A rule never allows a nested stack
resource itself in the `any-change` and `destructive` checks: a child being
created or removed has no deployment step to ask about its contents. cdkd
checks each child's own plan during deployment and in recursive diffs, so a
nested stack update whose child changes are all allowed passes
`cdkd diff --recursive --fail-on=any-change` and does not trigger approval.
Without `--recursive` the diff cannot see inside the child, and the nested
stack update still counts. If cdkd cannot establish that Outputs will stay the
same after an allowed update, the check still applies.

## `--security-only`

`--security-only` prints the security changes instead of the diff, like
`cdk diff --security-only`. For each top-level stack whose changes broaden
permissions, including through a nested stack, it prints the AWS CDK CLI's
warning and the security table of that stack and of every nested stack under
it. A stack that broadens nothing prints one line:

```console
$ cdkd diff --security-only MyStack
...
✓ No security-broadening changes for stack MyStack
```

It always checks nested stacks, as if `--recursive` were given, and it cannot
be combined with `--json`. With `--fail-on`, only the stacks it prints count:
`--fail-on=any-change` exits `1` when one of them has a security change, and
`--fail-on=broadening` exits `1` without printing the tables a second time.
`--fail-on=destructive` still reads the whole diff. Secret values are shown as
`***`, as under [`--fail-on=broadening`](#broadening).

The table shows resolved values: parameters, mappings and the ARNs of
unchanged resources. A reference to a resource this deploy replaces or updates
is shown as `${LogicalId}` or `${LogicalId.Attribute}`, as `cdk diff` shows
it, because its value is known only after the deploy.

## `--recursive` (nested stacks)

By default `cdkd diff` does not look inside nested stacks, which matches
`cdk diff`. The parent shows one changed `AWS::CloudFormation::Stack`
resource, with a `TemplateURL` or `Parameters` change, and nothing below it is
inspected.

`--recursive` compares each nested stack with its own state:

```bash
cdkd diff ParentStack --recursive
```

Each nested stack with changes is printed under a `Nested stack: <name>`
header. The name is the nested stack's full name in state, with `~` between
the levels, as `cdkd state show --show-nested` prints it. Nested stacks with
no changes are checked and print nothing.

What a new or removed nested stack looks like, the templates the diff refuses
to load, and nested stacks whose parameters hold secrets are covered in
[cdkd diff: nested stacks](cli-diff-nested-stacks.md).

## List-typed parameters in `Fn::Equals`

> [!WARNING]
> A list-typed parameter compared against a string in `Fn::Equals` is always
> unequal. A resource gated on that condition is pruned, so the next deploy
> deletes it. Read the DELETE lines of `cdkd diff` before deploying.

A `Ref` to a list-typed parameter resolves to a list, and `Fn::Equals`
compares the shape of its two sides as well as their content. A list is never
equal to a string. For a `List<String>` parameter `Envs` that defaults to
`prod`:

```yaml
Fn::Equals: [{ Ref: Envs }, 'prod']     # false: ["prod"] is not "prod"
Fn::Equals: [{ Ref: Envs }, ['prod']]   # true: compare against a list
```

To make the condition true, compare against a list as in the second line, or
declare the parameter `Type: String`.

## In this section

- [cdkd diff: JSON output](cli-diff-json.md): the `--json` schema, field by field.
- [cdkd diff: stack outputs](cli-diff-outputs.md): how output changes are shown,
  and why the Outputs section is sometimes missing.
- [cdkd diff: secrets and NoEcho values](cli-diff-secrets.md): why a value prints
  as `***` or is withheld.
- [cdkd diff: nested stacks](cli-diff-nested-stacks.md): `--recursive` in detail,
  refused nested templates, and secret-fed nested parameters.
- [cdkd diff: incomplete or malformed state](cli-diff-state-records.md): what the
  diff does when the state record lacks a value or is damaged.

## Related

- [Stop on Destructive Changes](destructive-changes.md): using
  `--fail-on=destructive` with `cdkd deploy --require-approval`
- [cdkd deploy](cli-deploy.md): applying what this previews
- [cdkd deploy: safety & compatibility flags](cli-deploy-safety.md): `--no-cfn-fallback` and the other guards
- [`cdkd validate`](cli-validate.md): the problems that would stop a deploy, over every stack
- [`cdkd drift`](cli-drift.md): compare state against what AWS actually holds
- [`cdkd scrub`](cli-scrub.md): repair state records holding plaintext secrets
- [Use Another Stack's Outputs](cross-stack-references.md): how `Fn::ImportValue` and `Fn::GetStackOutput` resolve
- [CLI Reference](cli-reference.md): the flags every command shares
- [cdkd diff internals](cli-diff-internals.md): the rules behind the edge cases
