---
title: CFn schema refresh runbook
description: "What the daily schema-fixture refresh job does, and what a maintainer does when it opens a pull request."
unlisted: true
---

# CFn schema refresh runbook

A scheduled job keeps `tests/fixtures/cfn-schemas/*.json` current with what AWS
publishes. A property missing from them still reaches AWS, because it routes
through Cloud Control; the fixtures are what let an SDK provider take a
property over and what keep the read-only, create-only, nested-required and
property-shape data current. This page is the operator's side of it: what arrives, and what
to do with it.

The reasoning behind the design — why a scheduled PR rather than a CI check,
why the job is allowed to fail — is in
[Provider Rules](provider-rules.md#workflow-when-aws-publishes-new-properties).

## The short version

**Do not wait for CI to tell you.** GitHub holds the workflows on a
bot-created pull request at `action_required` until a maintainer approves
them, on every push — measured on this repository's release pull requests,
which have been merged many times and are still held, so merging one does not
earn the bot an exemption. Until you approve, the checks that would catch a
schema decision have not started.

The **title and the label are the signal**, and they are not a proxy for CI.
The job runs every fixture-driven check itself, inside the run, and the count
in the title is that result — it exists before the pull request's own CI is
allowed to start. Approving the workflows re-runs the same checks; it does not
tell you anything the title has not already said.

| What you see | What to do |
| --- | --- |
| No pull request | Usually nothing — most days are this. But it also looks like this when the job FAILED or never fired: see [When there is nothing to read](#when-there-is-nothing-to-read). |
| A pull request with a plain title, no label | Nothing needs a decision. Read the diff and the changelog fragment it carries, then squash merge. |
| `— N decisions needed` in the title, `needs-decision` label, assigned to you | N things need your call. They are labelled **D1**–**DN** in the body. |
| A pull request saying the nested-key check failed unreadably | Read that job's log; the other sections still hold. |
| A comment on an open pull request | New drift was added to it. Same classes. |
| A section naming a failed CI check | That check's own guidance is in the PR; its findings are not covered by the other sections. |
| A type that failed to capture with `extractNestedRequired: ... a conditional this capture does not model` | Its schema gained `not` / `if` / a schema dependency. The committed fixture stays as it was. Teach `walkNestedRequired` in `scripts/refresh-cfn-schemas.mjs` the shape (issue #7953), then re-capture. Four unregistered types already carry one (EventsV2 Subscriber, EVS Environment, ImageBuilder Image, RTBFabric LinkRoutingRule): registering a provider for one of them needs this first. |

The job keeps **at most one pull request open**. While one is open, later runs
push the new drift onto that same branch and comment with what it added, so
nothing waits for a merge.

Your commits on that branch are safe **while the pull request is open**: the
push is additive and never forced, everything the job rewrites is derived and
recomputed from your current sources, and the classification you write does not
live in those files. Once a pull request is CLOSED without merging, its branch
loses that protection — a same-day re-run reuses the name and replaces it. If
you want to keep working on a closed one, rename the branch first.

## What the job does

Daily, on `bot/cfn-schema-refresh/<YYYY-MM-DD>`:

1. Switches to the open refresh pull request's branch, if there is one, so
   drift is measured against what that PR already carries.
2. Downloads AWS's public CloudFormation schema bundle. No AWS credentials are
   involved.
3. Rewrites only the fixtures that actually changed. A capture-date-only
   difference is not a change.
4. **Stops if nothing drifted, and no refresh pull request is open** — no
   branch, no pull request, no comment.
5. Otherwise regenerates the derived artifacts, then either opens a pull
   request or adds a commit and a diagnosis comment to the open one.
6. Commits a changelog fragment under `changelog.d/entries/` when the cycle
   added a writable property, because that changes what the shipped binary
   does. The text is DERIVED — which type gained which property, that it is
   now an SDK-unwired property routed through Cloud Control, whether the type pins
   `provisionedBy: 'cc-api'` one way, and whether the snapshot marks it
   create-only — and nothing that needs a reading of WHY is in it. Edit it if
   the delta deserves more; the job never overwrites a fragment it already
   wrote for this cycle, a rename included, and a later cycle writes its own
   file rather than touching yours. EDIT it rather than deleting it — a
   deletion is the one thing a same-day re-dispatch would undo.

   **A missing fragment or a lost push never fails the job, which is the
   opposite of the push rule below, deliberately.** By the time this step runs
   the drift is committed and the pull request exists, so the only thing such
   a failure can still cost is the marking step behind it — and trading the
   signal a human reads for a changelog line is the wrong way round. Either
   case leaves a `::warning::` in the run and no entry: write one by hand
   before merging. A third warning says a fragment for this cycle already
   exists and differs from what the run rendered — a second batch of drift
   arrived the same day, and the existing entry does not describe it. The one arm that IS loud is an unsubstituted `__PR_NUMBER__`
   or `__CYCLE__` placeholder, which means the renderer is broken rather than
   a race being lost, and would otherwise commit an entry citing no pull
   request.

   **A cycle that only REMOVES properties gets an entry too**, because it
   ships a delta of its own: a withdrawn property loses the row that made it
   route through Cloud Control and becomes unrecognized. On a type the
   undeclared-property pre-flight checks (#7573), any template still carrying
   it is refused before deploy, since the live schema lacks it too; the same
   holds for a member withdrawn from a closed nested object (#7944). Elsewhere a
   new resource, or a changed value, still routes and Cloud Control rejects
   the key AWS withdrew; an existing resource carrying it unchanged stays on
   the SDK path with a warn. The entry says which of the two things
   follows for each type — it keeps auto-routing on another property, or a new
   resource of that type without the withdrawn key returns to the SDK path
   while one already recorded `provisionedBy: 'cc-api'` stays where it is. A property the provider
   DECLARES is not in that population: its removal makes the declaration
   bogus, which the pull request escalates as a decision instead.
7. Marks the pull request with how many decisions are left, or clears the
   marking when there are none. This is the step that also runs on a
   no-drift day, so a decision you have settled stops being advertised.

Nothing that encodes a judgement is touched: no `unhandledByDesign`, no
`bogusTolerated`, no `NESTED_KEY_ALLOW_LIST`, no provider code.

`tests/fixtures/api-create-only-candidates.json` is not written by this job
either: it needs botocore's API models. After a type enters the schema fixtures,
or an API gains an update call, run
`node scripts/refresh-api-create-only-candidates.ts <botocore data directory>`
by hand. A type whose create or update calls are not in those models, such as
most of API Gateway, is not covered.

The **standing backfill campaign is not written by this job**. A separate
workflow, `backfill-issues-sync.yml`, reconciles it — one generated issue per
resource type, with no parent issue — whenever
`src/provisioning/property-coverage.generated.ts` changes on `main`: a refresh
merge, a hand-written backfill, a revert. Driving it from `main` is what keeps
them describing something that actually exists: written during the refresh
run instead, they described the job's own workspace, so closing a refresh PR
unmerged left the campaign listing properties `main` does not have.

If a push onto an open pull request would not fast-forward — someone pushed
while the job ran — it gives up for that cycle with a warning rather than
forcing. The next run recomputes the same drift. A push that fails while the
branch has NOT moved is a different thing (a permission or branch-protection
problem), and fails the job loudly instead: a green daily run that lands
nothing, forever, is the failure mode worth being noisy about.

## A green pull request

Merge it. Properties were added and nothing else.

A template using one of those properties already routes through Cloud
Control before the merge, as an unrecognized property. The merge records them
as known properties the SDK provider does not wire, which puts them on the
backfill list and brings their create-only, nested-required and
property-shape data in.

Newly unaccounted **writable** properties are listed in the pull request. They
reach the standing backfill campaign when this PR MERGES, not when the job runs
— `backfill-issues-sync.yml` reconciles it from `main`, into the sub-issue for
each property's own resource type, opening one if that type had none. Wiring them into an SDK provider is separate, unhurried work.

**Writable** matters here: a schema property AWS computes and returns
(`readOnlyProperties` — an `Arn`, a `DomainName`) can never be a dropped value,
because there was nothing to send. Only settable properties represent work. In
a typical cycle most additions are read-only.

## How a decision reaches you

A refresh PR that needs one is **assigned to you, labelled `needs-decision`,
titled with the count, and opened by a one-line verdict at the top of its
body**. The verdict names a range — `D1`–`D5` — and every decision in the body
carries its label, running straight through the sections. They are spread
across sections because they arrive from different checks, so the labels are
what let you reach the number in the title; each decision section also carries
its own count in the heading. Of those, only the assignment sends a notification — it is applied
first for that reason — while the label and the title suffix are what the PR
list can still tell you afterwards, including that a PR was settled. The
verdict line is rewritten every cycle, so it does not age the way the rest of
the body does.

GitHub holds CI on a bot-created pull request at `action_required` until a
maintainer approves the workflows — on every push, and merging an earlier bot
pull request does not change that. So a decision-carrying PR does not show a
red check; it shows no check at all. Before this marking existed it was
indistinguishable, in every list view, from a refresh that needed nothing.

**Two classes aside, you cannot merge one by mistake, and the marking is not
what stops you.** `ci-ok` is a required status check on `main`, so the held state
above already blocks the merge button — a required check that has not reported
is not a pass. Approve the workflows and the block holds for the opposite
reason: nearly every decision the count can carry also reddens a check that
`ci-ok` waits on (a nested-key shape divergence leaves
`audit:nested-key-coverage:check` at exit 1, an unforwarded new nested key
reddens `sdk-wire-coverage`, an unsettled removal leaves a declaration `property-coverage` fails, and the
rest of the count IS that family of checks). So the label and the title are
there to tell you the work exists, not to hold the gate.

**Unsettled** is the load-bearing word in that sentence, and it was wrong until
issue [#3005](https://github.com/go-to-k/cdkd/issues/3005). A property listed in
`_todo-backfill.json`'s `bogusTolerated` is settled — that is what the entry's
rationale says — so `property-coverage` is green for it, and AWS removing it
again is not a decision. The count used to disagree, because it subtracted only
what the CURRENT cycle wrote: a tolerance committed on an earlier cycle left the
removal counted, and the PR was titled "1 decision needed" with nothing red and
nothing to do. Both sides now read the tolerance FILE, so they cannot disagree.

Two classes are still counted without reddening anything, and they are the two
exceptions to "you cannot merge one by mistake" above — approve the workflows on
such a cycle and CI goes green with the count non-zero, so there the marking is
the only signal. Both mean the RUN is broken rather than that AWS moved:

- a fixture the diagnosis could not read from `HEAD`. The PR body names them.
  The narrowness is the point — an unparseable fixture in the WORKING TREE is
  counted the same way but does redden CI, because every fixture-reading check
  fails to load it.
- a check the refresh run could not EXECUTE — an empty log, a missing task, a
  killed process. Two of the counted classes read a refresh-side exit code, so
  CI running the same tasks independently is green while the refresh's failure
  is what was counted. The run log says which check and why. (A check that ran
  and genuinely failed is not this: that reddens CI too.)

The marking is **cleared by the next run** once you have committed the
classifications: the job recomputes the count while the PR is open, even on a
day AWS changed nothing, then drops the label, restores the plain title and
rewrites the verdict line. The **assignee stays** — the PR is still yours to
merge, and un-assigning it would drop it out of your assigned view at the
moment it became mergeable. So a standing `needs-decision` means work is
genuinely outstanding, not that nobody tidied up.

On a cycle that publishes nothing, the count can only CLEAR the marking — it
never changes a non-zero one in either direction. Removals are computed by
diffing against the branch's committed fixtures, so with nothing to refresh
that half of the count is empty by construction and a "2 decisions needed" PR
would otherwise be retitled "1" with nothing settled.
The same run also refuses to clear when regenerating produces changes the
branch has not committed — otherwise fixing a provider without running
`vp run gen:all-matrices` would clear the label while the PR's own CI stayed
red.

If the label is missing entirely and the run log says it could not add it,
create it once — `gh label create needs-decision` — and re-run. The job
deliberately does not create labels, so that deleting one stays a decision.

## A red pull request

Red is the hand-off, not a defect. The pull request names which class fired, on
which type, which provider lines mention it, and what the AWS SDK still models —
so the research is already done and what is left is the decision.

Two of them need a judgement and have their own sections below: a **removed or
renamed property**, and a **nested-key divergence**.

The rest are CI checks that read the schema fixtures, and the pull request gives
each one that failed its own section with the commands to settle it — so this
page does not enumerate them. What they have in common is worth knowing: a plain
schema **addition** reaches every one, which is the shape easiest to wave
through.

| Check | What an addition did |
| --- | --- |
| `property-coverage` | AWS re-added a property a provider had written off with a `bogusTolerated` rationale, so the rationale is now false |
| `audit:sdk-attr-coverage:check` | A new read-only `*Arn` / `*ARN` / `*Url` / `*URL` on a type that had none, which a cross-resource `Fn::GetAtt` cannot resolve; or a `primaryIdentifier` member the GetAtt physical-id fallback would serve without a verdict (#8241) |
| `audit:enrichment-coverage:check` | A new computed attribute on a Cloud-Control type that nothing populates on read |
| `audit:stateful-candidates:check` | A type with a create-only property has no stateful verdict: add it to `STATEFUL_TYPES` or `NOT_GUARDED`, never to the shrink-only baseline (#8241) |
| `fixture-consumer-tests` | A unit test asserting something about a specific type's schema no longer matches the capture |
| `sdk-wire-coverage` | A new nested key under a top-level an SDK provider handles, which no wire bag carries yet (the section lists the paths); or a changed `type` / `enum` that a wire bag's value no longer matches |
| `registry-population-tests` | A registry capture changed under a measurement taken over it, or gained an optional name nobody has decided: see [A registry capture changed](#a-registry-capture-changed). `registry-spec-completeness-8241`: a spec type, property or closed nested member the captures lack — fix the refresh script or `FALLBACK_REGIONS` that dropped it, or give it a `SPEC_ONLY` reason (#8241) |

A fourth section, **"Fixtures this report could not read"**, means the
comparison itself failed for those types — neither their removals nor their
additions are accounted for anywhere in the pull request, so read the refresh
job's log.

### A property was removed or renamed

A provider still declares a property AWS no longer publishes.

| Option | Meaning | Choose it when |
| --- | --- | --- |
| Delete the declaration | cdkd stops sending the property | AWS dropped it from the API too |
| Add a `bogusTolerated` rationale | cdkd keeps sending it | The API still accepts it, or the name is SDK-only |

**Removal from the schema does not mean the API rejects it.** The schema is a
published model; the API is the behaviour.

**Most of these never reach you.** The job settles a removal itself when two
facts hold together — the type's own AWS SDK client still declares a member of
that name, and the provider actually wires the property rather than only listing
it — and it writes the tolerance with those facts as the reason. Both are read
from the checkout, and where both hold, "keep sending it" is the only answer
either one permits.

A removal reaches this section when one of them fails, or when the same refresh
added a name that could be the same field renamed. The pull request says which.

| What the PR says | What to do |
| --- | --- |
| Possible **rename** | Confirm it, then repoint the declaration at the new name. The SDK keeps the old name either way, so no evidence settles this. |
| The SDK **no longer declares** the name | Delete the declaration *and its wiring* from the provider. This is a behaviour change, which is why it is yours. |
| The job **could not find wiring** | Look before deleting. The evidence only sees a template read spelled `properties['X']`; table-driven wiring — a shorthand key in a lookup map, indexed by a loop variable — is invisible to it, and `AWS::SQS::Queue`'s `DelaySeconds` is delivered that way. Absence of evidence here is not evidence of absence. |

The rename test is deliberately narrow — it flags an addition whose spelling
extends or is extended by the removed name, so a rename that changes the middle
of a name is not flagged, and the absence of a flag is not evidence there was no
rename.

```bash
# After editing, this names anything still bogus — and any tolerance AWS has
# since made stale by re-adding the property.
vp test run property-coverage
```

**`aws cloudformation describe-type` is corroboration, not the authority.** A
removal here is about an SDK Provider's declaration, and cdkd's SDK Providers
call service APIs directly — the CFn type registry is the API being served only
for Cloud Control-routed types. It also adds no independent information: the
public bundle this job already read was measured byte-identical to the
authenticated capture on every type probed.

### A nested key diverged

A `NESTED_KEY_TARGETS` type gained a nested key whose SHAPE does not match the
AWS SDK model. The check reports divergences, not staleness, so regenerating
never clears one. It has two blocking findings:

- **`array-vs-wrapper`** — CFn declares a bare array where every same-named SDK
  member is a `{Quantity, Items}` wrapper, so the SDK serializer drops the
  unconverted array. Fix the provider's conversion.
- **`definition-member-missing`** — the SDK interface of the same name lacks
  the member (renamed or relocated, or an SDK that lags the service).

| Option | Meaning | Choose it when |
| --- | --- | --- |
| Fix the provider | cdkd starts sending the key in the shape the SDK models | The SDK models the member, under another shape or location |
| Add a `NESTED_KEY_ALLOW_LIST` entry | cdkd never sends it | The SDK genuinely has no such member |

A new nested key the provider never forwards, or sends in a spelling the SDK
does not model, is not this check's finding: the `sdk-wire-coverage` suites catch it, and the pull
request's `sdk-wire-coverage` section lists the paths (see the table above).

| Option | Meaning | Choose it when |
| --- | --- | --- |
| Wire it, and add it to a wire bag | The SDK provider sends it | The current SDK client models the member |
| Declare it in `src/provisioning/sdk-unmodelled-nested-paths.ts` | A template carrying it routes through Cloud Control, which sends it | The SDK provider does not send the member (often because the current SDK client does not model it yet); remove the entry once the provider sends it |
| Add a `nestedExempt` entry | No bag carries it, for the stated reason | The member cannot appear in a valid template on this path (read-only, refused by CloudFormation, legacy) |

For a `definition-member-missing`, rule out the installed SDK
simply lagging the service before allow-listing anything — an entry added over
a stale SDK hides a real dropped value.

For a **`definition-member-missing` the job usually rules this out for you.** It
downloads the published client and re-asks that finding's own question there —
does interface `I` declare member `M`? — so one reaching this section is one the
published client does not resolve either. A finding the bump *does* resolve
appears in its own pull-request section instead, under "SDK bumps that resolve
nested-key divergences", naming the client and the version. Merge that bump; no
allow-list entry is called for.

The exception is named in the pull request whenever it happens: if the published
client could not be downloaded, that finding's SDK-lag reading is **unknown, not
ruled out**, and the procedure lists it as such. Bump and re-check those by hand
before allow-listing them.

Only when the SDK is current and still lacks the member — and the service's own
API reference agrees — add a `NESTED_KEY_ALLOW_LIST` entry with a reason.

### Why this is not decided for you

Most of the work is done for you. AWS publishes a third description of each
service — the SDK — and the job consults it, so the pull request already says
whether a removed property is still modelled there — searched case-insensitively
across every client the provider imports, because SDK and CFn capitalisation
routinely differ. That is the evidence the decision turns on, and it usually
settles the question.

For a nested-key divergence it also reports whether the installed client is
behind npm. If it is current, the "the SDK just lags" reading is eliminated
outright. If it is behind, that reading is live, and for a
`definition-member-missing` the job settles it: whether a bump fixes the
divergence is an interface-level question, so it downloads the published client
and asks the interface — a name lookup would answer a different question and
could contradict the check. Those findings are grouped into one bump per client
rather than left as one decision each.

What is left is genuinely undecidable from the repository:

- A **rename looks exactly like a removal** at the name level, which is why
  this repository carries hand-maintained rename maps at all.
- A `definition-member-missing` the published client could not settle means
  the **installed** SDK version lacks the member. That can be the SDK lagging
  the service rather than the service lacking it.
- Adding an allow-list entry is a promise that cdkd will never send the value.
  That is a policy choice, not a lookup.

The asymmetry matters more than the ambiguity: the silencing option
(`bogusTolerated`, `NESTED_KEY_ALLOW_LIST`) is always available and always
turns CI green. Anything choosing automatically under uncertainty converges on
it, and that quietly disables the checks that exist to catch dropped values.

### A registry capture changed

Besides `tests/fixtures/cfn-schemas/`, the job rewrites and commits every
capture listed in `scripts/refresh-registry-captures.ts`: the
`tests/fixtures/cfn-registry-*.json` files read from the whole registry, and
the reference's `cfn-docs-updates-not-supported.json`. A unit test keeps the
workflow's lists equal to that file.

Some captures have a **measurement** taken over them: AWS was asked, per
type, whether CloudFormation refuses the shape the capture lists. A
population test holds every type of the current capture to a measured row,
so a new type, or a changed list, fails `registry-population-tests` until the
measurement is re-run:

| Capture changed | Re-run | Then | Failing suite |
| --- | --- | --- | --- |
| `cfn-registry-top-level-required.json` | `scripts/measure-top-level-required.ts` | `vp run gen:all-matrices` | `top-level-required-population` |
| `cfn-registry-top-level-properties.json`, `cfn-registry-nested-required.json`, `cfn-registry-closed-objects.json` | `scripts/measure-undeclared-and-nested-required.ts` | `vp run gen:all-matrices` | `undeclared-and-nested-required-population` |
| `cfn-registry-property-shapes.json` | `scripts/measure-property-shape.ts` | `vp run gen:all-matrices` | `undeclared-and-nested-required-population` |
| `cfn-registry-unreached-nested-required.json`, unsent sites of a `notValidated` type, or property-shape paths beyond the first | `scripts/measure-preflight-paths.ts` (below). Probe orphan paths manually when reachable. A type us-east-1 does not recognise stays unmeasured. An entry no measurement reaches gets its line in `scripts/preflight-unmeasured-baseline.txt`, raising the ceiling in a reviewed PR | `vp run gen:all-matrices` | `preflight-verdict-population-8241` |
| `cfn-registry-optional-names.json` | Decide each new row and test an unnamed create where the handler may generate a name. See the subscription exception below. | — | `cc-handler-name-first-letter-8086`, `cc-handler-un-named-create-8071` |

Each measure script needs AWS credentials and runs against us-east-1:
`AWS_REGION=us-east-1 node --experimental-strip-types <script>`. It creates
CloudFormation change sets that are never executed, so no resource is
created, and it deletes its stack shells at the end. Two of them take
`MEASURE_TYPES=<type>,<type>` to measure only the changed types and print
the rows without writing; the script headers say what each run writes.
Run it on the refresh branch before merging. Merging the capture without
it leaves `main` red.

For a supplemental measurement, run
`node scripts/measure-preflight-paths.ts combinators AWS::BedrockAgentCore::Gateway`,
substituting the affected type and choosing `shapes` for the remaining
array/object paths, `sites` for the chunks after the first, or `combinators`
for required lists reached through schema alternatives. Review the output
and update that field of the type in `tests/fixtures/cfn-preflight-paths-measured.json`.
Shape probes match the full validation pointer, including array indices.
For example, the `AWS::ApiGatewayV2::Route` probe for `RequestParameters[]`
sends `{"RequestParameters":[[]]}`. CloudFormation reports a wrong kind at
both `/RequestParameters` and `/RequestParameters/0` under the resource's
properties. Only the second error establishes the item verdict. A parent-only
error stops the measurement for review.
List enforced combinator paths in `src/provisioning/nested-required.ts`.
For a combinator, `refused: false` means early validation named no missing
member at the probed path. The type may lack early validation, or CloudFormation
may have named only missing top-level properties. The probe never deploys.
The script stops if a shape disagrees with the first verdict, a previously
unsent chunk fails validation, or a combinator refusal is ambiguous. Inspect
the change set errors and resolve the disagreement before updating the row.

An optional-name row is decided in
`tests/unit/provisioning/cc-handler-name-first-letter-8086.test.ts`: cdkd
names the property, the handler was measured to pick a letter-first name, the
value is a reference or label the handler does not generate, or it is `open`
with a filed issue. The frozen baseline never takes a new row. Record the
evidence for a `notGenerated` decision or the result of one live unnamed create in
`tests/fixtures/cc-handler-un-named-create-ledger.json`
(`tests/unit/provisioning/cc-handler-un-named-create-8071.test.ts` lists the
verdicts): the handler may name it anew on each invocation, which fails every
create (#8071).
A create that fails without the name is `serviceRequiresName` only when the
same template also fails on CloudFormation (`cfnFailsTheSame`). CloudFormation
passes the logical id and some handlers build the name from it, so where
CloudFormation succeeds, cdkd must name the type instead (#9115).

For `AWS::ODB::AutonomousDatabaseBackup`, creating the source database requires
an Oracle Database@AWS subscription. Keep the unnamed create and the update
and revert probes explicitly unmeasured (#8286). The change-set checks above
and the stateful replacement guard still apply.

## Running it by hand

```bash
# Pull a refresh forward, or check what AWS has changed. No credentials needed.
vp run gen:cfn-schemas-from-zip

# One type, through the authenticated path. Required for types the public
# bundle does not carry.
node scripts/refresh-cfn-schemas.mjs 'AWS::Service::Type'

# See what changed, then let the coverage test name what is unaccounted.
git diff tests/fixtures/cfn-schemas/
vp test run property-coverage
```

Trigger the scheduled job without waiting for the next day from the repository's
Actions tab, or with `gh workflow run cfn-schema-refresh.yml`.

## Branch names are reserved

The open-pull-request guard matches on the branch prefix
`bot/cfn-schema-refresh/` in this repository. A pull request of your own from a
branch under that prefix reads as the open refresh PR, and the job will push its
drift onto your branch. Fork PRs are excluded, so this only applies to branches
here.

## When there is nothing to read

Every other section of this page starts from a pull request. These are the two
states where none exists, and from the outside they look identical to a quiet
day.

**Tell them apart from the run list, not from the absence.**

```bash
gh run list --workflow cfn-schema-refresh.yml --limit 5
gh run list --workflow backfill-issues-sync.yml --limit 5
```

- a `schedule` run, `success`, no pull request → **no drift**. Nothing to do.
  The run log says `0 drifted, N unchanged` and `No fixture drift — nothing to do.`
- a run with `failure` → the job broke. Read its log; the failing step names the
  cause.
- **no run at all for today** → see the cadence below before concluding anything.

### The schedule runs late, and that is normal

The cron is `04:37 UTC`, deliberately off the hour because the top of the hour
is contended on GitHub's shared pool. Both scheduled fires measured so far
landed hours after it:

| Scheduled for | Actually ran | Late by |
| --- | --- | --- |
| 2026-09-08 04:37 UTC | 09:00:10 UTC | 4h 23m |
| 2026-09-09 04:37 UTC | 09:06:43 UTC | 4h 30m |
| 2026-09-10 04:37 UTC | 09:05:16 UTC | 4h 28m |

Three points inside seven minutes of each other, so read them as "the delay is
real and has been about four and a half hours" — still not a bound, since
nothing here constrains GitHub's queue, but consistent enough that a run arriving
at the nominal time would be the surprise. An absence at 04:37 means nothing; an
absence late in the day is worth a look.

### Running either job by hand

Both carry `workflow_dispatch` for this, and it is the documented recovery path
rather than a convenience.

```bash
# capture, compare, open or update the PR
gh workflow run cfn-schema-refresh.yml

# reconcile the campaign's issues from main
gh workflow run backfill-issues-sync.yml
```

`cfn-schema-refresh` behaves exactly as a scheduled run: no drift means no pull
request. It is also the only way to exercise the job before its first scheduled
fire, and the reactive path when someone reports a dropped property mid-cycle
rather than waiting for tomorrow.

`backfill-issues-sync` normally fires only on a push to `main` that touches
`src/provisioning/property-coverage.generated.ts`, so on a quiet week it may not
run for days — and if it failed on the last such push, the campaign's issues keep
their previous contents until the next one. A dispatch closes that gap.

What it reconciles is a SET of issues, one per resource type, labelled
`backfill-type`. There is no parent issue: each issue body carries the
procedure, and the label groups them. Every line of those bodies is generated:
hand edits are overwritten on the next sync, and COMMENTS are never touched, so
a claim, a measurement or a question goes in a comment on the type it concerns.
They close when their type runs out of SDK-unwired properties. If it regains
one, a NEW issue is filed ending `Previous issue: #N`: a closed issue is not
reopened, so each round starts a short thread.

Only rows still marked `not yet implemented by cdkd` count. An `unhandledByDesign`
row is a decision not to wire the property, so it gets no issue.

A pull request should write `Closes` on a type's issue only if it takes that
type to zero, and `Refs` otherwise. A premature `Closes` splits the work: the next
sync files a new issue for what is left, and claims on the closed one do not move.

The shape has moved twice. go-to-k/cdkd#2949 made these per-type issues, under a
parent; go-to-k/cdkd#3423 folded them into a checklist on one issue because 44 of
the repository's 240 open issues were bot-filed slices, which no reader of a
public issue count can tell from defects; that one issue then reached 117
comments and buried an outside contributor's exchange, so the per-type issues
came back without a parent, with the open-issue count accepted as the cost.

### When the reconciler refuses

Every one of these **fails the run** and writes nothing. They guard mutations across dozens of public issues, where a
green run that changed nothing would be no notification at all.

- `the plan carries no resource types while N sub-issue(s) are open` — a finished
  campaign and a coverage-map parse that stopped recognising `sdkUnwired` produce
  the same empty plan, and the second would mass-close everything. If the
  campaign really is complete, confirm it once:
  `REPO=<owner/repo> node scripts/sync-backfill-issues.ts plan.json --allow-empty-plan`.
- `open issue(s) #… carry the 'backfill-type' label with no readable … marker` —
  each is a live sub-issue the run cannot match to a type, so it would get a
  duplicate. Restore the marker, or remove the label from an issue a person filed.
- `issues #A and #B both carry the marker for <type>` — close or unlabel one.
- `gh issue list returned exactly 1000 issues` — the listing may be truncated, and
  a dropped issue would be duplicated. Closed issues accumulate, so raise
  `FETCH_LIMIT`.

To see what a run WOULD do without touching anything:

```bash
node scripts/diagnose-schema-refresh.mjs --backfill-issues > /tmp/plan.json
REPO=<owner/repo> \
  node scripts/sync-backfill-issues.ts /tmp/plan.json --dry-run
```

### What a dispatch will not fix

- **A schedule GitHub has suspended.** GitHub stops running scheduled workflows
  on a repository that has gone inactive, and a manual run does not re-enable
  them — a push to the default branch does. (The inactivity threshold is
  GitHub's and is not restated here; check their docs rather than a number
  copied into this page, which would go stale silently.)
- **A wrong answer.** A dispatch re-runs the job; it does not re-decide
  anything. If a pull request already carries a decision you disagree with,
  the sections above are the path, not another run.
- **A closed refresh pull request.** Re-running reuses the branch name and
  replaces it, which is the same-day-replacement case described above.

## Campaign background

The backfill campaign moves each SDK-unwired property from `sdkUnwired` into
a provider's `handledProperties`. Its audit is go-to-k/cdkd#613, run on
2026-05-27 against v0.156.0, when the generated map carried 469 SDK-unwired
properties across 69 of 113 Tier 1 types. Of those, 422 were category A (truly
unimplemented); the rest were 9 aliases or dual forms, 20 design-intentional
non-support, and 18 already in `unhandledByDesign`. The audit named three
cross-cutting patterns worth a bundle PR each:

- **RDS DBInstance siblings of handled DBCluster properties** —
  `DeletionProtection`, `EngineVersion`, `Port`, `MasterUserPassword`,
  `StorageEncrypted` and `VPCSecurityGroups` are wired on `DBCluster` but missing
  on `DBInstance`, with the same SDK input shape.
- **Tags-on-create gaps** — `S3Tables::Table`, `S3Tables::TableBucket`,
  `S3Vectors::VectorBucket`, `CloudFront::Distribution` and `CloudWatch::Alarm`
  all silently drop `Tags`.
- **Restore-from-snapshot path** — 8 RDS / DocDB / Neptune entries
  (`SnapshotIdentifier`, `SourceDBClusterIdentifier`, `RestoreToTime`,
  `RestoreType`, `UseLatestRestorableTime`, `SourceDbClusterResourceId`,
  `SourceRegion`) share conditional API routing, so they are one feature rather
  than eight fields.

The counts are a snapshot; the live source of truth is the generated map.

## Related

- [Provider Rules](provider-rules.md) — why the job is shaped this way, and the `bogusTolerated` conventions
- [Provider Development](provider-development.md) — adding a provider, including its first fixture capture
- [State Store](state-management.md) — what a routing change does to an existing resource's state record
