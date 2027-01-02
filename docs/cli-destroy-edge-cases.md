---
title: "cdkd destroy: interruption and damaged state"
description: "What happens when you interrupt cdkd destroy, why a damaged state record is refused and how to repair it, and how to destroy when the CDK app does not synthesize."
---

# cdkd destroy: interruption and damaged state

This page covers three situations in which a destroy does not run from start
to finish: you interrupt it, the stack's state record is damaged, or the CDK
app does not synthesize. It is part of
[cdkd destroy](cli-destroy.md).

## Interrupting a destroy (Ctrl-C / SIGTERM)

Pressing {kbd:ctrl+c} once stops a destroy cleanly, and running the same
command again finishes it. CI cancellation sends SIGTERM, which cdkd treats
the same way. This applies to `cdkd destroy` and `cdkd state destroy`.

```bash
# Ctrl-C: in-flight deletes finish, state is preserved
cdkd destroy MyStack

# the re-run picks up the remaining resources
cdkd destroy MyStack
```

After the first {kbd:ctrl+c}, cdkd starts no new deletes. The deletes that are
already running finish, cdkd saves the state record with what is left, and it
releases the stack lock. It prints
`Destroy interrupted by Ctrl-C. State preserved` and exits `2`. Under `--all`
it also stops before the next stack starts.

The interrupted stack keeps its `state.json` and its deployment-event history.
That is why `--purge-events` does nothing for it.

### A second Ctrl-C quits at once

A second {kbd:ctrl+c} quits without waiting for the running AWS call. cdkd
spends up to a second saving the state record with the deletes it had in
flight, then releases the lock and exits `130`. The stack lock may still be
left behind. cdkd prints the command that clears the lock:

```bash
cdkd force-unlock MyStack --stack-region us-east-1
cdkd destroy MyStack
```

### Deploying after an interrupted destroy

A deploy can follow a destroy that was force-quit or killed, before the
destroy was run again. A destroy records in the state, before its first
delete, that it has not finished. The next `cdkd deploy` of that stack then
checks in AWS each resource the destroy may have deleted, and handles each
one by what AWS reports:

| AWS reports | The deploy |
| --- | --- |
| The resource is gone | Re-creates it, printing `<id> (<type>) was deleted by an interrupted cdkd destroy; re-creating it.` |
| The resource exists | Keeps its record. Until the longest time a cdkd delete may run has passed since the later of the destroy and the last delete of it, each later deploy checks it again. |
| Nothing it can read | For a resource the template declares, refuses before any change and names it: run the destroy again, or drop the record with `cdkd state orphan <stack> --resource <id>` once it is confirmed gone. Otherwise keeps checking it. |

A resource that is still being deleted counts as existing, so wait for the
deletes the destroy sent to finish before you deploy. A refactor of such a
stack is refused until a deploy has checked it in AWS, and after that for a
resource that deploy found still in AWS while the window lasts. `cdkd diff` warns that
the stack's last destroy was interrupted and reads each of these resources in AWS
as the deploy does: one that is gone shows as a create, and one it cannot read
makes the preview exit `3`, as the deploy would refuse. It saves nothing.

A deploy deletes the resources removed from its template the same way, once
everything else succeeded. A deploy force-quit or killed during those deletes,
or one whose delete stopped while AWS may still finish it, leaves the same kind
of record. Before its first such delete it records them in the state, one extra
state write for a deploy that removes something. The next deploy checks them as
above and names the earlier deploy in its messages:

| The resource | The deploy |
| --- | --- |
| Added back to the template, and gone from AWS | Re-creates it, printing `<id> (<type>) was deleted by an earlier cdkd deploy or rollback; re-creating it.` |
| Still left out of the template | Plans its delete again. |

A replacement can delete the old resource while its record still names it:

- before creating the new one (a type AWS links one at a time, `--replace`
  over a held name, `--recreate-via-*`, a type that cannot be updated in place);
- after creating the new one, when its delete cannot wait for the end of the
  deploy (an IAM inline policy, a new copy keeping the old physical id, or a
  record holding `NoEcho` values).

Before that delete the deploy records the resource in the state: one state
write, shared by such deletes that start together.

