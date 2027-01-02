#!/usr/bin/env bash
# Run cdkd's TLA+ models with TLC. See specs/tla/README.md.
#
#   specs/tla/run.sh fetch          download the pinned tla2tools.jar (checksum-verified)
#   specs/tla/run.sh ci [<i>/<n>]   every config whose invariants hold on main (or CI's part i)
#   specs/tla/run.sh bugs           every bug-reproducing / assumption config (must still FAIL)
#   specs/tla/run.sh one lock/A     one config, output as-is
#   specs/tla/run.sh trace <dir>    check the lock traces in <dir>/TraceData.tla
#   specs/tla/run.sh mbt <model|all> [check]
#                                   write (or check) tests/fixtures/tla-mbt/<model>.json
#
# Java: $TLA_JAVA, else a working `java` on PATH, else Docker (eclipse-temurin:21-jre).
set -euo pipefail

TLA_VERSION=1.7.4
TLA_SHA256=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
JAR="${TLA_JAR:-$HERE/.tools/tla2tools.jar}"

# Configs whose invariants hold on main. CI runs these.
CI_CONFIGS="lock/A lock/B lock/C lock/D lock/E journal/P1w journal/P3 journal/P3b
journal/P2 journal/P2d journal/P4 journal/P24x journal/P5 journal/P6
dag/S1 dag/S2 dag/S3 dag/S4 dag/S5 dag/S6 dag/S8 dag/S9 dag/S10 dag/S10w dag/D1 dag/D2 dag/L1 dag/L2
traits/R traits/R-7632 traits/R-7723 traits/R-7725 traits/R-7725b traits/R-7747 traits/R-8534 traits/R-8803 traits/R-9025 traits/R-9946 traits/R-9121
rollback-order/O3 rollback-order/O3n rollback-order/O4
rollback-order/F1 rollback-order/F2 rollback-order/F3 rollback-order/F4 rollback-order/F5
rollback-order/O3-8001 rollback-order/O3-8632 rollback-order/O3-8674 rollback-order/O3-9401"

