---
title: Roll Back a Failed Deploy
description: "What cdkd undoes when a deploy fails, how to keep the partial stack with --no-rollback, and how to revert it later with cdkd rollback."
---

# Roll Back a Failed Deploy

When a resource fails partway through `cdkd deploy`, cdkd undoes what that
deploy had already done to the stack and exits with a non-zero code. The
stack returns to how it was before the deploy. This is called a rollback, and
it happens without you asking for it.

For example, suppose `MyStack` is already deployed and you add a queue and a
Lambda function to it. On the next deploy the queue is created and the
function fails. cdkd deletes the new queue, leaves the rest of the stack as
it was, and reports the function's error. You fix the cause and deploy again.

The rest of this page is for when you want something else:

```bash
cdkd deploy MyStack                 # a failure rolls the stack back
cdkd deploy MyStack --no-rollback   # a failure leaves the partial stack
cdkd rollback MyStack               # roll back a partial stack later
```

## What the automatic rollback undoes

The rollback handles each resource according to what the failed deploy had
done to it. It works through them in the reverse of the order the deploy
used, then deletes the resources the deploy created, except where one step
needs another first, as in CloudFormation's rollback: a step that restores an
old configuration (an in-place update, a re-created replacement) runs after
whatever that configuration refers to is restored, also through resources the
deploy did not change, and a step that deletes a resource (a replacement's new
copy, a created resource) runs after whatever refers to it has moved off it.
Neighbouring steps that revert in place, or that delete created resources, run at
the same time where nothing orders them, up to `--concurrency` at once (20 in
`cdkd rollback`). A step AWS refuses while others run is tried once more after
the steps ahead of it. Replacements, nested stacks, custom resources, IAM users and
access keys and settings of the whole account run one at a time, and so does a revert that gives another resource a
new value to read (a regenerated secret, a launch template version). A
Lambda event source mapping whose failure destination needs the function
role's policy is restored after that policy; a created resource that refers
to a replacement's new copy is deleted before that copy. A policy that names a
role (`AWS::IAM::Policy`, `AWS::IAM::ManagedPolicy`) is also restored before a
resource whose previous configuration uses that role, directly or through
another resource, even though neither refers to the other: an AgentCore gateway
target gets its old function back once the gateway's role may invoke it. That
order gives way when the policy itself has to wait for the resource: the policy
is replaced, or needs something that is, and the resource still uses the new
copy. When restoring a
Secrets Manager secret makes AWS generate a new value (the deploy had changed
its `GenerateSecretString`), the secret is restored before the resources that
read it through a `{{resolve:secretsmanager:...}}` reference, and they get its
new value. That includes the resource whose own update failed, and a reader a
`cdkd rollback` re-run restores after the secret already was. Where the
resources' recorded dependencies form a cycle, cdkd keeps the reverse
completion order for that pair and warns. A reader can stay ahead of its
secret that way, when its own update failed and the secret is in a nested
stack, or when an earlier run of the rollback restored it. It then gets a
warning naming `cdkd drift <stack> --revert`, which restores the reader from
the secret's current value. After an interrupt, the re-run no longer knows a
reader whose own update had failed and which was already restored, so run that
command if `cdkd drift` reports it.

```text diagram=guide-rollback-undo
                    A resource fails mid-deploy
          (resources the deploy did not touch are left alone)
                                 │
              ┌──────────────────┴──────────────────┐
              ▼                                     ▼
  Created by this deploy                Updated by this deploy
    deleted                               set back to the properties
    Retain: left in AWS                   cdkd had recorded
    Snapshot: snapshotted, then deleted
              ▼                                     ▼
  Replaced by this deploy               Deleted by this deploy
    old resource re-created,              cannot be restored
    new one deleted                       the rollback warns and
    data in the old one is not            moves on
    recovered
```

| The deploy had | The rollback |
| --- | --- |
| Created the resource | Deletes it, unless a resource the rollback could not revert still uses it, or a replaced resource's copy cdkd keeps in state for the next deploy to delete depends on it: then it is kept, and recorded |
| Updated the resource | Sets it back to its previous properties. If those name a copy of another resource that was lost before the deploy, AWS refuses that for good: the rollback leaves it as the deploy made it, warns, and names `cdkd deploy` |
| Replaced the resource | Re-creates the old one and deletes the new one. A new one that a resource kept by the rollback still reads stays recorded for the next `cdkd deploy` to delete; one holding a `NoEcho` value is recorded as the state holds it, with `***` for the value. When nothing could keep the new one past that step (the deploy deleted the old one first, or the new one is an inline IAM policy or a custom resource whose delete needs a `NoEcho` value), that step waits until the resources the deploy created or replaced that read the new one are deleted or reversed, where they do not need it first, and leaves the replacement as the deploy made it, keeping the new one in state, when one of them kept its copy: the rollback then ends naming `cdkd deploy` when that copy stays (a kept or listed copy), or keeps its journal for a re-run when the copy's own step failed. A resource that needs the old one first is reversed after it; when its own new copy then stays recorded, the rollback warns that the next deploy's delete of that copy may fail without the new one |
| Deleted the resource | Cannot restore it; warns and moves on |
| Not touched the resource | Leaves it alone |