A replacement inside the resource's own update (an IAM role or managed policy,
an ACM certificate, an API Gateway resource, when the plan did not show the
replacement) creates the new copy first. Before the old delete, one state write
points the record at the new copy and lists the old one in
`supersededResources`, so a kill at any later point leaves the next deploy the
new copy, and that deploy deletes the old one if AWS still has it. A new copy
with `NoEcho` attributes is recorded as above instead. Under
`UpdateReplacePolicy: Retain` the update sends no delete: the old resource stays,
named by no record, as CloudFormation leaves it. A deploy killed before the
new record is saved, or a failed one whose old resource is gone, leaves the
next deploy checking it as above, the change reverted or not. It re-creates
the resource when AWS reports the old one gone, with the same
`was deleted by an earlier cdkd deploy or rollback; re-creating it.` line, and refuses as
in the table when AWS cannot be read.

A rollback saves the state after each step (steps that finish together share
one save): the automatic one after a failed
deploy, `cdkd rollback`, and the revert of a nested stack. Before it deletes a
resource that a record still names, it records that resource the same way: a
created resource or a replacement's new copy. A revert whose update replaces
the resource points the record at the new copy first, as a deploy does. A rollback killed or force-quit partway leaves the steps it took
recorded:

| The step | The next deploy |
| --- | --- |
| A delete the kill interrupted | Checks the resource as above and re-creates it when AWS reports it gone. |
| A revert of an in-place update | Its record names the keys the revert sends until the step's save, so the deploy sends them again. A revert whose keys cannot be saved is not sent. Once the rollback has ended, or stopped at a first Ctrl-C, a revert that sent nothing (refused before the send, held, left by `--orphan`, not reached) names no keys. |
| A finished step | Reads its record as the rollback left it, so a deleted resource is created and a reverted one is updated to the template. |

A rollback writes the state once more before its first in-place revert and
before each such delete. `cdkd diff` previews these records as the next deploy
plans them.

### Edge cases

- **A signal just after a stack is picked up.** For a short time after cdkd
  starts on a stack, the clean stop is not yet in place. A first {kbd:ctrl+c}
  in that window quits at once, as a second one does.
- **A forced quit between two stacks.** When the signal arrives between two
  stacks, or before a stack's teardown started, cdkd cannot know which lock to
  name. It prints `cdkd force-unlock '<stack-name>'` for you to fill in.
- **A signal after the last stack was destroyed.** Nothing is left to re-run,
  so that run exits `0`.

## A nested stack whose create did not finish

A deploy can stop while it creates a nested stack: a resource in it fails under
`--no-rollback`, you interrupt the deploy, or the process is killed. The parent
then records the nested stack as not finished, and the next command treats it
as a nested stack the parent has:

| What runs next | What happens to the nested stack |
| --- | --- |
| `cdkd destroy`, `cdkd state destroy` | Deleted with the parent |
| `cdkd deploy` of the same app | Continued from what it already holds |
| `cdkd deploy` of an app without it | Deleted; `cdkd diff` lists the delete |
| `cdkd rollback` | Left as it is; `--revert-failed` deletes it |
| `cdkd drift` | The resources it recorded are checked under its own name; a warning says there may be more |
| `cdkd export` | Refused until a deploy finishes it |

`DeletionPolicy: Retain` on the nested stack keeps it in each of these cases.
Its record stays under `<parent>~<child>`, and cdkd prints the
`cdkd state destroy` command that deletes it. `RetainExceptOnCreate` keeps it
the same way, as CloudFormation does when you delete the parent. Only a
rollback of the create deletes it: the automatic one, or
`cdkd rollback --revert-failed`.

Under `Retain`, `--revert-failed` removes the nested stack from the parent and
keeps its resources. A deploy of the same app then refuses to create it over
them. Delete them with the printed `cdkd state destroy` command, or drop the
record and keep them with `cdkd state orphan`, then deploy.

### Records an earlier cdkd version wrote

An earlier version did not record such a nested stack in the parent, so cdkd
usually cannot prove that it may delete it, and no command on the parent does.
These name it and print the `cdkd state destroy` command that deletes it:

- `cdkd destroy` and `cdkd state destroy` of the parent
- `cdkd deploy` and `cdkd diff` of an app that no longer declares it, unless the
  earlier version was killed (`kill -9`)

The exception is a nested stack that was created in full before a later step of
its create failed. The rollback journal proves that, so `cdkd destroy` of the
parent deletes it.