# Configs that MUST report a violation of the NAMED invariant: a bug that is
# open on main (issue number in README.md) or an assumption switched off on
# purpose, or a `-prefix` witness that keeps a merged fix's counterexample
# reproducing with the fix switched off. Not in CI. When the fix for an issue
# merges, move its configs to CI_CONFIGS and keep a `-prefix` copy here.
BUG_CONFIGS="lock/B-prefix:NoLostUpdate lock/D-prefix:NoLostUpdate
journal/P2-prefix:NoStaleReplay journal/P2d-prefix:NoStaleReplay journal/P4-prefix:NoStaleJournal journal/P1w-prefix:NoUntrackedOrphan journal/P5-prefix:NoUntrackedOrphan journal/P5j-prefix:NoStaleJournal journal/P5r-prefix:DeployConverges journal/P6-prefix:DeployConverges
dag/S3-prefix:NoLostResource dag/S5-prefix:NoDispatchAfterFailure dag/S9-prefix:NoLostLearnedResource dag/S10-prefix:NoLostLearnedResource traits/R-prefix:P2 traits/R-7619-prefix:RefusedReplacementKeepsOld traits/R-7653-prefix:P2
traits/R-7632-prefix:RefusedReplacementKeepsOld traits/R-7723-prefix:ReaderOnLiveCopy traits/R-7725-prefix:ReaderOnLiveCopy traits/R-7747-prefix:RerunConverges traits/R-7725b-prefix:LateRecreateConverges traits/R-8534-prefix:P2 traits/R-8803-prefix:DeployRefusalsRetried traits/R-9025-prefix:DeployRefusalsRetried traits/R-9946-prefix:DeployRefusalsRetried traits/R-9106-prefix:P2 traits/R-9121-prefix:P2
rollback-order/O3-6423-prefix:NoRefusal rollback-order/O3-7377-prefix:NoRefusal rollback-order/O3-7537-prefix:NoRefusal
rollback-order/F1-prefix:NoRefusal rollback-order/F2-prefix:NoRefusal rollback-order/F3-prefix:NoRefusal rollback-order/F4-prefix:NoRefusal rollback-order/F5-prefix:NoRefusal
rollback-order/O3-8001-prefix:NoRefusal rollback-order/O3-8632-prefix:NoRefusal rollback-order/O3-8674-prefix:NoRefusal rollback-order/O3-9401-prefix:NoDanglingWrite
journal/P1:NoUntrackedOrphan dag/S7:NoLostResource"
CI_CONFIGS="$CI_CONFIGS fsx-route-ownership/F"
BUG_CONFIGS="$BUG_CONFIGS fsx-route-ownership/F-pending-prefix:AcceptedSurvives fsx-route-ownership/F-removal-prefix:AcceptedSurvives fsx-route-ownership/F-retry-removal-prefix:AcceptedSurvives fsx-route-ownership/F-attempt-prefix:AttemptReconciled fsx-route-ownership/F-refresh-prefix:RefreshedRetry fsx-route-ownership/F-confirm-prefix:AcceptanceSettles fsx-route-ownership/F-accept-prefix:AcceptedSurvives fsx-route-ownership/F-declare-prefix:DeclaredBaseline fsx-route-ownership/F-capture-prefix:DefaultCaptured fsx-route-ownership/F-prefix:OmissionKeepsRoutes fsx-route-ownership/F-guess-prefix:UnknownBlocks fsx-route-ownership/F-outside-prefix:UnrelatedSurvives fsx-route-ownership/F-stale-prefix:RetryConverges fsx-route-ownership/F-rollback-prefix:RollbackRestores fsx-route-ownership/F-revert-prefix:RetryConverges fsx-route-ownership/F-pop-prefix:RetryConverges fsx-route-ownership/F-retry-prefix:RetryConverges fsx-route-ownership/F-undo-prefix:RollbackRestores fsx-route-ownership/F-accepted-prefix:RollbackRestores fsx-route-ownership/F-retention-prefix:SiblingSettles fsx-route-ownership/F-late-prefix:RollbackRestores fsx-route-ownership/F-capacity-prefix:RollbackRestores fsx-route-ownership/F-default-prefix:DefaultsAllowRetry fsx-route-ownership/F-refused-prefix:RefusedSurvives fsx-route-ownership/F-adopt-prefix:AdoptionRestores fsx-route-ownership/F-masked-prefix:MaskedBlocks fsx-route-ownership/F-journal-prefix:JournalProtected fsx-route-ownership/F-readopt-prefix:AdoptionRestores fsx-route-ownership/F-tag-prefix:TagKeepsSibling fsx-route-ownership/F-lag-prefix:RetryConverges"
# #9947: a role's policy is restored before what only reaches the role.
CI_CONFIGS="$CI_CONFIGS rollback-order/O3-9947"
BUG_CONFIGS="$BUG_CONFIGS rollback-order/O3-9947-prefix:NoRefusal"
# #9465: a delete-first reversal over an in-place reader whose revert failed (O3-9401 holds the fix).
CI_CONFIGS="$CI_CONFIGS rollback-order/O3-9465-pdf"
BUG_CONFIGS="$BUG_CONFIGS rollback-order/O3-9465-prefix:NoStrandedReader rollback-order/O3-9465-order-prefix:NoStrandedReader"
# #9531: the split re-create of a reversal whose new copy no entry can list, over a failed reader.
CI_CONFIGS="$CI_CONFIGS rollback-order/O3-9531"
BUG_CONFIGS="$BUG_CONFIGS rollback-order/O3-9531-prefix:NoStrandedReader"
# #9641: a custom resource whose revert moves its id; its moved-off copy goes before the deletes of what it reads.
CI_CONFIGS="$CI_CONFIGS rollback-order/O3-9641 rollback-order/O3-9886"
BUG_CONFIGS="$BUG_CONFIGS rollback-order/O3-9641-prefix:CopyRefusalJustified rollback-order/O3-9641-order-prefix:CopyRefusalJustified rollback-order/O3-9886-prefix:KeptOnlyForReaders"
# #9995: steps that do not depend on each other replay together.
CI_CONFIGS="$CI_CONFIGS rollback-order/O3-9995 rollback-order/O3-9995-fails"
BUG_CONFIGS="$BUG_CONFIGS rollback-order/O3-9995-nowait-prefix:NoRefusal"
# cognito-removals/CdkdCognitoRemovals.tla (#8325, #8326 and #9692).
CI_CONFIGS="$CI_CONFIGS cognito-removals/C"
BUG_CONFIGS="$BUG_CONFIGS cognito-removals/C-prefix:NoStaleText cognito-removals/W-prefix:VerificationParity"
BUG_CONFIGS="$BUG_CONFIGS cognito-removals/R-prefix:NoUnrelatedRestore cognito-removals/D-prefix:NoSiblingLoss"
# observed-restore/CdkdObservedRestore.tla (README.md, "Configs").
CI_CONFIGS="$CI_CONFIGS observed-restore/R observed-restore/K1 observed-restore/LL observed-restore/RX"
CI_CONFIGS="$CI_CONFIGS observed-restore/Audit"
CI_CONFIGS="$CI_CONFIGS create-settle/S"
# capture-baseline/CdkdCaptureBaseline.tla (#8569, #8661, #8963, #8969, #8986, #9001, #9060, #9067, #9094, #9141, #9184, #9606, #9673, #9789).
CI_CONFIGS="$CI_CONFIGS capture-baseline/B"
BUG_CONFIGS="$BUG_CONFIGS capture-baseline/B-prefix:NoSilentClean capture-baseline/B-confirm-only-prefix:NoSilentClean capture-baseline/B-mark-only-prefix:StaleHeadBaselined capture-baseline/B-8575-prefix:NoSilentClean capture-baseline/B-8661-prefix:NoLaunderedDeclared capture-baseline/B-8963-prefix:NoLaunderedDeclared capture-baseline/B-8969-prefix:NoSilentClean capture-baseline/B-8986-prefix:NoSilentClean capture-baseline/B-9001-prefix:NoSilentClean capture-baseline/B-9060-prefix:NoOwnMoveReported capture-baseline/B-9067-prefix:NoSilentClean capture-baseline/B-9141-prefix:NoSilentClean capture-baseline/B-9067-newest-prefix:NoSilentClean capture-baseline/B-9094-prefix:NoOwnMoveReported capture-baseline/B-9184-prefix:NoOwnMoveReported capture-baseline/B-9606-prefix:NoOwnMoveReported capture-baseline/B-9673-prefix:NoOwnMoveReported capture-baseline/B-9789-prefix:NoOwnMoveReported"
CI_CONFIGS="$CI_CONFIGS cc-create-budget/E"
BUG_CONFIGS="$BUG_CONFIGS cc-create-budget/E-prefix:ObserveBoundedCreate"
BUG_CONFIGS="$BUG_CONFIGS cc-create-budget/T-prefix:KeepRequest"
BUG_CONFIGS="$BUG_CONFIGS cc-create-budget/R-prefix:ObserveBoundedCreate"
# #8728: explicit --resource-timeout, the CREATE guard and the rollback re-poll.
CI_CONFIGS="$CI_CONFIGS cc-create-budget/X"
BUG_CONFIGS="$BUG_CONFIGS cc-create-budget/RJ-prefix:KeepRequest"
BUG_CONFIGS="$BUG_CONFIGS cc-create-budget/X-prefix:ObserveWithinExplicit cc-create-budget/G-prefix:KeepRequest cc-create-budget/B-prefix:RollbackFollowsCreate"
CI_CONFIGS="$CI_CONFIGS delete-in-flight/A delete-in-flight/P delete-in-flight/N delete-in-flight/F delete-in-flight/D"
CI_CONFIGS="$CI_CONFIGS segments/S-7746"
BUG_CONFIGS="$BUG_CONFIGS segments/S-7746-prefix:ReplayConverges segments/S-7746-persist-prefix:ReplayConverges segments/S-9446-save-prefix:ReplayConverges"
# stale-update/CdkdStaleUpdate.tla (#9435).
CI_CONFIGS="$CI_CONFIGS stale-update/S-9435"
BUG_CONFIGS="$BUG_CONFIGS stale-update/S-9435-prefix:NoUntrackedCopy stale-update/S-9435-moved-prefix:NoUntrackedCopy stale-update/S-9435-evidence-prefix:RevertsOwnCopy stale-update/S-9435-props-prefix:RevertsOwnCopy stale-update/S-9435-held-prefix:RevertsOwnCopy stale-update/S-9435-restore-prefix:RevertsOwnCopy stale-update/S-9435-promote-prefix:RevertsOwnCopy stale-update/S-9435-stop-prefix:NoOlderAfterRefusal stale-update/S-9435-movedrevert-prefix:RevertsMovedCopy stale-update/S-9446-create-prefix:OldestOwnCopy stale-update/S-9446-inplace-prefix:HeldNoStop"
# held-copies/CdkdHeldCopies.tla (#9446): recurring ids and held copies.
CI_CONFIGS="$CI_CONFIGS held-copies/H-9446-reuse held-copies/H-9446-reuseheld held-copies/H-9446-sameid held-copies/H-9446-sameidrev held-copies/H-9446-named held-copies/H-9446-unique held-copies/H-9446-preview held-copies/H-9446-stale held-copies/H-9446-orphan held-copies/H-9446-planheld held-copies/H-9446-runtime held-copies/H-9446-target"
BUG_CONFIGS="$BUG_CONFIGS held-copies/S-9446-reuse-prefix:HeldStays held-copies/S-9446-sameid-prefix:HeldStays held-copies/S-9446-memory-prefix:HeldStays held-copies/S-9446-preview-prefix:PreviewAgrees held-copies/S-9446-stale-prefix:PreviewAgrees held-copies/S-9446-orphan-prefix:HeldStays held-copies/S-9446-planheld-prefix:PreviewAgrees held-copies/S-9446-runtime-prefix:PreviewCovers held-copies/S-9446-target-prefix:SavedOnOwn held-copies/S-9446-overmark-prefix:Reverted held-copies/S-9446-forwardonly-prefix:HeldStays"
# live-identity/CdkdLiveIdentity.tla (#9741, #9445): a carried re-create link acts only on a live identity match.
CI_CONFIGS="$CI_CONFIGS live-identity/LI-9741"
BUG_CONFIGS="$BUG_CONFIGS live-identity/LI-9741-acts:NeverActs live-identity/LI-9741-acts-carried:NeverActsCarried live-identity/LI-9741-nocheck-prefix:NoStaleAct live-identity/LI-9741-compare-record-not-aws-prefix:NoStaleAct live-identity/LI-9741-chain-without-replaced-identity-prefix:NoStaleAct live-identity/LI-9741-same-id-unchecked-prefix:NoStaleAct live-identity/LI-9445-stamp-on-skip-prefix:DoneSettled"
CI_CONFIGS="$CI_CONFIGS kept-creates/K kept-creates/K-chain"
BUG_CONFIGS="$BUG_CONFIGS kept-creates/K-prefix:NoDeleteReadByNewer kept-creates/K-chain-prefix:NoDeleteReadByNewer kept-creates/K-restored-prefix:RefusesOnlyForLeft kept-creates/K-stale-proof:NoDeleteReadByNewer kept-creates/K-uncontained-prefix:OwnSegmentRuns kept-creates/K-unrecorded-prefix:NoDeleteReadByNewer kept-creates/K-leave-prefix:NoDeleteReadByNewer"
# finish-segment/CdkdFinishSegment.tla (#9469): a segment a newer record reads runs all but what it holds.
CI_CONFIGS="$CI_CONFIGS finish-segment/F finish-segment/F-failed finish-segment/F-inert finish-segment/F-moved finish-segment/F-shares finish-segment/F-shares-inert"
BUG_CONFIGS="$BUG_CONFIGS finish-segment/F-prefix:FinishesUnheld finish-segment/F-anyway:NoReadOfGone finish-segment/F-walk:NoReadOfGone finish-segment/F-order:NoReadOfGone finish-segment/F-drop:NoReadOfGone finish-segment/F-await:NoReadOfGone finish-segment/F-forget:NoOrphan finish-segment/F-plan:PlanShowsEveryAct finish-segment/F-stale-prefix:NoReadOfGone finish-segment/F-moved-prefix:NoReadOfGone finish-segment/F-moved-plan:PlanShowsEveryAct finish-segment/F-shares-prefix:NoReadOfGone"
# moved-id-cleanup/CdkdMovedIdCleanup.tla (#9470).
CI_CONFIGS="$CI_CONFIGS moved-id-cleanup/M moved-id-cleanup/M-forget"
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-prefix:NoReaderOnDeletedId moved-id-cleanup/M-left-prefix:NoReaderOnDeletedId moved-id-cleanup/M-seg-prefix:NoReaderOnDeletedId"
# moved-id-cleanup: the attempt and re-run routes (#9515).
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-attempt-prefix:NoReaderOnDeletedId moved-id-cleanup/M-persist-prefix:NoReaderOnDeletedId"
# moved-id-cleanup: a copy the replay leaves live and records nowhere (#9651).
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-registry-prefix:NoReaderOnDeletedId moved-id-cleanup/M-registry-x-prefix:NoDeleteUnderReader moved-id-cleanup/M-flush-prefix:NoDeleteUnderReader moved-id-cleanup/M-gate-prefix:NoDeleteUnderReader moved-id-cleanup/M-inupdate-prefix:NoInUpdateDeleteUnderReader moved-id-cleanup/M-remove-prefix:NoDeleteUnderReader"
# moved-id-cleanup: the registry's reads and identity are monotone (#9651).
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-needle-prefix:NoRegistryDeleteUnderReader moved-id-cleanup/M-row-prefix:NoRegistryDeleteUnderReader moved-id-cleanup/M-peer-prefix:NoPeerDeadlock moved-id-cleanup/M-merge-prefix:NoRegistryDeleteUnderReader"
# moved-id-cleanup: a re-run knows the reads of every copy a failure left (#9656).
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-xsave-prefix:NoDeleteUnderReader moved-id-cleanup/M-xseed-prefix:NoDeleteUnderReader"
# moved-id-cleanup: a failed update's attempt holds what it reads until its revert lands (#9667).
BUG_CONFIGS="$BUG_CONFIGS moved-id-cleanup/M-attemptreads-prefix:NoAttemptReadDeleted"
# retained-copies/CdkdRetainedCopies.tla (#9444, #9594).
CI_CONFIGS="$CI_CONFIGS retained-copies/R-9444 retained-copies/R-9594"
BUG_CONFIGS="$BUG_CONFIGS retained-copies/R-9444-prefix:RetainedNamed retained-copies/R-9444-order-prefix:RetainedNamed retained-copies/R-9594-prefix:RetainedNamed"
# repoint-plan/CdkdRepointPlan.tla (#9562).
CI_CONFIGS="$CI_CONFIGS repoint-plan/R"
BUG_CONFIGS="$BUG_CONFIGS repoint-plan/R-prefix:PlanShowsEveryDelete repoint-plan/R-sweep-prefix:PlanShowsEveryDelete repoint-plan/R-pending-prefix:PlanShowsEveryDelete repoint-plan/R-carry-prefix:PlanShowsEveryDelete repoint-plan/R-failed-prefix:PlanShowsEveryDelete repoint-plan/R-revision-prefix:PlanShowsEveryDelete repoint-plan/R-additive-prefix:PlanShowsEveryDelete repoint-plan/R-reached-prefix:PlanShowsEveryDelete repoint-plan/R-failedreader-prefix:PlanShowsEveryDelete repoint-plan/R-held-prefix:PlanShowsEveryDelete repoint-plan/R-refusal-prefix:PlanShowsEveryRefusal repoint-plan/R-isolated-prefix:RunUnchanged repoint-plan/R-asks-prefix:RunUnchanged repoint-plan/R-registry-prefix:PlanShowsEveryRefusal repoint-plan/R-unplanned-prefix:PlanShowsEveryRefusal repoint-plan/R-narrow-prefix:PlanExactOutsideReach repoint-plan/R-check-prefix:PlanShowsEveryDelete repoint-plan/R-self-prefix:PlanShowsEveryRefusal repoint-plan/R-copy-prefix:PlanShowsEveryRefusal repoint-plan/R-readercopy-prefix:PlanShowsEveryRefusal"
# queued-reader-hold/CdkdQueuedReaderHold.tla (#9641).
CI_CONFIGS="$CI_CONFIGS queued-reader-hold/Q queued-reader-hold/Q-registry"
BUG_CONFIGS="$BUG_CONFIGS queued-reader-hold/Q-prefix:NoUnusedKept queued-reader-hold/Q-release-prefix:NoDeleteUnderReader queued-reader-hold/A-prefix:NoDeleteUnderReader"
BUG_CONFIGS="$BUG_CONFIGS create-settle/S-prefix:NoPropagationFailureSurfaced create-settle/S-9884-prefix:NoThrottleFailsCreate"
BUG_CONFIGS="$BUG_CONFIGS delete-in-flight/A-prefix:OwnRetryJoins delete-in-flight/P-prefix:SnapshotBehindOk delete-in-flight/N-prefix:OwnRetryJoins delete-in-flight/N-message:WaitsOnADelete delete-in-flight/F-prefix:GoneOnlyOnAbsence delete-in-flight/D-prefix:GoneOnlyOnAbsence delete-in-flight/F-read-prefix:NoAdoptDuringDelete"
CI_CONFIGS="$CI_CONFIGS esm-residue/E esm-residue/E-cc"
BUG_CONFIGS="$BUG_CONFIGS esm-residue/E-prefix:NoSgFailure esm-residue/E-wait-prefix:NoSgFailure esm-residue/E-clean-prefix:NoStrandedEni esm-residue/E-late-foreign-prefix:NoStrandedEniAnywhere esm-residue/E-cc-prefix:NoStrandedEniAnywhere"
CI_CONFIGS="$CI_CONFIGS global-table-capacity/C global-table-capacity/R global-table-capacity/I"
BUG_CONFIGS="$BUG_CONFIGS global-table-capacity/C-prefix:CapacityOrder global-table-capacity/R-prefix:ReplicaBaseline global-table-capacity/I-prefix:NextSendAccepted"
CI_CONFIGS="$CI_CONFIGS replica-scaling/I replica-scaling/L"
BUG_CONFIGS="$BUG_CONFIGS replica-scaling/I-prefix:ReadAfterIndex replica-scaling/L-prefix:NoForgottenTarget"
CI_CONFIGS="$CI_CONFIGS remnant-settle/R"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-prefix:NoSettlingRemnantLeft"
CI_CONFIGS="$CI_CONFIGS table-tags/T"
BUG_CONFIGS="$BUG_CONFIGS table-tags/T-prefix:FinishTagChanges"
CI_CONFIGS="$CI_CONFIGS reboot-busy/B"
BUG_CONFIGS="$BUG_CONFIGS reboot-busy/B-prefix:RebootLands"
# late-default/CdkdLateDefault.tla (#9273).
CI_CONFIGS="$CI_CONFIGS late-default/LD"
BUG_CONFIGS="$BUG_CONFIGS late-default/LD-prefix:NoPhantomDrift"
# late-supplier/CdkdLateSupplier.tla (#9507).
CI_CONFIGS="$CI_CONFIGS late-supplier/LS"
BUG_CONFIGS="$BUG_CONFIGS late-supplier/LS-prefix:NoReadBeforeSupply"
# pool-default/CdkdPoolDefault.tla (#9979).
CI_CONFIGS="$CI_CONFIGS pool-default/PD"
BUG_CONFIGS="$BUG_CONFIGS pool-default/PD-prefix:NoRefusedClient"
# sibling-derived/CdkdSiblingDerived.tla (#9426).
CI_CONFIGS="$CI_CONFIGS sibling-derived/SD"
BUG_CONFIGS="$BUG_CONFIGS sibling-derived/SD-prefix:NoPhantomDrift"
# late-fill/CdkdLateFill.tla (#9351; LF-legacy-prefix: a record stamped by an older binary).
CI_CONFIGS="$CI_CONFIGS late-fill/LF"
BUG_CONFIGS="$BUG_CONFIGS late-fill/LF-prefix:NoPhantomDrift late-fill/LF-legacy-prefix:NoPhantomDrift"
# late-role-refusal/CdkdLateRoleRefusal.tla (#9346; L-unforced: why a repeated update can be forced).
CI_CONFIGS="$CI_CONFIGS late-role-refusal/L"
BUG_CONFIGS="$BUG_CONFIGS late-role-refusal/L-prefix:NoPropagationFailureSurfaced late-role-refusal/L-unforced:NoPropagationFailureSurfaced"
# late-approval/CdkdLateApproval.tla (#9171).
CI_CONFIGS="$CI_CONFIGS late-approval/A"
BUG_CONFIGS="$BUG_CONFIGS late-approval/A-prefix:ReplacedOnlyAfterYes"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-8310-prefix:SafeCleanup"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-8375-prefix:NoBlindRetry"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-9837-prefix:ProvenIsRemoved"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-9837-noreread:NoForeignDelete"
BUG_CONFIGS="$BUG_CONFIGS remnant-settle/R-9837-noregions:NoForeignDelete"
CI_CONFIGS="$CI_CONFIGS nat-clear/N"
BUG_CONFIGS="$BUG_CONFIGS nat-clear/N-prefix:ConfirmVisible nat-clear/N-9884-prefix:ConfirmVisible"
CI_CONFIGS="$CI_CONFIGS cc-delete-settle/D"
# cc-update-settle/CdkdCcUpdateSettle.tla (#8748).
CI_CONFIGS="$CI_CONFIGS cc-update-settle/U"
BUG_CONFIGS="$BUG_CONFIGS cc-update-settle/U-prefix:NoFailedAppliedUpdate"
BUG_CONFIGS="$BUG_CONFIGS cc-delete-settle/D-prefix:NoFailedAcceptedDelete cc-delete-settle/D-notfound-prefix:OkMeansGone cc-delete-settle/D-builtin-prefix:NoFailedAcceptedDelete cc-delete-settle/D-parent-gone-prefix:NoFailedAcceptedDelete"
CI_CONFIGS="$CI_CONFIGS topic-recreate/T"
CI_CONFIGS="$CI_CONFIGS in-update-replace/R in-update-replace/R-retain"
CI_CONFIGS="$CI_CONFIGS in-update-replace/R-delete-first in-update-replace/R-retain-delete-first"
BUG_CONFIGS="$BUG_CONFIGS in-update-replace/R-prefix:NoUntrackedCopy in-update-replace/R-retain-prefix:RetainKeepsOld"
BUG_CONFIGS="$BUG_CONFIGS in-update-replace/R-retain-delete-first-prefix:RetainKeepsOld"
CI_CONFIGS="$CI_CONFIGS in-update-replace/R-in-place-rollback"
BUG_CONFIGS="$BUG_CONFIGS in-update-replace/R-in-place-rollback-prefix:RollbackReverts"
BUG_CONFIGS="$BUG_CONFIGS in-update-replace/R-delete-first-create-fail-prefix:FailedRollbackRestores"
BUG_CONFIGS="$BUG_CONFIGS topic-recreate/T-prefix:NoUntrackedSubscription"
# lost-child-readers/CdkdLostChildReaders.tla.
CI_CONFIGS="$CI_CONFIGS lost-child-readers/L"
BUG_CONFIGS="$BUG_CONFIGS lost-child-readers/L-prefix:ReaderOnLiveChild"
# migrate-nested-outputs/CdkdMigrateNestedOutputs.tla (#9198).
CI_CONFIGS="$CI_CONFIGS migrate-nested-outputs/M"
BUG_CONFIGS="$BUG_CONFIGS migrate-nested-outputs/M-prefix:ExportsServed migrate-nested-outputs/M-root-prefix:ExportsServed"
# output-preview/CdkdOutputPreview.tla (#9926, #9939).
CI_CONFIGS="$CI_CONFIGS output-preview/P"
BUG_CONFIGS="$BUG_CONFIGS output-preview/P-alias-prefix:NoSpeculation output-preview/P-name-prefix:NoSpeculation output-preview/P-sibling-prefix:ConfirmedShown"
# lost-resolvers/CdkdLostResolvers.tla.
CI_CONFIGS="$CI_CONFIGS lost-resolvers/LR"
BUG_CONFIGS="$BUG_CONFIGS lost-resolvers/LR-prefix:ResolverBackOrNamed"

