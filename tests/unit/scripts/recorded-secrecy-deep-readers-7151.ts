/**
 * go-to-k/cdkd#7151: the record readers ONLY the deep reach of the record-text
 * fence sees (`recorded-secrecy-readers-7061.test.ts`, `deepRecordTextProblems`):
 * a bag reached through two or more local copies, a chain of same-file
 * helpers, or a function another module exports. Each still reads a record
 * bag's TEXT.
 *
 * Each entry was triaged by go-to-k/cdkd#7156 and carries its `why`: the
 * reason its verdict can never be less masked than the record's provenance
 * alone would make it (the value is not a record bag, a text hit masks or
 * refuses MORE, the reader reads the provenance field already, or it needs
 * the marker KIND, which `recordedSecrecyOf` merges). Every writer of
 * `noEchoLeaves` or `noEchoAttributeNames` (the deploy persist, scrub, import,
 * the rollback replay, the drift revert) writes the mask at each position it
 * names in the same step, and `maskedPropertyFingerprints` stamps only keys
 * holding the mask or a dynamic reference. So a marked position holding a NoEcho plaintext is not a
 * state cdkd writes; a stale-leaf heal may leave a fingerprint over a settled,
 * no-longer-NoEcho value, which `recordedSecrecyOf` reads as MORE masked. A new reader
 * fails the fence until it is pinned here with its `why`, and so does an
 * entry that matches nothing.
 */