A deploy of the same app continues what an earlier version left, except after a
kill: then it refuses to take the nested stack over. Once a deploy continues the
nested stack, it belongs to the parent again. If a later resource of that deploy
fails, the automatic rollback deletes the nested stack, with what it held before
the deploy. To keep it, run the deploy with `--no-rollback`.

### After `cdkd orphan`

A nested stack that `cdkd orphan` removed from the parent is yours: no command
on the parent deletes it. `cdkd destroy` names it, with the
`cdkd state destroy` command. A deploy of the same app refuses to create the
nested stack over it, and prints the commands that delete it or drop its
record.

## A damaged state record refuses the destroy

cdkd refuses to destroy a stack whose state record has the wrong shape in a
field the destroy depends on. It refuses before the confirmation prompt, with
the code `STATE_RESOURCES_MALFORMED` and exit `1`, and names the record and
its region. A state record gets into this shape when it was edited by hand or
cut short.

cdkd refuses because every guess would lose something. If it read a damaged
resource list as empty, for example, it would delete the record and leave
every resource running in AWS with nothing left to say what they were.

### Repairing the record

Look at the record, repair it in the state bucket, and run the destroy again:

```bash
cdkd state show MyStack --stack-region us-east-1 --json
```

If you want the record gone and the AWS resources left running,
`cdkd state orphan` drops it without touching AWS:

```bash
cdkd state orphan MyStack --stack-region us-east-1
```

This works when the damaged field is `resources`, `outputs` or `orphans` as a
whole. Leave out `--stack-region` for an old record that carries no region of
its own. Prefer repairing when the resources still matter, because orphaning
leaves them untracked.

### What is checked

| Field | Refused when it is | When the field is absent |
| --- | --- | --- |
| `resources` | Not an object | Refused |
| One entry of `resources` | Not an object, or has no `resourceType` | — |
| An entry's `properties` | Not an object | Refused |
| `outputs` | Not an object | Accepted |
| `orphans` | Not a list, or holds an unusable or duplicate entry | Accepted |

"Not an object" means a string, a list, a number, a boolean or `null`. A
nested stack's record that is reached through its parent's destroy is checked
the same way.