# regenerated-secret/CdkdRegeneratedSecret.tla.
CI_CONFIGS="$CI_CONFIGS regenerated-secret/RS"
BUG_CONFIGS="$BUG_CONFIGS regenerated-secret/RS-prefix:NoOldPassword regenerated-secret/RS-nocarry:NoOldPassword regenerated-secret/RS-nested:NoOldPassword regenerated-secret/RS-lag-prefix:NoOldPassword regenerated-secret/RS-lag-rollback-prefix:NoOldPassword"
CI_CONFIGS="$CI_CONFIGS band-recreate/B"
BUG_CONFIGS="$BUG_CONFIGS band-recreate/B-prefix:NoRegrownDetector"
# gc-scan/CdkdGcScan.tla (#8864, #8870).
CI_CONFIGS="$CI_CONFIGS gc-scan/S gc-scan/R"
BUG_CONFIGS="$BUG_CONFIGS gc-scan/S-prefix:NoLiveAssetDeleted gc-scan/J-prefix:NoLiveAssetDeleted"
BUG_CONFIGS="$BUG_CONFIGS gc-scan/R-relist-prefix:ReusedAssetKept gc-scan/R-check-prefix:ReusedAssetKept gc-scan/R-cond-prefix:ReusedAssetKept gc-scan/R-ledger-prefix:ReusedAssetKept"
# failed-update-revert/CdkdFailedUpdateRevert.tla (#8642).
CI_CONFIGS="$CI_CONFIGS failed-update-revert/FR failed-update-revert/FR-sdk failed-update-revert/FR-custom failed-update-revert/FR-revert-failed"
BUG_CONFIGS="$BUG_CONFIGS failed-update-revert/FR-moot-prefix:NextDeployConverges failed-update-revert/FR-paired-prefix:NextDeployConverges failed-update-revert/FR-sdk-prefix:RevertsOwnFailure failed-update-revert/FR-custom-prefix:RevertsOwnFailure failed-update-revert/FR-custom-order-prefix:RevertsOwnFailure failed-update-revert/FR-prefix:RollbackTruthful failed-update-revert/FR-recreate-prefix:RollbackTruthful failed-update-revert/FR-claim-prefix:RollbackTruthful failed-update-revert/FR-stale-prefix:KeepsOutsideDeletion failed-update-revert/FR-revert-failed-prefix:RevertFailedTruthful failed-update-revert/FR-stop-prefix:RunsAfterFailedUpdate failed-update-revert/FR-refusal-prefix:NextDeployConverges failed-update-revert/FR-legacy-prefix:NextDeployConverges failed-update-revert/FR-second-call-prefix:AppliedIsNotFailed failed-update-revert/FR-respelled-prefix:NextDeployConverges failed-update-revert/FR-missing-prefix:KeepsOutsideDeletion"
CI_CONFIGS="$CI_CONFIGS retained-reference/R retained-reference/Connect retained-reference/ApiGateway retained-reference/Stay"
BUG_CONFIGS="$BUG_CONFIGS retained-reference/ApiGateway-prefix:NoDeleteInUse"
BUG_CONFIGS="$BUG_CONFIGS retained-reference/Connect-prefix:NoDeleteInUse"
BUG_CONFIGS="$BUG_CONFIGS retained-reference/Stay-prefix:NoDeleteInUse"
BUG_CONFIGS="$BUG_CONFIGS retained-reference/R-prefix:NoDeleteInUse retained-reference/R-slot-prefix:NoDeleteInUse"
CI_CONFIGS="$CI_CONFIGS parent-slot/S"
BUG_CONFIGS="$BUG_CONFIGS parent-slot/S-prefix:StateMatchesSlot parent-slot/S-delete-prefix:StateMatchesSlot parent-slot/S-probe-prefix:StateMatchesSlot"
CI_CONFIGS="$CI_CONFIGS replacement-holder/H"
BUG_CONFIGS="$BUG_CONFIGS replacement-holder/H-prefix:HolderScope"
BUG_CONFIGS="$BUG_CONFIGS observed-restore/BlindRollbackReset:RollbackRestoresPreDeploy
observed-restore/BlindUnsettledReset:UnsettledRetryNeverInvents
observed-restore/K1-prefix:DeclaredIsApplied observed-restore/K2:RollbackRestoresPreDeployStrict
observed-restore/L:UnsettledRetryNeverInvents
observed-restore/LL-prefix:RollbackRestoresPreDeploy
observed-restore/RX-prefix:RevertCompletes
observed-restore/Audit-prefix:RemovalKeepsLive
observed-restore/AuditRetry-prefix:DeclaredIsApplied"
# late-apply/CdkdLateApply.tla (#8098; SR: #8453; removals: #8464, #8493, #8509; DR: #8610; LV: #9108).
CI_CONFIGS="$CI_CONFIGS late-apply/LA late-apply/SR late-apply/DR late-apply/DR-add late-apply/LV"
BUG_CONFIGS="$BUG_CONFIGS late-apply/LA-prefix:RollbackRestores late-apply/LA-mark-prefix:RollbackRestores late-apply/LA-gate-prefix:RollbackRestores late-apply/LA-nomark-prefix:RollbackRestores late-apply/LA-confirm-prefix:RollbackRestores late-apply/SR-prefix:SettledShown late-apply/LA-removal-prefix:RollbackRestores late-apply/LA-detect-removal-prefix:RecordTruthful late-apply/LA-fwd-prefix:RollbackRestores late-apply/DR-prefix:RecordTruthful late-apply/DR-add-prefix:RecordTruthful late-apply/LV-prefix:RevertKeepsDeploy late-apply/LV-partial-prefix:RevertKeepsDeploy late-apply/LV-removal-cc-prefix:RevertKeepsRemoval"
# #9108 cases 2-4: the revert refuses a key AWS holds at the value the deploy sent.
CI_CONFIGS="$CI_CONFIGS late-apply/LV-sent late-apply/LV-removal-sent"
BUG_CONFIGS="$BUG_CONFIGS late-apply/LV-sent-prefix:RevertKeepsDeploy"
CI_CONFIGS="$CI_CONFIGS late-apply/LV-removal late-apply/LV-full late-apply/LV-full-refused"
BUG_CONFIGS="$BUG_CONFIGS late-apply/LV-removal-prefix:RevertKeepsRemoval late-apply/LV-full-none-prefix:RevertKeepsDeploy late-apply/LV-full-resend-prefix:OobRestoresAccepted late-apply/LV-full-force-prefix:UnsExplained late-apply/LV-full-refuse-prefix:RemovalRestorable"
# ecs-rollout-wait/CdkdEcsRolloutWait.tla (#9024, #9029).
CI_CONFIGS="$CI_CONFIGS ecs-rollout-wait/E"
BUG_CONFIGS="$BUG_CONFIGS ecs-rollout-wait/E-prefix:NoBrokenPassed ecs-rollout-wait/E-drain-prefix:DrainWaitedOut"

