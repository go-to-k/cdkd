---
title: cdkd drift internals
description: "The mechanics behind cdkd drift's edge cases: masked baselines, unresolved tokens, how a revert builds its update, report sanitizing and the exit-code rules in full."
unlisted: true
---

# cdkd drift internals

The rules behind the edge cases [`cdkd drift`](cli-drift.md) summarises: how a
masked baseline is compared and reverted, how `--revert` builds the update it
sends, what the human report does to untrusted text, and the exit-code rules
in full.

For how to run the command, read its report and resolve drift, see
[`cdkd drift`](cli-drift.md).

## Records imported before the refused-baseline marker

The `baselineRefused` cause is recorded on the state record, which means it only
covers a refusal made by a cdkd that knew how to record one (state schema v10 and
later). A stack imported by an older release carries the same untrustworthy
properties with nothing marking them, and `cdkd drift` still compares it.

cdkd cannot tell those apart from the record, so it **says so** instead: when a
stack's state predates v10 and any of the resources it compared has no drift
baseline, `cdkd drift` names the stack, the region, and those resources. It is a
warning rather than a refusal because the same condition also describes stacks
that were never imported at all.

**The warning going away does not mean the records were fixed.** cdkd stamps the
current schema version on every state write, so *any* write — `--accept` or
`--revert` in the same run, or a deploy that changes nothing about those
resources — silences the warning while leaving the untrustworthy properties in
place. On the deploy path it is worse: the baseline refresh then refills those
resources *from* those same properties. The warning says this itself, and the
reliable remedy is to **re-run `cdkd import`** for the stack — or to deploy a
change that actually touches a listed resource, which rebuilds its record from
your template. The deploy does not help a resource that reads a template
parameter: it binds the same parameter `Default` the import did.

## Cross-region references and nested stacks

The usual causes are a least-privilege role without
`secretsmanager:GetSecretValue` / `ssm:GetParameter`, a deleted or
rotated-away secret, and a cross-region reference cdkd refuses to resolve in
the consumer's region because that would compare against — and under
`--revert`, write — a different region's same-named secret.

A nested stack (`<parent>~<child>`) is judged with the cross-region reads of
every stack above it as well as its own, because a value its parent read from
another region reaches it as a Parameter and is recorded without a region.
cdkd reads those parent records from state. When they cannot be established
(a parent record is missing or unreadable, or a record's parent link disagrees
with its key), every secret reference that names no region is refused rather
than resolved in the stack's own region: make the parent state readable or
repair the record, or spell the reference as a full ARN. A reference whose
record a deploy wrote since state schema v12 names the region that resolved
it, and drift resolves it there (at the current version) instead.

## What the summary line counts

A resource nothing was read for is **excluded from the summary's "checked"
count** and reported separately as `N unsupported`. A stack whose only
resource is unsupported prints:

```text
⚠ MyStack (us-east-1): no drift detected, but NOTHING was compared — 0 of 1 resource checked (1 unsupported, 0 skipped)
```

The glyph follows the question "was everything actually compared", so a stack
in which nothing was compared does not get a reassuring `✓`. That stack exits
`2`, because an unsupported resource makes the comparison incomplete. A stack
whose resources are all Custom Resources, which are reported as `skipped`, gets
the same `⚠` line and exits `0`. A parent whose only rows are nested stacks is
the exception: each is checked in its own block, so it gets a `✓` (see
[Nested stacks](cli-drift-nested-stacks.md)).

A stack where something was compared and something is unsupported gets a `⚠`
too, never the `✓`:

```text
⚠ MyStack (us-east-1): no drift detected in 2 resources checked, but 1 resource could not be compared (1 unsupported, drift unknown)
```

Custom Resources get no line of their own. The `✓` line, the drift unknown `⚠`
line and the partially compared `⚠` line end by counting the ones they left out
(` — excludes 1 custom resource, which cdkd does not drift-check`), after the
counts, so the `(N resources checked, M unsupported)` part reads the same with
or without them. The `NOTHING was compared` line counts them as `skipped`
instead, and the report of a stack that drifted does not count them.

Both the `N checked` and the `N of M fully checked` spellings count only
resources a comparison was attempted for. In the `N of M` spelling the
unsupported total sits OUTSIDE the parenthetical — `1 of 3 resources fully
checked (2 only partially compared), 1 unsupported` — so the bracketed figure
accounts for exactly the gap between the two numbers rather than reading as a
third share of `M`.

## What the human report does to a malformed value