The sections below say what each check protects. The reasoning and the
behaviour for each shape are in
[cdkd destroy internals](cli-destroy-internals.md#damaged-state-records). What
every other command does with the same record is in
[State Store](state-management.md).

### A malformed `resources` map refuses the destroy

The `resources` map is the list of what a destroy deletes. A map that is not
an object names nothing cdkd can delete. The run could then only remove the
record and report success while every resource was still running. A stack
always has a resource map, so a record without one is refused too.

The refusal prints the `cdkd state orphan` command as a template for you to
fill in. When the stack name or region is not a plain identifier, it prints no
target and points you at `cdkd state list --json` to read the exact name. See
[State Store](state-management-malformed-records.md#resources-is-not-an-object).

Two situations change what the refusal stops:

- **A nested stack's record is damaged.** The parent's destroy finishes its
  other deletes, ends with errors, and keeps its own state. Repair the nested
  stack's record and run the destroy again.
- **`--all`.** The refusal ends the run. The stacks cdkd had not reached yet
  are untouched.

### An unreadable resource record refuses the destroy

One entry of the map is `null`, a string, a list, or an object with no
`resourceType`. cdkd cannot tell how to delete it, so it refuses and names the
entries.

This refusal offers no `cdkd state orphan` template. Every other entry is
readable, and dropping the whole record would give up more than the one
damaged entry requires. Repair the entry instead.

An entry that names its type but has no usable `physicalId` is not refused.
cdkd skips that one resource; see
[A state record cdkd cannot address](cli-destroy-skipped.md#a-state-record-cdkd-cannot-address).
What other commands do is in
[State Store](state-management-malformed-records.md#one-resources-entry-cannot-be-read).

### An unreadable `properties` map refuses the destroy

An entry's `properties` decide what its delete does: whether an RDS instance
takes a final snapshot, whether an ECR repository is emptied first, which
resources the `--remove-protection` prompt counts. cdkd also works out the
order of the deletes from them.

If cdkd read damaged properties as empty, a delete would take the wrong path
after earlier resources were already gone. So a `properties` map that is
missing or not an object is refused.

An entry that its own `DeletionPolicy` retains is refused as well. cdkd does
not delete it, but its references to other resources still decide their order.

### A malformed `outputs` map refuses the destroy

The destroy reads `outputs` to decide whether it must check that no other
stack still imports from this one. A damaged map would make cdkd either invent
exports or skip the check. Skipping it would delete a record that other stacks
still read from.

A record with no `outputs` field is accepted, because cdkd writes such records
on purpose.

### A malformed `orphans` list refuses the destroy

`orphans` lists the `DeletionPolicy: Retain` resources that an earlier failed
deploy left in AWS. The destroy prints them before it deletes anything. That
listing is your only notice that cdkd stops tracking them, and a damaged list
would hide them.

The list is refused when it is not a list, when it holds an entry cdkd cannot
use, or when two entries share a `logicalId`. cdkd checks it when it first
reads the record and again once the stack is locked. A record with no
`orphans` field is accepted.

What other commands do is in State Store:
[when the field is not a list](state-management-malformed-records.md#orphans-is-not-a-list)
and
[when one entry cannot be read](state-management-malformed-records.md#one-orphans-entry-cannot-be-read).

## Destroying without a working CDK app

`cdkd destroy` can still delete a stack when the CDK app does not synthesize,
as long as you name the stack by its exact physical name. `--all`, display
paths and wildcards need the app.

```bash
cdkd destroy MyStage-Api          # exact physical name: works without the app
cdkd state destroy MyStage-Api    # never synthesizes
```

The reason is that display paths such as `MyStage/Api` exist only in the
synthesized app. A state record carries physical names only. So what works
depends on whether synthesis succeeded:

| Situation | `--all` and wildcards | An exact physical name |
| --- | --- | --- |
| The app synthesizes and has stacks | Work | Works |
| The app synthesizes but has no stacks | Refused | Found in state |
| Synthesis failed, or no app is configured | Refused | Found in state |
| A CDK Stage failed to load | Refused | Refused |

When synthesis failed, the synthesis error prints as the `Caused by:` line of
the refusal. The last row matches the AWS CDK CLI.

Without a synthesized app, cdkd cannot read which stacks depend on the one you
name, so it destroys only that stack and warns that a stack depending on it
stays deployed. The order between named stacks then follows the order of the
state listing. See [Stacks that depend on a selected stack](cli-destroy.md#stacks-that-depend-on-a-selected-stack).

`--all` and wildcards never fall back to every stack in the state bucket,
because the bucket can hold the stacks of every app that shares it.

`cdkd state destroy '<stack>'` never synthesizes, so it works in every row. It
matches physical names only. The error for a Stage that failed to load names
that command; see
[the failed-Stage note](cli-deploy-safety-assembly-checks.md#a-pre-synthesized-assembly-is-trusted-input).

## Resources the service created that a delete leaves

Some services create resources of their own when you create one, and their
delete does not remove them. CloudFormation leaves them too, so cdkd does not
delete them either, but it names each one after the delete succeeds, on every
path that deletes the resource (destroy, a removal from the template, a
replacement, a rollback), with the AWS CLI command that deletes it:

| Resource | What stays after its delete |
| --- | --- |
| `AWS::Logs::Integration` (OpenSearch) | The OpenSearch Serverless collection CloudWatch Logs created (it bills OCU hours), its encryption, network, data-access and lifecycle policies, and the direct-query data source. The OpenSearch application is named as possibly shared, with no delete command (CloudWatch Logs reuses an existing one), and not at all when the template declares `ApplicationARN`. |
| `AWS::SageMaker::Domain` | The home EFS file system with its mount targets, and the two NFS security groups SageMaker made for the domain. |
| `AWS::Synthetics::Canary` | Every code layer version but the current one (runtimes that publish the code as a layer). |

cdkd reads what identifies them just before the delete, because the delete
erases that link, and keeps it when the delete is retried. If that read fails,
the delete goes ahead and, once it succeeds, cdkd warns how to find them
instead.

## Related

- [cdkd destroy](cli-destroy.md) — the command, its options and what can stop it
- [cdkd destroy: skipped resources](cli-destroy-skipped.md) — a resource the destroy could not confirm it deleted
- [State Store](state-management.md) — state records, locks, and force-unlock
- [`cdkd force-unlock`](cli-force-unlock.md) — clearing a lock a forced quit left behind