# managed-stack-settle/CdkdManagedStackSettle.tla (#8173).
CI_CONFIGS="$CI_CONFIGS managed-stack-settle/M"
BUG_CONFIGS="$BUG_CONFIGS managed-stack-settle/M-prefix:NoFailedStackRecorded"
# failed-create-recovery/CdkdFailedCreateRecovery.tla (#8179).
CI_CONFIGS="$CI_CONFIGS failed-create-recovery/F"
BUG_CONFIGS="$BUG_CONFIGS failed-create-recovery/F-prefix:NeverUntracked failed-create-recovery/F-older-prefix:NeverUntracked"
# sg-default-egress/CdkdSgDefaultEgress.tla (#8915, #8916).
CI_CONFIGS="$CI_CONFIGS sg-default-egress/E"
BUG_CONFIGS="$BUG_CONFIGS sg-default-egress/E-prefix:OnlyDeclaredEgress sg-default-egress/E-race-prefix:OnlyDeclaredEgress sg-default-egress/E-move-prefix:OnlyDeclaredEgress"
# secret-attachment/CdkdSecretAttachment.tla (#8349).
CI_CONFIGS="$CI_CONFIGS secret-attachment/A"
BUG_CONFIGS="$BUG_CONFIGS secret-attachment/A-prefix:SecretMatchesSurvivor secret-attachment/A-unread-prefix:SecretMatchesSurvivor"
# datasync-secret-move/CdkdDataSyncSecretMove.tla (#8907).
CI_CONFIGS="$CI_CONFIGS datasync-secret-move/M"
BUG_CONFIGS="$BUG_CONFIGS datasync-secret-move/M-hold-prefix:RevertCompletes datasync-secret-move/M-key-prefix:KeyRestored datasync-secret-move/M-deadkey-prefix:RevertCompletes"
# secret-slot/CdkdSecretSlot.tla (#8351).
CI_CONFIGS="$CI_CONFIGS secret-slot/S"
BUG_CONFIGS="$BUG_CONFIGS secret-slot/S-prefix:SlotMatchesSurvivor"
# inline-parent/CdkdInlineParent.tla (#8920).
CI_CONFIGS="$CI_CONFIGS inline-parent/I"
BUG_CONFIGS="$BUG_CONFIGS inline-parent/I-prefix:DeclaredIsThere inline-parent/I-parent-prefix:DeclaredIsThere inline-parent/I-any-prefix:NothingUndeclared inline-parent/I-recreate-prefix:RollbackEnds inline-parent/I-order-prefix:DeclaredIsThere"
# chosen-revert/CdkdChosenRevert.tla (#9789, #9815).
CI_CONFIGS="$CI_CONFIGS chosen-revert/C"
BUG_CONFIGS="$BUG_CONFIGS chosen-revert/C-prefix:HandRestorable chosen-revert/C-unnoted-prefix:RevertKeepsDeploy"
BUG_CONFIGS="$BUG_CONFIGS chosen-revert/C-filled-prefix:HandRestorable chosen-revert/C-dropped-prefix:RevertKeepsDeploy"
# rule-revert/CdkdRuleRevert.tla (#8391).
CI_CONFIGS="$CI_CONFIGS rule-revert/R rule-revert/L"
BUG_CONFIGS="$BUG_CONFIGS rule-revert/R-prefix:NoEmptySecret rule-revert/L-prefix:NoEmptySecret"
# orphan-reader/CdkdOrphanReader.tla (#8469, #8832, #8841, #9008).
CI_CONFIGS="$CI_CONFIGS orphan-reader/O"
BUG_CONFIGS="$BUG_CONFIGS orphan-reader/O-prefix:NoReaderOnDeletedCopy orphan-reader/O-ran-prefix:NoReaderOnDeletedCopy orphan-reader/O-seg-prefix:NoReaderOnDeletedCopy orphan-reader/O-keep-prefix:NoReaderOnDeletedCopy orphan-reader/O-cred-prefix:NoReaderOnDeletedKeepable orphan-reader/O-landed-prefix:NoLandedReaderOnDeletedCopy orphan-reader/O-held-prefix:NoHeldCopyDeleted orphan-reader/O-user-prefix:NoForeignStrip orphan-reader/O-reuse-prefix:NoLiveKeyDropped orphan-reader/O-third-prefix:NoSecondUnrecordedKey orphan-reader/O-unattributed-prefix:NoForeignDelete orphan-reader/O-unbound-prefix:NoLiveKeyDropped orphan-reader/O-journalhold-prefix:NoHeldCopyDeleted orphan-reader/O-stale-prefix:NoDeployOverStaleState orphan-reader/O-settle-prefix:NoHeldCopyDeleted orphan-reader/O-nojournal-prefix:NoHeldCopyDeleted orphan-reader/O-oldbinary-prefix:NoHeldCopyDeleted orphan-reader/O-rerun-prefix:NoHeldCopyDeleted"
# run-task-creds-teardown/CdkdRunTaskCredsTeardown.tla (#8421).
CI_CONFIGS="$CI_CONFIGS run-task-creds-teardown/R"
BUG_CONFIGS="$BUG_CONFIGS run-task-creds-teardown/R-prefix:NoStrandedFile run-task-creds-teardown/R-await-prefix:NoStrandedFile"
BUG_CONFIGS="$BUG_CONFIGS run-task-creds-teardown/R-guard-prefix:NoStrandedFile run-task-creds-teardown/R-start-prefix:NoLateStart"
# local-creds-guard/CdkdLocalCredsGuard.tla.
CI_CONFIGS="$CI_CONFIGS local-creds-guard/G"
BUG_CONFIGS="$BUG_CONFIGS local-creds-guard/G-prefix:NoStrandedFile local-creds-guard/G-start-prefix:NoStrandedFile"
# sibling-recapture/CdkdSiblingRecapture.tla (#8255).
CI_CONFIGS="$CI_CONFIGS sibling-recapture/R"
BUG_CONFIGS="$BUG_CONFIGS sibling-recapture/R-prefix:NoPhantomDrift sibling-recapture/R-rewrite-prefix:BaselineIsRead"
# wiring-lifetime/CdkdWiringLifetime.tla (#8401).
CI_CONFIGS="$CI_CONFIGS wiring-lifetime/W"
BUG_CONFIGS="$BUG_CONFIGS wiring-lifetime/W-prefix:MountedImpliesExists wiring-lifetime/W-order-prefix:MountedImpliesExists wiring-lifetime/W-keep-prefix:MountedImpliesExists"
BUG_CONFIGS="$BUG_CONFIGS wiring-lifetime/W-fwd-prefix:MountedImpliesExists wiring-lifetime/W-notice-prefix:NamedBeforeEnd"
# held-interrupt/CdkdHeldInterrupt.tla (#10004: the lock manager holds a signal while it holds a lock; H-prefix: nobody does).
CI_CONFIGS="$CI_CONFIGS held-interrupt/H"
BUG_CONFIGS="$BUG_CONFIGS held-interrupt/H-prefix:OneSignalLeavesNoLock"
# interrupt-latch/CdkdInterruptLatch.tla (#8860: the shared SIGINT handler armed at scope entry; L-prefix: armed at the first watch).
CI_CONFIGS="$CI_CONFIGS interrupt-latch/L"
BUG_CONFIGS="$BUG_CONFIGS interrupt-latch/L-prefix:LateWatchInterrupted"
# arming-identity/CdkdArmingIdentity.tla (#8463, #8477 on Cloud Control; A-window: the assumption off).
CI_CONFIGS="$CI_CONFIGS arming-identity/A arming-identity/A-cc"
BUG_CONFIGS="$BUG_CONFIGS arming-identity/A-prefix:ArmsOnlyDetected arming-identity/A-reread-prefix:ArmsOnlyDetected arming-identity/A-mappings-prefix:ArmsOnlyDetected arming-identity/A-window:ArmsOnlyDetected arming-identity/A-cc-prefix:ArmsOnlyDetected arming-identity/A-cc-flipped-prefix:ArmsOnlyDetected"
# destroy-holdback/CdkdDestroyHoldback.tla (#8756, recurrence of #5670).
CI_CONFIGS="$CI_CONFIGS destroy-holdback/H"
BUG_CONFIGS="$BUG_CONFIGS destroy-holdback/H-prefix:NoLostDependency"
# destroy-interrupt/CdkdDestroyInterrupt.tla (#9194, #9207, #9227, #9242; D-flush-only: no marker before the first delete; D-finish-clears: an abandoned delete unmarked at the end; R: a replacement's old delete; B: the automatic rollback's steps, B-step-only: a save per step with no marks; B-no-overlay: no revert keys unsettled; B-stale-mark: a refused revert's keys left unsettled, #9566; B-stop-mark: those a Ctrl-C left unrun; B-drop-sent: a sent and failed one's dropped; C: `cdkd rollback` settles what it re-created, #9464, C-pop-unsaved: popped over an unsaved settle, C-strip: the op stripped before its settle, C-unread: a re-run settling a restored copy it did not read, C-carried: a nested child's carried marker written back; C-since-restamp / C-since-keep: a marker-wide since gate, which the rollback's own later mark leaves stale and a removal flush keeping the old since defeats; C-keep-stamp: a re-delete keeping a held suspect's old stamp; C-no-stamp / C-no-stamp-settle: a copy re-created under its old id stamped nowhere in the journal, #9514; C-no-read: no read of the old id before an unstamped re-create, #9548; C-forward-read: the failed create's own same-id copy read as a re-create, #9548; C-rev: a completed reversal's settle across a re-run, #9452, C-rev-prefix: no reversal stamp).
CI_CONFIGS="$CI_CONFIGS destroy-interrupt/D destroy-interrupt/R destroy-interrupt/B destroy-interrupt/C destroy-interrupt/C-no-identity destroy-interrupt/C-rev"
BUG_CONFIGS="$BUG_CONFIGS destroy-interrupt/D-prefix:DeployConverges destroy-interrupt/D-flush-only:DeployConverges destroy-interrupt/D-finish-clears:DeployConverges destroy-interrupt/R-prefix:DeployConverges destroy-interrupt/B-prefix:DeployConverges destroy-interrupt/B-step-only:DeployConverges destroy-interrupt/B-no-overlay:DeployConverges destroy-interrupt/B-stale-mark:UnsentUnmarked destroy-interrupt/B-stop-mark:UnsentUnmarked destroy-interrupt/B-drop-sent:DeployConverges destroy-interrupt/C-prefix:NoStaleSuspect destroy-interrupt/C-pop-unsaved:NoStaleSuspect destroy-interrupt/C-strip:NoStaleSuspect destroy-interrupt/C-unread:GoneRecordStaysSuspect destroy-interrupt/C-carried:NoStaleSuspect destroy-interrupt/C-since-restamp:NoStaleSuspect destroy-interrupt/C-since-keep:GoneRecordStaysSuspect destroy-interrupt/C-keep-stamp:GoneRecordStaysSuspect destroy-interrupt/C-no-stamp:NoCreateOverLive destroy-interrupt/C-no-read:NoCreateOverLive destroy-interrupt/C-forward-read:RestoredByRollback destroy-interrupt/C-no-marker:OwnCopyRecognised destroy-interrupt/C-untag-first:OwnCopyRecognised destroy-interrupt/C-untag-saved:OwnCopyRecognised destroy-interrupt/C-adopt-any:RestoredByRollback destroy-interrupt/C-no-stamp-settle:NoStaleSuspect destroy-interrupt/C-rev-prefix:NoStaleSuspect"
# nested-detach/CdkdNestedDetach.tla (#9241; N-no-inert: no inert copy; N-no-complete: a copy live once its source is gone; N-no-mark: completing an unmarked copy; N-kill-window / N-partial-delete: no detachingTo mark on the sources; N-update-erases: a child UPDATE rewrites a marked source; N-delete-first: source before copy; N-no-refuse: no create refusal over a legacy record).
CI_CONFIGS="$CI_CONFIGS nested-detach/N"
BUG_CONFIGS="$BUG_CONFIGS nested-detach/N-prefix:NoAdoption nested-detach/N-no-inert:NoDeleteInUse nested-detach/N-no-complete:NoForeignDelete nested-detach/N-no-mark:NoForeignDelete nested-detach/N-kill-window:NoForeignDelete nested-detach/N-partial-delete:NoForeignDelete nested-detach/N-update-erases:NoForeignDelete nested-detach/N-delete-first:KeptNamed nested-detach/N-no-refuse:NoAdoption"
# kms-pending-deletion/CdkdKmsPendingDeletion.tla (#8786).
CI_CONFIGS="$CI_CONFIGS kms-pending-deletion/P"
BUG_CONFIGS="$BUG_CONFIGS kms-pending-deletion/P-prefix:NoSilentPending kms-pending-deletion/P-destroy-prefix:NoStuckDestroy"
# moved-id-revert/CdkdMovedIdRevert.tla (#9713).
CI_CONFIGS="$CI_CONFIGS moved-id-revert/V"
BUG_CONFIGS="$BUG_CONFIGS moved-id-revert/V-prefix:CommittedStays moved-id-revert/V-hold-prefix:RecordLive moved-id-revert/V-stamp-prefix:RecordLive"
# ecs-protection/CdkdEcsProtection.tla (#9123).
CI_CONFIGS="$CI_CONFIGS ecs-protection/E"
BUG_CONFIGS="$BUG_CONFIGS ecs-protection/E-prefix:NoStuckGroup ecs-protection/E-owner:NoStrippedProtection ecs-protection/E-task:NoKilledTask"
# failed-update-order/CdkdFailedUpdateOrder.tla.
CI_CONFIGS="$CI_CONFIGS failed-update-order/A"
BUG_CONFIGS="$BUG_CONFIGS failed-update-order/A-prefix:RevertSettles failed-update-order/A-once-prefix:AllRestored failed-update-order/A-park-prefix:AllRestored"
# ecs-cluster-tasks/CdkdEcsClusterTasks.tla (#10008).
CI_CONFIGS="$CI_CONFIGS ecs-cluster-tasks/C"
BUG_CONFIGS="$BUG_CONFIGS ecs-cluster-tasks/C-prefix:LeftOnlyForOthers"
# ecs-drain/CdkdEcsDrain.tla (#9128).
CI_CONFIGS="$CI_CONFIGS ecs-drain/D"
BUG_CONFIGS="$BUG_CONFIGS ecs-drain/D-prefix:NoStuckDrain"
# response-url/CdkdResponseUrl.tla (#9785).
CI_CONFIGS="$CI_CONFIGS response-url/U"
BUG_CONFIGS="$BUG_CONFIGS response-url/U-prefix:NoLostAnswer response-url/U-stop-first:NoLostAnswer response-url/U-placeholder:NoErasedAnswer"
# dependent-release/CdkdDependentRelease.tla (#9820, recurrence of #7874; W-always: the long budget for every refusal; W-named: once anything naming it went; W-9887-prefix: a wording no list holds, failed at once).
CI_CONFIGS="$CI_CONFIGS dependent-release/W"
BUG_CONFIGS="$BUG_CONFIGS dependent-release/W-prefix:NoLeftover dependent-release/W-9887-prefix:NoLeftover dependent-release/W-always:NoLongWaitOnStandingHold dependent-release/W-named:NoLongWaitOnStandingHold"
# deadline-retry/CdkdDeadlineRetry.tla (#8836).
CI_CONFIGS="$CI_CONFIGS deadline-retry/D deadline-retry/Elapsed"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/Elapsed-prefix:NoEarlyPollTimeout"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-prefix:NoAttemptAfterTimeout"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-unshared-final:NoGuardLeftStripped"
# #8837: provider loops stop at the deadline; cleanups keep going.
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-loops-prefix:NoPollAfterTimeout"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-cleanup-stopped:NoCleanupAbandoned"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-restore-stopped:NoChangeStranded"
# #9055: a delete outside any resource row has its own deadline.
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-own-scope-prefix:NoCopySendPastLimit"
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-throttle-prefix:NoCopyLeftOverThrottle"
# #9247: an awaited wait holds the process.
BUG_CONFIGS="$BUG_CONFIGS deadline-retry/D-unref-prefix:NoRunCutOff"
# superseded-entries/CdkdSupersededEntries.tla (#8842, #8977, #9244, #9331, #9390, #9393, #9676).
CI_CONFIGS="$CI_CONFIGS superseded-entries/E superseded-entries/E-minted"
CI_CONFIGS="$CI_CONFIGS superseded-entries/E-taken superseded-entries/E-renamed"
CI_CONFIGS="$CI_CONFIGS superseded-entries/E-kill superseded-entries/E-listed"
CI_CONFIGS="$CI_CONFIGS superseded-entries/E-early superseded-entries/E-destroy"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-prefix:NoForeignDelete superseded-entries/E-unrecorded:EveryCopyTracked"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-taken-prefix:NoEntryStuck"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-renamed-drop:NoRenamedCopyDropped"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-held-prefix:ForwardCopiesTracked"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-kill-prefix:ReadoptCopiesTracked"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-listed-prefix:EveryCopyTracked"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-early-prefix:EveryCopyTracked"
BUG_CONFIGS="$BUG_CONFIGS superseded-entries/E-destroy-prefix:DestroyLeavesNothing"
# create-over-leftover/CdkdCreateOverLeftover.tla (#8968, #9792, #9977).
CI_CONFIGS="$CI_CONFIGS create-over-leftover/C"
BUG_CONFIGS="$BUG_CONFIGS create-over-leftover/C-prefix:ResumeCompletes create-over-leftover/C-settle-prefix:NoLeftoverAfterSuccess create-over-leftover/C-holder-prefix:NoForeignDelete create-over-leftover/C-custom-prefix:NoLeftoverAfterSuccess create-over-leftover/C-custom-settle:MadeSurvives create-over-leftover/C-late-prefix:ResumeCompletes"
# expiry-checkpoint/CdkdExpiryCheckpoint.tla (#9977).
CI_CONFIGS="$CI_CONFIGS expiry-checkpoint/X"
BUG_CONFIGS="$BUG_CONFIGS expiry-checkpoint/X-prefix:NoCreateLost expiry-checkpoint/X-replace:NoCheckpointLeft expiry-checkpoint/X-record:NoRecordedDelete expiry-checkpoint/X-drop:NoReplayAfterCleanup"
# shared-create/CdkdSharedCreate.tla (#9709, #9720, #9727, #9983).
CI_CONFIGS="$CI_CONFIGS shared-create/N"
BUG_CONFIGS="$BUG_CONFIGS shared-create/N-prefix:RecordedIsLive shared-create/N-race-prefix:RecordedIsLive shared-create/N-tree-prefix:RecordedIsLive shared-create/N-types-prefix:RecordedIsLive shared-create/N-app-prefix:RecordedIsLive shared-create/N-gate-prefix:RecordedIsLive"
# created-replay/CdkdCreatedReplay.tla (#9344).
CI_CONFIGS="$CI_CONFIGS created-replay/R"
BUG_CONFIGS="$BUG_CONFIGS created-replay/R-prefix:NoResendOverOwn"
# lost-create-answer/CdkdLostCreateAnswer.tla (#9992).
CI_CONFIGS="$CI_CONFIGS lost-create-answer/L"
BUG_CONFIGS="$BUG_CONFIGS lost-create-answer/L-prefix:OwnNotRefused lost-create-answer/L-alike:HeldFirstNotAdopted"
# generated-name-order/CdkdGeneratedNameOrder.tla (#9017, #9133, #9704).
CI_CONFIGS="$CI_CONFIGS generated-name-order/N"
BUG_CONFIGS="$BUG_CONFIGS generated-name-order/N-strategy-prefix:FailsOnlyWhenTaken generated-name-order/N-slot-moved-prefix:RefusedCreateKeepsOld generated-name-order/N-prefix:RefusedCreateKeepsOld generated-name-order/N-order-prefix:RefusedCreateKeepsOld generated-name-order/N-holder-prefix:RefusedCreateKeepsOld generated-name-order/N-inuse-prefix:FailsOnlyWhenTaken generated-name-order/N-slot-prefix:FailsOnlyWhenTaken"
# create-intent/CdkdCreateIntent.tla (#9139).
CI_CONFIGS="$CI_CONFIGS create-intent/I"
BUG_CONFIGS="$BUG_CONFIGS create-intent/I-prefix:NoSilentLeak create-intent/I-cause-prefix:CauseNamed create-intent/I-warn-prefix:NoSilentLeak create-intent/I-rerun-prefix:NoSilentLeak"
# unfinished-nested-create/CdkdUnfinishedNestedCreate.tla (#9540).
CI_CONFIGS="$CI_CONFIGS unfinished-nested-create/NC"
BUG_CONFIGS="$BUG_CONFIGS unfinished-nested-create/NC-prefix:NothingForgotten unfinished-nested-create/NC-late-prefix:NothingForgotten unfinished-nested-create/NC-save-prefix:NothingForgotten unfinished-nested-create/NC-drop-prefix:NothingForgotten unfinished-nested-create/NC-stop-prefix:KeptSurvives unfinished-nested-create/NC-named-prefix:KeptSurvives unfinished-nested-create/NC-orphan-prefix:KeptSurvives unfinished-nested-create/NC-undo-prefix:RollbackOwn unfinished-nested-create/NC-seen-prefix:KeptSurvives unfinished-nested-create/NC-guard-prefix:KeptSurvives unfinished-nested-create/NC-except-prefix:PolicyKept"
# unfinished-child/CdkdUnfinishedChild.tla (#9311, #9501).
CI_CONFIGS="$CI_CONFIGS unfinished-child/UC"
BUG_CONFIGS="$BUG_CONFIGS unfinished-child/UC-prefix:SuccessIsDeployed unfinished-child/UC-left-prefix:SuccessIsDeployed unfinished-child/UC-plain-prefix:SuccessIsDeployed unfinished-child/UC-clean-prefix:RevertedIsFinished unfinished-child/UC-strip-prefix:KeepsLaterChange unfinished-child/UC-mark-prefix:SuccessIsDeployed"
# nested-tags-revert/CdkdNestedTagsRevert.tla (#9538).
CI_CONFIGS="$CI_CONFIGS nested-tags-revert/NT"
BUG_CONFIGS="$BUG_CONFIGS nested-tags-revert/NT-prefix:TaggedAfterSuccess nested-tags-revert/NT-kill-prefix:TaggedAfterSuccess nested-tags-revert/NT-drop-prefix:TaggedAfterSuccess"
# unsent-update/CdkdUnsentUpdate.tla (#9195).
CI_CONFIGS="$CI_CONFIGS unsent-update/U"
BUG_CONFIGS="$BUG_CONFIGS unsent-update/U-prefix:RecordTruthful unsent-update/U-refused-prefix:RevertRestores unsent-update/U-resend-prefix:RevertRestores unsent-update/U-strip-prefix:NeverSilent"
# create-slot/CdkdCreateSlot.tla (#9005; C-race: the assumption off).
CI_CONFIGS="$CI_CONFIGS create-slot/C"
BUG_CONFIGS="$BUG_CONFIGS create-slot/C-prefix:NoRefusedCreate create-slot/C-slot-only:NoRefusedCreate create-slot/C-list-only:NoRefusedCreate create-slot/C-race:NoRefusedCreate"
# unread-removal/CdkdUnreadRemoval.tla (#9041).
CI_CONFIGS="$CI_CONFIGS unread-removal/U"
BUG_CONFIGS="$BUG_CONFIGS unread-removal/U-prefix:RecordedTurnsOff unread-removal/U-prefix-marks:LeavesUnowned"
# list-entry-removal/CdkdListEntryRemoval.tla (#9761).
CI_CONFIGS="$CI_CONFIGS list-entry-removal/E"
BUG_CONFIGS="$BUG_CONFIGS list-entry-removal/E-prefix:SuccessIsDeployed list-entry-removal/E-recorded:SuccessIsDeployed list-entry-removal/E-revert:SuccessIsDeployed"
# pending-id-add/CdkdPendingIdAdd.tla (#9372).
CI_CONFIGS="$CI_CONFIGS pending-id-add/P"
BUG_CONFIGS="$BUG_CONFIGS pending-id-add/P-prefix:RecordIsLive"
# force-quit-update/CdkdForceQuitUpdate.tla (#9940).
CI_CONFIGS="$CI_CONFIGS force-quit-update/Q"
BUG_CONFIGS="$BUG_CONFIGS force-quit-update/Q-note-prefix:SuccessIsDeployed force-quit-update/Q-wait-prefix:NeverRefused"
# busy-call/CdkdBusyCall.tla (#9924, #9927, #9994, #10014).
CI_CONFIGS="$CI_CONFIGS busy-call/B busy-call/B-create"
BUG_CONFIGS="$BUG_CONFIGS busy-call/B-prefix:BusyNeverFails busy-call/B-create-prefix:BusyNeverFails busy-call/B-create-long:BusyNeverFails"
# endpoint-change/CdkdEndpointChange.tla (#9367).
CI_CONFIGS="$CI_CONFIGS endpoint-change/E"
BUG_CONFIGS="$BUG_CONFIGS endpoint-change/E-prefix:OthersRestored endpoint-change/E-wait-prefix:OthersRestored"
# throttled-destroy/CdkdThrottledDestroy.tla (#9576, #9612: L).
CI_CONFIGS="$CI_CONFIGS throttled-destroy/D throttled-destroy/L"
BUG_CONFIGS="$BUG_CONFIGS throttled-destroy/D-prefix:NoThrottledOut throttled-destroy/D-deaf:NoSendAfterInterrupt"
# lattice-target-drain/CdkdLatticeDrain.tla (#9083).
CI_CONFIGS="$CI_CONFIGS lattice-target-drain/D"
BUG_CONFIGS="$BUG_CONFIGS lattice-target-drain/D-prefix:AppliedIsTrue lattice-target-drain/D-prefix-noop:NoFalseNoop lattice-target-drain/D-prefix-draining:AppliedIsTrue lattice-target-drain/D-prefix-delete:NoStuckDelete"
# state-destroy-order/CdkdStateDestroyOrder.tla (#9137).
CI_CONFIGS="$CI_CONFIGS state-destroy-order/S state-destroy-order/U"
BUG_CONFIGS="$BUG_CONFIGS state-destroy-order/S-prefix:AllNamedDestroyed"
# drift-revert-order/CdkdDriftRevertOrder.tla (#9847).
CI_CONFIGS="$CI_CONFIGS drift-revert-order/V"
BUG_CONFIGS="$BUG_CONFIGS drift-revert-order/V-prefix:OneRunReverts"
# recorded-cycle/CdkdRecordedCycle.tla (#9519).
CI_CONFIGS="$CI_CONFIGS recorded-cycle/RC"
BUG_CONFIGS="$BUG_CONFIGS recorded-cycle/RC-prefix:NeverRefused"
# declared-destroy-order/CdkdDeclaredDestroyOrder.tla (#9975).
CI_CONFIGS="$CI_CONFIGS declared-destroy-order/DD"
BUG_CONFIGS="$BUG_CONFIGS declared-destroy-order/DD-prefix:DeclaredOrder"
# destroy-consumer-recheck/CdkdDestroyConsumerRecheck.tla (#9169).
CI_CONFIGS="$CI_CONFIGS destroy-consumer-recheck/R"
BUG_CONFIGS="$BUG_CONFIGS destroy-consumer-recheck/R-prefix:NoImportedProducerDestroyed destroy-consumer-recheck/R-orphans-prefix:NoUnlistedOrphanDropped destroy-consumer-recheck/R-empty-prefix:NoImportedProducerDestroyed"
# create-interval/CdkdCreateInterval.tla (#9027; I-foreign: the assumption off).
CI_CONFIGS="$CI_CONFIGS create-interval/I"
BUG_CONFIGS="$BUG_CONFIGS create-interval/I-prefix:NoRefusedCreate create-interval/I-split-prefix:NoRefusedCreate create-interval/I-late-prefix:NoRefusedCreate create-interval/I-foreign:NoRefusedCreate"
# reverted-version/CdkdRevertedVersion.tla (#9140; RV-assumed: no proof of the content; RV-keep: the record keeps the earlier version; RV-rebuilt: an update without a version drops the claim).
CI_CONFIGS="$CI_CONFIGS reverted-version/RV"
BUG_CONFIGS="$BUG_CONFIGS reverted-version/RV-prefix:UnmovedReaderKept reverted-version/RV-assumed:KeptReaderSameContent reverted-version/RV-keep:NewReaderCurrent reverted-version/RV-rebuilt:UnmovedReaderKept"
# ledger-entry/CdkdLedgerEntry.tla (#9145).
CI_CONFIGS="$CI_CONFIGS ledger-entry/E"
BUG_CONFIGS="$BUG_CONFIGS ledger-entry/E-prefix:KeptMeansLeft ledger-entry/E-find-prefix:KeptMeansLeft ledger-entry/E-replace-prefix:NoUntracked ledger-entry/E-id-prefix:NoUntracked ledger-entry/E-overwrite-prefix:NoUntracked ledger-entry/E-refused-prefix:NoUntracked ledger-entry/E-newest-prefix:NoUntracked"
# export-index-removal/CdkdExportIndexRemoval.tla (#9202; K-overlap: a known limit).
CI_CONFIGS="$CI_CONFIGS export-index-removal/E export-index-removal/K"
# in-run-consumer-order/CdkdInRunConsumerOrder.tla (#9250).
CI_CONFIGS="$CI_CONFIGS in-run-consumer-order/O"
BUG_CONFIGS="$BUG_CONFIGS in-run-consumer-order/O-prefix:NoStaleImport"
BUG_CONFIGS="$BUG_CONFIGS in-run-consumer-order/O-hold-prefix:NoDanglingImport"
# nested-cleanup-order/CdkdNestedCleanupOrder.tla (#9633).
CI_CONFIGS="$CI_CONFIGS nested-cleanup-order/O"
BUG_CONFIGS="$BUG_CONFIGS nested-cleanup-order/O-prefix:NothingKept"
# events-index/CdkdEventsIndex.tla (#9293).
CI_CONFIGS="$CI_CONFIGS events-index/E"
# export-index-region/CdkdExportIndexRegion.tla (#9249; R-none-prefix: before #5176).
CI_CONFIGS="$CI_CONFIGS export-index-region/R"
BUG_CONFIGS="$BUG_CONFIGS export-index-region/R-prefix:BindsOwnRegion export-index-region/R-none-prefix:BindsOwnRegion"
BUG_CONFIGS="$BUG_CONFIGS events-index/E-prefix:EveryRunListed"
BUG_CONFIGS="$BUG_CONFIGS export-index-removal/E-prefix:NoSilentStaleEntry export-index-removal/K-after-prefix:NoSilentStaleEntry export-index-removal/E-first-only:NoSilentStaleEntry export-index-removal/E-rewrite:NoSilentStaleEntry export-index-removal/E-guard:NoSilentStaleEntry export-index-removal/K-overlap:NoSilentStaleEntry"
# import-destroy-race/CdkdImportDestroyRace.tla (#9203; I-lock-only, I-concurrent, I-skip-listed: weaker checks;
# #9308: the producer deploy, D-mark-after and D-renew-drops: wrong orderings).
CI_CONFIGS="$CI_CONFIGS import-destroy-race/I import-destroy-race/D"
# #9724: a producer scan after its consumer inlined the imported value.
CI_CONFIGS="$CI_CONFIGS import-destroy-race/R-deploy import-destroy-race/R-destroy"
BUG_CONFIGS="$BUG_CONFIGS import-destroy-race/R-prefix:ScanMatchesReads"
BUG_CONFIGS="$BUG_CONFIGS import-destroy-race/D-prefix:NoImportOfRetiredExport import-destroy-race/D-mark-after:NoImportOfRetiredExport import-destroy-race/D-renew-drops:NoImportOfRetiredExport"
BUG_CONFIGS="$BUG_CONFIGS import-destroy-race/I-prefix:NoImportOfDestroyedProducer import-destroy-race/I-lock-only:NoImportOfDestroyedProducer import-destroy-race/I-concurrent:NoImportOfDestroyedProducer import-destroy-race/I-skip-listed:NoImportOfDestroyedProducer"