export const READS_RECORD_TEXT_DEEP: Readonly<Record<string, { count: number; why: string }>> = {
  'src/deployment/deploy-engine/update/repeated-secret-repair.ts#readsNameOfReference#holdsMaskLeaf(desired)': {
    count: 1,
    why: 'the value is the desired side of a comparison; a hit EXCLUDES the property from the repair of a public name',
  },
  'src/deployment/deploy-engine/update/repeated-secret-repair.ts#readsNameOfReference#valueMentionsDynamicReference(desired)': {
    count: 1,
    why: 'the value is the desired side of a comparison; without a hit the property is not repaired',
  },
  'src/analyzer/diff-calculator/unread-pieces.ts#heldAt#isMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit looks for the recorded source of the position; without one the change stays listed',
  },
  'src/deployment/rollback-executor/replay-props.ts#keepsHiddenText#mentionsMask(value)': {
    count: 1,
    why: 'a hit refuses to replay a recorded text whose hidden part was not built again',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#mayHoldMask#holdsMaskLeaf(value)': {
    count: 1,
    why: 'a hit hides the text of an output from another stack unless its producer records it as its own',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#readsNothingHidden#mentionsMask(passed)': {
    count: 1,
    why: 'a hit reads the state of the child instead of trusting its template',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#readsNothingHidden#valueMentionsDynamicReference(passed)': {
    count: 1,
    why: 'a hit reads the state of the child instead of trusting its template',
  },
  'src/deployment/secret-redaction/user-asterisks.ts#hidesOutputText#holdsMaskLeaf(value)': {
    count: 1,
    why: 'a hit hides the text of an output from another stack unless its producer records it as its own',
  },
  'src/deployment/deploy-engine/update/create-only-moves.ts#followsItsReads#holdsMaskLeaf(recorded)': {
    count: 1,
    why: 'a hit follows what the property reads: the replacement needs a proven move, else the property is kept with a warning',
  },
  'src/deployment/deploy-engine/update/create-only-moves.ts#followsItsReads#valueMentionsDynamicReference(recorded)': {
    count: 1,
    why: 'a hit follows what the property reads: the replacement needs a proven move, else the property is kept with a warning',
  },
  'src/deployment/deploy-engine/update/finish.ts#unmaskedUnchangedKeys#mentionsMask(previous[key] ?? null)': {
    count: 1,
    why: 'a hit fills the mask of a key this update does not change, in memory, for the provider call only',
  },
  'src/deployment/deploy-engine/update/rotated-only.ts#holdsReferenceText#mentionsDynamicReference(text)': {
    count: 1,
    why: 'the live value read from AWS, no record bag: a hit sends the property again',
  },
  'src/deployment/deploy-engine/update/resolve-inputs.ts#resolveUpdateInputs#holdsMaskLeaf(currentProps[key])': {
    count: 2,
    why: 'a hit lets the key count as moved when what it reads moved, so it is sent; it never unmasks',
  },
  'src/deployment/respelled-reads.ts#compare#mentionsMask(shown)': {
    count: 3,
    why: 'a hit lets a record in clear be compared with a producer that is masked now, and records what the mask is built from; the answer only masks the record or sends it',
  },
  'src/deployment/respelled-reads.ts#hidden#mentionsMask(spelled)': {
    count: 1,
    why: 'a hit stores the whole text as the mask, not only the part that a needle finds',
  },
  'src/deployment/respelled-reads.ts#respell#mentionsMask(spelled)': {
    count: 1,
    why: 'a hit records what the masked value is built from beside it; it never unmasks',
  },
  'src/deployment/rollback-executor/replay-props.ts#showsValue#mentionsDynamicReference(text)': {
    count: 1,
    why: 'a hit keeps the text hidden, so the replay rebuilds it from its recipe or refuses it',
  },
  'src/deployment/rollback-executor/replay-props.ts#hidesTextInside#holdsMaskLeaf(text)': {
    count: 1,
    why: 'a whole mask is left to the refusal that names its causes',
  },
  'src/deployment/rollback-executor/replay-props.ts#walk#mentionsMask(v)': {
    count: 1,
    why: 'a hit rebuilds the leaf from its recorded reference and version, or leaves the mask, which is refused where it is sent',
  },
  'src/deployment/masked-property-fingerprints/value-text.ts#expand#mentionsDynamicReference(found)': {
    count: 1,
    why: 'template text of a mapping entry, no record bag: a hit keeps the text apart as one a parameter would hold',
  },
  'src/deployment/masked-property-fingerprints/value-text.ts#referenceTextOfOutput#mentionsDynamicReference(canonicalJson(found.text))': {
    count: 1,
    why: 'text expanded from the template, no record bag: only text that names a reference is answered, and it is resolved again where it is sent',
  },
  'src/deployment/masked-property-fingerprints/split-reads.ts#recordsReferenceUnmasked#valueMentionsDynamicReference(value)': {
    count: 1,
    why: 'WRITES the `maskedPropertyFingerprints` provenance for a key holding a reference and no mask: reading that provenance here would be circular',
  },
  'src/deployment/masked-property-fingerprints/split-reads.ts#recordsReferenceUnmasked#holdsMaskLeaf(value)': {
    count: 1,
    why: 'WRITES the `maskedPropertyFingerprints` provenance for a key holding a reference and no mask: reading that provenance here would be circular',
  },
  'src/deployment/secret-redaction/moved-secret.ts#locateInList#mentionsMask(declared)': {
    count: 1,
    why: 'a document declared as one text with a mask in it has a secret that no value tells (go-to-k/cdkd#9355); a wrong yes withholds more',
  },
  'src/deployment/secret-redaction/moved-secret.ts#publicTextsMaskedIn#recordedTexts.some(isMaskLeaf)': {
    count: 1,
    why: 'the snapshot holds a mask at the member, so a new text there may be the secret (go-to-k/cdkd#9228); a wrong yes withholds more',
  },
  "src/analyzer/diff-calculator/resolved-create-only-move.ts#hidesValue#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9079: a hit makes the value uncomparable, so neither the diff announces nor the deploy performs a replacement for it; it never unmasks, stores or prints a value",
  },
  "src/analyzer/diff-calculator/resolved-create-only-move.ts#hidesValue#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9079: a hit makes the value uncomparable, so neither the diff announces nor the deploy performs a replacement for it; it never unmasks, stores or prints a value",
  },
  'src/cli/commands/drift/redaction.ts#unreadPositionsOf#holdsMaskLeaf(value)': {
    count: 1,
    why: 'asks which positions of the snapshot are masked, to name them as not compared; a surviving reference is compared, so it must not count',
  },
  'src/cli/commands/drift/redaction.ts#masksAReference#valueMentionsDynamicReference(at)': {
    count: 1,
    why: 'needs the KIND: a readable reference in `properties` where the snapshot is masked makes the change an uncertified baseline (exit 2), not a permanent mask; either way it is not compared, and nothing is printed or stored',
  },
  'src/deployment/unsent-reference-heal.ts#laterEdit#mentionsMask(text)': {
    count: 1,
    why: 'only chooses the more careful sentence of a warning; no value is printed',
  },
  'src/deployment/earlier-comparison.ts#withoutMasks#mentionsMask(value)': {
    count: 1,
    why: 'a hidden leaf becomes the bare opener in the drift baseline, so drift still reports it; it never unmasks',
  },
  'src/deployment/earlier-comparison.ts#withoutMasks#mentionsMask(seen)': {
    count: 1,
    why: 'a leaf hidden on both sides stays hidden; it never unmasks',
  },
  'src/deployment/earlier-comparison.ts#settle#holdsMaskLeaf(value)': {
    count: 1,
    why: 'needs the KIND: fingerprints are recorded for a masked property only; a hash of the inputs, never a value',
  },
  'src/deployment/earlier-comparison.ts#plain#mentionsMask(text)': {
    count: 1,
    why: 'a text that is not plain is compared by what was sent instead of by the record; nothing is printed or stored',
  },
  'src/deployment/earlier-comparison.ts#holdsHeldText#mentionsMask(text)': {
    count: 1,
    why: 'a hit only asks further whether AWS holds a text; nothing is printed or stored',
  },
  'src/deployment/earlier-comparison.ts#asRecorded#mentionsMask(stored)': {
    count: 1,
    why: 'a mask anywhere makes the whole leaf the mask, as a deploy records it: a hit hides more, never less',
  },
  'src/deployment/earlier-comparison.ts#asRecorded#mentionsMask(desired)': {
    count: 1,
    why: 'a mask anywhere makes the whole leaf the mask, as a deploy records it: a hit hides more, never less',
  },
  'src/cli/commands/diff-recursive/compute-stack-diff.ts#computeStackDiff#valueMentionsDynamicReference([options.parameters, template.Parameters, template.Mappings])': {
    count: 1,
    why: 'the parameters and mappings of the template, not a record: a hit only shares the reads of producers between two comparisons',
  },
  'src/cli/commands/diff-recursive/compute-stack-diff.ts#stackDiffOf#valueMentionsDynamicReference([mergedParameters, effectiveTemplate.Mappings])': {
    count: 1,
    why: 'the parameters and mappings of the template, not a record: a hit only runs the comparison of an earlier version too',
  },
  'src/deployment/unsent-reference-heal.ts#withMasksOf#mentionsMask(recorded)': {
    count: 1,
    why: 'keeps the mask on both sides of a comparison that only asks whether another leaf replaces the resource; nothing is printed or stored',
  },
  "src/deployment/deploy-engine/earlier-secrets.ts#isSecretText#mentionsMask(text)": {
    count: 1,
    why: "go-to-k/cdkd#9001: a hit only makes the deploy take LESS of an earlier drift baseline (the key is compared with the template instead); it never unmasks, stores or prints a value",
  },
  "src/deployment/deploy-engine/earlier-secrets.ts#isSecretText#mentionsDynamicReference(text)": {
    count: 1,
    why: "go-to-k/cdkd#9001: a hit only makes the deploy take LESS of an earlier drift baseline (the key is compared with the template instead); it never unmasks, stores or prints a value",
  },
  "src/deployment/rollback-executor/replay-cc-removal-keep.ts#secretShaped#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#8039: a hit REFUSES to copy a kept Cloud Control value between records (or read it back), leaving the pre-#8039 revert with a warning naming no value; it never unmasks or prints anything",
  },
  "src/deployment/rollback-executor/replay-cc-removal-keep.ts#secretShaped#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#8039: a hit REFUSES to copy a kept value whose reference provenance belongs to another record, or to read its plaintext back; refusing more is the safe side",
  },
  "src/deployment/rollback-executor/revision-readers.ts#movableToken#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#7723: a hit REFUSES a recorded physical id or ARN as a token to substitute in readers (the move is `unmatchable` and its readers are only named); it never unmasks or prints anything",
  },
  "src/deployment/rollback-executor/revision-readers.ts#movableToken#mentionsMaskedIdSegment(value)": {
    count: 1,
    why: "go-to-k/cdkd#7723: a hit REFUSES a physical id shown as a masked segment as a token to substitute (the move is `unmatchable`); refusing more is the safe side",
  },
  "src/provisioning/providers/appsync/create-update.ts#usable#holdsMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#7538: a hit REFUSES a recorded auth block as the copy a state-borne update would send (AppSync then refuses the call); it never unmasks or prints anything",
  },
  "src/cli/commands/export/pre-delete-restore.ts#usableRecordedDocument#mentionsMask(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#7435: a hit REFUSES the recorded policy document as a put-back copy (the export then stops before the delete); it never unmasks or prints anything",
  },
  "src/cli/commands/export/pre-delete-restore.ts#usableRecordedDocument#valueMentionsDynamicReference(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#7435: a hit REFUSES a document holding a `{{resolve:` reference, which IAM would store verbatim; refusing more is the safe side",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#maskUnmovedRedactionMasks#holdsMaskLeaf(current[key])": {
    count: 1,
    why: "copies the record's literal mask positions onto the desired side to hide a non-change: a wider `masked` would hide real changes on plaintext keys, and masks no output",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#maskUnmovedRedactionMasks#holdsMaskLeaf(desired[key])": {
    count: 1,
    why: "the plan side after the NoEcho comparison, not a record: a hit skips a key that comparison already masked",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#maskUnmovedRedactionMasks#isMaskLeaf(current[key])": {
    count: 1,
    why: "needs the marker SHAPE (a whole-key mask, not a partial one); a hit only lets the masking proceed",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#maskUnmovedRedactionMasks#mentionsMask(desired[key])": {
    count: 1,
    why: "the plan side, not a record: a hit keeps the key on the masking path instead of comparing it as is",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#maskedWhere#isMaskLeaf(recorded)": {
    count: 1,
    why: "copies the record's mask leaves into desired at their exact sub-positions: a wider `masked` would mask desired positions and hide real changes",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#settledSecretPieces#holdsMaskLeaf(recorded)": {
    count: 1,
    why: "needs the marker itself: a hit takes the recorded value back only where the source is proven unmoved, and a wider `masked` would do so on plaintext leaves",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#settledSecretPieces#isMaskLeaf(recorded)": {
    count: 1,
    why: "needs the marker SHAPE (a whole leaf, not a partial one); a hit only counts with a source proven unmoved",
  },
  "src/analyzer/diff-calculator/compare.ts#mayLookUp#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "the template text, not a record: a hit leaves a member after a failed one as written, so a deploy reads nothing more for it",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#settleSecretPieces#holdsMaskLeaf(current[key])": {
    count: 1,
    why: "only a property holding the marker has leaves to settle; a miss leaves it compared as resolved",
  },
  "src/analyzer/drift-calculator.ts#diffAt#mentionsDynamicReference(stateValue)": {
    count: 1,
    why: "the baseline re-resolved by drift before the compare; a hit skips the compare, so a wider `masked` would hide drift, and the shown values are redacted downstream",
  },
  "src/analyzer/orphan-rewriter/recorded-attributes.ts#servableRecordedAttribute#carriesSecretMask(value)": {
    count: 1,
    why: "BOTH: getAtt refuses a `noEchoAttributeNames` attribute (secretDerivedLiveAttribute) before it uses this answer; the text hit only adds a refusal",
  },
  "src/analyzer/orphan-rewriter/recorded-attributes.ts#unsplicableCachedAttribute#carriesSecretMask(cached)": {
    count: 1,
    why: "BOTH: reached only from getAtt after secretDerivedLiveAttribute refused the provenance-marked attributes; the text hit only adds a refusal",
  },
  "src/cli/commands/diff-recursive/passed-secret-display.ts#holdsDynamicReference#mentionsDynamicReference(next)": {
    count: 1,
    why: "not a record: its callers pass raw template values (taint of a reference); a hit taints, which masks more",
  },
  "src/cli/commands/diff-recursive/passed-secret-display.ts#maskParameterKeys#isMaskLeaf(value)": {
    count: 1,
    why: "a hit skips re-masking a value that already IS the mask, so the output is the same; which keys are masked comes from the template taint",
  },
  "src/cli/commands/diff-recursive/passed-secret-display.ts#mixesDynamicReference#mentionsDynamicReference(value)": {
    count: 1,
    why: "needs the marker KIND (a reference mixed with other text); a hit only adds display masking, and a plaintext old side is masked by the template taint",
  },
  "src/cli/commands/diff-recursive/passed-secret-display.ts#recordedValuesOf#isMaskLeaf(next)": {
    count: 1,
    why: "collects a tainted record's strings as log-mask needles, skipping only the mask itself: a wider `masked` would add fewer needles and mask LESS",
  },
  "src/cli/commands/drift/redaction.ts#partitionMarkedMaskChanges#holdsMaskLeaf(change.stateValue)": {
    count: 1,
    why: "BOTH: reads the record's `noEchoLeaves` and `observedMaskedLeaves` coordinates already; the text narrows the split to changes whose state side is the mask, and the rest are still redacted",
  },
  "src/cli/commands/drift/redaction.ts#partitionUncertifiedBaselineChanges#holdsMaskLeaf(change.stateValue)": {
    count: 1,
    why: "a change against the resolved comparison baseline, not a record: a hit moves the change to not-compared and prints nothing; a wider `masked` would hide real drift",
  },
  "src/cli/commands/drift/redaction.ts#redactDriftChanges#holdsMaskLeaf(change.stateValue)": {
    count: 1,
    why: "a hit marks the change secret and masks both sides; no record is in hand, and the mask paths are seeded from the record's mask leaves",
  },
  "src/cli/commands/drift/redaction.ts#redactDriftChanges#isMaskLeaf(awsValue)": {
    count: 1,
    why: "the redacted live readback, not a record: a hit only adds the path to the `--accept` refusal set",
  },
  "src/cli/commands/drift/write-only-gaps.ts#sendable#holdsMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#8427: an SDK revert's write-only fill, the verdict of the Cloud Control resend list: a wider `masked` would leave out a value the record holds in plaintext, which changes what is written",
  },
  "src/cli/commands/drift/revert-live-values.ts#collect#isMaskLeaf(b)": {
    count: 1,
    why: "the revert's desired bag at uncertified paths: a hit registers the live value as a mask-only needle, which masks more",
  },
  "src/cli/commands/drift/revert-live-values.ts#isTokenOrMaskLeaf#isMaskLeaf(leaf)": {
    count: 1,
    why: "the pairing wildcard of the send bag, not a secrecy verdict: a wider `masked` would make more leaves abstain and weaken the order corroboration",
  },
  "src/cli/commands/drift/revert-live-values.ts#isTokenOrMaskLeaf#mentionsDynamicReference(leaf)": {
    count: 1,
    why: "the token-walk wildcard: it needs the marker KIND (a whole reference token), which `recordedSecrecyOf` merges with the mask",
  },
  "src/cli/commands/drift/revert-live-values.ts#preserveLiveValuesAtMaskedLeaves#holdsMaskLeaf(send)": {
    count: 1,
    why: "asks whether a literal mask would ship to AWS: a wider `masked` would replace a recorded plaintext the revert sends with the live value, which changes what is written",
  },
  "src/cli/commands/drift/revert-live-values.ts#walk#holdsMaskLeaf(value)": {
    count: 1,
    why: "a mask inside a non-plain object of the send bag refuses the whole resource; no value is output",
  },
  "src/cli/commands/drift/revert-live-values.ts#walk#isMaskLeaf(value)": {
    count: 1,
    why: "swaps a literal mask leaf of the send bag for the live value, registered as a needle: a wider `masked` would overwrite a recorded plaintext the revert sends, which changes what is written",
  },
  "src/cli/commands/drift/revert-merge.ts#walk#mentionsDynamicReference(value)": {
    count: 1,
    why: "the send bag, not a record: only an unresolved token's span takes the live value, so it needs the marker KIND",
  },
  "src/cli/commands/drift/revert-payload.ts#keepRecordedAttributesOverMask#holdsMaskLeaf(recorded[key])": {
    count: 1,
    why: "BOTH: the caller re-masks every `noEchoAttributeNames` entry right after; the text only narrows which scan-masked keys take back the value state already holds",
  },
  "src/cli/commands/drift/revert-payload.ts#keepRecordedAttributesOverMask#holdsMaskLeaf(redacted[key])": {
    count: 1,
    why: "the provider's new attributes after the value scan, not a record: a hit only makes the key a restore candidate, and `noEchoAttributeNames` are re-masked after",
  },
  "src/cli/commands/drift/secret-resolution.ts#collectDynamicReferencePaths#mentionsDynamicReference(value)": {
    count: 1,
    why: "seeds the reference set: it needs the marker KIND, and mask positions have their own set (`collectSecretMaskPaths`)",
  },
  "src/cli/commands/drift/secret-resolution.ts#collectSecretMaskPaths#isMaskLeaf(value)": {
    count: 1,
    why: "a hit adds a masking-only position; a provenance-named position holds the mask by construction (`noEchoLeaves` are persisted as the mask), so the text already finds it",
  },
  "src/cli/commands/drift/secret-resolution.ts#containsDynamicReference#mentionsDynamicReference(value)": {
    count: 1,
    why: "asks whether anything is resolvable: it needs the marker KIND, and decides no secrecy",
  },
  "src/cli/commands/drift/secret-resolution.ts#walk#mentionsDynamicReference(v)": {
    count: 1,
    why: "picks the leaves to resolve: it needs the marker KIND, and a resolved plaintext is what marks the path secret",
  },
  "src/cli/commands/import/discarded-subtree.ts#isInertDiscardedSubtree#mentionsDynamicReference(node)": {
    count: 1,
    why: "the template's unresolved Properties and Mappings, not a record: a hit marks the subtree live and refuses the observed baseline",
  },
  "src/cli/commands/import/nested-noecho.ts#mentionsDynamicReferenceOrUnreadable#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "a parent template row's `Parameters` value, not a record: no provenance field is in hand, and a hit only treats the child parameter as secret (go-to-k/cdkd#7449)",
  },
  "src/cli/commands/import/stack-state.ts#reimportedAttributes#holdsMaskLeaf(prior[key])": {
    count: 2,
    why: "keeps the prior value over a masked row value, and `withDeclaredNoEchoMasked` then masks every `noEchoAttributeNames` key; the other site only names still-masked keys, never values",
  },
  "src/cli/commands/import/stack-state.ts#reimportedAttributes#holdsMaskLeaf(value)": {
    count: 2,
    why: "the import row (a live read), not the record: a masked prior key the row omits is carried, and a wider `masked` would carry prior plaintext into state",
  },
  "src/cli/commands/scrub/cross-region.ts#countSecretReferenceOpenings#countDynamicReferenceOpenings(leaf, service)": {
    count: 1,
    why: "counts reference openers against whole tokens to defer an assembled reference: it needs the marker KIND, and decides no secrecy",
  },
  "src/cli/commands/scrub/cross-region.ts#walk#mentionsDynamicReference(v)": {
    count: 1,
    why: "finds the reference tokens to resolve into needles: it needs the marker KIND, a hit adds needles, and a plaintext leaf has no token to resolve",
  },
  "src/cli/commands/scrub/unpositioned.ts#isUnpositionedStringLeaf#holdsMaskLeaf(value)": {
    count: 1,
    why: "`--mask-unpositioned` (go-to-k/cdkd#7194) skips a leaf that already IS the mask and masks every other string: a wider `masked` would mask LESS of a record no position names",
  },
  "src/cli/commands/scrub/twin-references.ts#certainResolution#mentionsMask(r)": {
    count: 1,
    why: "fails safe (go-to-k/cdkd#7180): a hit makes a resolved intrinsic UNCERTAIN, so its list element pairs as before; the resolution is only compared, never written or printed",
  },
  "src/deployment/secret-redaction/derived-secret-leaves.ts#maskedReferenceTokens#holdsMaskLeaf(value)": {
    count: 1,
    why: "a hit records the version sent of the reference the masked property was made from; it never unmasks",
  },
  "src/deployment/secret-redaction/recorded-literals.ts#collectRecorded#mentionsDynamicReference(node)": {
    count: 1,
    why: "go-to-k/cdkd#7353: a hit records the string as a token SPELLING of the path, which only stops a leaf from being put back, so a wider `masked` would restore fewer",
  },
  "src/deployment/secret-redaction/recorded-literals.ts#isLiteral#mentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#7351 / #7353 (moved from drift's redaction.ts to serve the state-sourced observed writers too): a hit EXCLUDES the string from the literals a report or observed write may put back, so a wider `masked` would only restore fewer",
  },
  "src/deployment/secret-redaction/recorded-literals.ts#isLiteral#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#7351 / #7353: a hit EXCLUDES the string from the literals a report or observed write may put back; every NoEcho position holds the mask in `properties`, so none is ever a literal",
  },
  "src/deployment/secret-redaction/recorded-literals.ts#restoreRecordedLiterals#mentionsDynamicReference(redacted)": {
    count: 1,
    why: "the value scan's OUTPUT, not a record: a hit lets a leaf back only when its original equals a plain string `properties` already holds at that path",
  },
  "src/deployment/secret-redaction/recorded-literals.ts#restoreRecordedLiterals#mentionsMask(redacted)": {
    count: 1,
    why: "the value scan's OUTPUT, not a record: a hit keeps the mask, so a mask is never undone",
  },
  "src/deployment/custom-resource-service-token.ts#uncomparableToken#mentionsMask(value)": {
    count: 1,
    why: "an identity check: a hit makes the token unjudgeable (refused where the diff saw a token change); the recorded token is never printed, only the desired one through the caller's mask",
  },
  "src/deployment/deploy-engine/noecho/echo-fidelity.ts#reportedLeafAt#carriesSecretMask(leaf)": {
    count: 1,
    why: "the leaf comes from a fresh readback (`read.live`), not a record: a hit means no proof of an echo",
  },
  "src/deployment/deploy-engine/noecho/earlier-public-leaves.ts#secretAt#holdsMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#9423: a hit keeps the position masked and listed as before; only a miss may leave an earlier public leaf in the clear, so a wrong yes masks more",
  },
  "src/deployment/deploy-engine/noecho/earlier-public-leaves.ts#withoutEarlierPublicLeaves#holdsMaskLeaf(subtree)": {
    count: 1,
    why: "go-to-k/cdkd#9423: a hit keeps the position masked and listed as before; only a miss may leave an earlier public leaf in the clear, so a wrong yes masks more",
  },
  "src/deployment/deploy-engine/noecho/earlier-public-leaves.ts#withoutEarlierPublicLeaves#holdsMaskLeaf(valueAtCoordinate(persisted, coordinate))": {
    count: 1,
    why: "go-to-k/cdkd#9423: a hit keeps the position masked and listed as before; only a miss may leave an earlier public leaf in the clear, so a wrong yes masks more",
  },
  "src/deployment/deploy-engine/update-in-place/write-only-secret-skip.ts#sameAttestedVersion#holdsMaskLeaf(before)": {
    count: 1,
    why: "a hit re-sends the key instead of skipping it; a skip also needs reference tokens in the value (the marker KIND), which `recordedSecrecyOf` merges",
  },
  "src/deployment/deploy-engine/update/compare-record.ts#compareWithRecord#isMaskLeaf(desiredAt)": {
    count: 1,
    why: "the desired side as written, not a record: it only marks a moved shape, which picks the stored leaves that become log-only needles",
  },
  "src/deployment/deploy-engine/update/compare-record.ts#witnessConfirms#holdsMaskLeaf(stored)": {
    count: 1,
    why: "an equality check of the stored value against today's, never output; a confirm writes the mask and its marker (go-to-k/cdkd#4831), which a key-wide `masked` would block",
  },
  "src/deployment/deploy-engine/update/helpers.ts#recordPreviousNoEchoLeaves#isMaskLeaf(leaf)": {
    count: 1,
    why: "skips registering the mask itself as a log-only needle: a wider `masked` would register fewer needles and mask LESS",
  },
  "src/deployment/deploy-engine/update/helpers.ts#recordPreviousNoEchoLeaves#isMaskLeaf(partlyMasked)": {
    count: 1,
    why: "the output of `maskSecretsInText`, not a record: a hit skips a needle that is only the mask",
  },
  "src/deployment/intrinsic-resolver/getatt.ts#resolveGetAtt#carriesSecretMask(flatValue)": {
    count: 1,
    why: "a nested output already holding a reference: the mask only picks the route, so it needs the marker KIND, which `recordedSecrecyOf` merges (go-to-k/cdkd#4847)",
  },
  "src/deployment/intrinsic-resolver/getatt/reresolve.ts#reresolveRecordedReferencesUnstamped#carriesSecretMask(value)": {
    count: 1,
    why: "a value already holding a reference: the mask only SKIPS its re-resolution for the refusal; it needs the marker KIND (go-to-k/cdkd#4800)",
  },
  "src/deployment/intrinsic-resolver/getatt/secrecy.ts#noteAttributeSecrecy#carriesSecretMask(value)": {
    count: 2,
    why: "a hit swaps in the held live read or reports a redacted read, which refuses; a NoEcho-named attribute is still masked by `noEchoAttributeNames`, so a wider `masked` only refuses more",
  },
  "src/deployment/intrinsic-resolver/ref-values.ts#glueTableRefFromPhysicalId#carriesSecretMask(anchor)": {
    count: 1,
    why: "a masked anchor serves the mask; a clear anchor only slices the physical id, so the output is an id segment, never the anchor's text",
  },
  "src/deployment/intrinsic-resolver/ref-values.ts#glueTableRefFromPhysicalId#carriesSecretMask(catalogId)": {
    count: 1,
    why: "only locates the table segment in the physical id and never reaches output; a masked one falls back to the id",
  },
  "src/deployment/intrinsic-resolver/ref-values.ts#recordSetRefFromPhysicalId#carriesSecretMask(recordedName)": {
    count: 1,
    why: "a masked Name serves the mask; a clear Name is only compared with the id's segment, and the value served is that segment of the id",
  },
  "src/deployment/intrinsic-resolver/ref-values.ts#recordSetRefFromPhysicalId#carriesSecretMask(recordedType)": {
    count: 1,
    why: "a masked Type serves the mask; a clear Type is only compared with the id's last segment and never served",
  },
  "src/deployment/intrinsic-resolver/ref-values.ts#refStateLookupFromResource#carriesSecretMask(value)": {
    count: 1,
    why: "a hit refuses or serves the mask; the persist writes the mask at every provenance-marked position, so the clear arm serves a real value, and a wider `masked` would refuse a working Ref",
  },
  "src/deployment/intrinsic-resolver/ref-values/type-refs.ts#recorded#carriesSecretMask(value)": {
    count: 1,
    why: "the mask only counts as recorded and skips the AWS re-read heal: a wider `masked` would skip more heals and mask nothing more",
  },
  "src/deployment/intrinsic-resolver/ref-values/type-refs.ts#s3TablesTableRefFromPhysicalId#carriesSecretMask(tableArn)": {
    count: 1,
    why: "a masked TableARN serves the mask; a clear one is used only when it is a plain public ARN",
  },
  "src/deployment/legacy-row-output-mask.ts#plainParameterValues#holdsMaskLeaf(value)": {
    count: 1,
    why: "a plain recorded parameter only decides a child `Fn::If` branch as the engine did, and is never written or printed: a wider `masked` would only leave the condition undecided",
  },
  "src/deployment/legacy-row-output-mask.ts#plainParameterValues#mentionsDynamicReference(value)": {
    count: 1,
    why: "a reference has no written value to decide a condition with; a plain one decides the branch the deploy took and reaches no output",
  },
  "src/deployment/legacy-row-output-mask.ts#recordedSecretKeys#holdsMaskLeaf(value)": {
    count: 1,
    why: "a NoEcho-served parameter is persisted as the mask, which this sees; key-level provenance names only `Parameters` whole and would taint every output; a legacy row has no provenance",
  },
  "src/deployment/masked-baseline-recapture.ts#overlay#isMaskLeaf(fresh)": {
    count: 1,
    why: "the live readback redacted for this pass, not a record: the check only keeps the mask out of the admissible-reference replacement",
  },
  "src/deployment/masked-baseline-recapture.ts#overlay#isMaskLeaf(old)": {
    count: 1,
    why: "a mask leaf of the baseline is the only position the recapture may change: a wider `masked` would overwrite a non-mask leaf, which changes what is written",
  },
  "src/deployment/masked-baseline-recapture.ts#walk#isMaskLeaf(fresh)": {
    count: 1,
    why: "the redacted live readback, not a record: a mask there relaxes the reproduce check only to the mask or an admissible reference",
  },
  "src/deployment/masked-baseline-recapture.ts#walk#isMaskLeaf(old)": {
    count: 1,
    why: "a mask placeholder of the baseline: a wider `masked` would accept a baseline that does not reproduce, so the recapture would refuse less",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#carriesSecretValue#holdsMaskLeaf(value)": {
    count: 1,
    why: "resolved parameter values, template mappings and resolver output, not a record: a hit keeps the input as written (secret)",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#carriesSecretValue#mentionsDynamicReference(text)": {
    count: 1,
    why: "parameter values, template text and resolver output, not a record: a reference hit classes the input secret",
  },
  "src/deployment/masked-property-fingerprints/public-references.ts#scanText#dynamicReferenceOpeners(text)": {
    count: 1,
    why: "collects the plain `ssm` tokens of template text to hash: it needs the token text and the marker KIND, not a record verdict",
  },
  "src/deployment/masked-property-fingerprints/stale-noecho-cover.ts#everyMaskedLeafIsStale#holdsMaskLeaf(node)": {
    count: 1,
    why: "BOTH: the key already matched its `maskedPropertyFingerprints` entry; the leaf check narrows within it, which key-level provenance cannot",
  },
  "src/deployment/no-change-outputs-merge.ts#isSecretBearingReferenceString#mentionsDynamicReferenceTo(value, 'secretsmanager')": {
    count: 1,
    why: "the stack Outputs bag, which has no record provenance: it needs the marker KIND (a secret service, not a public `ssm` one), and a hit keeps the outputs whole",
  },
  "src/deployment/no-change-outputs-merge.ts#isSecretBearingReferenceString#mentionsDynamicReferenceTo(value, 'ssm-secure')": {
    count: 1,
    why: "the stack Outputs bag, which has no record provenance: it needs the marker KIND (a secret service, not a public `ssm` one), and a hit keeps the outputs whole",
  },
  "src/deployment/noecho-delete-reresolution.ts#forNestedChild#holdsMaskLeaf(raw)": {
    count: 1,
    why: "BOTH: provenance is read through `noEchoLeaves` (masked as needles); the text marks only the parameters still unresolved, which key-level provenance would widen to all of `Parameters`",
  },
  "src/deployment/noecho-delete-reresolution.ts#forNestedChild#holdsMaskLeaf(value)": {
    count: 1,
    why: "the joined value of the in-memory re-resolved row: a hit refuses the parameter to the child, and plaintext is masked through the inherited secrets",
  },
  "src/deployment/noecho-delete-reresolution.ts#noEchoDeleteValuesFromResolved#holdsMaskLeaf(value)": {
    count: 1,
    why: "today's resolved properties, not the record: a mask means nothing to send, so the delete skip is kept",
  },
  "src/deployment/noecho-delete-reresolution.ts#walk#mentionsDynamicReference(text)": {
    count: 1,
    why: "walks TEMPLATE nodes (`Fn::Sub` text), not a record: a reference refuses the re-resolution",
  },
  "src/deployment/noecho-delete-reresolution.ts#walk#mentionsDynamicReference(value)": {
    count: 1,
    why: "walks TEMPLATE string leaves, not a record: a hit leaves the coordinate un-re-resolved",
  },
  "src/deployment/recorded-identity-attributes.ts#isUsableIdentityValue#mentionsMask(value)": {
    count: 1,
    why: "an AWS-minted id compared with a live token, never output: a wider `masked` would DROP the identity guard",
  },
  "src/deployment/rollback-executor/plan/classify.ts#holdsRedactedLeaf#mentionsMask(value)": {
    count: 1,
    why: "a hit on the journaled previous bag makes the reversal undecidable, which the arm refuses; nothing is printed or written",
  },
  "src/deployment/rollback-executor/replay-noecho.ts#holdsPlaceholder#isMaskRun(value)": {
    count: 1,
    why: "the live readback (`readCurrentState`), not a record: a hit refuses the replay",
  },
  "src/deployment/rollback-executor/replay-noecho.ts#masked#holdsMaskLeaf(valueAtCoordinate(desired, coordinate))": {
    count: 1,
    why: "BOTH: the coordinates are the baseline's `noEchoLeaves`; a marked plaintext leaf is the real value to send, and a wider match would overwrite it with a live read",
  },
  "src/deployment/rollback-executor/replay-props.ts#refuseMaskedReplayBaseline#holdsMaskLeaf(props)": {
    count: 1,
    why: "a hit refuses the replay so the mask is never written to AWS; a wider `masked` would refuse rollbacks that restore a real value",
  },
  "src/deployment/rollback-executor/replay-props.ts#walk#mentionsDynamicReference(v)": {
    count: 1,
    why: "finds the reference tokens the replay resolves: it needs the marker KIND, and a plaintext leaf has nothing to resolve",
  },
  'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#withDocumentsMasked#mentionsMask(held)': {
    count: 1,
    why: 'a text the snapshot masks in part already (go-to-k/cdkd#9221); any other document text there is hidden whole',
  },
  'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#withDocumentsMasked#isMaskLeaf(current)': {
    count: 1,
    why: 'asks for the mask KIND (go-to-k/cdkd#9228): a respelled text an earlier walk of this save masked is listed at its place, and nothing is shown or unmasked by the answer',
  },
  'src/deployment/secret-redaction/moved-secret.ts#isNew#isMaskLeaf(own)': {
    count: 1,
    why: 'the mask itself is no text to withhold (go-to-k/cdkd#9228); any other text of a property that lost a secret is',
  },
  'src/deployment/secret-redaction/moved-secret.ts#learn#mentionsMask(leaf)': {
    count: 1,
    why: 'asks for the mask KIND (go-to-k/cdkd#9228): the value of a reference is found by other passes too, so only a masked one is searched for inside every longer text',
  },
  'src/deployment/secret-redaction/moved-secret.ts#miss#mentionsMask(String(leaf))': {
    count: 1,
    why: 'asks for the mask KIND (go-to-k/cdkd#9228): only a leaf without the mask has a resolved value to look for, and any other withholds the whole property',
  },
  'src/deployment/secret-redaction/moved-secret.ts#isSecretText#mentionsMask(text)': {
    count: 1,
    why: 'finds where the baseline holds a secret by its place alone (go-to-k/cdkd#9228); a wrong yes withholds new text of the property, never shows more',
  },
  'src/deployment/secret-redaction/moved-secret.ts#learnValue#mentionsMask(leaf)': {
    count: 1,
    why: 'asks for the mask KIND, as `learn` does (go-to-k/cdkd#9228)',
  },
  'src/deployment/secret-redaction/moved-secret.ts#locateInList#mentionsMask(text)': {
    count: 1,
    why: 'asks for the mask KIND (go-to-k/cdkd#9228): the value of a masked leaf is not known, so a list that holds one has to be unchanged else to tell its place',
  },
  'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#withDocumentsMasked#isMaskLeaf(raw)': {
    count: 1,
    why: 'the text as sent, which a save that sent nothing spells as the mask (go-to-k/cdkd#9221): it then proves nothing of a key, and the snapshot stays as the write left it',
  },
  'src/deployment/secret-redaction/off-template-echo.ts#declaredValueAt#isMaskLeaf(own)': {
    count: 1,
    why: 'a masked leaf of a list no item of which can be paired (go-to-k/cdkd#9221); a wrong yes keeps its `observedMaskedLeaves` entry, so it stays named as not compared',
  },
  'src/deployment/secret-redaction/rendered-definition/marked-text.ts#holdsSecret#mentionsMask(text)': {
    count: 1,
    why: 'the mask inside a declared text marks a secret place (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/rendered-definition/marked-text.ts#feedUntil#mentionsMask(filled)': {
    count: 1,
    why: 'a substitution that holds the mask is marked with no spelling of its own (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#markedDefinitionOf#isMaskLeaf(raw)': {
    count: 1,
    why: 'an unchanged record was not resolved, so what it sent tells no place (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/rendered-definition/places.ts#placed#isMaskLeaf(held)': {
    count: 1,
    why: 'a leaf that holds the mask already stays as it is (go-to-k/cdkd#9221)',
  },
  'src/deployment/secret-redaction/rendered-definition/places.ts#placedLeaf#isMaskLeaf(held)': {
    count: 1,
    why: 'a leaf that holds only the mask already stays as it is (go-to-k/cdkd#9221)',
  },
  'src/deployment/secret-redaction/rendered-definition/places.ts#placedLeaf#mentionsDynamicReference(held)': {
    count: 1,
    why: 'a readback that holds a reference of its own is masked, not spelled (go-to-k/cdkd#9221); a wider check hides MORE, never less',
  },
'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#withDocumentsMasked#isMaskLeaf(held)': {
    count: 1,
    why: 'a text masked whole already needs no second mask (go-to-k/cdkd#9237); a wrong yes keeps the mask',
  },
  'src/deployment/secret-redaction/off-template-echo/readback-documents.ts#put#isMaskLeaf(next)': {
    count: 1,
    why: 'a mask this pass made without the sent values goes on the whole property, so drift names the snapshot as incomplete (go-to-k/cdkd#9237)',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#newlyMasked#isMaskLeaf(next)': {
    count: 1,
    why: 'names the leaves this pass masked (go-to-k/cdkd#9221); it reads its own result',
  },
  'src/deployment/secret-redaction/off-template-echo/pairing.ts#plaintextFor#mentionsMask(readback)': {
    count: 1,
    why: 'a readback leaf already holding the mask teaches no needle (go-to-k/cdkd#7158); a wider `masked` would learn fewer needles and mask LESS',
  },
  'src/deployment/secret-redaction/rendered-definition/marked-text.ts#feedUntil#isMaskLeaf(substitutions)': {
    count: 1,
    why: 'a whole map stored as the mask makes each placeholder a secret (go-to-k/cdkd#9221); a wider `masked` hides MORE of the definition, never less',
  },
  'src/deployment/secret-redaction/reshaped-document.ts#placedDocument#isMaskLeaf(held)': {
    count: 1,
    why: 'a document masked whole holds nothing more to hide (go-to-k/cdkd#9237)',
  },
  'src/deployment/secret-redaction/reshaped-document.ts#placedDocument#isMaskLeaf(leaf)': {
    count: 1,
    why: 'an earlier pass masked the place of a secret, so it is hidden there (go-to-k/cdkd#9237)',
  },
  'src/deployment/secret-redaction/reshaped-document.ts#placedDocument#isMaskLeaf(next)': {
    count: 1,
    why: 'returns the mask this pass made (go-to-k/cdkd#9237)',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#mayBe#isMaskLeaf(held)': {
    count: 1,
    why: 'a leaf an earlier pass masked at the place of a secret is as sent (go-to-k/cdkd#9221); it only decides whether drift reports an edit it hides',
  },
  'src/deployment/secret-redaction/rendered-definition/places.ts#strayTextTest#isMaskLeaf(held)': {
    count: 1,
    why: 'a place that holds only the mask shows no secret, so it is accounted for (go-to-k/cdkd#9221)',
  },
  'src/deployment/secret-redaction/off-template-echo.ts#maskOffTemplateEchoes#isMaskLeaf(leaf)': {
    count: 1,
    why: 'a definition leaf masked already is not named as an echo by a derived value alone, which only sets the cause drift gives (go-to-k/cdkd#9221)',
  },
  'src/deployment/secret-redaction/rendered-definition.ts#maskRenderedDefinition#isMaskLeaf(bag[key])': {
    count: 1,
    why: 'a definition masked whole already stays as it is (go-to-k/cdkd#9221)',
  },
  // go-to-k/cdkd#7181: reached through the `live` / `held` locals that pair a readback leaf with the plaintext this write holds.
  "src/deployment/secret-redaction/off-template-echo.ts#learn#mentionsMask(value)": {
    count: 1,
    why: 'a readback or resolved leaf already holding the mask is no needle (go-to-k/cdkd#7158); a wider `masked` would learn fewer needles and mask LESS',
  },
  "src/deployment/secret-redaction/off-template-echo.ts#corroborated#mentionsMask(held)": {
    count: 1,
    why: 'the plaintext this write holds at a secret position; the mask there (an unchanged record) means none is held, so the readback teaches a whole-leaf value as before: a wider `masked` lets MORE readbacks teach one and masks MORE',
  },
  "src/deployment/secret-redaction/off-template-echo.ts#maskOffTemplateEchoes#mentionsMask(leaf)": {
    count: 1,
    why: 'a leaf the redaction left as its reference (no mask in it) keeps the reference, drift resolves it; one holding the mask is masked and named (go-to-k/cdkd#7158): a wider `masked` masks MORE, never less',
  },
  "src/deployment/secret-redaction/stored-reference-positions.ts#settled#mentionsMask(leaf)": {
    count: 1,
    why: "a leaf counts as redacted only as the mask WHOLE or with every recorded reference and NO mask (go-to-k/cdkd#7167): a leaf the mask covers in part is masked, so a wider `masked` masks MORE",
  },
  "src/deployment/secret-redaction/stored-reference-positions.ts#walk#mentionsMask(live)": {
    count: 1,
    why: "a leaf mentioning the mask is never put back on the reference text (go-to-k/cdkd#7167): it is masked instead, so a wider `masked` masks MORE",
  },
  "src/deployment/secret-redaction/stored-reference-positions.ts#holdsMaskText#mentionsMask(node)": {
    count: 1,
    why: "a recorded element holding the mask anywhere keeps every unclaimed readback element a candidate (go-to-k/cdkd#7167): a wider `masked` masks MORE",
  },
  "src/deployment/secret-redaction/redact-path/definition.ts#definitionSourceCarriesSecret#carriesSecretMask(source[k])": {
    count: 1,
    why: "every caller masks MORE on a hit (the fail-closed definition mask, the named definition secrets)",
  },
  "src/deployment/type-change-guard.ts#equalIdNamesDifferentResources#holdsMaskLeaf(newDb)": {
    count: 1,
    why: "an identity comparison: a mask answers false, which keeps the refusals; only a boolean leaves, the name is never shown",
  },
  "src/deployment/type-change-guard.ts#equalIdNamesDifferentResources#holdsMaskLeaf(oldDb)": {
    count: 1,
    why: "an identity comparison: a mask answers false, which keeps the refusals; only a boolean leaves, the name is never shown",
  },
  "src/deployment/type-change-guard.ts#permissionsOnDifferentFunctions#holdsMaskLeaf(newFn)": {
    count: 1,
    why: "an identity comparison: a mask answers false, which keeps the refusals; only a boolean leaves, the name is never shown",
  },
  "src/deployment/type-change-guard.ts#permissionsOnDifferentFunctions#holdsMaskLeaf(oldFn)": {
    count: 1,
    why: "an identity comparison: a mask answers false, which keeps the refusals; only a boolean leaves, the name is never shown",
  },
  "src/provisioning/cloud-control/service-api-update.ts#refuseMasked#mentionsMask(desired[name])": {
    count: 1,
    why: "go-to-k/cdkd#8934: a hit REFUSES the update before its first call, naming only the property; it never unmasks, sends or prints a value",
  },
  "src/provisioning/cloud-control/service-api-update.ts#refuseMasked#valueMentionsDynamicReference(desired[name])": {
    count: 1,
    why: "go-to-k/cdkd#8934: a hit REFUSES the update before its first call, naming only the property; it never unmasks, sends or prints a value",
  },
  "src/provisioning/cloud-control/unapplied-update.ts#holdsStandIn#mentionsMaskedIdSegment(value)": {
    count: 1,
    why: "a hit skips the silent no-op check for the key; the warning and the error name keys only",
  },
  "src/provisioning/cloud-control/unapplied-update.ts#holdsStandIn#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "needs the marker KIND (a stand-in the read model never shows); the warning and the error name keys only",
  },
  "src/provisioning/drift-declared-projection.ts#holdsUnsentValue#isMaskLeaf(value)": {
    count: 1,
    why: "asks whether the declared value is what was sent: the mask was not, so the readback fills the baseline; the drift display is redacted later",
  },
  "src/provisioning/drift-declared-projection.ts#holdsUnsentValue#mentionsDynamicReference(value)": {
    count: 1,
    why: "needs the marker KIND: an unresolved token is not the sent value, while a marked plaintext was sent; the drift display is redacted later",
  },
  "src/provisioning/redacted-delete-address.ts#isRedactedRecordedValue#holdsMaskLeaf(value)": {
    count: 1,
    why: "a hit fails safe at every caller (skips the delete naming fields only, leaves an SG rule's identity unknown, skips a scale-to-0); a wider `masked` would skip work on a real address",
  },
  "src/state/unsettled-properties.ts#isUsableAttemptedName#mentionsDynamicReference(name)": {
    count: 1,
    why: "go-to-k/cdkd#8894: asks whether a name can address an item (an index of a scaling target, a tag key): a hit skips the name, so nothing is sent or recorded for it; it never unmasks or prints a value",
  },
  "src/state/unsettled-properties.ts#isUsableAttemptedName#mentionsMask(name)": {
    count: 1,
    why: "go-to-k/cdkd#8894: asks whether a name can address an item (an index of a scaling target, a tag key): a hit skips the name, so nothing is sent or recorded for it; it never unmasks or prints a value",
  },
  "src/analyzer/cross-stack-preview.ts#verdict#isMaskLeaf(desired)": {
    count: 1,
    why: "go-to-k/cdkd#9031: the producer's desired output, not a record: a hit previews the value as unknown, which prints nothing of it",
  },
  "src/analyzer/cross-stack-preview.ts#verdict#mentionsDynamicReference(String(desired))": {
    count: 1,
    why: "go-to-k/cdkd#9031: the producer's desired output, not a record: a hit previews the value as unknown, which prints nothing of it",
  },
  "src/analyzer/cross-stack-preview.ts#previewProducerValues#isMaskLeaf(stored[outputName])": {
    count: 1,
    why: "go-to-k/cdkd#9031: asks whether there is a stored value to compare; either answer previews the output as unchanged or unknown, never as its value",
  },
  "src/analyzer/cross-stack-preview.ts#previewProducerValues#mentionsMask(desired)": {
    count: 1,
    why: "go-to-k/cdkd#9031: the producer's desired output, not a record: a hit beside a masked stored value reads as unchanged and prints nothing",
  },
  "src/analyzer/run-ssm-writes.ts#previewedWrite#mentionsDynamicReference(String(value))": {
    count: 1,
    why: "go-to-k/cdkd#9284: the value the writer's template gives an SSM parameter, not a record: a hit previews it as unknown, which prints nothing of it",
  },
  "src/analyzer/run-ssm-writes.ts#previewedWrite#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9284: the value the writer's template gives an SSM parameter, not a record: a hit previews it as unknown, which prints nothing of it",
  },
  "src/cli/commands/diff-recursive/child-parameters.ts#changedChildParameters#holdsMaskLeaf(after[name])": {
    count: 1,
    why: "go-to-k/cdkd#9031: the parent diff's masked new side, not a record: a hit only counts the parameter as changed, and only its name leaves",
  },
  "src/analyzer/moved-grants.ts#isHidden#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9340: asks whether a value can be compared for the permission check; a hit counts as a change that cannot be judged or as none, and no value is printed",
  },
  "src/analyzer/moved-grants.ts#isHidden#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9340: asks whether a value can be compared for the permission check; a hit counts as a change that cannot be judged or as none, and no value is printed",
  },
  "src/cli/commands/diff-recursive/moved-outputs.ts#movedOutputsReader#isMaskLeaf(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9031: asks whether there is a recorded value to compare; only the output's name leaves",
  },
  "src/cli/commands/diff-recursive/moved-outputs.ts#movedOutputsReader#isMaskLeaf(stored)": {
    count: 2,
    why: "go-to-k/cdkd#9031: asks whether there is a stored value to compare; only the output's name leaves",
  },
  "src/cli/commands/diff-recursive/deleted-subtree-taint.ts#deletedRowRecordTainted#isMaskLeaf(text)": {
    count: 1,
    why: "go-to-k/cdkd#9031: a tainted needle, not a record: a needle that is the mask itself matches no plaintext to hide",
  },
  "src/cli/commands/diff-recursive/trust.ts#literalTrusted#mentionsDynamicReferenceTo(text, 'ssm')": {
    count: 1,
    why: "go-to-k/cdkd#9031: template text, not a record: a hit distrusts the value, which withholds more",
  },
  "src/deployment/deploy-engine/update/noecho-macs.ts#token#mentionsDynamicReference(text)": {
    count: 1,
    why: "go-to-k/cdkd#9031: template text, not a record: a hit stamps no MAC, so the leaf is compared as before",
  },
  "src/deployment/export-change-guard.ts#outputsDependOnPendingChanges#valueMentionsDynamicReference(output)": {
    count: 1,
    why: "go-to-k/cdkd#9031: a template output, not a record: a hit reports the outputs as uncertain and prints nothing",
  },
  "src/deployment/propagated-name-replacement.ts#unreadable#mentionsMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9031: a hit keeps the replacement uncertain; it never unmasks or prints a value",
  },
  "src/deployment/propagated-name-replacement.ts#unreadable#mentionsMaskedIdSegment(value)": {
    count: 1,
    why: "go-to-k/cdkd#9031: a hit keeps the replacement uncertain; it never unmasks or prints a value",
  },
  "src/deployment/propagated-name-replacement.ts#unreadable#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9031: a hit keeps the replacement uncertain; it never unmasks or prints a value",
  },
  "src/deployment/rollback-executor/replay-earlier-values.ts#earlierValuesOfRefusedRemovals#mentionsMask(earlier)": {
    count: 1,
    why: "go-to-k/cdkd#9143: a hit only withholds: the earlier value is not sent, and the removal is handled as before",
  },
  "src/deployment/rollback-executor/replay-earlier-values.ts#earlierValuesOfRefusedRemovals#valueMentionsDynamicReference(earlier)": {
    count: 1,
    why: "go-to-k/cdkd#9143: a hit only withholds: the earlier value is not sent, and the removal is handled as before",
  },
  "src/deployment/rollback-executor/forward-leftovers.ts#namesSecret#mentionsMask(sent)": {
    count: 1,
    why: "go-to-k/cdkd#9067: a hit only withholds: the setting is not sent, and drift does not compare it",
  },
  "src/deployment/rollback-executor/forward-leftovers.ts#namesSecret#valueMentionsDynamicReference(sent)": {
    count: 1,
    why: "go-to-k/cdkd#9067: a hit only withholds: the setting is not sent, and drift does not compare it",
  },
  "src/deployment/rollback-executor/forward-leftovers.ts#visit#mentionsMask(earlier)": {
    count: 1,
    why: "go-to-k/cdkd#9067: a hit only withholds: the setting is not sent, and drift does not compare it",
  },
  "src/deployment/deploy-engine/update/repeated-secret-repair.ts#matchesTemplate#isMaskLeaf(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit keeps the old fingerprint, so the next deploy compares the key again",
  },
  "src/deployment/rollback-executor/replay-props.ts#withHeldLeaves#isMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit substitutes the value this run held for the same resource and property; without one the leaf stays and the replay refuses it",
  },
  "src/deployment/rollback-executor/replay-props.ts#withHeldLeaves#holdsMaskLeaf(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads a value held in memory, not a record; a hit leaves the leaf for the refusal",
  },
  "src/deployment/rollback-executor/replay-props.ts#withHeldLeaves#mentionsDynamicReference(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads a value held in memory, not a record; a hit leaves the leaf for the refusal",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#holdsPublicText#carriesSecretMask(stored)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the stored form this run just computed from the template source; a hit masks the reader",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#holdsPublicText#valueMentionsDynamicReference(stored)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the stored form this run just computed from the template source; a hit masks the reader",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#carriesSecretMask(evaluated.stored)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the stored form this run just computed from the template source; a hit masks the reader",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#valueMentionsDynamicReference(evaluated.stored)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the stored form this run just computed from the template source; a hit masks the reader",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#spellsReferencesOf#carriesSecretMask(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit evaluates the recorded reference again; the result is used only when its stored form equals the record",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#spellsReferencesOf#valueMentionsDynamicReference(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit evaluates the recorded reference again; the result is used only when its stored form equals the record",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#noteServedReferences#valueMentionsDynamicReference(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit notes the resolved secrets for the reader, so its cut of them is stored masked; nothing is unmasked",
  },
  "src/deployment/masked-property-fingerprints/value-text.ts#closedText#mentionsDynamicReferenceTo(canonicalJson(text), 'ssm')": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the template's text, not a record; a hit proves nothing by the text alone",
  },
  "src/deployment/masked-property-fingerprints/value-text.ts#withoutBareText#mentionsDynamicReference(canonicalJson(given.text))": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the text a parent's template passes, not a record; a miss keeps a bare NoEcho value out of the digest",
  },
  "src/analyzer/diff-calculator/redaction-masks.ts#settledSecretPieces#valueMentionsDynamicReference(source)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the template source of a piece, not a record",
  },
  "src/deployment/masked-property-fingerprints/value-text.ts#firstPiece#mentionsDynamicReference(part)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the template's text, not a record; a hit keeps the reference inside the cut",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#carriesReference#mentionsDynamicReference(canonicalJson(operand))": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#inputForm#mentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#repeatedPropertyInput#mentionsDynamicReference(canonicalJson(form))": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#spellsReference#holdsMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#9182: reads a parameter, a mapping entry or an import, not a record bag; a hit hashes the text, and a mask is never hashed",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#spellsReference#mentionsDynamicReference(canonicalJson(value))": {
    count: 1,
    why: "go-to-k/cdkd#9182: reads a parameter, a mapping entry or an import, not a record bag; a hit hashes the text, and a mask is never hashed",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#subInput#mentionsDynamicReference(text)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/nested-outputs.ts#expressionClass#mentionsDynamicReference(text)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/nested-outputs.ts#expressionClass#mentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text, not a record; a hit hashes the expression as written",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#publicValuesIn#mentionsDynamicReferenceTo(token, 'ssm')": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text; a hit adds the value of a public reference to a hash",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#publicValuesIn#mentionsDynamicReference(canonicalJson(read.form))": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text; a hit adds the value of a public reference to a hash",
  },
  "src/deployment/masked-property-fingerprints/input-walk.ts#publicValuesIn#mentionsDynamicReferenceTo(text, 'ssm')": {
    count: 1,
    why: "go-to-k/cdkd#9160: reads the producer's template text; a hit adds the value of a public reference to a hash",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#leavesRepeatedReference#valueMentionsDynamicReference(served)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit refuses the resource unless an enclosing Fn::Sub or Fn::Join resolves the reference, so its text is never sent as a value",
  },
  "src/deployment/deploy-engine/update/repeated-secret-repair.ts#storedFormOf#isMaskLeaf(stored)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit replaces a recorded plaintext by the mask; nothing is sent or unmasked",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#noteFreshSecretEcho#carriesSecretMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: an attribute that is already stored text is left to the recorded path; it records no secret from it",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#holdsReferenceTextOnly#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: text that names a reference and holds no known secret is left to the recorded path; it records no secret from it",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#noteUnreadReference#carriesSecretMask(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: in the diff phase a piece cut from a recorded reference is noted as a masked one; it never unmasks",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#evaluateRecordedSecretEcho#carriesSecretMask(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit re-evaluates the producer property's template source, and the result is used only when its stored form equals the record",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#evaluateRecordedSecretEcho#valueMentionsDynamicReference(recorded)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit re-evaluates the producer property's template source, and the result is used only when its stored form equals the record",
  },
  "src/deployment/secret-redaction/repeated-property.ts#withRepeatedPropertiesMasked#holdsMaskLeaf(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the attribute that repeats the property; it never unmasks",
  },
  "src/deployment/secret-redaction/repeated-property.ts#namesSecretService#mentionsDynamicReferenceTo(text, service)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit hides an attribute an older cdkd recorded in the clear from the diff phase's lines",
  },
  'src/deployment/secret-redaction/repeated-property.ts#withOtherSecretsMasked#isMaskLeaf(stored)': {
    count: 1,
    why: 'a hit on the property masks the attribute read from AWS before it is recorded; it never unmasks',
  },
  'src/deployment/secret-redaction/repeated-property.ts#withOtherSecretsMasked#holdsMaskLeaf(held)': {
    count: 1,
    why: 'a hit keeps the attribute as it is held, which is already a mask or a reference; it never unmasks',
  },
  'src/deployment/secret-redaction/repeated-property.ts#withOtherSecretsMasked#valueMentionsDynamicReference(held)': {
    count: 1,
    why: 'a hit keeps the attribute as it is held, which is already a mask or a reference; it never unmasks',
  },
  "src/deployment/secret-redaction/repeated-property.ts#builtFromSecretReference#holdsMaskLeaf(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit hides an attribute an older cdkd recorded in the clear from the diff phase's lines",
  },
  "src/deployment/secret-redaction/repeated-property.ts#builtFromSecretReference#valueMentionsDynamicReference(held)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit hides an attribute an older cdkd recorded in the clear from the diff phase's lines",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#carriesSecretMask(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the reader of a value read from AWS, or in the diff phase serves the stored form; it never unmasks",
  },
  "src/deployment/intrinsic-resolver/getatt/secret-echo.ts#settleLiveSecretEcho#valueMentionsDynamicReference(value)": {
    count: 1,
    why: "go-to-k/cdkd#9160: a hit masks the reader of a value read from AWS, or in the diff phase serves the stored form; it never unmasks",
  },
  "src/analyzer/diff-calculator/unread-pieces.ts#keepUnreadPieces#valueMentionsDynamicReference(args.resolved[key])": {
    count: 1,
    why: "reads the template value this comparison resolved, not a record; a hit plans the property as a change",
  },
  "src/provisioning/providers/dynamodb-globaltable/replica-secret-members.ts#recordHides#valueMentionsDynamicReference(text)": {
    count: 1,
    why: "go-to-k/cdkd#9263: a hit only withholds: drift does not compare the member, and a revert does not send or clear it",
  },
};