The report prints values it reads out of the state record, out of the S3 key
the record was listed under and out of the AWS readback: the stack name and
region in every heading (from the key — from the record body only for a legacy
region-less record's region), each row's logical id and resource type and the
state side of each change (from the record, which a hand edit can fill with
anything `JSON.parse` accepts), each changed property's path, and the AWS side
of each change (whatever the service returns). The report treats all of them
as untrusted text, the way the [`cdkd state` human
views](cli-state-malformed.md#what-the-human-views-do-to-a-malformed-record) do:

- **No field passes terminal control to the terminal.** That covers a
  newline, a C0 control, an escape sequence, LINE SEPARATOR and the bidi
  overrides. The output is line-oriented, and this report is exactly the text a
  reader trusts to say whether a stack matches AWS, so a newline in a logical id
  would invent a `✓ ... no drift detected` row and an override could reorder a
  changed-property line. In an IDENTIFIER (a stack name, region, logical id,
  resource type or property path) a control character is replaced by a space,
  and so is the ESC of a sequence cdkd does not parse (`ESC 7`, an OSC with no
  terminator), leaving the rest as text; a CSI sequence (a cursor move, a
  screen clear) and a terminated OSC (a terminal link) are removed whole, with
  the characters around them kept. One allowance: an identifier spelling one of
  the styling codes cdkd's own output uses (`ESC[31m` and its sibling colours,
  bold, dim and reset) keeps it, the same allowance every logger line has, and
  any other colour code becomes a reset. Such an identifier can set a colour
  or a style — for the rows after it too, if it never resets it — but cannot
  move the cursor, clear the screen or plant a link. A property VALUE is
  handled by the next rule instead.
- **A property value that carries a control character, has whitespace at
  either end, or starts with `"` is shown as its JSON string.** A control
  character here is any of C0 (newline, tab and ESC among them), DEL, C1,
  LINE SEPARATOR, PARAGRAPH SEPARATOR and the bidi overrides, so a value
  carrying even one of cdkd's own colour codes is quoted. So is a value
  carrying an unpaired surrogate, which the output's UTF-8 encoding would
  otherwise turn into the replacement character `�`. It prints as
  `"abc\n"`, `"a\tb"`, `" value "`, `"x\u001b[2Jy"`: JSON escapes the C0
  range, and the characters it leaves literal are written as `\uXXXX` escapes
  too, so none of them is left between the quotes and a colour code prints as
  escape text rather than as colour. Two strings that differ in one of those
  characters, or in whether they have whitespace at an edge, therefore print
  differently: a drift that differs only by a trailing newline, a tab or
  padding still shows two visibly different sides. That is the whole
  guarantee — a string that differs only by another invisible character (a
  zero-width space), by one kind of space for another (a no-break space for a
  space) or by a look-alike letter, and a string and a number or an object
  spelling the same text, can still print alike, as before. Any other string
  prints unquoted, exactly as it always did. A structured value (an object or
  a list) is JSON-encoded as before and escaped the same way, so a newline, an
  escape byte or a LINE SEPARATOR nested inside it arrives as `\n` /
  `\u001b` / `\u2028` escape text.
- **An identifier is cut with a `...` mark past 255 characters** (the stack
  name past the longer bound a nested `Parent~Child` name legitimately needs),
  which bounds how much of the screen a planted multi-kilobyte name can take —
  a bound, not a guarantee that the rows after it stay in view, since a name
  can still wrap within it. A property value is never cut, and neither an
  identifier nor a value is trimmed.

The plans `--accept` and `--revert` print before they ask for confirmation
(and under `--dry-run`) follow the same three rules for the same fields: each
heading's stack name and region, each resource's logical id and type, each
change's path and both of its values, and the readback tag keys and paths the
revert plan lists as preserved or left untouched. A readback key is masked for
secrets first and only then cut and sanitized, so the cut can never leave part
of a secret unmasked. A plan line prints `<path>: <from> → <to>`, so a string
value that carries ASCII `->` or an arrow character (`→`, `⟶`, `➔`, `⮕` and
the rest of the Arrows, dingbat-arrow, Supplemental Arrows-A/B/C,
Miscellaneous Symbols and Arrows, and halfwidth-arrow ranges) is quoted there
too: no unquoted value carries an arrow, so the only one outside quotes after
the path is the separator. (The path itself is not quoted, as in the report.)
The separator is `→` rather than ASCII `->` because a pasted `->` is a shell
redirect onto the value after it. A value's own shell characters, including
other redirect spellings such as a bare `>`, are printed as they are, as in
the report.

`--json` is not sanitised — a consumer of that mode wants the stored value. It
is escaped instead: every control, format, line-separator and
paragraph-separator character is written as a `\uXXXX` escape, so printing it
cannot run a control sequence. Like the report and the plans, it masks a name
taken from a secret in a drifted row as `***`, in its path and in the value's
string leaves and keys, and keeps the value's shape: a key that masks into one already present
gets a `#2`, `#3`, ... suffix. Otherwise the payload parses back to the
stored values.

## Exit codes in full

**Drift outranks a partial comparison.** A run that both detects drift and
leaves something uncompared exits `1`, not `2`. Both the drift case and the
crash case go through the same error handler; drift detection emits the full
human report before throwing, so that report is the only output for it.

**Exit `2` on detection means the comparison was incomplete.** It covers every
`drift unknown` (unsupported) resource: a type no provider reads back, a type
Cloud Control has no READ handler for (whether the fallback signals that by
returning nothing or by throwing `UnsupportedActionException`), and a
deny-listed type. It also covers eight of the causes in the
[table above](cli-drift-not-compared.md#why-a-resource-was-not-compared): a
resource cdkd `refused` to compare, one whose read or comparison `readFailed`,
one AWS returned without a property its type requires (`incompleteRead`),
one cdkd stopped reading after repeated read failures (`readAborted`),
one whose baseline an import refused (`baselineRefused`), one whose baseline
holds a mask cdkd could not certify (`uncertifiedBaseline`), a state row that
is not readable as a resource or whose `properties` map is not an object
(`unreadableRecord`), and a `resources` map that is not an object
(`unreadableMap`). The other two do not: a
resource whose only uncompared properties hold an
`unresolvedToken` is listed under `notCompared` and in the report's
not-fully-compared block, but does not produce this exit code — cdkd resolves
that spelling for nobody, the condition is permanent, and exiting non-zero for
it would fail such a stack's CI forever over something unrelated. The same
holds for `noEchoParameter`: state never holds a `NoEcho` parameter's value, so
no re-run can compare it. A skipped Custom Resource, and a nested stack's row
that its own block compares, exit `0` too. All of these are still named in the
report; none of them gets a `✓` line that hides it.

**A remediation run keeps exit `0` even when the comparison was incomplete.**
`--accept` and `--revert` keep their own exit codes, so a run whose reads were
refused or failed still exits `0`. It says so in words instead: such a run
prints `Comparison INCOMPLETE — nothing to accept/revert, and that is NOT a
clean bill of health`, names how many of the stack's resources were not
compared and why, splits them into the ones cdkd is genuinely uncertain about
(a failed read, a refused or unresolvable dynamic reference, a type no
provider reads back yet) and the ones it never drift-checks by design
(`Custom::*`, reported without any uncertainty claim), and points at the detection-only
run, which DOES report exit `2`. Nothing is written on the strength of a
comparison that did not happen: `--accept` and `--revert` act on drifted
resources only. `--accept` likewise exits `0` when it deliberately refused a
secret-bearing property whose AWS-current value it could not identify — the
refusal is warned about by name, and the drift is still reported next run.

**To gate CI on "everything was actually compared"**, run `cdkd drift`
WITHOUT `--accept` / `--revert` and read its exit code, or read `--json`'s
`notCompared[].cause` and `notSupported`.

**Exit `2` on `--revert`** (`PartialFailureError`) covers a
resource refused because it was deleted outside cdkd (see
[Deleted resources](cli-drift-accept-revert.md#deleted-resources)), a
`provider.update` call that failed, one that threw
`ResourceUpdateNotSupportedError`, a resource whose update would send the id of
one the same run found deleted (counted as `naming a resource deleted outside
cdkd`, no AWS call made; see
[Deleted resources](cli-drift-accept-revert.md#deleted-resources)), and —
counted and reported separately,
since it never reached `provider.update` at all — a resource whose recorded
dynamic reference(s) cdkd could not re-resolve. Grant the caller
`secretsmanager:GetSecretValue` / `ssm:GetParameter`, or fix the reference.
That last counter also covers a resource `--revert` refused because its
recorded baseline holds only the redaction mask and AWS reports nothing to
preserve there, and one refused because its baseline holds a raw
CloudFormation intrinsic **object** (`Fn::Join` / `Ref`) cdkd cannot resolve
outside a deploy — for both, no AWS call is made and the message names the
remedy.

The `possible sibling writer` count covers updates that could undo another
resource's write, in the same stack or in a record of another stack of the
same state bucket and region that contains the resource's physical id or a
recorded ARN, and
resources beside another stack whose state could not be read. The plan checks drifted top-level keys
and properties the update would send again, including write-only values
absent from the live read. The final update repeats the check before sending. If cdkd
cannot narrow a potential Auto Scaling group writer to specific keys, the
guard covers the entire group. An API Gateway deployment counts as a writer of a
stage only when it declares `StageName`.

The command also exits `2` for a revert AWS accepted without applying
(go-to-k/cdkd#7025): after the updates, each stack with a reverted resource is
re-detected through the same `runDriftForStack`, after its lock is released,
and a resource whose re-read still differs on a path its revert sent (the
same path, or one under or above it) is counted `not applied by AWS` when AWS
also does not hold what the revert SENT there, compared through drift's
comparator (tag and unordered lists sorted, the provider's canonicalizer on
both sides). The second test is what keeps a template-only baseline passing:
its revert keeps an AWS-authored value the template never declared (an
untemplated tag), so state still differs from what AWS applied as sent. A
differing path is re-read twice more, 5 s and 8 s apart, before it counts. A
re-read that cannot compare the resource (not compared, no reader, deleted,
or a thrown stack read) is a `not verified` warning, not a failure, unless the
revert withheld a member of it: that counts as `withheld by cdkd`. A key the
provider reported narrowing (#1644) is not verified, since its answer is the
value AWS applied. A property the revert removed again instead of sending its
recorded value (`revert-resend-removal.ts`) that still differs has its own
message and count, and also exits `2`. The re-read writes nothing itself. Where
it shows that AWS answers a list in an order of its own, cdkd then puts the
recorded baseline in that order (`revert-own-order.ts`,
[#9858](https://github.com/go-to-k/cdkd/issues/9858)).

The same re-read also compares the paths the revert did NOT target
(go-to-k/cdkd#8616). A revert re-sends the provider's whole read-back, so a
placeholder AWS stores as a concrete value (a pipe's `LogConfiguration: {}`
sent as `Level: OFF`) leaves drift that was not there before. A resource whose
re-read differs at a path outside every path the detection reported before the
revert is re-read after the same waits and then warned about by name; it does
not change the exit code, since a change made outside cdkd meanwhile reads the
same. The CI side of this class is `REVERT_PLACEHOLDER_CONCRETE` in the
read-back revert check (`tests/unit/provisioning/sdk-wire-revert-readback.ts`).

A resource whose baseline a
[`cdkd import`](import-after.md#the-drift-baseline-an-import-records) run refused is
**not** in that tally: detection declines to compare it at all, so it never
becomes drifted and `--revert` never considers it. It is reported under
`notCompared` with the cause `baselineRefused`, which a detection-only run
exits `2` for.

**The import refusal is the one that also stops `--accept`**, and it is
per-resource rather than per-property. Such a resource has no baseline, so
`--accept` would capture one from the AWS readback and position the secret
redaction against its recorded *properties* — properties the import already
found untrustworthy, which can persist a resolved secret in plaintext. `--revert` has the mirror problem:
it would push those properties to AWS, overwriting whatever the resource really
holds. Both decline, name the resource, and point at the remedy
[below](cli-drift-not-compared.md#clearing-a-baseline-refusal). Such a resource is **not reported as drifted either**: detection declines to
compare it at all and reports it under `notCompared` with the cause
`baselineRefused`. Comparing it would have meant rendering the live AWS value —
including a decrypted secret — as one side of a drift row that nothing could
mask, because a refused record spells no `{{resolve:...}}` for the redaction to
key on. Successful resources are in sync; re-run `cdkd drift '<stacks...>'`
to see what is left, then either `cdkd drift '<stacks...>' --revert` for the
recoverable failures; an update-not-supported one is re-created by deploying
the stack without it and then with it again, or by destroying and re-deploying
the stack, since after a drift a deploy (`--replace` or not) plans no change for
it. (The quoted `'<stacks...>'` is the partial-failure message's own spelling:
a QUOTED placeholder, because the `[stacks...]` that `cdkd drift --help` prints
is a bracket expression when pasted — it matches one character from
`s t a c k .`, so in a directory holding a file named `s` the line expands and
retargets, which on the `--revert` half writes to AWS. The arity is the same
optional variadic either way.)

## Secret dynamic references

**Secret dynamic references** — `{{resolve:secretsmanager:...}}`,
`{{resolve:ssm-secure:...}}`, and `{{resolve:ssm:...}}` naming a
`SecureString` parameter — are compared like-for-like. cdkd state is written to
hold the unresolved expression rather than the plaintext, so `cdkd drift`
re-resolves the baseline in memory before comparing it against the AWS-current
snapshot. In its DETECTION modes the resolved value stays in memory for the
comparison and nothing is written back. `--accept` is the exception: it writes
the AWS-current values into state, and what it writes goes through the same
redaction — which substitutes only where it can certify the position. What
happens at a position it cannot certify depends on where the write lands: into
`observedProperties` (a record that has one) the position is written as `***`,
the same fail-closed rule the baseline refreshes below apply; into
`properties` (a record with no observed baseline) the value is persisted as it
came back from AWS, because a mask there would block `cdkd export` and the
rollback replay over a template value that was never unknown.

The stored side is a redaction pass rather than a guarantee — it substitutes
only where it can match the value against the template position it came from,
and a stored record can still hold a plaintext a deploy could not certify. If
you need to know whether a given stack's state holds one, `cdkd scrub --dry-run
--fail` is the check; `cdkd drift` does not answer that question. That check
covers only values the template names through a `{{resolve:...}}` reference: a value set out of band and
never referenced is recorded in the baseline as AWS returned it
([why](import.md#a-value-your-template-never-references-is-recorded-as-aws-holds-it)).

This means `cdkd drift` needs **read access to the referenced secrets**:
`secretsmanager:GetSecretValue` for a `secretsmanager` reference, and
`ssm:GetParameter` (with `kms:Decrypt` on the parameter's key) for an `ssm`
one. If the caller lacks the permission, or the secret has been deleted, cdkd
**warns and continues** — that one resource's secret-bearing properties are
reported as neither clean nor drifted, and every other resource and stack in
the run is unaffected.

What the report may show at a secret-bearing property is deliberately narrow:

- When AWS holds the value the reference resolves to, both sides render as the
  `{{resolve:...}}` expression, so the property is clean and nothing is
  printed.
- When AWS holds anything else, the property is reported as drifted with the
  AWS side shown as `***`. The commonest cause is a **Secrets Manager
  rotation**, where the deployed resource still carries the previous version,
  but an out-of-band console edit looks identical from here — cdkd cannot tell
  a stale secret from a non-secret edit, so it prints neither.
- When AWS returns **nothing** for that exact property and the resource
  type's CloudFormation schema lists it as write-only, it is reported as
  neither clean nor drifted. A write-only credential (`MasterUserPassword` and
  friends) is not returned by any read-back, so an absence there means "cannot
  be checked", not "was removed"; reporting it would make `cdkd drift` exit `1`
  forever on every stack with a templated credential.
- A readable property AWS returns nothing for was removed — one environment
  variable deleted in the console, or the whole block — and IS reported.
  `--accept` refuses it, because accepting an absence deletes the key and
  would take the `{{resolve:...}}` reference with it. Use `--revert`, which
  writes the resolved value back.
- `--accept` **refuses** such a property and says so: it will not write `***`
  into state, and it will not write a value it could not identify. The drift
  keeps being reported. Properties that are not secret-bearing are accepted
  normally in the same run, and `--accept --dry-run` prints the same refusal
  the real run will make.
- `--revert` re-resolves before calling the provider, so the live resource
  receives the concrete secret rather than the literal `{{resolve:...}}` token.

## Redacted (`NoEcho`) baselines

Where a `NoEcho` custom-resource `Data` value was resolved into a property,
cdkd state holds the literal mask `***` rather than an expression — the value
was generated by the handler, so there is nothing to re-resolve. The three
arms above therefore answer differently, and none of them needs a
`{{resolve:...}}` reference to fire:

- the report shows the position but MASKS the AWS-current side, so the live
  value is not printed;
- `--accept` refuses the property, because accepting would write the live
  plaintext over a deliberate redaction;
- `--revert` leaves that position exactly as AWS has it rather than pushing
  the mask — *when it can tell which live value belongs there.* It refuses the
  whole resource (counted with the other unresolvable ones, exit `2`) whenever
  it cannot, because sending `***` would corrupt the live value and dropping
  the key would delete a property the resource may require. Three cases
  refuse: AWS reports nothing at that position; AWS reports a LIST whose
  elements cannot be matched to the recorded ones; and — a defensive arm no
  known readback shape reaches today — the mask sits inside a container cdkd
  will not rebuild (a non-plain object such as a `Date` or binary value). A list is matched by an identity
  field (`Name` or `Key`) when both sides carry one, and otherwise by the
  array's own surviving literal values; a list AWS returns in another order
  with no identity field, or one carrying two masked entries, cannot be
  matched, and guessing would write one entry's secret onto another. Values
  the revert itself substituted — a preserved `{{resolve:...}}` token cdkd
  resolves for nobody — vouch for nothing, so a list whose only other values
  are such tokens refuses too.

For an API Gateway REST API method, cdkd matches `MethodResponses` and
`Integration.IntegrationResponses` by status code. A `NoEcho` response template
stays masked while drift can still detect and revert a change to another
response's selection pattern. If cdkd cannot match a marked response
unambiguously, it masks the entire list. Rollback also checks the status
codes in the current record before updating the method. The provider uses
them to delete individual responses, so a masked or duplicate code stops
the update before any response is removed.

When a deploy encounters a saved response list with missing, masked or
duplicate status codes, it calls API Gateway's `GetMethod` once to recover
that list. An empty list on a confirmed method allows additions. A failed
read, ambiguous target codes or a live response missing from the target
stops the update before any write. This also applies when rollback would
remove a newly added response whose ownership the masked list cannot prove.
If the rollback target masks an entire response list, rollback refuses to
copy today's list over it. Even equal lengths cannot prove which status
codes the previous version declared. This can happen with distinct literal
codes when `AWS::NoValue` removes an entry beside a secret and shifts the
template positions. In that case, deploy the intended version with the
response entries and their codes explicit. Rollback cannot infer them
from a masked snapshot, even if only a different property changed.
Check the live responses and reconcile them with the target before retrying.
When checking whether AWS already holds a new `NoEcho` value, deploy also
matches the response by status code so a swap between responses is applied.

If a saved snapshot masks the whole list, including the status codes, cdkd
can compare and revert that list using the recorded template. This requires
unique status codes, matching response shapes and the original `NoEcho`
masks. A partially masked snapshot keeps its own public values.

A position a `NoEcho` template PARAMETER fills is different: the record names
it (state schema `version: 11`), so the report lists it under
`notCompared: noEchoParameter` by path only, it does not affect the exit code,
and `--accept` / `--revert` leave it alone as above. The baseline either one
rebuilds holds `***` at every such position, whatever it accepted or
re-recorded around it, so neither writes the live value there. `--revert` keeps AWS's value
there and never sends `***`. A position filled by a custom-resource
attribute its handler declared `NoEcho` is named the same way: a property that
IS the `Fn::GetAtt`, and one that embeds it in a longer string (`Fn::Join`,
`Fn::Sub`) where cdkd stored that string as `***` whole. CloudFormation keeps
the resolved value and compares it; cdkd keeps only the mask, so it lists the
position as not compared. What follows applies to a custom-resource value in a
record an older cdkd wrote, until a `cdkd deploy` that changes something in
the stack saves the record again.

**Such a position drifts on every run, and that is expected.** cdkd's side is
the mask and AWS's side is the real value, so the two never converge: the
resource is reported as drifted, the report renders `***` on both sides, and
detection-only mode exits `1` until then. cdkd does NOT drop the comparison
the way it drops an absent write-only credential — there the read is
impossible and the comparison meaningless, whereas here the live value is
genuinely readable and cdkd simply cannot say what belongs there. Silently
hiding it would claim a clean bill of health it has no basis for.

Such a deploy names the position, after which it is listed as not compared.
Where `--revert` refused because AWS reports nothing at the position, force
the custom resource to update — change one of its properties, a nonce
being the usual way — and re-deploy, so its handler runs again and supplies
the value, which gives the next `--revert` a live value to keep. An ordinary
re-deploy leaves the resource unchanged, so the handler does not run.

The same mask stands for the **`Fn::Base64` encoding of a secret value**, such
as a `UserData` script built around a `{{resolve:...}}` reference: the
encoding decodes straight back to the secret, so cdkd never records it. The
three arms answer as they do for a `NoEcho` value, except the remedy: there is
no custom resource to update, and a `cdkd deploy` that changes the resource
sends it the encoded value again. Neither kind of mask is ever replaced in the
baseline, so `--accept` keeps refusing such a position.

A property whose real value happens to BE the string `***` is treated the same
way, since nothing in state distinguishes the two — see
[State Store](state-management-secrets.md#custom-resource-responses-marked-noecho).

## A masked position cdkd could not certify

The mask also reaches a baseline where cdkd could not tell a secret apart. When cdkd
refreshes `observedProperties` — during a deploy, from
[`cdkd state refresh-observed`](cli-state-writing.md#cdkd-state-refresh-observed),
from the baseline [`cdkd import`](import.md) captures for each resource it
adopts, from `cdkd drift --accept` on a record that has one, or from the
narrowing `--revert` records when a provider reports it delivered something
other than what it was sent — it rewrites the decrypted value AWS returns back
onto the `{{resolve:...}}` reference the record holds, **by position**, or for a list with no
identity field by what each item declares. Where
the readback and the record cannot be lined up at a reference-bearing position,
cdkd has no way to tell a resolved secret from an ordinary literal, so it
writes `***` there instead of the value AWS reported. Shapes that reach it:

- AWS restructured the property (an object returned as a list, an extra nesting
  level, a scalar returned as a container);
- AWS normalised an identity field, so a list element lost its counterpart —
  `Name: 'db'` echoed back as `'DB'`, or a name expanded to an ARN;
- a list with no identity field whose items cdkd cannot match by what they
  declare: each item of the template must fit exactly one item AWS returned, in
  any order and beside any member AWS adds. Items that differ only in their
  secrets, or a neighbouring literal value that AWS normalised or someone
  changed, leave the list unmatched;
- a text the template does not declare, in an item of such a matched list: it can
  be a secret from before a rotation;
- the record's properties hold a raw `Fn::Join` / `Fn::Sub` **object** where the
  readback holds a string, which is what `cdkd import` writes when a reference
  names a resource outside the imported set (it warns when it does).

Everything the record itself spells at that position — the surrounding literal
values, an already-stored `{{resolve:...}}` reference, numbers and booleans —
is kept, so an ordinary baseline is unaffected. A neighbouring value AWS
normalised is masked along with the secret; that is deliberate over-masking, and
the reason is that the alternative is writing a decrypted secret into
`state.json`.

The effect on drift differs from a `NoEcho` mask. cdkd cannot say what belongs
at such a position, so it does not call the position drifted:

- when the mask is the **only** difference there — every other value at that
  position, list lengths and order included, matches AWS — the position is
  reported as not compared, with the cause `uncertifiedBaseline`, and a
  detection-only run exits `2` rather than `1`;
- anything else AWS reports there — an edited neighbouring value, a list that
  grew, shrank or came back in another order — is still reported as drift, with
  the AWS side masked, and `--accept` refuses it;
- the rest of the resource is compared as usual, so a real change elsewhere
  still reports the resource drifted (exit `1`), with the cause alongside.

A secret changed *at* a masked position cannot be seen; that is inherent to a
position cdkd cannot name, and so is a value there that changed type (a string
become a number or an object). One shape keeps reporting as drift: a masked
element of a list declared unordered, which is sorted apart from its live
counterpart.

A position reported as not compared is left alone by both remediation modes:
`--accept` writes nothing over it, and `--revert` sends AWS's own value there
back unchanged, even when a real change elsewhere in the same property is
being reverted. Where it is still reported as drift, `--revert` is where this mask
differs from a `NoEcho` or `Fn::Base64` one — a mask written for the reasons listed above exists
*because* the record and the readback could not be matched at that position,
which is exactly when `--revert` has no live value it may safely copy. So expect
it to refuse the whole resource here more often than for a `NoEcho` value.

The fix is a `cdkd deploy`, and it does not have to change anything. At the
start of every deploy, the **automatic refresh** also looks at each resource
whose baseline holds such a mask. It resolves the secret references in that
resource's own recorded properties, reads the resource back, and replaces a
mask with the reference when the value AWS holds there is exactly what the
reference resolves to. Masked text that is no secret comes back too: a literal
the template spells in that item, where AWS returns it unchanged. Of what only AWS
sets, member names, empty values and booleans come back, and only when AWS holds the
current value of each secret of the resource and state does not name a removed or
derived secret in that property; the deploy then warns, since a change made there
while it was masked cannot be told. Any other text or number only AWS sets stays
masked, since it can be a secret from before a rotation. It leaves the baseline
alone when:

- any of those references fails to resolve, or two of them resolve to the same
  value;
- the resource no longer reads back as the unmasked part of its baseline records — something else
  about it changed, and replacing the baseline would hide that drift.

Every position that is not masked stays as it was, so a re-capture never takes
in a change `cdkd drift` should still report. A position it cannot certify
keeps its mask and keeps reporting as not compared — most often a secret that
was **rotated** after the resource was last deployed, since AWS still holds the
old value and the reference now resolves to the new one. A deploy that creates
or updates the resource captures the whole baseline again, which clears that
case too. `cdkd state refresh-observed` resolves nothing, so it clears a mask
only in a list whose items it can match, and writes the others back.

The last shape in the list — a record whose properties hold a raw `Fn::Join` /
`Fn::Sub` **object** — has a second consequence of its own: when such a record
also has no `observedProperties` (the same import produced neither), the raw
object becomes the revert baseline itself. `--revert` **refuses the resource**
rather than write it (counted with the unresolvable ones, exit `2`): cdkd
cannot resolve an intrinsic outside a deploy, and no provider route rejects
the raw object on cdkd's side — an SDK provider puts it straight into the wire
call, and Cloud Control serializes it into the patch, where a JSON-string
property would even make it a schema-valid string AWS accepts silently. The
remedy is the same `cdkd deploy`, which resolves the template and records a
resolvable baseline.

`cdkd drift --accept` writes this mask too, because it always writes the
baseline. A resource that has no baseline yet gets one, captured from the AWS
readback (see [`--accept`](cli-drift-accept-revert.md#accept-state-aws)).
The template properties are never rewritten, so no mask lands where it would
block [`cdkd export`](cli-export.md) or the rollback replay.

`cdkd import`'s own baseline capture **does** write it, for the same reason a
deploy's does: its one destination is `observedProperties`. So a stack freshly
adopted with `cdkd import` can report a masked position on its very first
`cdkd drift` run, before any deploy has run at all.

## Tokens that are not references

Every CloudFormation spelling — `secretsmanager`, `ssm` and `ssm-secure` — is
resolved and therefore maskable, so a `{{resolve:...}}` token that survives
the pass is text that merely looks like a reference, or a service AWS adds
later. The value AWS holds at such a position is reported as ordinary data:
masking it would leave a path refused by `--accept` and pinned by `--revert`
with no remedy you could apply.

A reference cdkd does not resolve at all is **not** an error and is **not**
compared. The property is reported as neither clean nor drifted, and a warning
names the token once per resource.

What a `--revert` triggered by another drifted property on the same resource
does to those positions depends on where the token sits:

- If the property's **whole value** is the token and cdkd can **match the
  position** against what AWS reports, the live value is left **unchanged** —
  cdkd cannot tell what the token should resolve to, so it keeps what AWS has.
  A token at the top level always matches; a token inside a **list** matches
  through its element — by an identity field (`Name` or `Key`) when both sides
  carry one, and otherwise only when the list's other literal values
  corroborate the order (the same pairing rule the masked-baseline revert
  uses, because a list AWS reordered would otherwise donate **another
  element's** live value to the token's position).
- If the position cannot be matched — AWS reports nothing there, the list was
  reordered or resized past what its own values can vouch for, two elements
  carry tokens, or the list holds nothing BUT tokens — or the value AWS holds
  there is **not a string** (a list or an object at a position the token types
  as a string), the token is written **literally**, exactly as `cdkd deploy`
  sends it. For a stack cdkd deployed
  that is a no-op (AWS already holds the literal); for a record adopted from
  elsewhere it preserves whatever breakage already existed rather than
  guessing. A **one-element list against a one-element readback always
  matches**: there is no other element to mis-pair with, so the live value is
  preserved there even when nothing else in the element corroborates.
- If the token is **embedded in a longer string**, the live value is left
  **unchanged** when every other character of that string — including any
  secret cdkd resolved into it — is exactly what AWS holds. Otherwise (AWS
  holds nothing there, a non-string, different surrounding text, or a
  different value where cdkd resolved a secret, such as one rotated since the
  last deploy; or the string is an element of a list with no identity field
  and AWS changed it) the string is written **with the token literal**, exactly as
  `cdkd deploy` does, so a value AWS holds there **is overwritten**.

Both the drift warning and the revert warning state which of the two applies,
and the drift one is printed before the confirmation prompt.

A stack whose AWS side and state side BOTH hold a literal
`{{resolve:ssm-secure:...}}` token — written by a cdkd release that predates
`ssm-secure` resolution — reads as `NO_CHANGE` on the deploy diff, so
upgrading does not repair the live value on its own. For a property the
provider reads back, `cdkd drift` reports it (the resolved value no longer
matches the literal) and `--revert` writes the resolved value. A write-only
destination (`MasterUserPassword`, `LoginProfile.Password`) needs that
property to be updated once.

## False-drift prevention on the Cloud Control fallback

When an SDK provider has no read-back of its own, drift falls back to Cloud
Control's generic `GetResource`. cdkd state's `properties` field is in
CloudFormation-template shape — what the provider's create call was passed —
and Cloud Control's response is usually the same shape, but for some resource
types it diverges enough to fire false drift on every run. Two guards protect
the fallback:

1. **Deny-list.** Types with verified structural divergence, or a physical id
   Cloud Control cannot address, short-circuit to `drift unknown` before the
   Cloud Control call fires. The current entry is
   `AWS::CloudFormation::Stack` (cdkd deploys a nested stack itself, so no
   CloudFormation stack exists and the row's id is a cdkd-local placeholder;
   a nested row is decided before this point, as described under
   [Nested stacks](cli-drift-nested-stacks.md)), the only entry. The list gates only the
   fallback for an SDK provider with no read-back: a type routed to Cloud
   Control (no SDK provider at all) is read there whatever the list says.
2. **Strip pass.** Known AWS-managed timestamp, owner and generated-id fields
   (`CreationDate`, `LastModifiedTime`, `OwnerId`, `RevisionId`, and
   similar) are removed from Cloud Control responses before the comparator
   sees them. The list is conservative: name-collision-prone fields that some
   CloudFormation types use as legitimate inputs (`Status`, `State`,
   `VersionId`, `Arn`) are NOT stripped, so a real `Status` change on
   `AWS::ECS::CapacityProvider.ManagedScaling` still surfaces as drift.
   Nothing inside a user-keyed map (`Tags`, `Parameters`, `Variables`,
   `DockerLabels`, and similar) is stripped, since a key there is the user's
   own name, not an AWS field.

A deny-listed type is fixed by giving it a first-class SDK read-back, which
makes the deny-list entry unreachable.

Every Cloud Control read, the fallback and a resource Cloud Control
provisioned alike, also skips the type's schema read-only fields that the
template does not set. The snapshot recorded at deploy time holds the whole
Cloud Control model, so without this a field such as `UpdateTime` changed on
every out-of-band edit, and `--revert` would send the old value in a patch
Cloud Control refuses. The schema comes from `cloudformation:DescribeType`,
read once per type; when it cannot be read, the read-only paths come from
cdkd's committed snapshot of the public registry schemas
(`read-only-snapshot.generated.ts`, issue #8009), and only for a type that
snapshot lacks is every field compared.

A Cloud Control read never returns a write-only property. On a record with
no deploy-time snapshot, whose template is the baseline, the type's schema
write-only fields are therefore left out of the template side, inside a list
too (a listener rule's `authenticate-oidc` `ClientSecret`), as CloudFormation
drift does not compare them; `drift --json` does not print them. An SDK
provider's read returns what the provider says it does, so a field it cannot
read is the provider's unknown path, which may run through a list (a
listener's `DefaultActions.*.AuthenticateOidcConfig.ClientSecret`) and is then
left out of both sides on any baseline. A few declared properties no read
returns (`src/provisioning/never-read-properties.ts`) are left out only on a
record with no snapshot, and only while the read lacks them.

A read can also echo one member beside the member it is derived from, where a
write accepts only one (`stripDerivedEchoMembers`, go-to-k/cdkd#6497): a
rotation schedule's `RotationRules.AutomaticallyAfterDays` beside its
`ScheduleExpression`. The echo is dropped from both comparison sides and from
the revert's desired bag, so the patch removes the live echo and sends the
expression alone. A scheduled action's `StartTime` is the same kind of echo
when the template omits it (go-to-k/cdkd#7212): AWS computes it from
`Recurrence` and advances it after every run, so beside a `Recurrence` an
undeclared `StartTime` is dropped from both sides and from the revert's send
bag (the snapshot the revert overlays included); a declared one stays
compared.

The echo can also sit in another property (`MIRRORED_TOP_LEVEL_VALUES`,
go-to-k/cdkd#9684): a user pool's `EmailVerificationSubject` reads back in
`VerificationMessageTemplate` too, and a DMS endpoint's `ServerName` in
`MongoDbSettings`. Where the template declares the top-level property and not
the member, the member is dropped the same way, and the top-level property
carries any drift; where it declares the member alone, the top-level value is
the one dropped. A side that holds the member without its top-level value,
which AWS never returns, is an older record's stale copy and drops it too.

A Classic ELB does this with list entries (`cloud-control/elb-classic-mirrors.ts`,
go-to-k/cdkd#9867): `Listeners[].PolicyNames` names every attached policy, also
one that `Policies[].LoadBalancerPorts` attached; a cookie policy of `Policies`
is listed under `LBCookieStickinessPolicy` or `AppCookieStickinessPolicy`; and
ELB adds its default SSL policy to `Policies` once a listener has TLS. Nothing
is dropped here. The baseline follows what a deploy or a rollback attached and
detached, and the comparison settles an older record the same way: a name the
template defines but does not attach there, and neither does AWS, or whose policy
neither the baseline nor AWS lists, is stale. A policy attached, detached or replaced outside cdkd
stays drift, except where AWS then holds what the template says. An unfinished
deploy leaves two gaps: a change at a listener only it added, and a detach that
puts a listener back to what it held before that deploy. None of this
applies to a load balancer whose policies hold a mask or a dynamic reference
(`hasHiddenPolicy`): it is saved and compared as any other list. A deploy that
resolved the reference has its value, so it can still record what it attached. Which other types read one value at two properties is mostly
unmeasured: `scripts/mirrored-values-unmeasured-baseline.txt` lists the candidates.

`--revert` on a Cloud Control routed record sends the template's value at
every write-only position (`revertWriteOnlyResendNames` /
`withDeclaredWriteOnlyValues` in `drift/revert-write-only.ts`,
go-to-k/cdkd#6498, #6499). The send bag is built from the readback, which never
holds a write-only value, and `CloudControlProvider.update` re-adds each
write-only-bearing top-level key from that bag (#809). So a wholly write-only
key was absent, and Cloud Control's read-modify-write took its default. A
readable container (`AWS::Events::Connection` `AuthParameters`) was re-added
without its nested member (`ApiKeyValue`), and Cloud Control refused the model.

- **Graft, not replace.** A key the bag lacks takes the template value whole.
  In a key the bag holds, only the schema's write-only paths take the
  template's value, so an `--accept`ed readable member survives. A `*` path
  matches list items one to one: a template item partners a bag item when its
  leaves outside the write-only paths equal the bag's (keys only the bag holds,
  such as an AWS-added `Order`, are ignored), and an ambiguous or missing match
  is no match. Lists that do not match send the template's whole value, as a
  deploy does, with a warning.
- **Values.** The template side is the record's `properties` as the revert
  resolved them into its `secrets` map. A dynamic reference is therefore sent
  resolved, and masked on everything the update prints. A grafted value still
  carrying a `{{resolve:...}}` (unresolvable) or a mask is not sent, and the
  revert warns; an intrinsic is never named.
- **Exclusion.** A key holding a create-only path the read cannot return is
  left out (#4416). Cloud Control refuses any patch adding one, and the
  update's unchanged-key skip cannot fire when the previous side is the
  readback. So is a key the type's handler keeps when a patch omits it
  (`getWriteOnlyKeysKeptWhenOmittedOnRevert`, the deploy's rule, #6709 /
  #6822), unless the revert writes that key or a sibling it travels with: a
  Fargate Batch compute environment refused every revert carrying
  `ReplaceComputeEnvironment` (#7239).
- **Lookup.** The names come from one `DescribeType` lookup per region and
  type in `runRevert`, before the plan, and the paths come from that lookup's
  settled schema. The plan names every key sent this way ahead of the
  confirmation prompt. A failed lookup is asked once more; when that fails
  too, the names and paths come from the committed registry snapshot
  (`write-only-snapshot.generated.ts`, #7253), as the update's own lookup does.
  Only a type the snapshot does not carry is refused before any update
  (`writeOnlyUnknown` in `runRevert`, counted with the refused-or-unresolvable
  resources), and the plan says so (#7240). Sending none is never safe: Cloud Control validates
  the read model it patches, so a BASIC connection's `Description`-only patch
  is refused for the missing `Password` (measured), and a wholly write-only
  key would take its default.

`--revert` on an SDK-routed record fills the template's value of each NESTED
schema write-only member its provider declares unreadable
(`withWriteOnlyGapsFilled` in `drift/write-only-gaps.ts`, go-to-k/cdkd#8427).
The provider builds its call from the same readback, so a container it sends
whole went out without the member: `ModifyListener` with an
`authenticate-oidc` action and no `ClientSecret`, which AWS refuses.

- **Declared positions, both sides, gaps only.** Only a position in the
  provider's unknown paths (`sdkRevertFillPaths`): an SDK read may return a
  schema write-only member, or its current spelling. It is filled only where
  neither the desired nor the previous bag holds a value, and on both: a
  provider that sends the container whole sends the member, and one that
  diffs the two sides sees no change there. A top-level key is never filled.
- **Values and items.** The resolved record value, masked. A mask or an
  intrinsic is never named, so the plan shows no line for it and the update
  goes as before. List items pair one by one (scalars compared by text), and
  the object holding the field must hold the template's other members, so a
  credential never lands in an `--accept`ed different destination; an item or
  object with no match, or a reference the revert could not resolve, is left
  as it was, with a warning. The plan line reads `+ fills in the template's
  write-only fields of`, and the names are no write of their own for the
  sibling check, which reads the payload.
- **Echo.** A filled member is taken out of a provider's `effectiveProperties`
  before any narrowing reaches the baseline.
- **AWS Emulator.** No fill: the emulator's OIDC refusal (#8399) stands.

## Malformed records under `--accept` and `--revert`

**A dropped row is REPORTED, and the run does not exit `0`.** An entry the
detection run could not read is reported as `not compared` — it appears in the
`--json` payload with the cause `unreadableRecord`, in the `NOT fully compared`
block, and in the exit code, which becomes `2` — or `1` when something else
drifted, since drift outranks a partial comparison. That matters because the
warning goes to stderr, which `cdkd drift --json > report.json` discards: a
record with one unreadable row would otherwise produce a clean report about a
stack cdkd could not fully read. The healthy rows beside it are still compared.

**Both write modes refuse a malformed record, where plain `cdkd drift` reports on one.**
The direction depends on whether the run can write. A detection run cannot, so
a `resources` bag that is not a JSON object is treated as empty and a
`resources` entry that is not an object, or carries no resource type, is left
out of the report — each with a
warning naming the stack, the region and, for entries, the logical ids. A
resource whose `properties` map is not a JSON object is not compared either:
that map is the drift baseline whenever no `observedProperties` is recorded, and
read as empty it would compare nothing and report the resource clean. Each is
also reported as not compared with the cause `unreadableRecord` — one entry per
dropped or uncompared row — and an unreadable map as one entry named
`(resources map)` with the cause `unreadableMap`, so the run
exits `2` rather than reading as a clean stack (or `1` when something drifted,
since drift outranks a partial comparison). `--accept` and `--revert` write
the record back, and both rebuild it by spreading the stored bag: spreading a
list produces a well-formed-looking map keyed `0`, `1`, … rather than failing,
which would persist rows for resources that do not exist and erase the only
evidence the record was broken. So both refuse instead, naming the stack, the
region and the offending logical ids, before the lock is acquired and before
anything is written. A record holding an unreadable `properties` map is refused
the same way, before any resource is read back: it is no baseline to accept
into state or to revert the live resource to. Inspect the record with `cdkd state show '<stack>' --json`.

## How `--revert` builds the update

For each drifted resource that passes the checks, cdkd calls `provider.update`
to push state values back into AWS. The desired properties start with the AWS-current snapshot — captured
during the drift read, with no second AWS call — with the **drifted top-level
subtrees overlaid from `observedProperties ?? properties`**, the same
precedence the comparator uses. `previousProperties` is the AWS-current
snapshot itself.

For ordinary updates, each drifted property returns to its state-recorded value,
while non-drifted properties carry their AWS-current values on both sides, so
a diff-based `update()` (SNS, IAM Role) sees `newVal === oldVal` for them and
does not touch AWS for those keys.

One readback key is no witness of the value AWS holds (issue
[#8807](https://github.com/go-to-k/cdkd/issues/8807)). The Cloud Control
read model of `AWS::Redshift::Cluster` keeps `LoggingProperties` after audit
logging is turned off, and looks the same whether logging is on or off
(`CC_READ_MODEL_OFF_FEATURE_SETTINGS`). On a Cloud Control route, cdkd
checks each such key that the bag holds a setting under and the template
sets none. For each one it reads the feature's own API
(`DescribeLoggingStatus`) before the update:

- Off: the key leaves the desired side, so the patch removes it as a
  deploy's does (#8800). The post-revert check reports it as withheld,
  not as a value AWS failed to apply.
- On: it stays as read.
- Unreadable: the resource is counted `feature status unreadable`, and no
  update is sent.

Some readbacks omit a top-level property while it is at its default, so a
baseline captured then has no such key. A provider names those keys
(`getDriftAbsentMeansDefaultKeys`, issue
[#5399](https://github.com/go-to-k/cdkd/issues/5399)): drift compares each one
even when the `observedProperties` baseline lacks it, and `--revert` sends it
absent, so the provider resets it as it does for a property removed from the
template. A GlobalTable recorded on the AWS owned key and moved to a KMS key
out of band reports `SSESpecification`, and the revert returns every region to
the AWS owned key.

Per-resource failures are collected and surface as `PartialFailureError` at
the end of the run. One resource's failure does not abort the rest. A
provider-reported narrowing can change the recorded properties, as described
below. cdkd checks for remaining drift after the update.

The record does take the attributes the update returned, merged key by key. A
revert never replaces a resource: `UpdateContext.desiredFromAwsReadback` makes
each provider whose `update()` would re-create the resource refuse before any
call (`src/provisioning/revert-no-replace.ts`), counted update-not-supported.
So is a Cloud Control type that ships no UPDATE handler at all (every
property create-only, e.g. `AWS::Lambda::LayerVersionPermission`; #7357),
classified by the same structured signal as the deploy engine's
update-failure fallback (`isUpdateUnsupportedError`).
`applyRevertUpdate` backstops that: an answer with `wasReplaced` or another
physical id counts as failed, with both ids named, and the record still takes
the replacement's identity (attributes replaced wholesale), so a later
`Fn::GetAtt` and `cdkd export` read what AWS holds. A `NoEcho` attribute is
stored as `***`.

Cloud Control sends its read model back with an update, so AWS can refuse a
revert because of a member it filled in itself beside one the template declares
([#9180](https://github.com/go-to-k/cdkd/issues/9180)). cdkd then sends the
revert once more without the undeclared members of that nested object, and warns
which it left out. The record's `properties` say what the template declares, so
this does not run while the record holds unsettled properties, and it never
leaves out a top-level property. Afterwards cdkd reads the resource again. If AWS
changed a member that was left out, or the read fails, the resource counts as
failed and the error names the member. The other reverted values are applied by
then. Run `cdkd drift` to see what is left.

A service can also read back a list entry or an object that lacks a member its
resource schema requires, and Cloud Control then refuses every update
([#9628](https://github.com/go-to-k/cdkd/issues/9628)). cdkd sends the revert
once more with the template's value of that top-level property, as a deploy does.
This runs only when the baseline and the template hold the same value there, apart
from what AWS refused, only for a member AWS does read back, and never for a value the record keeps as a mask or a dynamic reference.
Afterwards cdkd reads the resource again, and counts it as failed if AWS no
longer holds the baseline there.

### Tags a revert preserves

A drifted **top-level tag list** keeps any AWS-SERVICE-authored entry instead
of stripping it. Every ordinary tag still reverts exactly as before: one the
baseline lost is re-added, a changed value is reset, and a user- or
console-added tag AWS alone carries is still REMOVED. But a service-managed
key — `AmazonECSManaged`, or any `aws:`-reserved prefix — survives. ECS
attaches `AmazonECSManaged` to an ASG when a capacity provider binds it, and
managed scaling breaks without it, so a strip-everything revert would break
the live resource.

The `--revert` plan names each preserved key before the confirmation prompt.

Where the snapshot does not hold a declared property, an added tag or list entry
is removed too, but a map keeps the members AWS holds beside the declared ones:
drift does not report those. The plan names them.

The carve-out applies to a top-level property NAMED `Tags`, or one whose name
ends in `Tags` — the `[{Key, Value}]` shape alone is not tag-exclusive, as
`LoadBalancerAttributes` shows — and it applies even when the recorded
baseline list is EMPTY, since a declared-but-empty `Tags` still has an AWS
side worth diffing. A tag list NESTED inside another property, such as an EC2
launch template's `TagSpecifications`, still reverts wholesale.

### AWS-authored values a revert leaves alone

A revert overwrites each drifted top-level subtree from
`observedProperties ?? properties`. When a resource has NO `observedProperties`
— older state, or a deploy-time capture that failed — the desired side is the
raw template, and anything AWS wrote into that subtree that the template never
declared is indistinguishable from an out-of-band change.

cdkd preserves those paths and lists them before the confirmation prompt, in
two forms:

- nested object keys report dotted: `Parameters.table_type`;
- a KEYED `[{Key, Value}]` list reports its missing entries in bracket form:
  `LoadBalancerAttributes[deletion_protection.enabled]`. The bracket
  distinguishes a list entry from a nested path, since attribute keys contain
  dots of their own.

A service-authored tag is not listed — the tag carve-out above preserves it
either way. A POSITIONAL array is compared wholesale, because its elements
have positions rather than identities, so it is neither reported nor narrowed.

### Resources with no observed-capture baseline

On that same baseline the revert **leaves every untemplated value alone**:
cdkd merges those paths into the bag it actually SENDS, instead of overlaying
the drifted subtree wholesale. Merging on the desired side — rather than
trimming `previousProperties` — is what makes this hold for both provider
shapes: one that key-diffs a collection would otherwise put those paths on its
removal path, and one that replaces a bag wholesale (`PutBucketTagging` is
documented full-replace) never consults the previous side at all.

The plan prints, per affected resource, a
`! this resource has no observed-capture baseline ... LEAVES N AWS-authored
values untouched` line naming each path, before the confirmation prompt and
under `--dry-run`. A Glue Iceberg table's `table_type` / `metadata_location`,
and the roughly eighteen untemplated attributes an ELBv2 load balancer
reports, survive the revert instead of being reset.

One class is exempt: a property whose readback echoes the template verbatim
(`verbatimEchoDriftKeys` in `src/analyzer/drift-verbatim-paths.ts`). Today that
means the policy documents of `AWS::IAM::Policy`, `ManagedPolicy`,
`RolePolicy`, `UserPolicy` and `GroupPolicy`, the role trust policy, and the
resource policies of `AWS::S3::BucketPolicy`, `AWS::SQS::QueuePolicy`,
`AWS::SNS::TopicPolicy`, `AWS::KMS::Key`,
`AWS::SecretsManager::ResourcePolicy`, `AWS::ECR::Repository`,
`AWS::EFS::FileSystem`, `AWS::Events::EventBus`, `AWS::EC2::VPCEndpoint`,
`AWS::Logs::LogGroup`, `AWS::Logs::DeliveryDestination`,
`AWS::OpenSearchService::Domain`, `AWS::S3::AccessPoint`,
`AWS::S3Express::BucketPolicy`, `AWS::S3Tables::TableBucketPolicy`,
`AWS::S3Vectors::VectorBucketPolicy`, `AWS::Backup::BackupVault`,
`AWS::CodeArtifact::Domain`, `AWS::CodeArtifact::Repository`,
`AWS::EventSchemas::RegistryPolicy`, `AWS::Kinesis::ResourcePolicy`,
`AWS::VpcLattice::AuthPolicy`, `AWS::ApiGateway::RestApi` and
`AWS::DynamoDB::Table` (the table's and its stream's), each measured on a real readback. The
service adds no key of its own there (beyond the default of an omitted
`Version`, and the file system ARN EFS adds as `Resource` to a statement
without one, which `withoutEfsAddedResource` folds), so a key only AWS holds was added out of band. Detection walks the
union of keys under it on this baseline too, and the revert sends the
template's document whole and does not list it as preserved. S3, SQS, SNS, KMS,
Secrets Manager and the IAM trust policy return a single-object `Statement` as
a one-element list, so detection reads the two forms at `<key>.Statement` as
one value. That list is then compared whole, so a key added inside it is still
drift. Inside a statement, `canonicalPolicyFoldForm` folds the other measured
respellings (#6852): a one-element `Action` / `Resource` / principal list and
its scalar, a bare account id and its root ARN under `Principal.AWS` only,
`Effect` case, and a `Condition` number or boolean and its exact `String()`.
The fold decides equality only; a remaining difference is reported with the
original values. Order and `Sid` stay strict; the boundaries are in
`docs/design/6852-drift-normalization-rules.md`. Outside the IAM types,
`alignPolicySpellings` applies the same folds to a whole policy document
in a property named as a policy, recognized by its shape, and there a one-element
`Condition` list equals its value as well (#9600). The IAM types return a
condition as sent, so that rewrite stays drift (#6842). The same services (and the IAM
trust policy) write `Version: 2008-10-17`
into a document that omits it, which is what an omitted `Version` means. On
this baseline that live value is not compared against a template without one. A
live `2012-10-17` there (policy variables on) and any change to a declared
`Version` still are.

Run **`cdkd state refresh-observed '<stack>'`**, or redeploy, if you want them
reverted too. Either populates `observedProperties`, after which the baseline
IS a deploy-time AWS snapshot, an out-of-band addition is genuinely
identifiable and IS stripped, and the notice stops firing.

Only DRIFTED top-level keys are ever narrowed; non-drifted keys keep their
AWS-current values on both sides.

### Narrowed values written back to state

Some providers answer `update()` with the bag they ACTUALLY sent, because AWS
only accepts a narrower form than the template declares — `AWS::EC2::Route`'s
single destination, an `AWS::EC2::SecurityGroupIngress` `IpProtocol` coerced
to a string. `--revert` records that narrowing, writing ONLY the keys the
provider changed into the same field the comparator uses as its baseline
(`observedProperties` when the resource has one, else `properties`). Without
it the next `cdkd drift` would report the identical difference and `--revert`
would re-issue the identical call, forever.

Only the provider-changed keys move. The AWS-current values that rode along in
the bag sent to `provider.update` are NOT imported into state, so `--revert`
never behaves like `--accept`. Two further limits keep that guarantee airtight:

- only a key the baseline ALREADY declares can move, so a provider echoing
  back an out-of-band, AWS-only key cannot insert it;
- on a resource with no `observedProperties`, only a key REMOVAL is recorded,
  never a value. That baseline is the raw template, the values sent to the
  provider deliberately carry the untemplated AWS paths described above, and
  writing one into `properties` would make the template intent describe
  AWS-side data.

The write is BEST-EFFORT: AWS has already been reverted by the time it runs,
so a failed state write warns and the command carries on — under `--all`,
aborting would skip every later stack's revert. The same write carries the
physical id and attributes the revert returned, so the warn path costs two
things: the narrowing re-surfaces on the next `cdkd drift`, and the record keeps
the identity from before the revert, which a re-run cannot repair because the
revert landed.

## `--json` streams on other commands

The same contract holds for **every `--json` surface**: `cdkd events --json`
(and its `--format json` alias) and `cdkd state {resources,show,info} --json`
route their `--verbose` debug output and the `Assumed role ...` notice from
`--role-arn` / `CDKD_ROLE_ARN` runs to stderr while `--json` is in effect.
`cdkd diff --json` instead demotes the logger to `warn`, which suppresses
rather than moves its info-level lines.

Neither `cdkd list` nor [`cdkd state list`](cli-state.md#cdkd-state-list) is in
that set, because their reservation is not conditional: they reserve stdout in
EVERY mode, `--json` or not, along with `cdkd synth`,
`cdkd local invoke` and `cdkd local invoke-agentcore` — see
[Output streams](cli-reference-output.md).