module_for() {
  case "$1" in
    cognito-removals) echo CdkdCognitoRemovals.tla ;;
    lock) echo CdkdLock.tla ;;
    journal) echo CdkdJournal.tla ;;
    dag) echo MC.tla ;;
    traits) echo CdkdTraits.tla ;;
    rollback-order) echo CdkdRollbackOrder.tla ;;
    observed-restore) echo CdkdObservedRestore.tla ;;
    create-settle) echo CdkdCreateSettle.tla ;;
    create-slot) echo CdkdCreateSlot.tla ;;
    create-interval) echo CdkdCreateInterval.tla ;;
    cc-create-budget) echo CdkdCcCreateBudget.tla ;;
    delete-in-flight) echo CdkdDeleteInFlight.tla ;;
    esm-residue) echo CdkdEsmResidue.tla ;;
    global-table-capacity) echo CdkdGlobalTableCapacity.tla ;;
    replica-scaling) echo CdkdReplicaScaling.tla ;;
    remnant-settle) echo CdkdRemnantSettle.tla ;;
    table-tags) echo CdkdTableTags.tla ;;
    reboot-busy) echo CdkdRebootBusy.tla ;;
    late-default) echo CdkdLateDefault.tla ;;
    late-supplier) echo CdkdLateSupplier.tla ;;
    pool-default) echo CdkdPoolDefault.tla ;;
    sibling-derived) echo CdkdSiblingDerived.tla ;;
    late-fill) echo CdkdLateFill.tla ;;
    late-role-refusal) echo CdkdLateRoleRefusal.tla ;;
    late-approval) echo CdkdLateApproval.tla ;;
    nat-clear) echo CdkdNatClear.tla ;;
    cc-delete-settle) echo CdkdCcDeleteSettle.tla ;;
    cc-update-settle) echo CdkdCcUpdateSettle.tla ;;
    parent-slot) echo CdkdParentSlot.tla ;;
    sibling-recapture) echo CdkdSiblingRecapture.tla ;;
    replacement-holder) echo CdkdReplacementHolder.tla ;;
    retained-reference) echo CdkdRetainedReference.tla ;;
    segments) echo CdkdSegments.tla ;;
    stale-update) echo CdkdStaleUpdate.tla ;;
    held-copies) echo CdkdHeldCopies.tla ;;
    live-identity) echo CdkdLiveIdentity.tla ;;
    late-apply) echo CdkdLateApply.tla ;;
    ecs-rollout-wait) echo CdkdEcsRolloutWait.tla ;;
    managed-stack-settle) echo CdkdManagedStackSettle.tla ;;
    failed-create-recovery) echo CdkdFailedCreateRecovery.tla ;;
    topic-recreate) echo CdkdTopicRecreate.tla ;;
    in-update-replace) echo CdkdInUpdateReplace.tla ;;
    lost-child-readers) echo CdkdLostChildReaders.tla ;;
    lost-resolvers) echo CdkdLostResolvers.tla ;;
    migrate-nested-outputs) echo CdkdMigrateNestedOutputs.tla ;;
    output-preview) echo CdkdOutputPreview.tla ;;
    regenerated-secret) echo CdkdRegeneratedSecret.tla ;;
    band-recreate) echo CdkdBandRecreate.tla ;;
    gc-scan) echo CdkdGcScan.tla ;;
    failed-update-revert) echo CdkdFailedUpdateRevert.tla ;;
    secret-attachment) echo CdkdSecretAttachment.tla ;;
    datasync-secret-move) echo CdkdDataSyncSecretMove.tla ;;
    sg-default-egress) echo CdkdSgDefaultEgress.tla ;;
    secret-slot) echo CdkdSecretSlot.tla ;;
    inline-parent) echo CdkdInlineParent.tla ;;
    chosen-revert) echo CdkdChosenRevert.tla ;;
    rule-revert) echo CdkdRuleRevert.tla ;;
    orphan-reader) echo CdkdOrphanReader.tla ;;
    run-task-creds-teardown) echo CdkdRunTaskCredsTeardown.tla ;;
    local-creds-guard) echo CdkdLocalCredsGuard.tla ;;
    wiring-lifetime) echo CdkdWiringLifetime.tla ;;
    held-interrupt) echo CdkdHeldInterrupt.tla ;;
    interrupt-latch) echo CdkdInterruptLatch.tla ;;
    arming-identity) echo CdkdArmingIdentity.tla ;;
    destroy-holdback) echo CdkdDestroyHoldback.tla ;;
    destroy-interrupt) echo CdkdDestroyInterrupt.tla ;;
    nested-detach) echo CdkdNestedDetach.tla ;;
    moved-id-revert) echo CdkdMovedIdRevert.tla ;;
    kms-pending-deletion) echo CdkdKmsPendingDeletion.tla ;;
    failed-update-order) echo CdkdFailedUpdateOrder.tla ;;
    ecs-cluster-tasks) echo CdkdEcsClusterTasks.tla ;;
    ecs-drain) echo CdkdEcsDrain.tla ;;
    ecs-protection) echo CdkdEcsProtection.tla ;;
    response-url) echo CdkdResponseUrl.tla ;;
    dependent-release) echo CdkdDependentRelease.tla ;;
    deadline-retry) echo CdkdDeadlineRetry.tla ;;
    superseded-entries) echo CdkdSupersededEntries.tla ;;
    kept-creates) echo CdkdKeptCreates.tla ;;
    finish-segment) echo CdkdFinishSegment.tla ;;
    moved-id-cleanup) echo CdkdMovedIdCleanup.tla ;;
    retained-copies) echo CdkdRetainedCopies.tla ;;
    repoint-plan) echo CdkdRepointPlan.tla ;;
    queued-reader-hold) echo CdkdQueuedReaderHold.tla ;;
    capture-baseline) echo CdkdCaptureBaseline.tla ;;
    create-over-leftover) echo CdkdCreateOverLeftover.tla ;;
    expiry-checkpoint) echo CdkdExpiryCheckpoint.tla ;;
    shared-create) echo CdkdSharedCreate.tla ;;
    created-replay) echo CdkdCreatedReplay.tla ;;
    lost-create-answer) echo CdkdLostCreateAnswer.tla ;;
    generated-name-order) echo CdkdGeneratedNameOrder.tla ;;
    create-intent) echo CdkdCreateIntent.tla ;;
    unfinished-child) echo CdkdUnfinishedChild.tla ;;
    unfinished-nested-create) echo CdkdUnfinishedNestedCreate.tla ;;
    nested-tags-revert) echo CdkdNestedTagsRevert.tla ;;
    unsent-update) echo CdkdUnsentUpdate.tla ;;
    unread-removal) echo CdkdUnreadRemoval.tla ;;
    list-entry-removal) echo CdkdListEntryRemoval.tla ;;
    lattice-target-drain) echo CdkdLatticeDrain.tla ;;
    throttled-destroy) echo CdkdThrottledDestroy.tla ;;
    force-quit-update) echo CdkdForceQuitUpdate.tla ;;
    busy-call) echo CdkdBusyCall.tla ;;
    endpoint-change) echo CdkdEndpointChange.tla ;;
    pending-id-add) echo CdkdPendingIdAdd.tla ;;
    reverted-version) echo CdkdRevertedVersion.tla ;;
    ledger-entry) echo CdkdLedgerEntry.tla ;;
    state-destroy-order) echo MC.tla ;;
    destroy-consumer-recheck) echo CdkdDestroyConsumerRecheck.tla ;;
    fsx-route-ownership) echo CdkdFsxRouteOwnership.tla ;;
    drift-revert-order) echo CdkdDriftRevertOrder.tla ;;
    recorded-cycle) echo CdkdRecordedCycle.tla ;;
    declared-destroy-order) echo CdkdDeclaredDestroyOrder.tla ;;
    export-index-removal) echo CdkdExportIndexRemoval.tla ;;
    export-index-region) echo CdkdExportIndexRegion.tla ;;
    import-destroy-race) echo CdkdImportDestroyRace.tla ;;
    events-index) echo CdkdEventsIndex.tla ;;
    in-run-consumer-order) echo CdkdInRunConsumerOrder.tla ;;
    nested-cleanup-order) echo CdkdNestedCleanupOrder.tla ;;
    *) echo "unknown model directory: $1" >&2; return 1 ;;
  esac
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch() {
  if [ -f "$JAR" ] && [ "$(sha256 "$JAR")" = "$TLA_SHA256" ]; then return 0; fi
  mkdir -p "$(dirname "$JAR")"
  curl -fsSL -o "$JAR.part" \
    "https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar"
  got="$(sha256 "$JAR.part")"
  if [ "$got" != "$TLA_SHA256" ]; then
    rm -f "$JAR.part"
    echo "tla2tools.jar v${TLA_VERSION}: sha256 $got, expected $TLA_SHA256" >&2
    return 1
  fi
  mv "$JAR.part" "$JAR"
}

