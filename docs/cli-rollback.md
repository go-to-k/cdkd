---
title: cdkd rollback
description: "Revert a stack to its pre-deploy state after a failed or interrupted cdkd deploy, and what the rollback cannot undo."
---

# cdkd rollback

`cdkd rollback [STACK]` puts a stack back the way it was before a deploy that
failed and was not rolled back. That is a deploy that failed under
`--no-rollback`, one you interrupted with {kbd:ctrl+c} (once, or twice to
force-quit, as a cancelled CI job does), one whose terminal was closed, or one
whose automatic rollback stopped partway. It is the cdkd equivalent of `cdk rollback` and
CloudFormation's `RollbackStack`.

```bash
# roll back one stack
cdkd rollback MyStack

# the single journaled stack, if there is exactly one
cdkd rollback

# skip the confirmation prompt
cdkd rollback MyStack --force

# leave a resource out of the replay
cdkd rollback MyStack --orphan MyBucket

# also revert the resource that failed mid-deploy
cdkd rollback MyStack --revert-failed

# DeletionPolicy: Snapshot -> delete without the snapshot
cdkd rollback MyStack --skip-final-snapshot

# also delete protected resources the failed deploy left
cdkd rollback MyStack --remove-protection

# disambiguate a multi-region stack
cdkd rollback MyStack --stack-region us-west-2

# forget one failed CREATE cdkd can never delete
cdkd rollback MyStack --drop-failed MyQueuePolicy
```

Rolling back is one of three ways out of a failed deploy. The other two are
to fix the cause and run `cdkd deploy` again, or to remove the stack with
`cdkd destroy`. [Roll Back a Failed Deploy](rollback.md) explains how automatic and manual
rollback fit together.

## What a rollback reverts

A deploy that ends without a completed rollback leaves a **rollback journal**:
a file beside the stack's `state.json` that lists every operation the deploy
completed. `cdkd rollback` reads that journal and undoes the operations,
newest first.

The rollback needs no CDK app, because it works from the journal and the
state record. That matters when a broken app is the reason you are rolling
back.

```text diagram=rollback-replay
A deploy fails and is not rolled back
  (--no-rollback, Ctrl-C, a force-quit or closed terminal,
   or an automatic rollback that died partway)
        |
        v
Rollback journal: every operation the deploy completed
        |
        v
cdkd rollback replays it, newest first
        |
        +--> Reverted                      +--> Left as it is
             Created:  deleted                  Deleted: cannot be restored
             Updated:  old properties           The operation that failed,
             Replaced: old one re-created,        unless --revert-failed
                       new one deleted          Anything named by --orphan
```

| The failed deploy | The rollback |
| --- | --- |
| Created a resource | Deletes it |
| Updated a resource | Restores its previous properties, `DeletionPolicy` and `UpdateReplacePolicy` |
| Changed only a resource's `DeletionPolicy` / `UpdateReplacePolicy` | Restores the previous policies in state, with no AWS write |
| Replaced a resource | Adopts the old one again, or re-creates it if it was deleted, then deletes the new one |
| Deleted a resource | Does nothing |
| Failed on a resource | Leaves that resource as it is |

Five of these rows have more to them:

- **Created.** The delete follows the resource's `DeletionPolicy`, so a
  `Retain` resource stays in AWS. See
  [DeletionPolicy on a rolled-back CREATE](#deletionpolicy-on-a-rolled-back-create).
- **Updated.** When the record now holds a copy a later failed deploy left,
  because that deploy's rollback kept its new copy for a reader, the update is
  skipped with a warning and the run goes on: that copy stays as the later
  deploy made it, and `cdkd deploy` converges it. When the record names
  another copy no newer segment marked as left (a journal an older cdkd wrote,
  a record changed outside cdkd, or a copy an interrupted earlier run
  re-created), the rollback refuses the
  update (`ROLLBACK_UPDATE_RECORD_ELSEWHERE`) and stops there: nothing is changed, no older segment runs, the journal is
  kept and the run exits 2. `cdkd deploy` re-converges the stack and its
  success clears the journal; or re-run with `--orphan <id>` to leave that
  resource as it is (a nested stack's resource: re-deploy the top-level
  stack). A copy this same run re-created from the old record, or moved to a
  new id by reverting a newer update, is restored as usual; a re-run after an
  interrupted rollback has no such evidence and refuses too.
- **Replaced.** The old resource is usually still in AWS, because its delete
  waits for the deploy to succeed, so it comes back with its data. One deleted
  right away, or deleted first, comes back empty. See
  [Reversing a replacement](cli-rollback-limitations.md#reversing-a-replacement).
- **Deleted.** A deleted resource cannot be restored, as under CloudFormation.
  A deploy runs its deletes after its creates and updates, so a typical
  mid-deploy failure has not deleted anything yet.
- **Failed.** The operation stopped partway, so cdkd does not know what state
  the resource is in. Pass
  [`--revert-failed`](cli-rollback-failed-operations.md#revert-failed-revert-the-resource-whose-operation-failed-mid-deploy)
  to revert it as well.

## Run a rollback

```bash
cdkd rollback MyStack
```

The command prints a plan of what it will do and waits for your answer. Read
the plan before you confirm: it shows each limitation that applies to this
rollback. Nothing has changed in AWS until you answer yes.

In order, the command does the following:

1. **Finds the stack.** With no stack argument, cdkd looks for stacks that
   have a journal. If there is exactly one, it uses that stack. If there are
   several, it lists them for you to pick from. If there are none, it prints
   "nothing to roll back".
2. **Locks the stack** for the whole rollback. If a deploy holds the lock, the
   command fails with the usual lock error.
3. **Prints the plan.** The journal holds one segment for each failed deploy
   attempt. The plan has one block per segment, newest first. A resource a
   copy listed for the next deploy still uses shows as `keep`, the same
   decision the rollback makes, until the rollback first writes to AWS.

   Some rows the rollback decides only when it meets the resource: it reads
   AWS first, or a write answered an id the plan cannot know (a re-created
   resource's new id may be a listed copy's). Such a row says
   `decided at run time` and shows the delete it sends if it does not keep it.
   Every op after it, in older segments and in the nested stacks they revert,
   is then shown as `decided at run time` with the most it may do (a delete,
   a re-create and a delete, or a revert, which for a custom resource may
   delete the id it moves off), and `May be REFUSED at run time` marks where
   the newer-resource check may stop a segment.

   A re-created resource may come back under a new physical id or ARN, and
   the rollback then updates every resource that reads the one it replaced,
   journaled or not. A reverted resource that mints a new revision moves the
   journaled readers whose operations replay after it. A reader moved this
   way may move its own readers in turn. The plan cannot tell whether an id
   changes, so it lists every resource that records a dependency on such a
   step, directly or through another, as `decided at run time`, at its own
   row or after the row that may move it. It names what its rollback may
   then send: for a custom resource, the delete of the physical id the update
   moves it off, and for a replaced resource, a reversal that deletes its new
   copy.

   A delete-first reversal the rollback keeps for a listed copy still
   moves its readers onto the copy it keeps. Because the plan cannot pin such
   a move, every op after the first one that may move a resource, in this and
   every older segment and in the nested stacks they revert, shows the most it
   may do beside what the plan knows of it. Where a newer step may move a value,
   or a nested stack's revert puts back recorded dependencies, an older
   segment's newer-resource check shows `May be REFUSED at run time`. So does
   one a newer failed op the rollback reverts may decide, or a nested stack's
   newer segment that its parent does not replay. Once the rollback may hold
   a delete at all (a failed operation, including an ordinary failed create,
   a read an earlier rollback saved, a copy listed for the next deploy, a
   copy the deploy made that its record no longer names, or a copy a step
   other than a plain delete may leave live), every later delete of another
   resource, in this and every older segment and in their nested stacks,
   shows as `decided at run time`, and a refusal the plan was sure of shows
   as `May be REFUSED at run time`: the plan does not work out which copy
   reads what. A row the plan keeps is never shown that way. None of this
   makes the plan read more: it reads the nested stacks it reads without
   these predictions, and lists their rows at their worst case. A nested
   stack it would not read is named as decided at run time, without a
   preview.

   An op the rollback skips because only an earlier run of `cdkd rollback`
   re-created its copy keeps that segment in the journal, and the rollback
   undoes no older segment. The plan says `STOPS here` after that segment, or
   `May stop here at run time` when an earlier row decides it or the stop
   depends on an identity AWS answers, and shows the older segments' rows as
   `decided at run time`. A nested stack's stop fails its parent's segment
   the same way.
4. **Asks for confirmation.** `--force` or `-y` skips the prompt.
5. **Undoes the segments**, newest first. cdkd saves the state record after
   each operation and removes a segment from the journal once the segment
   finishes cleanly.

> [!NOTE]
> Before an older segment runs, cdkd checks the resources a newer segment's
> deploy wrote that are still in state and that the older segment does not put
> back (an in-place revert puts its record back; a policies restore or an
> already-reverted record only while the record still equals what the segment
> restores). If one of them depends, directly or through other such resources, on a
> resource the older segment would change (revert, delete or replace), or a copy
> a newer segment's rollback kept in AWS by policy (see
> [DeletionPolicy on a rolled-back CREATE](#deletionpolicy-on-a-rolled-back-create))
> reads one, the rollback holds what those resources read:
>
> - It holds each operation they read, what a held operation's own record
>   reads, every operation the replay order puts after a held one, every
>   operation whose record names an object a held record names (an inline
>   policy on a role, group or user, a Route 53 record set, a queue's, topic's
>   or bucket's policy, or a subnet's network ACL or route table), and, once a
>   completed operation is held, the failed operations replayed after the
>   completed ones.
> - It rolls back the rest of the segment and names the held operations on a
>   `HELD` line. It keeps the segment in the journal, undoes no older segment,
>   and exits 2.
> - The plan prints the same `HELD` line (`May be HELD at run time` when an
>   earlier row decides it, or a resource the rollback may move can add to it)
>   and names the older segments as `not run`.
>
> `cdkd deploy` re-converges the stack and its success clears the journal; a
> re-run of `cdkd rollback` finishes the segment once nothing the newer deploy
> wrote reads the held operations. A copy a newer rollback kept in AWS holds
> them on every re-run. In a nested stack's own rollback the segment is still
> refused whole (`ROLLBACK_SEGMENT_READ_BY_NEWER`): nothing in it runs;
> re-deploy the top-level stack.

> [!NOTE]
> A newer segment's failed in-place update that the rollback leaves as AWS holds
> it (its revert was refused, or never sent) may have applied part of what it
> attempted. Before an older segment sends a write to that resource, or to one
> its attempt read (an update, a delete, a re-create under the same id, or a
> reversal that moves its record), cdkd reads the resource once. If AWS holds what its state record
> names on every property the attempt may have sent, or the resource is gone,
> the write goes ahead. Otherwise, or when the read is refused or fails, or a
> property is masked or unsettled, the write is held: it fails with
> `ROLLBACK_NEWER_ATTEMPT_HELD`, naming `cdkd deploy <stack>` and
> `cdkd rollback <stack> --orphan <id>`, and the run goes on with the segment's
> other operations. A held write mid-segment leaves that segment partly replayed,
> as any failed operation does. IAM that allows the write but not the read now
> holds the write.

You can run the command again after a partial rollback. It skips what is
already reverted.

The journal is stored at
`s3://<bucket>/<prefix>/<stack>/<region>/rollback-journal.json`, next to
`state.json`.

### Edge cases

- **The stack's first deploy.** If the oldest segment was the stack's first
  deploy and the state record is empty after the rollback, cdkd deletes
  `state.json` too. `cdkd list` then no longer shows the stack. A first deploy
  stopped before it saved any state leaves a journal and no `state.json`; the
  rollback then starts from an empty record. It refuses instead, leaving
  everything as it is, while a create caught in flight has an unknown outcome:
  run `cdkd deploy` again to finish the stack. A journal without `state.json`
  that holds any later deploy is refused as corrupted.
- **A record in the wrong region.** A state record whose own `region` field
  disagrees with the region of its S3 key is refused while it still lists
  resources. See [State Store](state-management.md).
- **An unusual stack name or region.** A name that is not a plain identifier
  is possible only with a hand-written state key. The plan and the prompt
  describe it instead of printing it, and point you at
  `cdkd state list --long`.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[stack]` | — | Stack to roll back. Omit it when exactly one stack has a rollback journal. |
| `--force` | off | Skip the confirmation prompt. `-y` / `--yes` does the same. |
| `--orphan <logicalId>` | — | Skip the resource during replay, like `cdk rollback --orphan`. Repeatable. |
| `--revert-failed` | off | Also attempt to revert the resource whose operation failed mid-deploy. |
| `--drop-failed <logicalId>` | — | Remove one failed CREATE from the journal after you checked its resource by hand. |
| `--skip-final-snapshot` | off | Delete a rolled-back CREATE whose `DeletionPolicy` is `Snapshot` without the final snapshot (data loss). |
| `--remove-protection` | off | Turn deletion protection off before the rollback deletes a resource the failed deploy left. |
| `--stack-region <region>` | — | Region of the target stack, when the same name has state in more than one. |
| `--state-bucket <bucket>` | `CDKD_STATE_BUCKET` / `cdk.json` | S3 bucket holding the state records and the journal. |
| `--state-prefix <prefix>` | `cdkd` | S3 key prefix for state files. |
| `--profile <profile>` | — | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--verbose` | off | Verbose logging. |

`--revert-failed` and `--drop-failed` are described in
[cdkd rollback: failed operations](cli-rollback-failed-operations.md).

### `--orphan`

`--orphan <logicalId>` tells the rollback to leave one resource alone. What
that means depends on what the deploy did to the resource:

- A resource the deploy created stays in AWS, and cdkd removes it from the
  state record.
- A resource the deploy updated keeps its new properties, and the state record
  is kept as it is.

A resource you leave alone may use one the same deploy created, or the new
copy of one it replaced. The rollback does not delete that resource: it keeps
it in AWS and in the state record, warns, and exits 2. The next
`cdkd deploy` decides what it keeps. A replacement whose reversal cannot keep
its new copy (it deletes the new copy before re-creating the old one, or the
new copy cannot be recorded for a later delete) is not reversed: the rollback
fails on it, and a re-run with `--orphan` for the replaced resource too keeps
its new copy.

### `--remove-protection`

`--remove-protection` turns deletion protection off on a resource before the
rollback deletes it. It covers the same types as
[`cdkd destroy --remove-protection`](cli-destroy.md#remove-protection-bypass-deletion-protection-on-destroy).

The flag applies to a resource the failed deploy finished creating. It also
applies to a resource that a failed create left behind, when cdkd can prove it
is that resource and no other stack holds it. When the rollback deletes or
reverts a nested stack, the flag applies to that nested stack's own resources
too.

### `--role-arn`

The journal records the role the failed deploy ran with. If it recorded one
and you pass none, cdkd prints a note and the rollback runs with your current
credentials.

## DeletionPolicy on a rolled-back CREATE

When a rollback deletes a resource the failed deploy created, it follows that
resource's `DeletionPolicy`, as CloudFormation does. A resource you marked
`Retain` is therefore kept.

| `DeletionPolicy` | What the rollback does |
| --- | --- |
| `Retain` | Leaves the resource in AWS |
| `Snapshot` | Takes the final snapshot, then deletes |
| `RetainExceptOnCreate`, `Delete` | Deletes |
| Absent | Applies CloudFormation's default |

The plan says which of these will happen before you confirm.

- **`Retain`.** cdkd notes the kept resource in the state record. A later
  deploy adopts it again only on a stack first deployed before generated names
  carried a suffix; on any other stack it creates a new resource under a new
  name beside it, and [`cdkd import`](import.md) adopts the kept one. The
  plan labels it `orphan`, and the rollback prints its physical id.
- **`Snapshot`.** `--skip-final-snapshot` deletes without the snapshot. How
  each type is snapshotted is the same as for a destroy; see
  [final snapshots](cli-destroy-guards.md#deletionpolicy-snapshot-final-snapshots-on-delete-skip-final-snapshot).
- **Absent.** CloudFormation's default is `Snapshot` for an
  `AWS::RDS::DBCluster` or a standalone `AWS::RDS::DBInstance`, and a plain
  delete for everything else.

The same table applies to the delete of a CREATE that failed partway, on every
path that deletes one.

A copy a rollback leaves in AWS because of the template's `DeletionPolicy` or
`UpdateReplacePolicy` (for example a failed replacement kept by `Retain`) that
state no longer names is no longer managed by cdkd: no deploy or destroy deletes
it. While an older segment remains, the rollback saves the copy on it in the
rollback journal before the state save of the step that kept it, and names the
copy in a warning. An older segment whose rollback would change anything that
copy reads (revert, delete or replace), or that names in any op a resource a
record the copy reads depends on (which a repoint may update), holds those
operations (exit `2`, the rest of the segment rolled back), on that run and on
any re-run; `cdkd deploy` converges the stack. The plan shows them as
`May be HELD at run time` when a newer segment may keep a copy. A copy with no recorded reads holds every older
segment that acts on anything. A copy a failure or `--orphan` left is not kept
this way: within the same run the rollback keeps the copy it reads, as before.
Delete the copy by hand
once nothing needs it. A journal that holds such a copy is written at
`journalVersion` 2, which a cdkd older than this one refuses with an upgrade
message.

### Edge cases

- **A resource cdkd cannot snapshot.** The plan labels it
  `cdkd cannot snapshot this resource; the rollback will REFUSE it`. The
  rollback then fails that one operation and keeps the journal. An RDS
  cluster or instance, a Neptune cluster or an ElastiCache cache cluster
  managed through Cloud Control is not refused: the rollback deletes it
  through RDS, Neptune or ElastiCache with the snapshot, and an RDS read
  replica or cluster member without one, as
  CloudFormation does. See
  [When cdkd refuses to delete](cli-destroy-guards.md#when-cdkd-refuses-to-delete).

## The same stack name under another state prefix

`cdkd rollback` refuses when the state bucket also records the stack and
region under another `--state-prefix`. It refuses under the lock, before the
plan, the prompt and any replay.

A rollback deletes what the failed deploy created. When two prefixes record
one stack name, a create may have been handed the other deployment's
resource, so deleting it is not safe.

Drop the record you are not keeping with the `cdkd state orphan ...
--state-prefix <prefix>` command the refusal prints, and run the rollback
again. The answer comes from the [stack registry](state-store-registry.md).
If S3 denies access to the stack's marker, the rollback warns and falls back
to listing the bucket's prefixes.

## Known limitations

A rollback cannot undo everything. The plan shows each of these before you
confirm.

- **A deleted resource** cannot be restored.
- **A resource whose previous properties name a copy lost before the deploy**
  (an earlier rollback could not re-create it) cannot be reverted: AWS refuses
  that copy for good. The rollback tries, then leaves the resource as the deploy
  made it, keeps any resource the deploy created that it uses, and warns with
  `cdkd deploy` as the way to re-converge them. The plan does not show this one
  before you confirm: it is known only from AWS's refusal.
- **The resource whose operation failed** is left as it is unless you pass
  `--revert-failed`. See
  [failed operations](cli-rollback-failed-operations.md).
- **A replaced resource** is adopted again when its delete had not been sent;
  one that was already deleted is re-created, and its data does not come back.
  See
  [Reversing a replacement](cli-rollback-limitations.md#reversing-a-replacement).
- **Old asset objects** must still exist. A revert that points at an old asset
  (a Lambda function's `Code.S3Key`) needs that object to still exist.
  [`cdkd gc`](cli-gc.md) keeps every asset a pending rollback journal names;
  an object deleted another way cannot be restored.
- **A value fed by a `NoEcho` parameter** is not reverted. See
  [`NoEcho` values are not reverted](cli-rollback-limitations.md#noecho-values-are-not-reverted).
- **A nested stack** is reverted through its own journal. See
  [Nested stacks](cli-rollback-limitations.md#nested-stacks).
- **A deploy killed outright** (`kill -9`, an out-of-memory kill, a power
  loss) leaves no journal. See
  [A deploy that was killed](cli-rollback-limitations.md#a-deploy-that-was-killed).
- **A second snapshot.** For Redshift and ElastiCache, running the rollback
  again after a snapshot succeeded and its delete failed takes a second
  snapshot, which AWS bills for. EBS volumes reuse the first one.
- **An IAM inline policy name moved between resources.** If the failed deploy
  moved a policy name between resources on one role, group or user, the
  rollback can leave that principal without the policy. The rollback warns
  when it cannot put the policy back. The next change to the resource, or
  `cdkd drift --revert`, restores it
  ([details](cli-rollback-internals.md#iam-inline-policy-names-moved-between-resources)).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Fully clean. The journal is deleted. |
| `1` | Hard error. |
| `2` | Partial. See below. |

Exit `1` covers these among others: no journal for the stack you named,
several journaled stacks and no stack argument, the lock held by another run,
a journal written by a newer cdkd, and a credentials error.

Exit `2` covers four outcomes. They differ in whether running the rollback
again helps:

- **An operation failed, or the run was interrupted.** The journal is kept, so
  run the rollback again. When AWS refused a revert as an invalid request
  (Amazon Keyspaces cannot drop a column, for one), a re-run sends the same
  request: the message names the two ways out instead, a `cdkd deploy` of the
  version you want to keep, or `--orphan` for that resource, which keeps any
  resource the rollback created that it still uses. A nested stack whose
  revert failed only on such refusals is named the same way, with a deploy of
  the top-level stack as its way out.
- **An operation was skipped with a warning.** Its segment is removed from the
  journal, because a re-run would skip it again. A
  `ROLLBACK_RESOURCE_SKIPPED` event records it.
- **An operation was reverted but left something behind.** The segment is
  removed. A `ROLLBACK_RESOURCE_SUCCEEDED` event with a `reason` records it.
- **Operations were held for a newer deploy's resources.** The `HELD` line
  names them and what reads them. The segment and every older one stay in the
  journal. A re-run holds them again while those resources read them:
  `cdkd deploy` converges the stack and its success clears the journal.

The third outcome is one of these: a new copy that
`UpdateReplacePolicy: Retain` kept, a new copy whose delete failed, or a
reversed replacement whose re-create returned the live new resource.
`cdkd events` shows the events. In the last case the replacement is not
reversed: state keeps the live resource's record, with the failed deploy's
properties, so the next `cdkd deploy` applies the template's properties to it
(an SNS subscription re-created to add a filter is one: SNS returns the live
subscription to the rollback's `Subscribe`).

### Edge cases

- **No stack has a journal.** A bare `cdkd rollback` prints "nothing to roll
  back" and exits `0`.
- **You decline the prompt.** The command exits `0`.
- **No terminal.** Reaching the prompt without a terminal is refused with
  `NON_INTERACTIVE_CONFIRM` and exit `1`. Pass `--force` or `-y`; piping `y`
  in does not work.
- **{kbd:ctrl+c} or SIGTERM.** The rollback starts no further operation, waits
  for the running ones, keeps the journal and exits `2`.

The full cross-command table is in the [CLI Reference](cli-reference.md).

## In this section

- [cdkd rollback: failed operations](cli-rollback-failed-operations.md): what
  `--revert-failed` does, what happens to a resource a failed create left
  behind, and `--drop-failed`.
- [cdkd rollback: limitations](cli-rollback-limitations.md): reversing a
  replacement, `NoEcho` values, nested stacks, resource names, and how a
  rollback interacts with `cdkd import` and `cdkd export`.

## Related

- [Roll Back a Failed Deploy](rollback.md) — how automatic and manual rollback fit together
- [cdkd destroy](cli-destroy.md) — the other way out of a failed deploy
- [State Store](state-management.md) — state records, locks, and force-unlock
- [`cdkd gc`](cli-gc.md) — the asset retention a replay depends on
- [Troubleshooting](troubleshooting.md) — what to do when a rollback fails
- [cdkd rollback internals](cli-rollback-internals.md) — the exact ownership and ordering rules