Every delete the rollback sends, including the one a provider sends inside
its own update when the revert replaces the resource there (an IAM role or
managed policy, an ACM certificate, an API Gateway resource, an EC2 route, an
SNS subscription, an ingress rule, a Route 53 record), is checked just before
it is sent against every copy that may still be live in AWS with no record
naming it: the rollback tracks each copy the journal says may exist (a
replacement's copies, a created resource, a custom resource's moved-off id, a
failed create) and each leftover of a create it sends, and lets one go only
once AWS confirms it deleted, so a copy whose delete failed, was held or is
still waiting stays tracked. The journal records each confirmed delete, so a
re-run after a stopped pass does not track that copy again; what a copy a failure left live reads is saved there too, so the re-run keeps those deletes even once the operation that made the copy has left the journal. A copy is a logical ID's physical ID of a type;
for a type whose ID is shared, its recorded scope (such as an API Gateway
stage's API) only tells two copies apart. A confirmed delete lets go that
logical ID's copy, and another logical ID's copy of the same resource only when
both record the same readable scope. A copy whose scope is recorded masked, or not
recorded at all, is never let go by a record or a delete: the rollback keeps what it reads, warning
that it still uses it. A tracked copy reads what its own
record depends on, or, when its record never landed, the template dependencies
the journal saved with its operation; no copy of a deploy reads one a failed
operation of that same deploy made. A copy from a journal an
older cdkd wrote, with neither, is taken to read every other resource of the
stack until it is gone. It is also checked against the
moved-off ids the rollback has not yet decided. When one of
them still reads what would be deleted, the delete is not sent: the rollback
keeps that resource and warns, naming the reader. A copy only a `Retain` or
`Snapshot` policy left (every note of it is the policy's) does not hold a
replacement's new copy or a created resource, as in CloudFormation; the
in-update `UpdateReplacePolicy: Retain` keep, which also reports its copy left
live, does hold them.

When the rollback does not restore a replaced resource (its reversal failed or
was refused, a copy the rollback keeps still reads its new one, or `--orphan`
names it), a
resource whose previous configuration depends on it (a reference, or a
`DependsOn`) is not set back either: cdkd sends nothing for it and leaves it as
the deploy left it, rather than point it at a copy that is not there. While the
replacement's reversal failed, the rollback journal keeps both: a re-run
reverts them once the failure is fixed, and `--orphan` for the replacement
leaves both. Otherwise the rollback names `cdkd deploy`.

A rollback re-run that finds a resource on a copy an earlier, interrupted run
re-created acts on that copy only by a delete or an in-place revert, and only
when the record carries the identity the re-create's create call returned (a
RoleId, a creation time).
Names are reused: a fixed-name resource deleted and created again between the
two runs gets the same id. The delete compares that identity with the live
resource and sends nothing when another resource holds the name; a reversal
that re-creates the old copy first reads the identity before it creates
anything; an in-place revert (or a step that only restores the DeletionPolicy
in state) first reads the identity right before it would send, and reverts
only while AWS still answers it. This holds for an IAM role, user, group, instance profile or managed
policy and an ECR repository deployed through the SDK. Any other step on such a
copy (one that would take it as already reverted, unless the earlier run's
journal records that its reversal or revert landed, or a copy of another type, a
record without the identity, or a link an older cdkd wrote) leaves it as it is,
with a warning naming it and `cdkd deploy` or `cdkd destroy` to finish; the run
exits 2 and the journal is kept. An id AWS generates itself (a secret's ARN)
needs no identity. The plan shown before the prompt shows the same skips. A
rollback whose journal holds no re-create link makes no extra call.

A resource can still be busy with the update the rollback undoes: a Redshift
Serverless namespace stays `MODIFYING` for minutes after a password change.
When Cloud Control fails the revert because of that (`NotStabilized` or
`ResourceConflict`), cdkd says so, waits, and sends the revert again, up to
four more times, deciding on none after 15 minutes; if it still fails, that
error is reported as any other failed revert is. CloudFormation's rollback
stops at the first such failure (`UPDATE_ROLLBACK_FAILED`) and needs
`continue-update-rollback`.

cdkd also updates the stack's state, its record of what is deployed, so that
state matches AWS after the rollback.

### The resource whose update failed

An update can fail after AWS accepted part of it: a DynamoDB index that is
still building, an ECS service whose new tasks never start, or a Cloud Control
handler that changed one property and then failed on the next. The automatic
rollback sets the resource back to the properties cdkd had recorded, as
CloudFormation rolls back a failed update.

For some types, such as DynamoDB tables and every type cdkd updates through
Cloud Control, cdkd records which properties may still be changing, as
unsettled. The rollback waits for them to stop changing, up to 30 minutes,
before it sets them back. Every other property the failed update changed is
set back by undoing what that update sent. An item it added, such as that
index, is removed; an item only another resource or a person added stays.

The update may have stopped before some of it. So when AWS rejects the undo,
other than for missing permissions or a passing conflict, cdkd reads the
resource and undoes what AWS holds. When that read cannot show that nothing is
left, cdkd names the properties to check and counts the undo as failed. So
does a property that cannot be set back in place; the next deploy names it,
leaves it as it is, and goes on.

Some settings of a DynamoDB table (an index's capacity limits, a stream's
resource policy and tags) show up only when cdkd asks for them, so cdkd asks
for those the failed update sent. For a stream, that needs
`dynamodb:GetResourcePolicy` and `dynamodb:ListTagsOfResource`.

- One that AWS holds at another value may belong to another tool: cdkd leaves
  it and warns, also under `--revert-failed`. It does the same for a tag whose
  value is a secret, and for a table's whole resource policy when AWS refused
  the one the update sent.
- When cdkd cannot tell, because another value is a secret it keeps no copy of
  or a policy differs only in its principal, the undo stops and says so.
  Remove the setting in AWS, or declare it in the template to keep it, and
  deploy again.
- After the rollback journal is gone, for example after a plain
  `cdkd rollback`, cdkd no longer knows what was sent. The next deploy names
  the properties to check.

An update AWS refused outright changed nothing, so nothing is reverted. One
whose answer never arrived (a dropped connection, a server error) may have, so
it is.

A custom resource whose handler answered its `Update` with a new physical ID goes
back to its old one, and the handler is not called: the old object is still
there, since cdkd deletes it only once a deploy succeeds. The new object gets
its `Delete` by the end of the rollback, as soon as nothing left to roll back reads it. CloudFormation does the same. After
several failed deploys, an ID that an older one goes back to is kept until that
one is rolled back too. The few cases where the handler does get an `Update` are
listed under [Reversing a replacement](cli-rollback-internals.md#reversing-a-replacement).

A custom resource whose handler failed its `Update`, or did not answer in time,
gets another `Update` with the previous properties, as in CloudFormation;
`OldResourceProperties` are those of the failed deploy. When the same deploy
changed the handler, or something it depends on, that is rolled back first, so
the old handler takes the call, and the resources that deploy created are
deleted after it. cdkd keeps no copy of a `NoEcho` value, so the handler may get
`***` for one in `OldResourceProperties`. If the call fails too, cdkd warns and
goes on, deleting the created resources as well, and
`cdkd rollback <stack> --revert-failed` tries again.

Any other resource whose own update failed is set back after the resources its
previous configuration depends on that the same deploy updated in place, and the
policies of the role it uses, as in CloudFormation: an ECS service needs its
target group's old health check before its old tasks can become stable. When AWS
says that one of those is still in use, cdkd tries it again right after the
failed update's own revert; an ECS service, a parameter or a secret is not tried
again. Resources the deploy
replaced or created come after, since the failed update may use them, and so does
an updated resource that has to wait for one of those.

When the failed update itself removed the resource (an API Gateway method's
handler deletes the method before it applies the change), the rollback
creates it again from its recorded properties, as CloudFormation's rollback
does. `cdkd rollback <stack> --revert-failed` does the same when that
re-create failed. A resource deleted outside cdkd is never re-created this
way, even when an earlier deploy left properties unsettled. An SDK provider's
update deletes its resource only to re-create it, delete-first (an SNS
subscription, an EC2 route, a security group ingress rule); when that re-create
fails, the rollback creates the old resource again, as above. Otherwise, once
AWS reports the resource gone, the rollback stops waiting for it and does not
create it.

Only what the failed deploy itself left unsettled is reverted. Properties an
earlier failed deploy left unsettled, for example one run with
`--no-rollback`, stay as they are for the next deploy to converge.

The wait holds up the rest of the rollback: the other operations
that completed are reverted after it. Press {kbd:ctrl+c} to stop waiting; the rollback
journal keeps everything not yet reverted for `cdkd rollback`.

When the properties are still changing after the wait, or setting them back
fails, cdkd warns. The next deploy sends the template's values again, even
when they equal the recorded ones, or `cdkd rollback <stack> --revert-failed`
retries the revert. The same holds after `--no-rollback`, which reverts
nothing. A plain `cdkd rollback` does not revert the failed update, and it
clears the journal the next deploy reads: use `--revert-failed` there, also
for a failed update inside a nested stack. When
the template equals the record, `cdkd diff` lists only the properties recorded
as unsettled, not the others the next deploy sends again.

### What a rollback cannot bring back

A rollback restores the stack's resources and their configuration. Six
things are outside its reach:

- **A deleted resource.** Once the deploy has deleted a resource, the
  rollback cannot restore it. It prints a warning and continues. A resource
  you removed from the template is deleted only after the deploy succeeded,
  as CloudFormation deletes it, so a failed or interrupted deploy has not
  deleted it yet: the rollback leaves it in AWS and in state, and the next
  deploy deletes it.
- **Data in a replaced resource.** The rollback adopts the old resource again
  when its delete had not been sent, and its data is kept. When the deploy had
  already deleted it, the rollback re-creates it from its recorded
  properties. A re-created bucket, table or other data-holding resource
  starts empty, and anything else AWS held for the old resource that the
  template does not declare, such as queued messages or subscriptions made
  outside the stack, does not come back. The rollback output says so for
  each such resource, and the `cdkd rollback` plan does too when the deploy
  confirmed the delete.

  An AppSync resolver holds no data, so it does come back: AppSync deletes a
  resolver when a deploy's schema change removes its field, and the rollback
  re-creates it once the old schema is live again. If that fails, the rollback
  names the resolver and keeps the journal, so running it again retries;
  `--orphan <logicalId>` leaves the resolver out. A
  resolver of that API that someone deleted outside cdkd is re-created too.
  A resolver in a nested stack below the schema's stack comes back too. There,
  `--orphan` takes the logical id of the nested stack and leaves all of it as
  it is. `--orphan` does not reach below a schema that is itself in a nested
  stack: fix the cause and roll the top-level stack back again. If such a
  resolver reads a Secrets Manager secret, cdkd warns: when rolling back also
  generates a new value for that secret, the resolver may hold the value from
  before, and changing the resolver in the app (its code, for example) and
  deploying sends it the new one. A resolver in any other stack stays deleted,
  as with CloudFormation.
- **A value stored as `***`.** cdkd does not keep a `NoEcho` value that comes
  from another stack, a nested stack or a custom resource, so the resource
  keeps what the failed deploy sent. The rollback names it. See
  [What other commands do with a masked value](state-management-secrets.md#what-other-commands-do-with-a-masked-value).
- **A change made outside cdkd.** An updated resource is set back to the
  properties cdkd recorded at the last deploy. cdkd does not read the live
  resource first. If someone edited the resource in the console before the
  failed deploy, that edit is not restored.
- **A setting only the failed deploy declared, where AWS had none before.** Many
  AWS APIs keep a value an update leaves out, so sending the previous template
  does not clear a setting the failed deploy added. cdkd puts back the value AWS
  held before that deploy with one more update. The setting stays where cdkd
  cannot be sure, or cannot send the value:
  - AWS held none before, or AWS refuses the update.
  - cdkd recorded the earlier value, or a value beside it in the same block,
    masked.
  - The setting is one whose change replaces the resource, or one that a resource
    outside the stack can write. Where a resource in the stack writes it, the
    rollback leaves it to that resource and does not name it.
  - A value the template declares was changed outside cdkd, or AWS answers it in a
    form cdkd cannot match, such as a KMS key for an alias.
  - The resource's own update failed, or moved it from an SDK provider to Cloud
    Control, so cdkd cannot tell what that update wrote.
  - The rollback's own update reset the setting, by leaving it out of a block it
    replaced or because AWS resets what an update omits. That can happen even
    where the failed deploy declared the value AWS already held.

  The rollback then names the setting, and `cdkd drift` reports it. Drift has
  nothing to compare a setting with when it holds a secret, when it held an empty
  value before, or when cdkd recorded no snapshot of the resource; the rollback
  says so instead. If reading the resource back fails, the rollback names the
  settings it could not check. When several unfinished deploys are undone by
  separate commands, only the first of them names the setting, and `cdkd drift`
  can stop reporting it once an older deploy is undone too.

  The extra update sends the previous template again, as a deploy would. If it
  removes something you added outside cdkd, such as another environment variable,
  the rollback names that setting and `cdkd drift` reports it.

  Some settings cannot be removed at all, such as a network interface's
  `SourceDestCheck`. For those the rollback sends the value AWS held before the
  failed deploy and names the setting, and the previous template still deploys
  unchanged. Where cdkd recorded no usable value, the setting was changed outside
  cdkd since, or AWS refuses the value, the rollback names the setting instead:
  either it keeps the failed deploy's value and records it, and says what to
  declare, or `cdkd drift` reports it. One case fails instead: when AWS refuses
  both the removal and the earlier value while a failed deploy rolls back a
  resource whose own update failed, that revert fails and stays recorded for
  `cdkd rollback --revert-failed`.

  Tags are not covered, and neither is a resource deployed with
  `--no-capture-observed-state`: cdkd knows no earlier value there.
- **A secret a new copy minted.** A resource the deploy updated with a secret
  that a new copy of another resource created, such as an
  `AWS::IAM::AccessKey` rotated by a `Serial` change, keeps it. cdkd never
  stored the previous secret
  ([An access key's secret](state-management-secrets.md#an-access-key-s-secret)),
  so the rollback sends nothing, reports a failure, and keeps the new copy
  and the resources reading it as the deploy left them. A re-run refuses the same
  way: leave the resource as it is with `--orphan`, then retire the kept key
  with the steps below.
  The rollback never deletes the new copy of a rotated access key once any
  resource or Output reading its secret started an operation in the failed
  deploy: completed, failed or interrupted, whatever its revert does. AWS can
  apply an update and then report it failed, for example after a timeout, and
  no read can prove a reader does not hold the secret. The deploy journals
  which resources read the key (never a value). A journal without that record,
  from an older cdkd, cannot tell, so the rollback keeps the new key.
  The rollback also keeps an IAM user the failed deploy created or replaced
  that owns the kept key: a user delete never removes a key a cdkd state
  records (see below).
  `UpdateReplacePolicy: Retain` on the key does not let it go either: the
  kept key is recorded and warned about like any other, and when cdkd cannot
  record it the rollback refuses (`ROLLBACK_NEW_COPY_IN_USE`).
  When AWS refuses the revert of a resource that read the new key, the new key
  stays the stack's current key: finish the rotation with `cdkd deploy`, or
  re-run with `--orphan <Reader>` (once per such reader) to restore the old key
  and keep the new one for its readers.

  A kept key stays in state with the names of the readers that may hold it.
  cdkd never deletes it: a reader moved off it or deleted does not release it,
  because cdkd cannot see a copy of the secret made elsewhere. Every
  `cdkd deploy` of the stack reads each kept key in IAM once, beside its other
  work, and warns for every key IAM still has (or that it could not read),
  naming the stack, the kept key's logical id and access key ID, and each
  reader; the warning prints even when the deploy then fails. To retire the
  key:

  1. Change each named reader so it no longer reads the kept key, or remove it.
  2. Delete the kept key:
     `aws iam delete-access-key --user-name <user> --access-key-id <id>`
     (the warning prints the command with both values filled in).
  3. Run `cdkd deploy`. It finds the key gone in IAM (two reads) and drops the
     record, sending no delete. A key counts as gone when IAM reports its id
     unknown, or when its owner's complete `iam:ListAccessKeys` listing lacks
     it, or when its owner no longer exists. A listing with an entry that names
     no key id is incomplete. The owner is the IAM user ID
     cdkd records once that user's key listing is seen to hold the key: when
     the rollback keeps it, or at the first later deploy that sees it. A new
     user given the old name never counts; a renamed owner is read under its
     new name. A failed or partial read never counts as gone. Until an owner
     is recorded, the warning says so and prints the `aws iam get-user` and
     `aws iam list-access-keys` commands to check by hand: deleting the key or
     its user then leaves the record until the stack is destroyed. The IAM
     user it kept for the key is deleted by the deploy after that, unless the
     template still declares it. When the failed deploy renamed that user, put
     the old name back for these two deploys: until the kept user is deleted,
     deploying the same new name again fails because the name is taken. Another
     new name deploys at once.
  4. Rotate the key again only then: IAM allows two access keys per user, so a
     rotation fails while the kept key exists.

  No delete of a deploy or rollback reaches the kept key, by any route: deleting
  the key itself is skipped with the same warning and the record stays, and so
  is deleting the IAM user that owns it (see below). That includes a parent
  stack's deploy that removes the nested stack holding the key: the child's
  state is kept and the deploy exits 2. The kept key is not listed by
  `cdkd diff` as a pending delete, and a deploy that keeps nothing makes no
  extra AWS call; deleting an IAM user that still has access keys reads the
  state bucket first (see below). Only `cdkd destroy` or `cdkd state destroy` of the stack
  holding the key (its nested stacks included) deletes it, as CloudFormation
  deletes every resource of a deleted stack. It deletes the key under the user
  that holds it now, a renamed owner included; when it cannot find that user
  and IAM answers that the key is not on the user it addressed, it keeps the
  record and prints the commands to check. Once the key is deleted, drop the
  stack's remaining state with `cdkd state orphan <stack> --stack-region <region>`,
  never with `--resource`, which drops the current record, not the kept copy. A stack holding such a key writes
  state schema version 19 or later, which an older cdkd refuses (`Upgrade cdkd`) until
  the key is gone.

  CloudFormation's handler deletes an `AWS::IAM::User`'s remaining access
  keys with it; cdkd does the same except for keys a cdkd state records, which
  refuse the delete. cdkd lists the user's keys in full first and, only when it
  finds one, reads every state, `retained.json` and rollback journal in the
  bucket, under any state prefix. A key any stack records as a resource, as a
  replaced copy, kept for readers (a rollback journal's rotation whose reader
  started included), or left in AWS under a `Retain` policy (by a rollback, a
  destroy, or a journaled failed create) makes cdkd keep the user: it warns with each such key's
  `aws iam delete-access-key` command, keeps the record and exits 2. So does a
  state it cannot read (a record whose type or key id is blank or carries
  whitespace included), naming the `cdkd state show` command; a key listing
  that fails, or an incomplete bucket listing, stops the delete with an
  error. A key no state records (one made outside cdkd) is deleted with the
  user, after its groups, policies and login profile are removed. After the
  bucket read, and again before the keys and before the user itself, cdkd
  reads the user again and stops if the name now names another user (or IAM
  returns no user id); just before the keys it also lists them and reads the
  bucket again, keeping any key a state now records. A file deleted after
  the listing, by another stack's destroy for example, makes cdkd list the
  bucket again, since that destroy first moves its kept keys to
  `retained.json`; after three listings that each lose a file, the delete
  refuses the same way, and so does a file that
  holds invalid JSON or a record cdkd cannot read (a missing or malformed
  resource map included) when its text names `AWS::IAM::AccessKey`; one that
  never names it records no access key. A user whose full listing shows no
  key is deleted as before, through Cloud Control when it routes there. The scan needs `s3:ListBucket` and `s3:GetObject` on the whole
  bucket, so credentials scoped to one `--state-prefix` make such a delete
  refuse.

  Within one cdkd run (`cdkd deploy --all` included), a key create waits
  while another stack deletes the same user, and a key the run created counts
  as recorded, even before its stack saves it or IAM lists it, until the run
  deletes it, and a user holding such a key never goes to Cloud Control's
  delete, whatever IAM's listing answers. When cdkd sent a Cloud Control
  delete of the user but saw no final status for it (`--resource-timeout`
  expired, the response was lost or incomplete, or any other failure), a
  later key create on that user in the same run refuses, since the delete
  may still remove it.

  > [!NOTE]
  > One window stays open between separate cdkd processes: a key another
  > process creates on the same user before cdkd's first key listing but
  > records in its state only after cdkd's last bucket read is deleted with
  > the user. On the SDK route a key created after the first listing is never
  > deleted: the user delete fails instead. On the Cloud Control route, a key
  > another process creates between the empty listing and Cloud Control's
  > delete is deleted with the user, as before.

  When a stack deletes its own key and a same-stack user in one
  operation, the key goes first whenever its recorded `UserName` is that
  user's name: a `Ref`, a literal, or any expression (`Ref` to a parameter,
  `Fn::Sub`, `Fn::Join`) that resolved to it. A create is ordered after the
  user only for a `Ref`, `Fn::GetAtt` or literal, as in CloudFormation. A
  recorded key the operation does not delete first refuses the user delete:
  another stack's (an `Fn::ImportValue` included), or one kept for readers.
  A key kept for readers is refused by every delete but that
  stack's explicit destroy, and no delete outside a stack's deploy, rollback
  or destroy removes a key.

  A key a deploy or rollback leaves in AWS under a `Retain` policy is written
  to the stack's `retained.json` before its record goes, so no later step or
  operation deletes it with its user or as another record; a replacement or
  re-create writes it before it creates the successor. The operation itself
  never deletes the key once it decides to keep it, even if that write fails;
  the step then fails and the record (or journal entry) stays. A rollback
  journal's failed CREATE of a key under `DeletionPolicy: Retain` keeps the
  key from every delete of the next deploy but the stack's explicit destroy.
  Any change that drops such a journal entry writes the key to
  `retained.json` first; when that write fails, the journal is left as
  it was. `--dry-run` writes nothing. A
  destroy, export or rollback that removes a stack's state record or journal
  first moves the keys they keep (rollback orphans, keys kept for readers and
  the journal's `Retain` failed creates) to `retained.json`, a key kept for
  readers staying marked so. When it cannot write the keys, or cannot read a
  file that names `AWS::IAM::AccessKey`, it removes nothing and fails, naming
  `cdkd state show`; a file naming no access key is removed as before, except a
  state it cannot parse beside a journal that names a rotated key. A
  whole-stack `cdkd state orphan` forgets the stack's kept keys along with
  its record and `retained.json`. A rollback orphan or a deploy
  that would drop an earlier kept key's orphan row writes the key there first,
  and saves no state over the row when it cannot; importing a stack's own
  orphan moves its record instead. A delete of an access key that another
  record of the same stack also holds is refused (exit 2) with the
  `cdkd state orphan` command for the record.

  A rollback that will keep such a key saves that to the stack's state before
  its first step. When it cannot, it does not start and reverts nothing: a
  failed `cdkd deploy` warns, names the key and leaves the stack as the
  failure left it, and `cdkd rollback` fails with `ROLLBACK_KEY_HOLD_UNSAVED`.
  Run `cdkd rollback` once the state bucket accepts writes. The automatic
  rollback also does not start when its journal could not be written; run
  `cdkd deploy` to converge the stack then. A rollback that keeps no key is
  not affected and makes no extra S3 write.

  When the rollback ran but its result could not be saved, the state still
  records the key as kept, so no later command deletes it. `cdkd deploy`,
  `cdkd destroy`, `cdkd export`, `cdkd import` and a parent's removal of the
  nested stack then refuse at their start with `UNSETTLED_ACCESS_KEY_HOLD`,
  naming the key and the `cdkd rollback` command, and do not change that stack:
  run it to finish and record the rollback. If that rollback stops early, the
  refusal stays until one finishes; when a reader's revert is what stops it,
  `cdkd rollback --orphan <Reader>` leaves that reader as it is and finishes
  the rest. `cdkd export` and `cdkd import` check each nested stack too, before
  they change any stack; `cdkd import` checks a nested stack again once it holds
  that stack's lock, after it wrote the parent's state. `cdkd export` also stops
  when a stack's state changed between its plan and its lock, and `cdkd import`
  when the top-level stack's did. `cdkd deploy`, `cdkd destroy` and `cdkd export` refuse the
  same way when the journal cannot be read while the stack's state records an
  access key; `cdkd import` does so only while the state keeps a key for readers.
  After a `--no-rollback` or interrupted deploy, or a rollback that refused to
  revert a reader and left the new key as the stack's current key, nothing is
  kept, and a fix-forward `cdkd deploy` (or `cdkd destroy`) goes ahead.

  When every state save after the rotation failed, only the rollback journal
  names the new key. `cdkd rollback` records it as kept. `cdkd deploy` (of the
  stack or its parent), `cdkd import`, `cdkd export`, `cdkd orphan` and
  `cdkd state orphan --resource` write it to `retained.json` before they drop the journal or the record that shows the key
  is missing. An explicit `cdkd destroy` deletes it with the stack.

  A state that keeps a key requires at least schema version 19. A cdkd that reads only older
  versions refuses it with "Upgrade cdkd". That protects the stacks whose own
  state such a cdkd reads: one deleting the key's IAM user from another stack
  does not check for the key and deletes it, so upgrade every cdkd that uses
  the state bucket.

  `cdkd rollback --orphan <Key>` refuses, before it changes anything, when
  `<Key>` is such a rotation (or the journal cannot tell): orphaning would
  leave the new key recorded as the current one, where a later deploy could
  delete it. Run the rollback without `--orphan` for the key: it restores the
  old key and keeps the new one as the kept copy above, re-creating the old
  key beside the new one even when the deploy deleted the old key first.
  `cdkd rollback` of a nested stack (`Parent~Child`) refuses the same way.
  A rollback that saves a new kept key fails, keeping its journal step, when
  that save does not land.

  A rollback that re-creates an old key first lists the user's keys, before it
  deletes the new key when the deploy deleted the old key first. When the
  user has a key created since the reverted deploy that no state in the
  bucket records, an
  earlier attempt of the rollback may have created it and then failed to save
  state (its secret is then lost), or another process may have created it.
  The rollback refuses to create another key and prints the
  `aws iam list-access-keys` command to check the user's keys and each such
  key's `aws iam delete-access-key` command: confirm the key is not used
  elsewhere, move every reader off it, delete it, then run the rollback again.
  A key another stack records is left to that stack. When the bucket cannot
  be read, the rollback refuses without naming a delete command.

  `cdkd import` refuses an access key that another stack in the same state
  bucket records, under any state prefix: as a resource, as a replaced copy,
  or kept for readers. It names that stack, reads the other stacks' state only
  when an access key is imported, and refuses when one of them cannot be read,
  naming it and the `cdkd state show` command to inspect it. A key a
  stack's rollback left in AWS under a `Retain` policy refuses too, since
  that stack may adopt it again, and so does another stack's journaled
  `Retain` failed create or a `retained.json` key kept for readers; one a
  destroy kept (its `retained.json`) can be imported: that is how it is
  taken back. A key the importing stack
  already records under another logical id, as a replaced copy, or as
  another logical id's rollback orphan refuses as well, in the same import or
  across imports. Stacks recorded in another state bucket are not checked.

### Resources with a `DeletionPolicy`

A `DeletionPolicy` on a resource the failed deploy created changes how the
rollback removes it:

| `DeletionPolicy` | The rollback |
| --- | --- |
| `Delete` | Deletes the resource |
| `Snapshot` | Takes the final snapshot, then deletes the resource |
| `Retain` | Leaves the resource in AWS |

A resource with no `DeletionPolicy` is deleted. The exception is an RDS
cluster or a standalone RDS instance, which gets a final snapshot first, as
it does in CloudFormation.

cdkd records a retained resource in state. What the next deploy does with it
depends on the stack:

| Stack | Next deploy |
| --- | --- |
| First deployed by a cdkd with stack instance ids (state schema v13) | Creates a new resource under a new generated name and leaves the retained one alone. The rollback printed the retained one's physical id; adopt it with `cdkd import` if you want it back. |
| Recorded by an older cdkd (a legacy stack) | Takes the retained resource back under management, under its name. |

On a legacy stack, the next deploy takes the resource back only when all of
these hold:

- the template still declares the resource, with the same type,
- the template leaves the physical name for cdkd to generate,
- no other cdkd stack has the same resource in its state.

For a resource type that cdkd cannot take back this way, cdkd reports the
resource and leaves it for you to delete.

### A stack that another state prefix also records

The rollback keeps a resource the failed deploy created, and does not delete
it, in one more case: the same stack is also recorded under another state
prefix, or cdkd cannot check whether it is. For a nested stack, the check is
on its `Parent~Child` record.

The reason is that a create can take over a resource that already existed
under the same name (a declared one, or a generated one in a stack first
deployed before generated names carried a suffix). That resource may belong to the other
deployment. cdkd warns, names the other prefix when it found one, and leaves
the resource in the rollback journal.
[One stack name per account and region](state-store.md#one-stack-name-per-account-and-region)
explains the rule and the fix.

### A replacement under `UpdateReplacePolicy: Retain`

When the resource declares `UpdateReplacePolicy: Retain`, the rollback
deletes nothing. The new copy is left running and removed from state. If the
deploy had kept the old resource under that policy, cdkd takes the old
resource back under management, with its data. When it cannot (the record
moved to another copy, `--orphan`, or a held newer copy), cdkd lists the old
resource in the stack's `retained.json` and warns; see
[`UpdateReplacePolicy: Retain` also protects the new resource](cli-rollback-limitations.md#updatereplacepolicy-retain-also-protects-the-new-resource).

A re-create cdkd makes for a change CloudFormation updates in place, such as
an SNS subscription's filter policy, is not a replacement to CloudFormation:
the rollback deletes the new copy and re-creates the old one, whatever its
`UpdateReplacePolicy`. A rollback journal written by an older cdkd keeps the
copy as before.

### A replacement whose old resource was not deleted

If the deploy could not delete the old resource, the rollback first checks
whether the old resource is still there. If it is gone, cdkd re-creates it. If
it is still there and AWS had refused the delete (access denied, for example)
before cdkd changed anything, or the delete was never sent (a failed `UpdateReplacePolicy: Snapshot`
snapshot), cdkd takes it back under management instead of creating a second one, and
warns you to check it with `cdkd drift`. Otherwise — the delete may still be
running, it had already removed part of the resource (an IAM role's policies,
for example) before AWS refused it, or cdkd cannot tell — it changes nothing for that resource, keeps the
rollback journal, and prints what to do next.

### Nested stacks

A nested stack that the deploy updated is rolled back from cdkd's record of
what the deploy did to the child stack. When that record is missing, cdkd
reports the nested stack as a failed rollback operation.

## Keep the partial stack: `--no-rollback`

With `--no-rollback`, a failed deploy stops where it failed and keeps
everything it created:

```bash
cdkd deploy MyStack --no-rollback
```

Use it when you want to inspect or repair the stack by hand. State describes
the partial stack, so you can see which resources were created:

```bash
cdkd state show MyStack
```

In CI, the default rollback is the safer choice.

cdkd saves state after each resource completes. So even if cdkd itself is
killed between the failure and the rollback, state still matches what is in
AWS, and a later `cdkd destroy` deletes all of it.

## After a deploy that was not rolled back

A stack is left partial in three cases: a failure under `--no-rollback`, a
deploy you interrupted with {kbd:ctrl+c}, and an automatic rollback that
itself failed partway. From there you have three ways forward:

| You want | Run | Needs the CDK app |
| --- | --- | --- |
| To fix the cause and continue | `cdkd deploy MyStack` | Yes |
| The stack as it was before the failed deploy | `cdkd rollback MyStack` | No |
| The stack gone | `cdkd destroy MyStack` | Yes |

`cdkd state destroy MyStack` also deletes the stack, and it does not need the
CDK app.

## Roll back later with `cdkd rollback`

`cdkd rollback` does for a partial stack what the automatic rollback would
have done. It prints what it is about to undo, asks you to confirm, and then
undoes it:

```bash
# print the plan, confirm, roll back
cdkd rollback MyStack

# the only stack that has a journal
cdkd rollback

# skip the confirmation prompt
cdkd rollback MyStack --force

# roll back everything except MyBucket
cdkd rollback MyStack --orphan MyBucket
```

The command works from the **rollback journal**. This is a file in the state
bucket, next to the stack's state, that lists every operation the failed
deploy completed. cdkd writes it whenever a deploy ends without a completed
rollback. `cdkd rollback` goes through the journal in reverse and applies the
rules described above.

Because the journal has everything the command needs, `cdkd rollback` does
not synthesize your app. It works even when the app no longer compiles, which
is a common reason to roll back.

The next successful deploy deletes the journal, and so does `cdkd destroy`. A
nested stack's journal is kept until the top-level stack deploys
successfully.

### Flags you are likely to need

| Flag | Effect |
| --- | --- |
| `--force` | Skip the confirmation prompt |
| `--orphan <logicalId>` | Leave this resource out of the rollback; repeatable. What a failed create left behind is still deleted, since only the journal records it |
| `--revert-failed` | Also roll back the resource whose operation failed |
| `--skip-final-snapshot` | Delete a `DeletionPolicy: Snapshot` resource without the snapshot |
| `--stack-region <region>` | Pick the region when the stack name has state in several |

By default the rollback skips the resource whose operation failed, because
that resource is in an unknown condition in AWS. `--revert-failed` includes
it. The flag also works after a clean automatic rollback, because cdkd keeps
the failed resource's journal entry for this purpose.

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Fully rolled back. The journal is deleted. |
| `1` | The command could not run, for example no journal exists or another run holds the lock. |
| `2` | Partly rolled back. An operation failed or was skipped, or a resource was left that cdkd no longer tracks. |

After an exit `2` caused by a failed operation, cdkd keeps the journal. Run
`cdkd rollback` again, and it skips what is already rolled back. A revert AWS
refused as an invalid request fails the same way on every run; the message
then names `cdkd deploy` and `cdkd rollback --orphan <logicalId>` as the ways
out.

## Edge cases

### A resource you imported after the failed deploy

If you run `cdkd import` on a resource after the failed deploy, the rollback
leaves that resource alone. `cdkd import` marks the resource in the journal,
and the rollback skips the journal's operations for it. The plan lists each
skipped operation as `adopted by cdkd import after this deploy`.

The rollback also leaves an operation alone, with a warning, when the journal
recorded a different resource under the same logical ID. Operations of a
deploy that ran after the import are rolled back as usual.

### A failed create that still made its resource

A create call can fail after AWS has already made the resource. Such a
resource is not in the stack's state, and only the journal lists it.

The automatic rollback deletes it, following its `DeletionPolicy`. The one
exception is a stack that
[another state prefix also records](#a-stack-that-another-state-prefix-also-records).

When the automatic rollback did not run, a later `cdkd rollback`,
`cdkd destroy` or successful deploy deletes it instead, but only when cdkd
can tell that the resource in AWS is the one the failed create made. That
requires two things:

- no other stack's state holds the resource,
- for a resource identified by a name you can choose, AWS still reports the
  identity that the failed create recorded.

The second check depends on the resource type:

| Resource type | What happens |
| --- | --- |
| The ID is generated by AWS: a VPC, a security group, a load balancer, a KMS key | No identity check is needed; the resource is deleted |
| Kinesis stream, S3 bucket, DynamoDB table or global table, Lambda function, IAM role, user, group, instance profile or managed policy, CloudWatch Logs log group, EventBridge pipe, and an RDS, DocumentDB or Neptune cluster or instance | cdkd recorded the identity, checks it, then deletes the resource |
| Any other type identified by name: an SNS topic, an EventBridge rule | cdkd keeps the resource |

When cdkd keeps the resource, `cdkd rollback` and `cdkd destroy` print a
warning with its physical ID and exit `2`. Delete the resource by hand if
nothing uses it.

[`cdkd rollback`](cli-rollback.md) covers the remaining cases, and
`--drop-failed` for a journal entry cdkd cannot act on.

### An unreadable rollback journal

When the stack's state records an access key and cdkd cannot read the
stack's `rollback-journal.json`, `cdkd deploy`, `cdkd destroy` and
`cdkd export` refuse with `UNREADABLE_ACCESS_KEY_JOURNAL` and change nothing.
Do not delete the journal: it may be the only record of an access key a
rollback kept for its readers.

| Cause | What to do |
| --- | --- |
| A throttle or a dropped connection | Re-run the command. |
| No `s3:GetObject` on the journal | Fix the credentials' permissions, then re-run. |
| Invalid JSON, or a structure cdkd cannot read | Put back the version just before it, as below. |

A state bucket created by `cdkd bootstrap` keeps every version. Only the
version directly before the unreadable one is safe to put back: an older one
can predate a segment a later run appended or removed, and `cdkd rollback`
would then replay a stale journal. Versions from before an earlier
successful deploy are gone, since that deploy's journal delete removes them.

::: steps
1. List the journal's versions

   ```bash
   aws s3api list-object-versions \
     --bucket cdkd-state-123456789012 \
     --prefix cdkd/MyStack/us-east-1/rollback-journal.json \
     --query 'Versions[].{VersionId:VersionId,LastModified:LastModified,IsLatest:IsLatest}'
   ```

   The newest (`IsLatest`) is the unreadable one. Take the one just before it.

2. Download that version and check its structure

   ```bash
   aws s3api get-object \
     --bucket cdkd-state-123456789012 \
     --key cdkd/MyStack/us-east-1/rollback-journal.json \
     --version-id def456 \
     journal-backup.json
   jq -e '(.journalVersion | type == "number") and (.segments | type == "array")
     and all(.segments[]; type == "object" and (.operations | type == "array")
       and ((.failedOperations // []) | type == "array"))' \
     journal-backup.json
   ```

   `jq .` alone passes a journal cdkd cannot read. This checks the outer
   shape only; `cdkd rollback` checks every operation in the next step.

3. Put it back and run `cdkd rollback` without `--force`

   ```bash
   aws s3 cp journal-backup.json \
     s3://cdkd-state-123456789012/cdkd/MyStack/us-east-1/rollback-journal.json
   cdkd rollback MyStack --stack-region us-east-1
   ```

   `cdkd rollback` reads the whole journal before its confirmation prompt and
   changes nothing when it cannot. Answer `y` once it lists the operations.
   If it refuses the journal, this version is not safe either: go to
   [When no earlier version passes](#when-no-earlier-version-passes).

4. Delete the downloaded copy

   ```bash
   rm journal-backup.json
   ```

   It holds resolved resource properties, as `state.json` does.
:::

#### When no earlier version passes

If the version before the unreadable one is missing, or fails step 2 or 3,
no version is safe to put back. Leave the journal in place and settle each
access key the stack's files may name by hand. Every command below names
the stack's region: the same stack name in another region is another record.

::: steps
1. Find the keys and their users

   ```bash
   cdkd state resources MyStack --stack-region us-east-1   # the AWS::IAM::AccessKey rows
   (
     d=$(mktemp -d) || { echo "STOP: no temporary directory"; exit 1; }
     trap 'rm -rf "$d"' EXIT
     cd "$d" || { echo "STOP: cannot enter $d"; exit 1; }
     b=cdkd-state-123456789012 p=cdkd/MyStack/us-east-1 got=()
     for f in state.json retained.json rollback-journal.json; do
       if err=$(aws s3api get-object --bucket "$b" --key "$p/$f" "$f" 2>&1 >/dev/null); then
         got+=("$f")
       elif [ "$f" = retained.json ] && grep -q NoSuchKey <<<"$err"; then
         echo "retained.json: none"
       else
         echo "STOP: $f could not be read: $err"
       fi
     done
     grep -ohE 'AKIA[A-Z0-9]{16}|"UserName": *"[^"]*"' "${got[@]}" </dev/null | sort -u
   )
   ```

   If any line starts with `STOP`, do not go on, and never run
   `cdkd state orphan`: a file you could not read (access denied, a network
   failure, a missing `state.json` or journal) may hold the only record of a
   key. Fix the access and run the step again. Only `retained.json` may be
   absent. The grep covers what `cdkd state resources` does not list:
   replaced copies and rollback orphans in `state.json`, keys kept in
   `retained.json`, and the journal's own records. The downloaded files hold
   the stack's resolved properties, so the step runs in a subshell inside a
   private temporary directory, stops before any download if that directory
   cannot be made or entered, and removes it on every exit.

2. Confirm each key with IAM

   ```bash
   aws iam list-access-keys --user-name my-user
   aws iam get-access-key-last-used --access-key-id AKIAIOSFODNN7EXAMPLE
   ```

3. Settle each key before cdkd forgets it

   The next step makes cdkd forget these keys. A key cdkd no longer records
   is deleted together with its IAM user by any later cdkd delete of that
   user, from any stack in the bucket. So, for each key:

   - nothing uses it: delete it with
     `aws iam delete-access-key --user-name my-user --access-key-id ...`;
   - something still uses it and its user is one a cdkd stack manages:
     create a key on an IAM user no cdkd stack manages, move its readers to
     that key, then delete this one.

4. Drop the stack's record in that region

   ```bash
   cdkd state orphan MyStack --stack-region us-east-1
   ```

   This removes the stack's state record and journal in `us-east-1` only and
   leaves every AWS resource in place; cdkd no longer tracks them. Bring the
   stack back under cdkd with [`cdkd import`](import.md) when you need to.
:::

## Related

- [`cdkd rollback`](cli-rollback.md): every flag, the journal, the
  `DeletionPolicy` table and the known limitations
- [cdkd destroy](cli-destroy.md): tearing a stack down instead of
  rolling it back
- [`cdkd diagnose`](cli-diagnose.md) (experimental): finding out why the deploy
  failed
- [Review Past Deploys](deployment-events.md): reading back what a failed run
  did