# tlc <dir> <config file> <module file> [extra TLC args]
tlc() {
  local dir=$1 cfg=$2 mod=$3; shift 3
  fetch
  local java=${TLA_JAVA:-}
  if [ -z "$java" ] && command -v java >/dev/null 2>&1 && java -version >/dev/null 2>&1; then
    java=java
  fi
  local meta
  meta="$(mktemp -d "${TMPDIR:-/tmp}/tlc-meta.XXXXXX")"
  local rc=0
  if [ -n "$java" ]; then
    (cd "$dir" && "$java" -XX:+UseParallelGC -cp "$JAR" tlc2.TLC -workers "${TLC_WORKERS:-2}" \
      -metadir "$meta" "$@" -config "$cfg" "$mod") || rc=$?
  else
    docker run --rm -v "$dir":/w -v "$JAR":/tools/tla2tools.jar:ro -w /w \
      eclipse-temurin:21-jre java -XX:+UseParallelGC -cp /tools/tla2tools.jar \
      tlc2.TLC -workers "${TLC_WORKERS:-2}" -metadir /tmp/tlc-meta "$@" -config "$cfg" "$mod" || rc=$?
  fi
  rm -rf "$meta"
  return "$rc"
}

# run_cfg lock/A -> TLC output on stdout, TLC's exit code
run_cfg() {
  local model=${1%%/*} name=${1#*/}
  local mod
  mod="$(module_for "$model")"
  # The lock and journal models end in terminal states by design; only the
  # DAG model (with fairness and a Done self-loop) checks for deadlock.
  local extra=()
  [ "$model" = dag ] || extra=(-deadlock)
  # `${a[@]+...}`: bash 3.2 under `set -u` calls an empty array unbound.
  tlc "$HERE/$model" "$name.cfg" "$mod" ${extra[@]+"${extra[@]}"}
}

expect_all() {
  local want=$1; shift
  local failed=0 entry cfg inv out start secs
  for entry in "$@"; do
    cfg=${entry%%:*} inv=${entry#*:}
    start=$(date +%s)
    out="$(run_cfg "$cfg" 2>&1)" || true
    secs=$(( $(date +%s) - start ))
    if [ "$want" = hold ] && printf '%s\n' "$out" | grep -q '^Model checking completed. No error has been found.'; then
      printf 'ok    %-12s %3ss  %s\n' "$cfg" "$secs" "$(printf '%s\n' "$out" | grep 'distinct states found' | tail -1)"
    elif [ "$want" = violate ] && printf '%s\n' "$out" | grep -qx "Error: Invariant $inv is violated."; then
      printf 'ok    %-12s %3ss  %s\n' "$cfg" "$secs" "$(printf '%s\n' "$out" | grep -m1 -E '^Error: ')"
    else
      printf 'FAIL  %-12s %3ss  expected: %s\n' "$cfg" "$secs" "$want"
      printf '%s\n' "$out" | sed 's/^/    | /'
      failed=1
    fi
  done
  return "$failed"
}

trace() {
  local dir=${1:?usage: run.sh trace <dir holding TraceData.tla>}
  dir="$(cd "$dir" && pwd)"
  # Every expected trace must be there: a missing one is a failure, never a pass.
  local need
  for need in TraceData.tla journal/TraceData.tla journal-mbt/TraceData.tla; do
    if [ ! -f "$dir/$need" ]; then
      echo "trace validation FAILED: $dir/$need is missing (lock-trace, journal-trace and journal-mbt record them)" >&2
      return 1
    fi
  done
  # The journal's traces: journal-trace.test.ts (kill -9 at random steps) and
  # journal-mbt.test.ts (the MBT replays).
  local sub
  for sub in journal journal-mbt; do
    cp "$HERE/journal/CdkdJournal.tla" "$HERE/journal/CdkdJournalTrace.tla" "$HERE/journal/CdkdJournalTrace.cfg" "$dir/$sub/"
    local jout jrc=0
    jout="$(tlc "$dir/$sub" CdkdJournalTrace.cfg CdkdJournalTrace.tla 2>&1)" || jrc=$?
    printf '%s\n' "$jout"
    if [ "$jrc" -ne 0 ] || ! printf '%s\n' "$jout" | grep -q '^Model checking completed. No error has been found.'; then
      echo "trace validation FAILED: a recorded $sub trace is not a behavior of CdkdJournal" >&2
      return 1
    fi
  done
  cp "$HERE/lock/CdkdLock.tla" "$HERE/lock/CdkdLockTrace.tla" "$HERE/lock/CdkdLockTrace.cfg" "$dir/"
  local out rc=0
  # Deadlock checking stays ON: a trace event no CdkdLock action explains
  # leaves the trace spec with no successor, which TLC reports as a deadlock.
  out="$(tlc "$dir" CdkdLockTrace.cfg CdkdLockTrace.tla 2>&1)" || rc=$?
  printf '%s\n' "$out"
  if [ "$rc" -ne 0 ] || ! printf '%s\n' "$out" | grep -q '^Model checking completed. No error has been found.'; then
    echo "trace validation FAILED: a recorded trace is not a behavior of CdkdLock" >&2
    return 1
  fi
}

# Model-based testing (README.md, "Model-based testing"): the models whose
# traces the MBT tests replay on the real code, and the CI config whose state
# graph each one's coverage sample is drawn from. Its witnesses are every
# `-prefix` config of the model in BUG_CONFIGS.
MBT_MODELS="journal segments traits dag"
# The dag model is replayed for its save-chain tail only (#7700): its witnesses are these.
MBT_DAG_WITNESSES="S10-prefix"
mbt_coverage_config() {
  case "$1" in
    journal) echo P5 ;;      # NextD: deploys, rollbacks, destroys, kills, a failing delete
    segments) echo S-7746 ;;
    traits) echo R-7632 ;;   # R with the read-side refusal enabled: every trait
    dag) echo S10 S10w ;;    # the success path's tail, without and with the post-create window
    *) echo "no MBT for model: $1" >&2; return 1 ;;
  esac
}
FIXTURES="$HERE/../../tests/fixtures/tla-mbt"

# mbt_raw <model> <dir>: TLC's witness traces and coverage graph into <dir>.
mbt_raw() {
  local model=$1 raw=$2 mod entry cfg inv out
  mod="$(module_for "$model")"
  for entry in $BUG_CONFIGS; do
    cfg=${entry%%:*} inv=${entry#*:}
    case "$cfg" in "$model"/*-prefix) ;; *) continue ;; esac
    if [ "$model" = dag ]; then case " $MBT_DAG_WITNESSES " in *" ${cfg#*/} "*) ;; *) continue ;; esac; fi
    # One worker: the BFS counterexample is then the same on every run.
    local dl=-deadlock
    [ "$model" = dag ] && dl=""
    out="$(TLC_WORKERS=1 tlc "$HERE/$model" "${cfg#*/}.cfg" "$mod" $dl -tool -fp 0 2>&1)" || true
    if ! printf '%s\n' "$out" | grep -qx "Invariant $inv is violated."; then
      printf '%s\n' "$out" >&2
      echo "mbt: $cfg did not violate $inv" >&2
      return 1
    fi
    printf '%s\n' "$out" > "$raw/${cfg#*/}.witness.out"
  done
  local dl=-deadlock
  [ "$model" = dag ] && dl=""
  for cfg in $(mbt_coverage_config "$model"); do
    local dump=".mbt-$cfg.dot"
    if ! out="$(tlc "$HERE/$model" "$cfg.cfg" "$mod" $dl -fp 0 -dump dot,actionlabels "$dump" 2>&1)" ||
      ! printf '%s\n' "$out" | grep -q '^Model checking completed. No error has been found.'; then
      printf '%s\n' "$out" >&2
      rm -f "$HERE/$model/$dump" "$HERE/$model/.mbt-${cfg}_liveness.dot"
      return 1
    fi
    mv "$HERE/$model/$dump" "$raw/$cfg.graph.dot"
    rm -f "$HERE/$model/.mbt-${cfg}_liveness.dot"
  done
}

# mbt <model|all> [check]: regenerate tests/fixtures/tla-mbt/<model>.json, or
# with `check`, fail when the committed file differs from a regenerated one.
mbt() {
  local which=${1:?usage: run.sh mbt <model|all> [check]} mode=${2:-write} models model raw failed=0
  if [ "$which" = all ]; then models=$MBT_MODELS; else models=$which; fi
  mkdir -p "$FIXTURES"
  for model in $models; do
    mbt_coverage_config "$model" >/dev/null
    raw="$(mktemp -d "${TMPDIR:-/tmp}/tla-mbt.XXXXXX")"
    mbt_raw "$model" "$raw"
    node --experimental-strip-types "$HERE/../../scripts/tla-mbt.ts" "$model" "$raw" > "$raw/out.json"
    if [ "$mode" = check ]; then
      if ! cmp -s "$raw/out.json" "$FIXTURES/$model.json"; then
        echo "mbt: tests/fixtures/tla-mbt/$model.json is stale; run specs/tla/run.sh mbt $model" >&2
        diff "$FIXTURES/$model.json" "$raw/out.json" | head -40 >&2 || true
        failed=1
      else
        echo "ok    mbt $model"
      fi
    else
      mv "$raw/out.json" "$FIXTURES/$model.json"
      echo "wrote tests/fixtures/tla-mbt/$model.json"
    fi
    rm -rf "$raw"
  done
  return "$failed"
}

# CI splits `ci` across parallel jobs: `run.sh ci <i>/<n>`. Part i (i < n)
# checks the i-th model of CI_SPLIT_MODELS, and part n every other model, so
# the parts cover CI_CONFIGS whatever is added to it. n must be one more than
# the models listed, so a matrix that drops a part is refused, not left short.
CI_SPLIT_MODELS="rollback-order lock repoint-plan finish-segment"

ci_configs() {
  local sel=${1:-} split i n entry model m hit
  [ -n "$sel" ] || { printf '%s\n' $CI_CONFIGS; return; }
  read -r -a split <<<"$CI_SPLIT_MODELS"
  i=${sel%%/*} n=${sel#*/}
  if ! [[ "$sel" =~ ^[0-9]+/[0-9]+$ ]] || [ "$n" -ne $((${#split[@]} + 1)) ] || [ "$i" -lt 1 ] || [ "$i" -gt "$n" ]; then
    echo "usage: run.sh ci [<i>/<n>], n = $((${#split[@]} + 1)) (one part per CI_SPLIT_MODELS entry, plus the rest)" >&2
    return 64
  fi
  for entry in $CI_CONFIGS; do
    model=${entry%%/*} hit=no
    for m in "${split[@]}"; do [ "$m" = "$model" ] && hit=yes; done
    if [ "$i" -lt "$n" ]; then
      [ "$model" = "${split[$((i - 1))]}" ] || continue
    else
      [ "$hit" = no ] || continue
    fi
    printf '%s\n' "$entry"
  done
}

case "${1:-}" in
  fetch) fetch ;;
  mbt) mbt "${2:-}" "${3:-}" ;;
  ci)
    # Assigned first, so a refused selector stops the script under `set -e`; an
    # empty selection (a CI_SPLIT_MODELS entry with no config) is refused
    # rather than passing green.
    configs="$(ci_configs "${2:-}")"
    [ -n "$configs" ] || { echo "run.sh ci ${2:-}: no config selected" >&2; exit 64; }
    expect_all hold $configs ;;
  bugs) expect_all violate $BUG_CONFIGS ;;
  one) run_cfg "${2:?usage: run.sh one <model>/<config>}" ;;
  trace) trace "${2:-}" ;;
  *) sed -n '2,11p' "$0" >&2; exit 64 ;;
esac
