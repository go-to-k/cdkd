#!/usr/bin/env bash
# verify.sh - cdkd secrets-dynamic-ref integ.
#
# Failure-seeking test for CloudFormation DYNAMIC REFERENCES
# (`{{resolve:secretsmanager:...}}` / `{{resolve:ssm:...}}`). cdkd resolves
# these itself in `resolveDynamicReferences`
# (src/deployment/intrinsic-resolver/dynamic-refs.ts) BEFORE the property reaches
# the provider, so AWS never sees the literal token.
#
# The fixture deploys:
#   - a SecretsManager secret with a KNOWN JSON value
#     ({"username":"cdkd-user","password":"cdkd-known-pw-123","pin":"q7"} -- `pin` is the
#     two-character secret of issue #2516)
#   - an SSM String parameter with a KNOWN value (cdkd-known-ssm-value)
#   - a consumer Lambda whose ENV VARS are literal {{resolve:...}} strings
#
# ...plus, created OUT OF BAND by this script (CloudFormation cannot create
# one), an SSM SecureString parameter the Lambda references through the PLAIN
# `{{resolve:ssm:...}}` form. That reference decrypts to a real secret, so
# issue #1901 requires it to be persisted as its expression while the String
# parameter beside it stays RESOLVED — the two together are what force the
# decision to be made on the parameter's TYPE rather than on the spelling.
#
# After deploy we read GetFunctionConfiguration and assert each env var
# carries the RESOLVED value rather than the literal {{resolve:...}} token.
# If a reference stays literal or resolves to the wrong value, the test FAILS
# with specifics.
#
# Phase 1d (issue #1914) then drives `cdkd drift` over the same stack: state
# holds the {{resolve:...}} expressions while AWS holds the resolved plaintext,
# so the command has to re-resolve for its comparison and for `--revert`'s
# provider call while persisting and printing only the expression. Phase 1e
# covers the standalone rollback.
#
# Phase 2 (CDKD_TEST_REMOVAL=true, issue #1160 secretsmanager batch) then
# drops the secret's Description + KmsKeyId from the template and asserts the
# live secret RETAINS both baseline values: CloudFormation keeps them on
# removal (issue #5004 A/B) and UpdateSecret merges absent input fields, so
# cdkd sends no reset. Phase 3 destroys.
#
# SECURITY: secret-derived values are NEVER printed. Assertions compare
# against a masked representation; only PASS/FAIL + a masked snippet is shown.
#
# Dynamic-reference forms exercised (and which cdkd supports):
#   - secretsmanager :SecretString:<jsonkey>            (JSON-key form)   SUPPORTED
#   - secretsmanager :SecretString  (no key)            (whole secret)    SUPPORTED
#   - secretsmanager :SecretString:<jsonkey>:AWSCURRENT (version-stage)   SUPPORTED
#   - ssm:<name>            (String param)              (plaintext param) SUPPORTED
#   - ssm:<name>            (SecureString param)        (decrypts, and is
#                                                        REDACTED in state)   SUPPORTED
#   - ssm-secure:<name>                                 (SecureString)    SUPPORTED since issue #2482 -> see note below
#
# `ssm-secure` is exercised by its OWN fixture, `ssm-secure-dynamic-ref`, which
# seeds the SecureString parameter out of band (CloudFormation cannot create
# one) and asserts the whole / embedded / versioned forms against a readable
# destination. Before issue #2482 the spelling hit the resolver's unsupported
# service `else` branch (warn + leave literal) and was skipped here.
# A version-ID form (`...:SecretString:key::<uuid>`) is also not exercised
# because the secret's version id is not known ahead of deploy; the
# version-STAGE slot (AWSCURRENT) covers the optional-trailing-field grammar.
#
# Required env vars:
#   STATE_BUCKET - cdkd state bucket (e.g. cdkd-state-{accountId})
#   AWS_REGION   - defaults to us-east-1

set -euo pipefail

gone_probe() { # usage: gone_probe aws <service> <read-verb> [args...]
  [ "${1:-}" = "aws" ] || { echo "FAIL: gone_probe: probe must start with aws (got: ${1:-<empty>})" >&2; exit 1; }
  local out
  if out="$("$@" 2>&1)"; then
    return 1
  fi
  if ! grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<<"${out}"; then
    echo "FAIL: gone-probe undetermined ($*): ${out}" >&2
    exit 1
  fi
  return 0
}
assert_gone() { # usage: assert_gone "<leak description>" aws <service> <read-verb> [args...]
  local desc="$1"
  shift
  if ! gone_probe "$@"; then
    echo "FAIL: ${desc}" >&2
    exit 1
  fi
}

cd "$(dirname "$0")"

# Shared S3 VERSION-sweep helpers (issue #2096). The state bucket is
# VERSIONED, so `aws s3 rm` only writes a delete marker and every state.json
# this fixture wrote -- including the pre-GHSA records it SEEDS with the
# plaintext password on purpose -- stays readable via GetObjectVersion after a
# green run. See the file header for the three traps that make a sweep
# silently partial.
. ../s3-versions.sh
. ../revert-identity.sh

STACK="CdkdSecretsDynamicRefExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
# Everything this stack owns in the bucket: state.json, lock.json,
# rollback-journal.json and deployments/**. Swept as one prefix so a key added
# later cannot be forgotten; the trailing '/' is what keeps a sibling stack
# whose name merely starts the same out of it.
STATE_PREFIX="$(s3_stack_prefix "${STACK}" "${REGION}")"
ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

SECRET_NAME="cdkd-test-dynref-secret-${ACCOUNT_ID}"
PARAM_NAME="cdkd-test-dynref-param-${ACCOUNT_ID}"
# Issue #2909: the gated `Base64UserDataParam` (Phase 1b2 creates it, Phase 1b3
# deletes it). Its value is the base64 of a script carrying the password, so
# cleanup sweeps it on every path. Must match the stack's own spelling.
B64_UD_PARAM_NAME="cdkd-test-dynref-b64-ud-${ACCOUNT_ID}"
# Issue #4543: its sibling reading the `UdInput` template parameter, same gate,
# same sweep. Must match the stack's own spelling.
B64_IN_PARAM_NAME="cdkd-test-dynref-b64-in-${ACCOUNT_ID}"
# Issue #4986: the gated `OverlapSecret` and `OverlapParam` (Phase 1b2e creates
# them, Phase 1b3 deletes them) share this name. Must match the stack's spelling.
OVERLAP_NAME="cdkd-test-dynref-overlap-${ACCOUNT_ID}"
# Issue #9160: the out-of-band secret Phase 1b8's producers read, and the name
# prefix of its gated parameters. Must match the stack's own spelling.
ECHO_SECRET_NAME="cdkd-test-dynref-echo-${ACCOUNT_ID}"
ECHO_SUFFIXES="source piece-source whole piece joined split"
# SecureString counterpart (issue #1901). Created by THIS script, not by the
# stack: CloudFormation cannot create a SecureString parameter, so the fixture
# only references it.
SECURE_PARAM_NAME="cdkd-test-dynref-secure-${ACCOUNT_ID}"
# Issue #2743: the IAM role the `CDKD_TEST_SERVICE_SPAN=resource` probe declares
# and cdkd must REFUSE to create. Must match the stack's own spelling.
SERVICE_SPAN_ROLE_NAME="cdkd-test-dynref-service-span-${ACCOUNT_ID}"
# Issue #4166: the prefix of the SecureString parameter Phase 1b3b creates out
# of band, NAMED after the password. Must match the stack's own spelling; the
# full name holds the password, so it is never printed.
SECRET_NAMED_PARAM_PREFIX="cdkd-test-dynref-named-${ACCOUNT_ID}-"
# ...and the throwaway role Phase 1b4's PREMISE check creates and deletes itself,
# to prove IAM accepts a `{{resolve:...}}` Description at all.
SERVICE_SPAN_PREMISE_ROLE_NAME="cdkd-test-dynref-span-premise-${ACCOUNT_ID}"

# Known values authored in the fixture stack (NOT secret in any real sense;
# this is test data, but we still mask the secret-derived ones in output).
EXPECTED_PASSWORD="cdkd-known-pw-123"
# The BASE64 of that password (issue #2759), derived HERE rather than at the arm
# that asserts on it. `diag_output` is defined below and first called long before
# Phase 1b2, and it must be able to WITHHOLD this form from the moment it can be
# called: on a derived-needle regression the very line the arm would dump is
# `Resolved Fn::Base64: *** resolved to <base64(password)>`, which the plaintext arms do
# not match. Deriving it at the assertion left a window in which `diag_output`
# printed a decodable secret into the run log `/run-integ` persists (review round
# 2). Round-tripped so a host `base64` with different flags cannot make the arm
# match a needle nothing emits.
EXPECTED_PASSWORD_B64=$(printf '%s' "${EXPECTED_PASSWORD}" | base64 | tr -d '\n')
if [ -z "${EXPECTED_PASSWORD_B64}" ] \
  || [ "$(printf '%s' "${EXPECTED_PASSWORD_B64}" | base64 --decode)" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: premise: could not derive/round-trip the base64 of the known password -- diag_output could not withhold it and the #2759 assertions would be vacuous" >&2
  exit 1
fi
EXPECTED_FULL='{"username":"cdkd-user","password":"cdkd-known-pw-123","pin":"q7"}'
EXPECTED_SSM="cdkd-known-ssm-value"
# The TWO-character secret (issue #2516): below the redaction value scan's
# four-character needle floor, so the scan never builds a needle from it and
# only the span arm on an engine-marked bag can persist the literal leaves
# embedding it as their token. Never printed, even masked -- `mask` withholds
# the head of a value this short.
EXPECTED_PIN="q7"
# THE INVARIANT behind Guards 3c / 3d (#2516 / #2745), not the instance: the
# value must sit BELOW the redaction value scan's four-character needle floor,
# or the scan alone would redact every framed leaf and the span arms would
# pass with or without the mark. A stack and script edited together to a
# longer value would keep every equality green.
case "${#EXPECTED_PIN}" in
  1|2|3) ;;
  *) echo "FAIL: premise: EXPECTED_PIN must be 1-3 characters (got ${#EXPECTED_PIN}) -- above the needle floor Guards 3c / 3d prove nothing" >&2; exit 1 ;;
esac
# The version-stage reference reads the SAME json key as SECRET_PASSWORD, so
# both resolve to EXPECTED_PASSWORD. That collision is deliberate and is what
# makes the state-expression + `diff --fail` assertions below discriminating:
# the value-keyed redaction map collapses the pair, so only a POSITION source
# can keep each leaf on its own expression (issues #1904 / #1910). See the
# stack's comment.
EXPECTED_USERNAME="cdkd-user"
EXPECTED_SECURE="cdkd-known-secure-value-456"
# The MIXED leaf's persisted form, spelled out rather than globbed (issue #1926
# review). A glob like '{{resolve:ssm:'*'@db.' passes under a sibling-expression
# COLLAPSE — the #1904 / #1910 class this same file fences for the
# secretsmanager pair — because any ssm expression satisfies it. Pinning the
# parameter NAME is what makes the assertion about THIS reference.
EXPECTED_DB_URL_EXPR="postgres://app-svc:{{resolve:ssm:${SECURE_PARAM_NAME}}}@db.${REGION}.internal:5432/app"
# The LITERAL embedded leaf (issue #2485): its persisted form must carry ITS
# OWN `:password}}` spelling, never the staged sibling's — the two share one
# plaintext, and the leaf sits above SECRET_PASSWORD_STAGED in the template so
# the collapsed map's survivor is the staged one (see the stack's comment).
EXPECTED_DB_DSN_LITERAL_EXPR="postgres://app-svc:{{resolve:secretsmanager:${SECRET_NAME}:SecretString:password}}@db.internal:5432/app"
EXPECTED_DB_DSN_LITERAL="postgres://app-svc:${EXPECTED_PASSWORD}@db.internal:5432/app"
# The literal leaves embedding the TWO-character secret (issue #2516): the env
# var and the `PortLiteral` output share one source spelling, and the
# persisted form must be that spelling exactly -- never the staged sibling's
# (`SECRET_PIN_STAGED` shares the plaintext and resolves later, so it is the
# collapsed map's survivor) and never the plaintext (the pre-fix answer).
EXPECTED_DB_PORT_LITERAL_EXPR="port:{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin}}"
EXPECTED_DB_PORT_LITERAL="port:${EXPECTED_PIN}"
# The BASE64 of the framed pin (issue #3119): `Fn::Base64` over that literal
# is the CDK UserData shape with a sub-floor secret, and its encoding decodes
# to the pin in one command. Derived HERE, beside `EXPECTED_PASSWORD_B64` in
# spirit, so `diag_output` can withhold it from its first callable moment;
# round-tripped for the same reason as that needle.
EXPECTED_PIN_B64=$(printf '%s' "${EXPECTED_DB_PORT_LITERAL}" | base64 | tr -d '\n')
if [ -z "${EXPECTED_PIN_B64}" ] \
  || [ "$(printf '%s' "${EXPECTED_PIN_B64}" | base64 --decode)" != "${EXPECTED_DB_PORT_LITERAL}" ]; then
  echo "FAIL: premise: could not derive/round-trip the base64 of the framed pin -- diag_output could not withhold it and the #3119 assertions would be vacuous" >&2
  exit 1
fi
EXPECTED_SECRET_PIN_STAGED_EXPR="{{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin:AWSCURRENT}}"
# The two-character pin beside a PUBLIC ssm reference in one literal
# (go-to-k/cdkd#5056): state holds the public span RESOLVED and the pin as its
# own token; the plaintext form must appear nowhere in state.
EXPECTED_DB_PIN_BESIDE_PUBLIC_EXPR="${EXPECTED_SSM}/pin={{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin}}"
EXPECTED_DB_PIN_BESIDE_PUBLIC="${EXPECTED_SSM}/pin=${EXPECTED_PIN}"
# The SecureString reference as a WHOLE token, which is what SSM_SECURE_VALUE
# and SSM_SECURE_COPY must both hold in state (issues #1901 / #2012).
EXPECTED_SECURE_EXPR="{{resolve:ssm:${SECURE_PARAM_NAME}}}"
# The PUBLIC mixed leaf (issue #2036), in BOTH of its forms. The RESOLVED one is
# what state holds wherever the POSITION SOURCE carries no reference — every
# path reachable from a template-declared leaf, since a public ssm `String` is
# persisted resolved (issue #1901) — and, since #2036, also where the source
# DOES carry the reference (the legacy import warn-path shape Phase 1f3 stamps)
# and the parameter is proven public. The EXPRESSION one is what a tree without
# that proof writes there, and what Phase 1f3 stamps into `properties`.
EXPECTED_PUBLIC_URL="https://${EXPECTED_SSM}.${REGION}.example.internal"
EXPECTED_PUBLIC_URL_EXPR="https://{{resolve:ssm:${PARAM_NAME}}}.${REGION}.example.internal"

# Resolve the built CLI path without a `cd` into dist/ that fails cryptically
# (aborting under `set -e`) when dist/ is unbuilt -- the friendly guard below
# reports it instead. We are in the fixture dir, three levels below repo root.
LOCAL_DIST="${PWD}/../../../dist/cli.js"

# mask <value> -> echoes a masked form (first 2 chars + length) so logs never
# leak the resolved secret value. Empty -> "<empty>".
mask() {
  local v="$1"
  if [ -z "${v}" ]; then
    echo "<empty>"
    return
  fi
  local n=${#v}
  # A value of four characters or fewer would be printed whole (or nearly) by
  # the two-character head -- the two-character secret of issue #2516 is
  # exactly that shape -- and so would a longer value that STARTS with it, so
  # any value carrying the pin shows only its length.
  case "${v}" in
    *"${EXPECTED_PIN}"*)
      echo "***(len=${n})"
      return ;;
  esac
  if [ "${n}" -le 4 ]; then
    echo "***(len=${n})"
    return
  fi
  local head
  head=$(printf '%s' "${v}" | cut -c1-2)
  echo "${head}***(len=${n})"
}
# The helper's two new arms -- withhold any value CARRYING the pin, and
# withhold the head of any value of four characters or fewer -- are what keep
# the two-character secret out of every masked line below, and nothing else
# exercises them, so each is checked here at startup with an input only IT
# withholds: the bare pin and the pin at either end (the containment arm,
# which must not be a prefix match, nor an endpoint match: the INTERIOR case
# is what separates containment from "starts with or ends with", and it is
# longer than the length arm's four-character bound so that arm cannot answer
# for it -- maintainer-checklist round 2), a short value that is NOT the pin (the
# length arm, which the containment arm never reaches, pinned at its four-
# character boundary from both sides), and a long value the helper must still
# abbreviate rather than withhold.
if [ "$(mask "${EXPECTED_PIN}")" != "***(len=${#EXPECTED_PIN})" ] \
  || [ "$(mask "${EXPECTED_PIN}-extra")" != "***(len=$(( ${#EXPECTED_PIN} + 6 )))" ] \
  || [ "$(mask "extra-${EXPECTED_PIN}")" != "***(len=$(( ${#EXPECTED_PIN} + 6 )))" ] \
  || [ "$(mask "ab${EXPECTED_PIN}cd")" != "***(len=$(( ${#EXPECTED_PIN} + 4 )))" ] \
  || [ "$(mask "zz")" != "***(len=2)" ] \
  || [ "$(mask "abcd")" != "***(len=4)" ] \
  || [ "$(mask "abcde")" != "ab***(len=5)" ] \
  || [ "$(mask "cdkd-known-pw-123")" != "cd***(len=17)" ]; then
  echo "FAIL: premise: mask() printed part of a short value or of the two-character secret instead of withholding it" >&2
  exit 1
fi

# Echo a captured command output as FAILURE diagnostics — but never before
# proving it carries no plaintext. These diagnostics sit on exactly the paths
# that exist to DETECT a redaction bug, so an unchecked echo prints the secret
# to the terminal and into the CI log at the precise moment redaction failed.
# Withholds rather than masking wholesale, so an ordinary failure still shows
# the output that explains it.
# The ONE escaper. `diag_output` and its premise check below both call it --
# a second copy is what let an earlier revision "measure" the check against
# itself while the real guard was mutated away (PR 2753 review round 3).
ere_escape() { # ere_escape <literal> -> the same string, safe inside an ERE
  printf '%s' "$1" | sed 's/[][\\.^$*+?(){}|]/\\&/g'
}

diag_output() { # diag_output <text>
  local text="$1"
  # Bash substring tests, never `printf '%s' "${text}" | grep -q`, for the
  # one decision that must not be wrong in the "no match" direction: a false
  # negative here PRINTS the secret. That pipeline shape DOES report false
  # negatives (issue #2582), and no content check in this file is a
  # `printf | grep` pipeline. That INVARIANT is exact; the inventory that
  # follows is NOT exhaustive and is not meant to be (issue #2756 item 3):
  # about ten further checks are `case "${VAR}" in` globs on captured values,
  # and one of those takes its input through a `printf | jq` pipeline, so a
  # reader treating the list as the complete population would be wrong.
  # The forms it does name: this helper and Guard 1b use `[[ == * ]]`
  # tests, most other checks on a CAPTURED value are a here-string
  # `grep -q <needle> <<< "${text}"`, the three checks that read a FILE grep
  # the file, and the one surviving pipeline is the canonical `gone_probe`
  # block above, which
  # `tests/unit/scripts/integ-verify-probe-not-found.test.ts` requires
  # verbatim and whose input is one short AWS error line. The mechanism as
  # pinned on bash 5.2.21 / GNU grep 3.11 / Linux 5.15: bash's BUILTIN
  # `printf` writes a multi-line argument in several write-family calls
  # (baseline-subtracted `/proc/<pid>/io` syscw deltas of the writing bash,
  # reader never writing: the 13-line plan text -> 8, thirteen one-character lines -> 13,
  # a 10 KB single line -> 3, a 60 KB single line -> 15; one call per short
  # line and one per 4 KB within a line fits all but the plan text's 8),
  # `grep -q` (GNU 3.11 here) exits at the first matching complete line and
  # closes the pipe, and a write the printf subshell still has pending after
  # that takes SIGPIPE --
  # `PIPESTATUS` reads `141 0`, and under `set -o pipefail` the pipeline is
  # 141: `if !` takes the FAIL branch (a false FAIL; seen live twice on this
  # fixture, on Guard 1b's premise and on the `SKIPPED` plan guard, each
  # over a captured log that visibly carried the text) and a leak check
  # `if printf | grep -qF "${EXPECTED_PASSWORD}"` skips it -- a silent PASS
  # over a leak. A scheduling race: the needle must sit on a line before the
  # last one, and the miss rate per invocation measured 0-2.2 % on a 1 KB,
  # 13-line capture (67/3000, 31/2000, 6/2000, 0/2000 in different load
  # windows). A single-line payload did not race at any size tried,
  # consistent with grep waiting for the newline or EOF before matching, so
  # the writer was done before the reader closed -- which is why a 5 MB
  # single-line probe answers `0 0` on every build tried. An external
  # `/usr/bin/printf`, a here-string and a `[[ == * ]]` test never missed.
  #
  # The two-character secret is withheld in its FRAMED form and, bounded by
  # non-alphanumerics, in its BARE form too (`SECRET_PIN_STAGED=q7` in a diff
  # line is a disclosure as much as `port:q7` is). Withholding is the safe
  # direction, so a bounded match inside an unrelated id costs only a
  # diagnostic. An SGR sequence counts as a boundary on either side: a
  # colorized diagnostic puts the sequence's terminating `m` -- alphanumeric --
  # immediately before the value, which the plain class refuses (maintainer
  # review of PR 2753). Only the LEADING side needs it -- on the trailing side
  # the sequence begins with ESC, which the plain class already accepts, so a
  # trailing alternative would be an unfalsifiable clause. `=~` so `[0-9;]*`
  # is ERE zero-or-more of the class
  # rather than a glob's match-anything, and it needs no `shopt`. Its `^` / `$`
  # anchor the whole capture rather than each line, which only WIDENS the
  # match: an interior line boundary is a newline, already in the class.
  # Any CSI sequence whose parameters are digits, `;`, `:` or `?`: a final byte
  # other than `m` (`\033[2K`, `\033[1A`) is equally alphanumeric and equally
  # abuts the value, and `:` is what a colon-separated indexed-colour SGR uses (`\033[38:5:1m`,
  # round 3 of the review). Not the full CSI grammar -- intermediate bytes are
  # out -- and the comment says so rather than claiming ANY.
  #
  # Why the wider class is not dead grammar, corrected in round 3 of the review
  # after this comment claimed cdkd emits only SGR: it does not.
  # `src/utils/live-renderer.ts` writes `\033[1A\033[2K`, `\033[?25l` and
  # `\033[?25h` -- exactly the shapes widened for. What keeps them out of a
  # CAPTURED log is that the renderer refuses to start unless the stream is a
  # TTY (`live-renderer.ts`, `start()`), and this fixture captures through a
  # pipe. So the class is reachable from cdkd's own code the moment anything
  # writes those sequences ungated, and narrowing it back to `[0-9;]*m` would
  # put `\033[2Kq7` past the boundary and into a CI log.
  local csi=$'\033'"\[[0-9;:?]*[A-Za-z]"
  # The pin is ESCAPED into the ERE rather than interpolated raw: `q7` is inert,
  # but a future pin carrying a metacharacter would silently widen or break the
  # match, and this arm decides whether a secret is printed. `diag_output`
  # cannot distinguish escaped from raw while the pin stays alphanumeric --
  # every probe there uses the declared pin -- so the escaper carries its OWN
  # check below, against a metacharacter-carrying sample (round 3 of the
  # review corrected the earlier claim that it was unpinnable at all).
  local pin_esc
  # `/` is deliberately NOT in the class: it is a sed-delimiter reflex, not an
  # ERE metacharacter, and `\/` is undefined in POSIX ERE (round 3).
  pin_esc="$(ere_escape "${EXPECTED_PIN}")"
  local pin_re="(^|[^A-Za-z0-9]|${csi})${pin_esc}([^A-Za-z0-9]|$)"
  if [[ "${text}" == *"${EXPECTED_PASSWORD}"* ]] \
    || [[ "${text}" == *"${EXPECTED_SECURE}"* ]] \
    || [[ "${text}" == *"${EXPECTED_USERNAME}"* ]] \
    || [[ "${text}" == *"${EXPECTED_DB_PORT_LITERAL}"* ]] \
    || [[ "${text}" == *"${EXPECTED_PASSWORD_B64}"* ]] \
    || [[ "${text}" == *"${EXPECTED_PIN_B64}"* ]] \
    || [[ "${text}" =~ $pin_re ]]; then
    echo "      output: <WITHHELD — it carries a resolved secret, which is itself the bug>" >&2
    return 0
  fi
  echo "      output: ${text}" >&2
}
# Each withholding arm of `diag_output` is checked at startup with an input
# only IT catches, the way `mask` is above: the bare pin bounded by
# non-alphanumerics (a diff line) and at the very start and the very end of
# the text (each anchor alternative on its own), the framed pin followed by a letter (so
# the bare arm, which needs a boundary, cannot answer for it), the three
# pre-existing needles, the pin wrapped in SGR sequences (whose terminating
# `m` is alphanumeric, so the plain boundary class alone refuses it) with a
# multi-parameter, a ZERO-parameter, a non-`m` final-byte, a colon-parameter
# and a private-parameter (`?`) sequence, which pin the `;`, the zero-or-more,
# the final-byte class, the `:` and the `?` separately, and a
# benign diagnostic that CONTAINS the pin unbounded and must still print. The
# output is captured and never echoed.
assert_diag_output_arms() {
  # A function rather than a top-level loop so the probe variable is `local`
  # like every other helper in this script (maintainer review of PR 2753); at
  # top level `local` is a bash error, so the leak could not be fixed in place.
  local diag_probe
  for diag_probe in "SECRET_PIN_STAGED=${EXPECTED_PIN} in a diff line" \
    "${EXPECTED_PIN} at the start" "value=${EXPECTED_PIN}" \
    "${EXPECTED_DB_PORT_LITERAL}x" "${EXPECTED_PASSWORD}" "${EXPECTED_SECURE}" "${EXPECTED_USERNAME}" \
    "$(printf 'colorized \033[32m%s\033[0m tail' "${EXPECTED_PIN}")" \
    "$(printf 'multi-param \033[1;31;4m%s tail' "${EXPECTED_PIN}")" \
    "$(printf 'zero-param \033[m%s tail' "${EXPECTED_PIN}")" \
    "$(printf 'non-SGR final byte \033[2K%s tail' "${EXPECTED_PIN}")" \
    "$(printf 'colon params \033[38:5:1m%s tail' "${EXPECTED_PIN}")" \
    "$(printf 'private params \033[?25h%s tail' "${EXPECTED_PIN}")" \
    "Resolved Fn::Base64: *** resolved to ${EXPECTED_PASSWORD_B64}" \
    "Resolved Fn::Base64: port:*** resolved to ${EXPECTED_PIN_B64}"; do
    case "$(diag_output "${diag_probe}" 2>&1)" in
      *WITHHELD*) ;;
      *) echo "FAIL: premise: diag_output would print a diagnostic carrying a secret" >&2; exit 1 ;;
    esac
  done
  case "$(diag_output "an ordinary diagnostic naming id ab${EXPECTED_PIN}x" 2>&1)" in
    *"output: an ordinary diagnostic"*) ;;
    *) echo "FAIL: premise: diag_output withheld a benign diagnostic (the bare-pin arm must be bounded)" >&2; exit 1 ;;
  esac
}
assert_diag_output_arms
# The ESCAPER, checked on its own because `diag_output` cannot see it: every
# probe there carries the declared alphanumeric pin, where escaped and raw are
# indistinguishable. A metacharacter-carrying sample separates them (round 3 of
# the PR 2753 review). Both directions are wrong and only one is dangerous. An
# unescaped `.` merely WIDENS the match, so an extra diagnostic is withheld --
# noise, not disclosure. An unescaped metacharacter that makes the whole
# pattern fail to match the pin, or match something else, PRINTS the secret.
# Measured on the real `pin_re` with `value=<pin> tail`: `q+7`, `q(7`, `q{7`,
# `q^7` and `q$7` all print. `q*7` does NOT -- the boundary alternation
# consumes the `*` and `q*` matches zero occurrences -- so `*` discloses only
# when what precedes it repeats (`qq*7`) or is itself a metacharacter. Round 4
# of the review corrected this sentence, which had named `*` as the exemplar:
# it is the one character in the class that does not leak on its own.
assert_pin_escaper() {
  # EVERY metacharacter the class names, one per sample, so a class that
  # silently narrowed to a couple of them fails here -- the invariant is "the
  # escaped form behaves as a literal", not "this one sample survives".
  local ch escaped
  for ch in '.' '*' '+' '?' '[' ']' '(' ')' '{' '}' '|' '^' '$' '\'; do
    escaped="$(ere_escape "x${ch}y")"
    if [ "${escaped}" = "x${ch}y" ]; then
      echo "FAIL: premise: ere_escape left the ERE metacharacter '${ch}' unescaped" >&2
      exit 1
    fi
    # The escaped form matches its own literal and nothing else at that offset.
    if ! [[ "x${ch}y" =~ ^${escaped}$ ]]; then
      echo "FAIL: premise: the escaped form of 'x${ch}y' does not match its own literal" >&2
      exit 1
    fi
    # Three negatives, because one is not enough: SUBSTITUTION (a class that
    # still matches any character), OMISSION and REPETITION (a replacement of
    # `\&*` escapes the character and then makes it optional, which the `xZy`
    # probe alone let through -- round 4 of the review).
    if [[ "xZy" =~ ^${escaped}$ ]]; then
      echo "FAIL: premise: the escaped form of 'x${ch}y' still matches 'xZy' -- not a literal" >&2
      exit 1
    fi
    if [[ "xy" =~ ^${escaped}$ ]]; then
      echo "FAIL: premise: the escaped form of 'x${ch}y' matches 'xy' -- the character is optional" >&2
      exit 1
    fi
    if [[ "x${ch}${ch}y" =~ ^${escaped}$ ]]; then
      echo "FAIL: premise: the escaped form of 'x${ch}y' matches a repeat -- not a literal" >&2
      exit 1
    fi
  done
  # EVERY occurrence, not just the first: a substitution missing its `g` flag
  # escapes one metacharacter per string and leaves the rest live, which every
  # single-metacharacter sample above would pass (round 4 of the review).
  local mixed
  mixed="$(ere_escape 'x.y*z.w')"
  if [[ "xAyBzCw" =~ ^${mixed}$ ]] || ! [[ 'x.y*z.w' =~ ^${mixed}$ ]]; then
    echo "FAIL: premise: ere_escape did not escape every occurrence (got '${mixed}')" >&2
    exit 1
  fi
  # `/` is NOT escaped, deliberately: it is not an ERE metacharacter and `\/`
  # is undefined in POSIX ERE.
  if [ "$(ere_escape 'a/b')" != 'a/b' ]; then
    echo "FAIL: premise: ere_escape escaped '/', which POSIX ERE leaves undefined" >&2
    exit 1
  fi
}
assert_pin_escaper
# The probe variable stayed inside the helper: `local` is the whole reason the
# self-check is a function rather than a top-level loop, so it is pinned here
# instead of being asserted only by the declaration.
if [ "${diag_probe-unset}" != "unset" ]; then
  echo "FAIL: premise: assert_diag_output_arms leaked its probe variable into the script's scope" >&2
  exit 1
fi

# Scratch copies of `state.json` this script makes mid-run. Removed inside the
# EXISTING `cleanup`, not by a tail `rm`: every assertion between a `mktemp` and
# such a tail exits under `set -e`, so a tail cleanup runs only on the happy
# path. And registered here rather than behind a second `trap ... EXIT`, which
# does not chain -- it would silently DISARM this function and leak the AWS
# teardown (fenced repo-wide by `tests/unit/scripts/integ-single-exit-trap.test.ts`).
SCRATCH_FILES=()

cleanup() {
  echo "==> Cleanup: dropping any leftover state + AWS resources"
  set +eu
  if [ "${#SCRATCH_FILES[@]}" -gt 0 ]; then
    rm -f "${SCRATCH_FILES[@]}" || true
  fi
  destroy_rc=0
  if [ -x "${LOCAL_DIST}" ]; then
    node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" \
      --region "${REGION}" --yes >/dev/null 2>&1
    destroy_rc=$?
  fi
  # Best-effort delete of the secret + param in case state destroy missed them.
  aws secretsmanager delete-secret --secret-id "${SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # go-to-k/cdkd#5063's stream has a generated name: swept only once read.
  if [ -n "${PIN_STREAM_NAME:-}" ]; then
    aws kinesis delete-stream --stream-name "${PIN_STREAM_NAME}" --enforce-consumer-deletion \
      --region "${REGION}" >/dev/null 2>&1 || true
  fi
  aws ssm delete-parameter --name "${PARAM_NAME}-mixed" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${B64_UD_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws ssm delete-parameter --name "${B64_IN_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # Issue #4986: Phase 1b2e's gated parameter and secret (same name for both).
  aws ssm delete-parameter --name "${OVERLAP_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  aws secretsmanager delete-secret --secret-id "${OVERLAP_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  # Issue #9160: Phase 1b8's gated parameters, and the secret this script creates.
  for echo_suffix in ${ECHO_SUFFIXES}; do
    aws ssm delete-parameter --name "cdkd-test-dynref-echo-${echo_suffix}-${ACCOUNT_ID}" --region "${REGION}" >/dev/null 2>&1 || true
  done
  aws secretsmanager delete-secret --secret-id "${ECHO_SECRET_NAME}" \
    --force-delete-without-recovery --region "${REGION}" >/dev/null 2>&1 || true
  # The SecureString parameter is created by this script, so cdkd never deletes
  # it — the ONLY thing that keeps it from being an orphan is this sweep.
  aws ssm delete-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}" >/dev/null 2>&1 || true
  # Issue #4166: created by this script too.
  aws ssm delete-parameter --name "${SECRET_NAMED_PARAM_PREFIX}${EXPECTED_PASSWORD}" --region "${REGION}" >/dev/null 2>&1 || true
  # Issue #2743: exists only if the refusal under test REGRESSED, and then it
  # holds the password inside a bogus token -- so it is swept on every path.
  aws iam delete-role --role-name "${SERVICE_SPAN_ROLE_NAME}" >/dev/null 2>&1 || true
  aws iam delete-role --role-name "${SERVICE_SPAN_PREMISE_ROLE_NAME}" >/dev/null 2>&1 || true
  if [ -n "${STATE_BUCKET:-}" ]; then
    if [ "${destroy_rc}" -eq 0 ]; then
      aws s3 rm "s3://${STATE_BUCKET}/${STATE_KEY}" >/dev/null 2>&1 || true
    fi
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1 || true
    # The `aws s3 rm` above only wrote DELETE MARKERS. Purge the versions they
    # hide, NONCURRENT-only: this same function runs from the pre-run sweep and
    # from the failure/INT/TERM traps, where a live state.json may still be the
    # only record of resources that are still standing -- deleting it would
    # strand them. The success path below does the full sweep, once destroy has
    # been asserted, and that is where the zero-assertion lives.
    s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX:-}" noncurrent || true
  fi
  set -eu
}

trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

if [ -z "${STATE_BUCKET:-}" ]; then
  echo "FAIL: STATE_BUCKET env var is required" >&2
  exit 1
fi

if [ ! -f "${LOCAL_DIST}" ]; then
  echo "FAIL: local binary not built at ${LOCAL_DIST} - run 'vp run build' from repo root first" >&2
  exit 1
fi

echo "==> Installing fixture deps"
if [ ! -d node_modules ]; then
  pnpm install --ignore-workspace --prefer-offline
fi

echo "==> Pre-run cleanup"
cleanup

# --- Out-of-band SecureString parameter (issue #1901) -----------------
# CloudFormation cannot CREATE a SecureString parameter, so the fixture stack
# only REFERENCES this one. Created AFTER the pre-run cleanup (which deletes
# it) and removed again by the cleanup trap.
echo "==> Creating the SecureString SSM parameter out of band"
aws ssm put-parameter --name "${SECURE_PARAM_NAME}" --type SecureString \
  --value "${EXPECTED_SECURE}" --overwrite --region "${REGION}" >/dev/null
# Fail loudly if AWS did not actually store it as a SecureString: every
# assertion below would otherwise pass vacuously against a String parameter,
# which is the OPPOSITE of what is under test.
SECURE_TYPE=$(aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Type' --output text)
if [ "${SECURE_TYPE}" != "SecureString" ]; then
  echo "FAIL: expected '${SECURE_PARAM_NAME}' to be a SecureString, got '${SECURE_TYPE}'" >&2
  exit 1
fi
echo "    OK: SecureString parameter created"
# Issue #4166: a SecureString whose NAME holds the password, which Phase 1b3b's
# output assembles a reference to. Proven a SecureString too: a String would
# resolve to a public value, which records nothing and is not refused, so the
# phase would fail for the wrong reason. Every AWS error here can name the
# parameter, so its text goes through `diag_output`, never to the terminal.
if ! NAMED_OUT=$(aws ssm put-parameter --name "${SECRET_NAMED_PARAM_PREFIX}${EXPECTED_PASSWORD}" --type SecureString \
  --value "cdkd-named-secure-value" --overwrite --region "${REGION}" 2>&1); then
  echo "FAIL: could not create the password-named SecureString parameter (issue #4166)" >&2
  diag_output "${NAMED_OUT}"
  exit 1
fi
if ! NAMED_TYPE=$(aws ssm get-parameter --name "${SECRET_NAMED_PARAM_PREFIX}${EXPECTED_PASSWORD}" --region "${REGION}" \
  --query 'Parameter.Type' --output text 2>&1); then
  echo "FAIL: could not read back the password-named SecureString parameter (issue #4166)" >&2
  diag_output "${NAMED_TYPE}"
  exit 1
fi
if [ "${NAMED_TYPE}" != "SecureString" ]; then
  echo "FAIL: expected the password-named parameter to be a SecureString (issue #4166)" >&2
  diag_output "${NAMED_TYPE}"
  exit 1
fi
echo "    OK: password-named SecureString parameter created"

# resolved_line_carries_pin <line> -> 0 when the line, colour codes stripped,
# carries the two-character pin bounded by non-alphanumerics (issue #3100).
# Bounded rather than a substring because a two-character value occurs inside
# unrelated ids; the bound is `diag_output`'s, escaped by the same
# `ere_escape`. Checked here, before any deploy, with an input for each
# direction: the bare and framed pin, the pin inside colour codes (the strip is
# what lets the bound see it), the masked line, and the pin inside a longer id.
resolved_line_carries_pin() {
  local line pin_re
  line=$(sed 's/\x1b\[[0-9;:?]*[A-Za-z]//g' <<< "$1")
  pin_re="(^|[^A-Za-z0-9])$(ere_escape "${EXPECTED_PIN}")([^A-Za-z0-9]|$)"
  [[ "${line}" =~ $pin_re ]]
}
if ! resolved_line_carries_pin "Resolved Fn::Join: port:${EXPECTED_PIN}" \
  || ! resolved_line_carries_pin "Resolved Fn::Sub: ${EXPECTED_PIN}" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[32m%s\033[0m' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[2K%s' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[38:5:1m%s' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[?25h%s' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[m%s' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[1;31;4m%s' "${EXPECTED_PIN}")" \
  || ! resolved_line_carries_pin "$(printf 'Resolved Fn::Join: port:\033[1A%s' "${EXPECTED_PIN}")" \
  || resolved_line_carries_pin "Resolved Fn::Join: port:***" \
  || resolved_line_carries_pin "Resolved Fn::Join: arn:aws:x:ab${EXPECTED_PIN}cd"; then
  echo "FAIL: premise: resolved_line_carries_pin misjudged a probe line (issue #3100)" >&2
  exit 1
fi

# --- Phase 1: deploy --------------------------------------------------
# `--verbose` and CAPTURED (issue #3100). This is the deploy that RESOLVES
# DB_PORT_JOIN and DB_PORT_SUB for provisioning -- the `port:` + two-character
# pin leaves -- so its log is the one that carried `Resolved Fn::Join:
# port:<pin>` before the resolver logged a position-masked twin. The log
# reaches the terminal only through `diag_output`, which withholds it when it
# carries a secret, on a failing deploy too.
echo "==> Phase 1: deploy with the local binary"
if ! DEPLOY_OUT_P1=$(node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the Phase 1 deploy exited non-zero" >&2
  diag_output "${DEPLOY_OUT_P1}"
  exit 1
fi

# Guard 1-verbose (issue #3100), PREMISE first: both pin leaves' debug lines
# are in the log, masked. Without them the negative below passes for free on a
# resolver that stopped emitting the lines, or on a template whose pin leaves
# stopped synthesizing as the Join / Sub shapes (Guard 3d's premise pins those
# shapes by equality further down). Bash substring tests over the captured
# log, for the SIGPIPE reason `diag_output` records.
# The unmasked PREFIX first, so a resolver that prints the line in the clear
# fails as a leak below rather than as "the line was not logged" here.
if [[ "${DEPLOY_OUT_P1}" != *"Resolved Fn::Join: port:"* ]] || [[ "${DEPLOY_OUT_P1}" != *"Resolved Fn::Sub: port:"* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Join: port:' or 'Resolved Fn::Sub: port:' line at all -- the DB_PORT_JOIN / DB_PORT_SUB resolutions this guard reads did not log (issue #3100)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" == *"${EXPECTED_DB_PORT_LITERAL}"* ]]; then
  echo "FAIL: the Phase 1 --verbose log carries '<framed pin>' (port: + the two-character secret) in plaintext (issue #3100)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" != *"Resolved Fn::Join: port:***"* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Join: port:***' line -- the DB_PORT_JOIN resolution this guard reads did not log (issue #3100)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_P1}" != *"Resolved Fn::Sub: port:***"* ]]; then
  echo "FAIL: premise: the Phase 1 --verbose log carries no 'Resolved Fn::Sub: port:***' line -- the DB_PORT_SUB resolution this guard reads did not log (issue #3100)" >&2
  exit 1
fi
# The negative's second form (the FRAMED value anywhere in the log is checked
# above, before the masked-line premise): the BARE pin on every `Resolved Fn::`
# line, through `resolved_line_carries_pin` (self-checked before Phase 1). A
# Join / Sub line that prints the pin in any other frame is the same class.
# Neither check prints the offending line.
P1_RESOLVED_LINES=0
while IFS= read -r line || [ -n "${line}" ]; do
  case "${line}" in
    *"Resolved Fn::"*)
      P1_RESOLVED_LINES=$((P1_RESOLVED_LINES + 1))
      if resolved_line_carries_pin "${line}"; then
        echo "FAIL: a 'Resolved Fn::' line in the Phase 1 --verbose log carries the two-character secret in plaintext (issue #3100)" >&2
        exit 1
      fi
      ;;
  esac
done <<< "${DEPLOY_OUT_P1}"
# The loop read the lines the premise proved present: a count of zero means the
# loop and the premise disagree about the text, and the bare-pin scan read
# nothing.
if [ "${P1_RESOLVED_LINES}" -lt 2 ]; then
  echo "FAIL: the bare-pin scan read ${P1_RESOLVED_LINES} 'Resolved Fn::' line(s), fewer than the two the premise found (issue #3100)" >&2
  exit 1
fi
echo "    OK: the Phase 1 --verbose log masks the two-character pin on its ${P1_RESOLVED_LINES} 'Resolved Fn::' lines (#3100)"

# The synthesized template cdkd's own synth wrote. Read by Guard 1b just below
# and by the DB_DSN_LITERAL premise guards later; the Phase 1b deploy
# re-synthesizes it, so from there on it is the probe deploy's synth.
SYNTH_TEMPLATE="cdk.out/${STACK}.template.json"

# --- Phase 1b: a probe deploy whose ONE extra output fails to resolve -----
# Issue #2728: `CDKD_TEST_OUTPUT_LEAK=true` declares `OutputFailureLeak`, whose
# `Fn::Sub` variable resolves the secret's `password` key and whose body uses
# that VALUE as the JSON key of a second reference to the same secret. That
# reference is assembled from a secret, so the resolver refuses it BEFORE its
# lookup (issue #4266), and the refusal, naming the reference with the key
# masked, is what the deploy engine reports. Nothing else changes, so this
# is a no-change deploy in which only the outputs pass does work; the engine
# warns, skips the output (and, on that no-change path, persists the outputs
# that did resolve, go-to-k/cdkd#2771), and exits 0. The log is CAPTURED
# and NOT shown: the line under test is the one that would carry the password
# on a masking regression, so it reaches the terminal only through
# `diag_output`, which withholds it when it carries a secret -- on a failing
# deploy too (the substitution's status is node's; without the branch, `set
# -e` would abort with the log captured and never printed). `--verbose` so
# the resolver's `Resolving dynamic reference:` echoes are emitted: the `Pw`
# lookup's echo must be there, and the assembled reference's must not, since
# it is never looked up. The output is declared for THIS deploy only -- see the
# stack for why it must not stay (the unchanged-stack `diff --fail` guard
# later).
echo "==> Phase 1b: CDKD_TEST_OUTPUT_LEAK probe deploy (issue #2728)"
if ! DEPLOY_OUT_LEAK=$(CDKD_TEST_OUTPUT_LEAK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_OUTPUT_LEAK probe deploy exited non-zero -- under the default arm the failing output is warned about and skipped, and the deploy exits 0 (issue #2728)" >&2
  diag_output "${DEPLOY_OUT_LEAK}"
  exit 1
fi

# Guard 1b, premise first: the probe deploy's own synth carried the output in
# EXACTLY the shape the arm needs -- an `Fn::Sub` `[body, variables]` pair
# whose body is the Secrets Manager reference to THIS run's secret with
# `${Pw}` as its JSON key (so the resolved password becomes the failing
# lookup's key and the resolver's error names it) and whose `Pw` variable is
# the same secret's `password` reference. Compared by equality, not by
# shape: a gate that silently stopped declaring it, a CDK token turning the
# body into an `Fn::Join` object, `${Pw}` anywhere but the key position (a
# valid key with the password appended fails naming a literal, never the
# password), or a look-alike that is not a `{{resolve:secretsmanager:...}}`
# reference at all would each leave the greps below with no arm behind them.
if [ ! -f "${SYNTH_TEMPLATE}" ]; then
  echo "FAIL: premise: no synthesized template at ${SYNTH_TEMPLATE} after the probe deploy" >&2
  exit 1
fi
LEAK_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" '.Outputs.OutputFailureLeak.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    else .["Fn::Sub"] end
  | if . == null then "absent"
    elif (type == "array" and length == 2
          and .[0] == ("{{resolve:secretsmanager:" + $secret + ":SecretString:${Pw}}}")
          and .[1].Pw == ("{{resolve:secretsmanager:" + $secret + ":SecretString:password}}")) then "Fn::Sub"
    elif . == "not-an-intrinsic" then "not-an-intrinsic"
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${LEAK_SHAPE}" != "Fn::Sub" ]; then
  echo "FAIL: premise: OutputFailureLeak synthesized as '${LEAK_SHAPE}', not an Fn::Sub [body ending in :SecretString:\${Pw}}}, {Pw: <password reference>}] -- the #2728 output-failure arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: OutputFailureLeak is an Fn::Sub over the password reference (${LEAK_SHAPE})"
# The warn is the sentinel that the arm ran at all -- a deploy that resolved
# the output, or skipped it silently, would pass the negative assertions
# below for free, so its absence is a FAIL. Bash substring tests rather than
# `printf | grep -qF`: the first live run of this guard failed this premise
# on `grep -qF` over a captured log that visibly carried the warn -- the
# `printf | grep -q` SIGPIPE race `diag_output`'s comment pins (the warn sits
# on an early line of a multi-line log, the shape that races).
if [[ "${DEPLOY_OUT_LEAK}" != *"Failed to resolve output OutputFailureLeak"* ]]; then
  echo "FAIL: premise: the probe deploy did not warn 'Failed to resolve output OutputFailureLeak' -- the #2728 output-failure arm did not run" >&2
  diag_output "${DEPLOY_OUT_LEAK}"
  exit 1
fi
# The warn LINE alone (the first one), with the colour codes stripped, so the
# two checks below read exactly what a terminal shows for it.
OUTPUT_FAILURE_WARN=""
while IFS= read -r line || [ -n "${line}" ]; do
  if [[ "${line}" == *"Failed to resolve output OutputFailureLeak"* ]]; then
    OUTPUT_FAILURE_WARN=$(printf '%s' "${line}" | sed 's/\x1b\[[0-9;]*m//g')
    break
  fi
done <<< "${DEPLOY_OUT_LEAK}"
if [ -z "${OUTPUT_FAILURE_WARN}" ]; then
  # Distinct from "carries no mask" below, and a consistency check rather
  # than a reachable failure: the premise above proved the newline-free
  # substring is in the log, so the loop must find it on one line -- this
  # branch fires only if the loop and the premise disagree about the text.
  echo "FAIL: the 'Failed to resolve output OutputFailureLeak' warn is in the probe deploy's log but could not be isolated as one line (issue #2728)" >&2
  diag_output "${DEPLOY_OUT_LEAK}"
  exit 1
fi
if [[ "${OUTPUT_FAILURE_WARN}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the output-failure warn carries the resolved password in plaintext (issue #2728)" >&2
  exit 1
fi
# ...and nowhere else in the probe deploy's `--verbose` log either: a line
# that carried the password ahead of the warn would otherwise pass the
# single-line check above. The resolver-side echoes that would carry it (the
# throttle-retry label, the SSM unrecognized-`Type` warn, the assembled
# lookup's echo) are unit-pinned; this deploy produces none of them.
if [[ "${DEPLOY_OUT_LEAK}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the probe deploy's log carries the resolved password in plaintext somewhere (issue #2728)" >&2
  exit 1
fi
# The fixture's other two secrets as well: the `--verbose` log spans the
# comparison pass's SecureString lookup and every resolved-intrinsic echo,
# so the negative is over everything this deploy resolved, not the one
# value the #2728 shape exposes.
if [[ "${DEPLOY_OUT_LEAK}" == *"${EXPECTED_SECURE}"* ]] || [[ "${DEPLOY_OUT_LEAK}" == *"${EXPECTED_USERNAME}"* ]]; then
  echo "FAIL: the probe deploy's --verbose log carries the SecureString value or the username in plaintext somewhere (issue #2728)" >&2
  exit 1
fi
# Issue #4266: the assembled reference is refused BEFORE its lookup, so it is
# never looked up. (Its password is in the JSON key, which the request does
# not carry; Phase 1b3b's `ssm-secure` arm holds it in the name the request
# sends.) The `Pw` lookup's own echo is
# the sentinel that `--verbose` echoes reach this log at all; the assembled
# one (the key position masked) must be absent.
if [[ "${DEPLOY_OUT_LEAK}" != *"Resolving dynamic reference: secretsmanager:${SECRET_NAME}:SecretString:password"* ]]; then
  echo "FAIL: sentinel: the Pw lookup's 'Resolving dynamic reference: secretsmanager:${SECRET_NAME}:SecretString:password' echo is not in the --verbose log, so the absence below proves nothing (issue #4266)" >&2
  diag_output "${DEPLOY_OUT_LEAK}"
  exit 1
fi
if [[ "${DEPLOY_OUT_LEAK}" == *"Resolving dynamic reference: secretsmanager:${SECRET_NAME}:SecretString:***"* ]]; then
  echo "FAIL: the reference assembled from the password was looked up before its refusal (issue #4266)" >&2
  exit 1
fi
if [[ "${OUTPUT_FAILURE_WARN}" != *"Failed to resolve output OutputFailureLeak: Refusing to resolve {{resolve:secretsmanager:${SECRET_NAME}:SecretString:***}}: the reference was assembled from a secret value and resolves to a secret"* ]]; then
  echo "FAIL: the output-failure warn is not the masked pre-lookup refusal 'Refusing to resolve {{resolve:secretsmanager:${SECRET_NAME}:SecretString:***}}: ...' (issue #4266)" >&2
  diag_output "${OUTPUT_FAILURE_WARN}"
  exit 1
fi
if [[ "${OUTPUT_FAILURE_WARN}" != *"***"* ]]; then
  echo "FAIL: the output-failure warn carries no mask -- expected the password replaced by '***' (issue #2728)" >&2
  diag_output "${OUTPUT_FAILURE_WARN}"
  exit 1
fi
echo "    OK: the OutputFailureLeak resolution failure was reported masked (#2728)"
# The line itself, through `diag_output`: the guards above reject the
# password, and the helper withholds a line carrying any of the fixture's
# three secrets, so nothing this echo prints can be one.
diag_output "${OUTPUT_FAILURE_WARN}"

# --- Phase 1b2: Fn::Base64 over a dynamic reference (issue #2759) ----------
# ITS OWN DEPLOY, under its own token, and that separation is the arm rather
# than a tidiness choice. It first rode on Phase 1b's `CDKD_TEST_OUTPUT_LEAK`
# deploy and could never have passed: `resolveOutputs` sets `resolutionFailed`
# when ANY output resolves to `undefined`, and `OutputFailureLeak` is DESIGNED
# to fail -- so the engine kept `persistedOutputs` wholesale and `Base64Secret`
# never reached state. Measured live 2026-09-10; the negative assertion ("no
# base64 in state") passed the whole time, and only the positive one ("the key
# is the MASK") caught it.
#
# `Base64Secret`'s value is `Fn::Base64` over the secret's `password`
# reference. The resolver returns the ENCODED value, and
# `redactSecretsForState` / `maskSecretsInText` both match the recorded
# plaintext LITERALLY -- so nothing matched the encoding and the secret was
# persisted to `state.json` in a form one command decodes, and printed on the
# resolver's own debug line beside its mask. The fix registers the TRANSFORMED
# value as a derived MASK-ONLY needle at the transform site.
#
# The encoding is computed HERE from the same known plaintext the rest of the
# fixture uses, so the assertion is about a value this script derived rather
# than about whatever the binary happened to emit.
echo "==> Phase 1b2: CDKD_TEST_BASE64_LEAK probe deploy (issue #2759)"
if ! DEPLOY_OUT_B64=$(CDKD_TEST_BASE64_LEAK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_BASE64_LEAK probe deploy exited non-zero -- Base64Secret resolves cleanly, so this deploy must succeed (issue #2759)" >&2
  diag_output "${DEPLOY_OUT_B64}"
  exit 1
fi
# THE PREMISE THAT WOULD HAVE NAMED THE FAILURE DIRECTLY, rather than leaving
# it to be inferred from an absent key. `resolveOutputs` freezes the whole bag
# to `persistedOutputs` when any output resolves to `undefined`, and it says so
# on this line. If it ever fires here again, the arm is inert for the same
# reason as before and this reports THAT instead of "the needle did not fire".
#
# SILENTLY DISARMABLE, and accepted as such rather than left to be discovered
# (review round 2): the sentence is CONCATENATED across two lines in
# `src/deployment/deploy-engine.ts`, so it is not greppable there and a reword
# would disarm this guard with no failure anywhere. It is a DIAGNOSTIC, not the
# assertion — the backstop is the `== '***'` check below, which is a fact about
# state rather than about wording, and which is what actually caught the
# original inert arm. Anchored on the shortest stable fragment for that reason.
if [[ "${DEPLOY_OUT_B64}" == *"keeping the previously persisted outputs"* ]]; then
  echo "FAIL: premise: the Base64 probe deploy suppressed its outputs persist -- some output failed to resolve, so the whole bag was kept and this arm cannot test anything (issue #2759)" >&2
  diag_output "${DEPLOY_OUT_B64}"
  exit 1
fi
# The same whole-log negatives Phase 1b applies to its own capture: this deploy
# resolves every secret the stack references, so a masking regression anywhere
# in it would print here too.
if [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the Base64 probe deploy's --verbose log carries the resolved password in plaintext (issue #2759)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_SECURE}"* ]] || [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_USERNAME}"* ]]; then
  echo "FAIL: the Base64 probe deploy's --verbose log carries the SecureString value or the username in plaintext (issue #2759)" >&2
  exit 1
fi
# The needle and its round-trip check are derived beside EXPECTED_PASSWORD above,
# so `diag_output` can withhold this form from its first callable moment.
# Premise: the probe deploy's own synth carried the output as an `Fn::Base64`
# over THIS run's secret reference. Equality, not a shape test: a gate that
# stopped declaring it, a CDK token turning the leaf into an `Fn::Join`, or a
# reference to a different key would each leave the assertions below with no
# arm behind them.
B64_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" '.Outputs.Base64Secret.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    elif .["Fn::Base64"] == ("{{resolve:secretsmanager:" + $secret + ":SecretString:password}}") then "Fn::Base64"
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${B64_SHAPE}" != "Fn::Base64" ]; then
  echo "FAIL: premise: Base64Secret synthesized as '${B64_SHAPE}', not an Fn::Base64 over this run's password reference -- the #2759 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: Base64Secret is an Fn::Base64 over the password reference (${B64_SHAPE})"
# The whole persisted state document, which is the sink #2759 is about: the
# resolved value flows through the save choke point into `state.outputs`, and
# the pre-fix answer was the encoding verbatim. Grepping the WHOLE document
# rather than the one key is deliberate -- the encoding has no legitimate home
# anywhere in this stack's state.
# Both scratch copies are registered with the EXISTING exit trap rather than
# `rm`-ed at the end of the block: every assertion between here and there exits
# on failure under `set -e`, so a tail cleanup runs only on the happy path --
# the shape `.claude/rules` calls out, one scale down from a leaked AWS
# resource. `cleanup` is the fixture's single EXIT handler; adding a second
# `trap ... EXIT` would DISARM it and leak the real teardown.
B64_STATE=$(mktemp)
B64_TRIMMED=$(mktemp)
SCRATCH_FILES+=("${B64_STATE}" "${B64_TRIMMED}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${B64_STATE}" --quiet
if grep -qF "${EXPECTED_PASSWORD_B64}" "${B64_STATE}"; then
  echo "FAIL: state.json carries the base64 of the resolved password -- one command decodes it (issue #2759)" >&2
  exit 1
fi
# ...and MASKED rather than merely absent. Without this the negative above
# passes for a deploy that skipped the output, dropped it, or never resolved
# it at all -- none of which is the fix.
B64_PERSISTED=$(jq -r '.outputs.Base64Secret // "<absent>"' "${B64_STATE}")
if [ "${B64_PERSISTED}" != "***" ]; then
  # Through `diag_output`, not interpolated: the grep above catches the exact
  # `base64(password)` needle, but an ASSEMBLED body (base64 of a string merely
  # CONTAINING the password) is a different string that still decodes, so a bare
  # echo would print it (review round 2).
  echo "FAIL: state.outputs.Base64Secret is not the mask '***' -- the derived needle did not fire (issue #2759); value follows" >&2
  diag_output "${B64_PERSISTED}"
  exit 1
fi
echo "    OK: the Fn::Base64 output persisted as the mask, not as a decodable secret (#2759)"
# The LOG half of the same defect: `Resolved Fn::Base64: *** resolved to <encoding>`
# masked the input and printed the output in the same breath. `--verbose` is
# on for this deploy, so the line is in the captured log.
if [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_PASSWORD_B64}"* ]]; then
  echo "FAIL: the probe deploy's --verbose log carries the base64 of the resolved password (issue #2759)" >&2
  exit 1
fi
# The line itself, asserted PRESENT and masked on both halves, like the #3119
# arm below. A bare prefix check is not enough: the encoding's `=` padding
# makes it an assignment-shaped word, which the line DESCRIBES rather than
# prints (go-to-k/cdkd#4161), so a regressed needle would print a description,
# pass the negative above and pass a prefix-only premise.
if [[ "${DEPLOY_OUT_B64}" != *"Resolved Fn::Base64: *** resolved to ***"* ]]; then
  echo "FAIL: premise: the probe deploy logged no 'Resolved Fn::Base64: *** resolved to ***' line -- the negative above passes for free (issue #2759)" >&2
  diag_output "${DEPLOY_OUT_B64}"
  exit 1
fi
echo "    OK: no 'Resolved Fn::Base64' line carried the encoded secret (#2759)"
# Issue #3119: the same site, one floor DOWN. `Base64Pin` is `Fn::Base64` over
# the literal `port:{{resolve:...:pin}}`, whose resolved input `port:q7` sits
# below the needle floor -- the #2759 detector (the needle mask) never saw it,
# so its encoding was persisted in the clear while the debug line beside it was
# already masked by position (#3100). The detector now asks the position mask
# too. Same three checks as #2759's arm, against a needle the needle-floor
# arm above can NOT stand in for: `EXPECTED_PIN_B64` shares no substring with
# `EXPECTED_PASSWORD_B64`, so a regression of the position arm alone is caught
# here and nowhere above.
B64PIN_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" '.Outputs.Base64Pin.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    elif .["Fn::Base64"] == ("port:{{resolve:secretsmanager:" + $secret + ":SecretString:pin}}") then "Fn::Base64"
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${B64PIN_SHAPE}" != "Fn::Base64" ]; then
  echo "FAIL: premise: Base64Pin synthesized as '${B64PIN_SHAPE}', not an Fn::Base64 over the framed pin reference -- the #3119 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: Base64Pin is an Fn::Base64 over the framed pin reference (${B64PIN_SHAPE})"
if grep -qF "${EXPECTED_PIN_B64}" "${B64_STATE}"; then
  echo "FAIL: state.json carries the base64 of the framed sub-floor pin -- one command decodes it (issue #3119)" >&2
  exit 1
fi
B64PIN_PERSISTED=$(jq -r '.outputs.Base64Pin // "<absent>"' "${B64_STATE}")
if [ "${B64PIN_PERSISTED}" != "***" ]; then
  echo "FAIL: state.outputs.Base64Pin is not the mask '***' -- the position arm of the Fn::Base64 detector did not fire (issue #3119); value follows" >&2
  diag_output "${B64PIN_PERSISTED}"
  exit 1
fi
echo "    OK: the Fn::Base64-over-framed-pin output persisted as the mask, not as a decodable secret (#3119)"
if [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_PIN_B64}"* ]]; then
  echo "FAIL: the probe deploy's --verbose log carries the base64 of the framed sub-floor pin (issue #3119)" >&2
  exit 1
fi
# The line itself, asserted PRESENT and masked whole on its right half: the
# negative above passes for free when the line stopped firing, and a line
# that printed the encoding would have failed the grep just before.
if [[ "${DEPLOY_OUT_B64}" != *"Resolved Fn::Base64: port:*** resolved to ***"* ]]; then
  echo "FAIL: premise: the probe deploy logged no 'Resolved Fn::Base64: port:*** resolved to ***' line -- the #3119 log negative passes for free" >&2
  diag_output "${DEPLOY_OUT_B64}"
  exit 1
fi
echo "    OK: the framed pin's Fn::Base64 line is masked on both halves (#3119)"
# Issue #2909: the DIFF of this unchanged stack, both outputs still declared.
# The diff resolves with `skipDynamicReferences`, which leaves each secret
# reference a token, and encoded the TOKEN -- never equal to the `***` the
# deploy persisted, so both outputs diffed on every run and `diff --fail` was
# permanently red. It now compares the mask, so this must exit 0.
# `Base64UserDataParam` carries the same shape as a RESOURCE property (the EC2
# `UserData` spelling: a script joined around the reference), which the diff
# compares through `DiffCalculator` rather than the Outputs diff.
echo "==> Phase 1b2b: diff --fail of the unchanged stack with the Fn::Base64 outputs and resource declared (issue #2909)"
EXPECTED_UD_B64=$(printf '#!/bin/bash\nPW=%s\n' "${EXPECTED_PASSWORD}" | base64 | tr -d '\n')
if [ -z "${EXPECTED_UD_B64}" ] \
  || [ "$(printf '%s' "${EXPECTED_UD_B64}" | base64 --decode)" != "$(printf '#!/bin/bash\nPW=%s\n' "${EXPECTED_PASSWORD}")" ]; then
  echo "FAIL: premise: could not derive/round-trip the base64 of the UserData-shaped script -- the #2909 resource arm's leak checks would be vacuous" >&2
  exit 1
fi
UD_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" '.Resources.Base64UserDataParam.Properties.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    elif .["Fn::Base64"] == ("#!/bin/bash\nPW={{resolve:secretsmanager:" + $secret + ":SecretString:password}}\n") then "Fn::Base64"
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${UD_SHAPE}" != "Fn::Base64" ]; then
  echo "FAIL: premise: Base64UserDataParam.Value synthesized as '${UD_SHAPE}', not an Fn::Base64 over the UserData-shaped script -- the #2909 resource arm is not what this deploy exercised" >&2
  exit 1
fi
if grep -qF "${EXPECTED_UD_B64}" "${B64_STATE}"; then
  echo "FAIL: state.json carries the base64 of the UserData-shaped script -- one command decodes the password (issue #2759 / #2909)" >&2
  exit 1
fi
UD_PERSISTED=$(jq -r '.resources.Base64UserDataParam.properties.Value // "<absent>"' "${B64_STATE}")
if [ "${UD_PERSISTED}" != "***" ]; then
  echo "FAIL: premise: state.resources.Base64UserDataParam.properties.Value is not the mask '***' -- the #2909 resource arm compares against something else" >&2
  diag_output "${UD_PERSISTED}"
  exit 1
fi
if [[ "${DEPLOY_OUT_B64}" == *"${EXPECTED_UD_B64}"* ]]; then
  echo "FAIL: the probe deploy's --verbose log carries the base64 of the UserData-shaped script (issue #2759 / #2909)" >&2
  exit 1
fi
echo "    OK: premise: Base64UserDataParam is an Fn::Base64 over the UserData-shaped script, persisted as '***'"
set +e
B64_DIFF_OUT=$(CDKD_TEST_BASE64_LEAK=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
B64_DIFF_RC=$?
set -e
if [[ "${B64_DIFF_OUT}" == *"${EXPECTED_PASSWORD}"* ]] \
  || [[ "${B64_DIFF_OUT}" == *"${EXPECTED_PASSWORD_B64}"* ]] \
  || [[ "${B64_DIFF_OUT}" == *"${EXPECTED_PIN_B64}"* ]] \
  || [[ "${B64_DIFF_OUT}" == *"${EXPECTED_UD_B64}"* ]]; then
  echo "FAIL: the Fn::Base64 diff output carries the password or an encoding of a secret (issue #2909)" >&2
  exit 1
fi
# Both keys COMPARED, not dropped: a value this diff failed to resolve takes
# the Outputs suppression branch, which also exits 0, and warns naming the key.
if [[ "${B64_DIFF_OUT}" == *"Base64Secret"* ]] || [[ "${B64_DIFF_OUT}" == *"Base64Pin"* ]] \
  || [[ "${B64_DIFF_OUT}" == *"Base64UserDataParam"* ]]; then
  echo "FAIL: the clean Fn::Base64 diff names Base64Secret, Base64Pin or Base64UserDataParam -- a row or a resolution warning, so they were not compared equal (issue #2909)" >&2
  diag_output "${B64_DIFF_OUT}"
  exit 1
fi
if [ "${B64_DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --fail' reported changes on the unchanged stack declaring Fn::Base64-over-a-secret outputs (rc=${B64_DIFF_RC}, issue #2909)" >&2
  diag_output "${B64_DIFF_OUT}"
  exit 1
fi
echo "    OK: the unchanged Fn::Base64-over-a-secret outputs and resource property diff clean (#2909)"
# NEGATIVE CONTROL: the same diff with the outputs NOT declared must see both
# as removed. Without it the clean exit above also passes for a diff that never
# compared these outputs at all.
set +e
B64_DIFF_GONE_OUT=$(node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
B64_DIFF_GONE_RC=$?
set -e
if [[ "${B64_DIFF_GONE_OUT}" == *"${EXPECTED_PASSWORD}"* ]] \
  || [[ "${B64_DIFF_GONE_OUT}" == *"${EXPECTED_PASSWORD_B64}"* ]] \
  || [[ "${B64_DIFF_GONE_OUT}" == *"${EXPECTED_PIN_B64}"* ]] \
  || [[ "${B64_DIFF_GONE_OUT}" == *"${EXPECTED_UD_B64}"* ]]; then
  echo "FAIL: the undeclared-outputs diff prints the password or an encoding of a secret in its REMOVE rows (issue #2909)" >&2
  exit 1
fi
if [ "${B64_DIFF_GONE_RC}" -eq 0 ] \
  || [[ "${B64_DIFF_GONE_OUT}" != *"Base64Secret"* ]] \
  || [[ "${B64_DIFF_GONE_OUT}" != *"Base64Pin"* ]] \
  || [[ "${B64_DIFF_GONE_OUT}" != *"Base64UserDataParam"* ]]; then
  echo "FAIL: premise: the diff without the Fn::Base64 outputs and resource declared did not report all three as changed (rc=${B64_DIFF_GONE_RC}) -- the clean diff above proves nothing (issue #2909)" >&2
  diag_output "${B64_DIFF_GONE_OUT}"
  exit 1
fi
echo "    OK: premise: the diff does compare these (all three reported once undeclared)"
# DROP both output keys from state before anything else runs (the resource
# needs no drop: the next deploy, without the token, deletes it). `Base64Secret`
# and `Base64Pin` are declared only for this probe deploy, so each would show as a
# REMOVE row (the negative control just above) and red the unchanged-stack
# `diff --fail` guard later in this fixture. Same direct-S3
# write idiom Phase 1f / 1f2 use, and safe for the same reason: nothing holds
# the lock between phases and the next `saveState` reads its own etag.
jq 'del(.outputs.Base64Secret, .outputs.Base64Pin)' "${B64_STATE}" > "${B64_TRIMMED}"
if jq -e 'has("outputs") and ((.outputs | has("Base64Secret")) or (.outputs | has("Base64Pin")))' "${B64_TRIMMED}" >/dev/null; then
  echo "FAIL: could not drop Base64Secret / Base64Pin from the persisted outputs -- the diff --fail guard later would red on them" >&2
  exit 1
fi
aws s3 cp "${B64_TRIMMED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b2c: an edit AROUND the reference inside one Fn::Base64 (issue #4451)
# `Base64UserDataParam` is persisted as `***`, and the edited script resolves
# to `***` too, so the diff and the deploy's no-change skip compared equal and
# the edit never reached AWS under a green deploy. The record now carries a
# fingerprint of the UNRESOLVED template value; `CDKD_TEST_BASE64_EDIT` edits
# the script around the reference. Asserted on the PARAMETER AWS holds (its
# value and its version), never on what cdkd says it did. The live value is
# compared, never printed: it decodes to the password.
echo "==> Phase 1b2c: an edit around the reference inside one Fn::Base64 reaches AWS (issue #4451)"
EXPECTED_UD_EDIT_B64=$(printf '#!/bin/bash\n# edited (issue 4451)\nPW=%s\n' "${EXPECTED_PASSWORD}" | base64 | tr -d '\n')
if [ -z "${EXPECTED_UD_EDIT_B64}" ] \
  || [ "$(printf '%s' "${EXPECTED_UD_EDIT_B64}" | base64 --decode)" != "$(printf '#!/bin/bash\n# edited (issue 4451)\nPW=%s\n' "${EXPECTED_PASSWORD}")" ] \
  || [ "${EXPECTED_UD_EDIT_B64}" = "${EXPECTED_UD_B64}" ]; then
  echo "FAIL: premise: could not derive a distinct, round-tripping base64 of the EDITED script -- the #4451 arm would be vacuous" >&2
  exit 1
fi
# no_b64_leak <what> <text>: none of the secret or its encodings in a capture.
# Checked BEFORE any `diag_output`, which does not withhold the two script
# encodings.
no_b64_leak() {
  if [[ "$2" == *"${EXPECTED_PASSWORD}"* ]] || [[ "$2" == *"${EXPECTED_PASSWORD_B64}"* ]] \
    || [[ "$2" == *"${EXPECTED_UD_B64}"* ]] || [[ "$2" == *"${EXPECTED_UD_EDIT_B64}"* ]]; then
    echo "FAIL: $1 carries the password or an encoding of a script holding it (issue #4451)" >&2
    exit 1
  fi
}
ud_live_value() {
  aws ssm get-parameter --name "${B64_UD_PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
}
ud_live_version() {
  aws ssm get-parameter --name "${B64_UD_PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.Version' --output text
}
UD_FP_BEFORE=$(jq -r '.resources.Base64UserDataParam.maskedPropertyFingerprints.Value // "<absent>"' "${B64_STATE}")
UD_IN_BEFORE=$(jq -r '.resources.Base64UserDataParam.maskedPropertyInputFingerprints.Value // "<absent>"' "${B64_STATE}")
# The text fingerprint keeps #4451's spelling (an older cdkd reads it), and the
# input fingerprint (issue #4543) is bound to it after its `+`.
if [[ "${UD_FP_BEFORE}" != sha256:* ]] || [[ "${UD_IN_BEFORE}" != inputs-sha256:* ]] \
  || [ "${UD_IN_BEFORE#*+}" != "${UD_FP_BEFORE}" ]; then
  echo "FAIL: the record of Base64UserDataParam does not carry a text fingerprint and an input fingerprint bound to it for its masked Value (read '${UD_FP_BEFORE}' / '${UD_IN_BEFORE}') -- the deploy did not record them (issues #4451, #4543)" >&2
  exit 1
fi
UD_VERSION_BEFORE=$(ud_live_version)
if [ "$(ud_live_value)" != "${EXPECTED_UD_B64}" ]; then
  echo "FAIL: premise: Base64UserDataParam does not hold the base64 of the ORIGINAL script before the edit -- the #4451 arm starts from an unknown value" >&2
  exit 1
fi
echo "    OK: premise: the record fingerprints the masked Value, and AWS holds the original script (version ${UD_VERSION_BEFORE})"
# The DIFF half: the edit is reported, and the unedited template is not (the
# control, so a row the diff prints for some other reason cannot pass this).
# The two probe outputs were dropped from state above, so BOTH diffs report
# them as additions: `--fail` must exit 1 on both, and `Base64Secret` must be
# named on both. That is the sentinel that the diff ran to completion and
# compared, so a crashed diff cannot pass the control, and only the RESOURCE
# row, labelled, tells the two apart.
set +e
B64_EDIT_DIFF_OUT=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_BASE64_EDIT=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
B64_EDIT_DIFF_RC=$?
B64_SAME_DIFF_OUT=$(CDKD_TEST_BASE64_LEAK=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
B64_SAME_DIFF_RC=$?
set -e
no_b64_leak "the edited-script diff" "${B64_EDIT_DIFF_OUT}"
no_b64_leak "the unedited-script diff" "${B64_SAME_DIFF_OUT}"
if [ "${B64_EDIT_DIFF_RC}" -ne 1 ] || [ "${B64_SAME_DIFF_RC}" -ne 1 ] \
  || [[ "${B64_EDIT_DIFF_OUT}" != *"Base64Secret"* ]] || [[ "${B64_SAME_DIFF_OUT}" != *"Base64Secret"* ]]; then
  echo "FAIL: premise: both 'cdkd diff --fail' runs must exit 1 and name the re-declared Base64Secret output (edited rc=${B64_EDIT_DIFF_RC}, unedited rc=${B64_SAME_DIFF_RC}) -- a diff that did not run to completion proves nothing (issue #4451)" >&2
  diag_output "${B64_EDIT_DIFF_OUT}"
  diag_output "${B64_SAME_DIFF_OUT}"
  exit 1
fi
if [[ "${B64_EDIT_DIFF_OUT}" != *"Base64UserDataParam"* ]] \
  || [[ "${B64_EDIT_DIFF_OUT}" != *"[masked input or expression changed]"* ]]; then
  echo "FAIL: 'cdkd diff' of the edited script does not report Base64UserDataParam with '[masked input or expression changed]' -- an edit around the reference reads as unchanged (issue #4451)" >&2
  diag_output "${B64_EDIT_DIFF_OUT}"
  exit 1
fi
if [[ "${B64_SAME_DIFF_OUT}" == *"Base64UserDataParam"* ]]; then
  echo "FAIL: 'cdkd diff' of the UNEDITED script reports Base64UserDataParam -- the edited-script row above is not evidence of the fingerprint (issue #4451)" >&2
  diag_output "${B64_SAME_DIFF_OUT}"
  exit 1
fi
echo "    OK: the diff reports the edited script, labelled, and not the unedited one"
# The DEPLOY half.
if ! DEPLOY_OUT_B64_EDIT=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_BASE64_EDIT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_b64_leak "the failed edited-script deploy's log" "${DEPLOY_OUT_B64_EDIT}"
  echo "FAIL: the edited-script deploy exited non-zero (issue #4451)" >&2
  diag_output "${DEPLOY_OUT_B64_EDIT}"
  exit 1
fi
no_b64_leak "the edited-script deploy's --verbose log" "${DEPLOY_OUT_B64_EDIT}"
if [ "$(ud_live_value)" != "${EXPECTED_UD_EDIT_B64}" ]; then
  echo "FAIL: after a green deploy of the edited script, Base64UserDataParam does not hold its base64 -- the edit around the secret reference was never sent (issue #4451)" >&2
  exit 1
fi
UD_VERSION_EDITED=$(ud_live_version)
case "${UD_VERSION_BEFORE}${UD_VERSION_EDITED}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: Base64UserDataParam's version did not read as a number (${UD_VERSION_BEFORE} / ${UD_VERSION_EDITED}) (issue #4451)" >&2
    exit 1
    ;;
esac
if [ -z "${UD_VERSION_BEFORE}" ] || [ -z "${UD_VERSION_EDITED}" ] \
  || [ "${UD_VERSION_EDITED}" -le "${UD_VERSION_BEFORE}" ]; then
  echo "FAIL: Base64UserDataParam's version did not advance with the edit (${UD_VERSION_BEFORE} -> ${UD_VERSION_EDITED}) (issue #4451)" >&2
  exit 1
fi
B64_EDIT_STATE=$(mktemp)
SCRATCH_FILES+=("${B64_EDIT_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${B64_EDIT_STATE}" --quiet
# no_b64_in_state <what> <file>: neither script's encoding nor the password's.
no_b64_in_state() {
  if grep -qF "${EXPECTED_UD_EDIT_B64}" "$2" || grep -qF "${EXPECTED_UD_B64}" "$2" \
    || grep -qF "${EXPECTED_PASSWORD_B64}" "$2"; then
    echo "FAIL: $1 carries the base64 of a script holding the password, or of the password (issue #4451)" >&2
    exit 1
  fi
}
no_b64_in_state "state.json after the edit" "${B64_EDIT_STATE}"
UD_EDIT_PERSISTED=$(jq -r '.resources.Base64UserDataParam.properties.Value // "<absent>"' "${B64_EDIT_STATE}")
UD_FP_EDITED=$(jq -r '.resources.Base64UserDataParam.maskedPropertyFingerprints.Value // "<absent>"' "${B64_EDIT_STATE}")
UD_IN_EDITED=$(jq -r '.resources.Base64UserDataParam.maskedPropertyInputFingerprints.Value // "<absent>"' "${B64_EDIT_STATE}")
if [ "${UD_EDIT_PERSISTED}" != "***" ] || [[ "${UD_FP_EDITED}" != sha256:* ]] \
  || [ "${UD_FP_EDITED}" = "${UD_FP_BEFORE}" ] || [ "${UD_IN_EDITED#*+}" != "${UD_FP_EDITED}" ]; then
  echo "FAIL: after the edit the record should hold '***' with a NEW fingerprint (fingerprint ${UD_FP_BEFORE} -> ${UD_FP_EDITED}) (issue #4451)" >&2
  exit 1
fi
echo "    OK: the edit reached AWS (version ${UD_VERSION_BEFORE} -> ${UD_VERSION_EDITED}), and the record holds '***' with a new fingerprint"
# The no-churn half: an unchanged redeploy of the edited template sends
# nothing, so the parameter's version stays where the edit left it.
if ! DEPLOY_OUT_B64_SAME=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_BASE64_EDIT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_b64_leak "the failed unchanged redeploy's log" "${DEPLOY_OUT_B64_SAME}"
  echo "FAIL: the unchanged redeploy of the edited script exited non-zero (issue #4451)" >&2
  diag_output "${DEPLOY_OUT_B64_SAME}"
  exit 1
fi
no_b64_leak "the unchanged redeploy's --verbose log" "${DEPLOY_OUT_B64_SAME}"
UD_VERSION_SAME=$(ud_live_version)
if [ "${UD_VERSION_SAME}" != "${UD_VERSION_EDITED}" ]; then
  echo "FAIL: an unchanged redeploy re-sent Base64UserDataParam (version ${UD_VERSION_EDITED} -> ${UD_VERSION_SAME}) -- the fingerprint churns (issue #4451)" >&2
  exit 1
fi
echo "    OK: the unchanged redeploy sent nothing (version stays ${UD_VERSION_SAME})"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${B64_EDIT_STATE}" --quiet
no_b64_in_state "state.json after the unchanged redeploy" "${B64_EDIT_STATE}"

# The LEGACY-UPGRADE half: a record an older cdkd wrote has no fingerprint.
# Stripped here, the same direct-S3 write idiom as the output drops; nothing
# holds the lock between phases. Also drops the two probe outputs both deploys
# declared again, for the later `diff --fail` guard.
jq 'del(.outputs.Base64Secret, .outputs.Base64Pin)
  | del(.resources.Base64UserDataParam.maskedPropertyFingerprints)
  | del(.resources.Base64UserDataParam.maskedPropertyInputFingerprints)' "${B64_EDIT_STATE}" > "${B64_TRIMMED}"
# `jq -e` exits 5 on an error (a missing record would make `has` fail), and
# an `if` reads that as false: so the record's ABSENCE is a premise failure
# stated in the filter, and the premise is asserted as a positive `true`.
if [ "$(jq -r '(.resources.Base64UserDataParam // null) as $r
  | ($r != null and ($r | has("maskedPropertyFingerprints") | not)
     and ($r | has("maskedPropertyInputFingerprints") | not)
     and $r.properties.Value == "***")' "${B64_TRIMMED}")" != "true" ]; then
  echo "FAIL: premise: could not strip the fingerprint from a masked Base64UserDataParam record -- the legacy-upgrade arm would test nothing (issue #4451)" >&2
  exit 1
fi
aws s3 cp "${B64_TRIMMED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
# An unchanged deploy over the legacy record: nothing sent, field restored.
# This deploy's no-change save is ALSO triggered by the two probe outputs it
# declares again (`outputsChanged`), so it does not prove the backfill alone
# triggers a save; the unit test in
# `tests/unit/deployment/deploy-engine-base64-secret-noop.test.ts` pins that.
# What it does prove is the live half: no version bump, the field restored.
if ! DEPLOY_OUT_B64_LEGACY=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_BASE64_EDIT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_b64_leak "the failed legacy-upgrade deploy's log" "${DEPLOY_OUT_B64_LEGACY}"
  echo "FAIL: the unchanged deploy over a fingerprint-less record exited non-zero (issue #4451)" >&2
  diag_output "${DEPLOY_OUT_B64_LEGACY}"
  exit 1
fi
no_b64_leak "the legacy-upgrade deploy's --verbose log" "${DEPLOY_OUT_B64_LEGACY}"
if [ "$(ud_live_version)" != "${UD_VERSION_EDITED}" ]; then
  echo "FAIL: the first deploy over a fingerprint-less record re-sent Base64UserDataParam -- an upgrade must send what it sent before (issue #4451)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${B64_EDIT_STATE}" --quiet
no_b64_in_state "state.json after the legacy-upgrade deploy" "${B64_EDIT_STATE}"
UD_FP_RESTORED=$(jq -r '.resources.Base64UserDataParam.maskedPropertyFingerprints.Value // "<absent>"' "${B64_EDIT_STATE}")
UD_IN_RESTORED=$(jq -r '.resources.Base64UserDataParam.maskedPropertyInputFingerprints.Value // "<absent>"' "${B64_EDIT_STATE}")
# The backfill writes the text fingerprint and the same deploy's diff
# re-baselines it to the input fingerprint (issue #4543), which equals the one
# the edit deploy stamped.
if [ "${UD_FP_RESTORED}" != "${UD_FP_EDITED}" ] || [ "${UD_IN_RESTORED}" != "${UD_IN_EDITED}" ]; then
  echo "FAIL: the legacy-upgrade deploy did not backfill the text fingerprint and re-baseline the input fingerprint of the deployed template (${UD_FP_EDITED} / ${UD_IN_EDITED} expected, read ${UD_FP_RESTORED} / ${UD_IN_RESTORED}) (issues #4451, #4543)" >&2
  exit 1
fi
echo "    OK: a fingerprint-less record: the unchanged deploy sent nothing and backfilled the field"
# ...and the NEXT edit (back to the original script) is sent.
if ! DEPLOY_OUT_B64_BACK=$(CDKD_TEST_BASE64_LEAK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_b64_leak "the failed post-upgrade edit deploy's log" "${DEPLOY_OUT_B64_BACK}"
  echo "FAIL: the edit deploy after the backfill exited non-zero (issue #4451)" >&2
  diag_output "${DEPLOY_OUT_B64_BACK}"
  exit 1
fi
no_b64_leak "the post-upgrade edit deploy's --verbose log" "${DEPLOY_OUT_B64_BACK}"
if [ "$(ud_live_value)" != "${EXPECTED_UD_B64}" ]; then
  echo "FAIL: the edit after the backfill was not sent -- Base64UserDataParam does not hold the original script again (issue #4451)" >&2
  exit 1
fi
UD_VERSION_BACK=$(ud_live_version)
case "${UD_VERSION_BACK}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: Base64UserDataParam's version did not read as a number (${UD_VERSION_BACK}) (issue #4451)" >&2
    exit 1
    ;;
esac
if [ "${UD_VERSION_BACK}" -le "${UD_VERSION_EDITED}" ]; then
  echo "FAIL: Base64UserDataParam's version did not advance with the post-upgrade edit (${UD_VERSION_EDITED} -> ${UD_VERSION_BACK}) (issue #4451)" >&2
  exit 1
fi
echo "    OK: the edit after the backfill reached AWS (version ${UD_VERSION_EDITED} -> ${UD_VERSION_BACK})"
# Drop the two probe outputs this last deploy declared again.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${B64_EDIT_STATE}" --quiet
no_b64_in_state "state.json after the post-upgrade edit" "${B64_EDIT_STATE}"
jq 'del(.outputs.Base64Secret, .outputs.Base64Pin)' "${B64_EDIT_STATE}" > "${B64_TRIMMED}"
if jq -e 'has("outputs") and ((.outputs | has("Base64Secret")) or (.outputs | has("Base64Pin")))' "${B64_TRIMMED}" >/dev/null; then
  echo "FAIL: could not drop Base64Secret / Base64Pin from the persisted outputs after Phase 1b2c -- the diff --fail guard later would red on them" >&2
  exit 1
fi
aws s3 cp "${B64_TRIMMED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b2d: a PARAMETER the masked script reads changes (issue #4543) --
# `B64InputUdParam` is `Fn::Base64` over a script joining the `UdInput`
# parameter and the password reference, persisted as `***`. A new value of the
# parameter leaves the property's template text as it was, so the #4451 text
# fingerprint did not move and the deploy kept the old script under a green
# run. The fingerprint now covers the parameter's resolved value (a non-secret
# input). `CDKD_TEST_UD_INPUT` changes only the parameter's `Default`.
# Asserted on the parameter AWS holds; the live value is compared, never
# printed (it decodes to the password).
echo "==> Phase 1b2d: a new value of a parameter the masked script reads reaches AWS (issue #4543)"
in_script() { printf '#!/bin/bash\nINPUT=%s\nPW=%s\n' "$1" "${EXPECTED_PASSWORD}"; }
EXPECTED_IN_ONE_B64=$(in_script one | base64 | tr -d '\n')
EXPECTED_IN_TWO_B64=$(in_script two | base64 | tr -d '\n')
if [ -z "${EXPECTED_IN_ONE_B64}" ] || [ -z "${EXPECTED_IN_TWO_B64}" ] \
  || [ "${EXPECTED_IN_ONE_B64}" = "${EXPECTED_IN_TWO_B64}" ] \
  || [ "$(printf '%s' "${EXPECTED_IN_TWO_B64}" | base64 --decode)" != "$(in_script two)" ]; then
  echo "FAIL: premise: could not derive two distinct, round-tripping encodings of the parameter-reading script -- the #4543 arm would be vacuous" >&2
  exit 1
fi
# no_in_leak <what> <text>: neither encoding, nor the password, nor the #4451
# arm's encodings. Checked BEFORE any `diag_output`, which withholds none of
# the script encodings.
no_in_leak() {
  no_b64_leak "$1" "$2"
  if [[ "$2" == *"${EXPECTED_IN_ONE_B64}"* ]] || [[ "$2" == *"${EXPECTED_IN_TWO_B64}"* ]]; then
    echo "FAIL: $1 carries an encoding of the parameter-reading script, which holds the password (issue #4543)" >&2
    exit 1
  fi
}
no_in_in_state() {
  no_b64_in_state "$1" "$2"
  if grep -qF "${EXPECTED_IN_ONE_B64}" "$2" || grep -qF "${EXPECTED_IN_TWO_B64}" "$2"; then
    echo "FAIL: $1 carries an encoding of the parameter-reading script, which holds the password (issue #4543)" >&2
    exit 1
  fi
}
in_live_value() {
  aws ssm get-parameter --name "${B64_IN_PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.Value' --output text
}
in_live_version() {
  aws ssm get-parameter --name "${B64_IN_PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.Version' --output text
}
IN_STATE=$(mktemp)
SCRATCH_FILES+=("${IN_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${IN_STATE}" --quiet
no_in_in_state "state.json before the parameter change" "${IN_STATE}"
# The property and the parameter as the last deploy synthesized them
# (INPUT=one); compared with the changed deploy's synth below, the premise
# that only the parameter's Default moved.
in_synth() { jq -c "$1" "${SYNTH_TEMPLATE}" 2>/dev/null; }
IN_SYNTH_ONE=$(in_synth '.Resources.B64InputUdParam.Properties.Value')
IN_DEFAULT_ONE=$(in_synth '.Parameters.UdInput.Default')
if [ -z "${IN_SYNTH_ONE}" ] || [ "${IN_SYNTH_ONE}" = "null" ] \
  || [[ "${IN_SYNTH_ONE}" != *'"Ref":"UdInput"'* ]] || [ "${IN_DEFAULT_ONE}" != '"one"' ]; then
  echo "FAIL: premise: the last synth's B64InputUdParam.Value does not read {Ref: UdInput}, or UdInput's Default is not \"one\" (${IN_DEFAULT_ONE}) (issue #4543)" >&2
  exit 1
fi
IN_FP_BEFORE=$(jq -r '.resources.B64InputUdParam.maskedPropertyInputFingerprints.Value // "<absent>"' "${IN_STATE}")
IN_TEXT_BEFORE=$(jq -r '.resources.B64InputUdParam.maskedPropertyFingerprints.Value // "<absent>"' "${IN_STATE}")
IN_PERSISTED=$(jq -r '.resources.B64InputUdParam.properties.Value // "<absent>"' "${IN_STATE}")
if [ "${IN_PERSISTED}" != "***" ] || [[ "${IN_FP_BEFORE}" != inputs-sha256:* ]] \
  || [ "${IN_FP_BEFORE#*+}" != "${IN_TEXT_BEFORE}" ]; then
  echo "FAIL: premise: B64InputUdParam should be recorded as '***' with an input fingerprint (value '${IN_PERSISTED}', fingerprint '${IN_FP_BEFORE}') (issue #4543)" >&2
  exit 1
fi
if [ "$(in_live_value)" != "${EXPECTED_IN_ONE_B64}" ]; then
  echo "FAIL: premise: B64InputUdParam does not hold the script for INPUT=one before the change (issue #4543)" >&2
  exit 1
fi
IN_VERSION_BEFORE=$(in_live_version)
echo "    OK: premise: the property reads {Ref: UdInput}, is recorded '***' with an input fingerprint, and AWS holds INPUT=one (version ${IN_VERSION_BEFORE})"
# The DIFF half, with its control; both runs name the re-declared probe
# output (dropped from state after Phase 1b2c), the sentinel that the diff
# ran to completion.
set +e
IN_DIFF_OUT=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_UD_INPUT=two node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
IN_DIFF_RC=$?
IN_SAME_DIFF_OUT=$(CDKD_TEST_BASE64_LEAK=true node "${LOCAL_DIST}" diff "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --fail 2>&1)
IN_SAME_DIFF_RC=$?
set -e
no_in_leak "the changed-parameter diff" "${IN_DIFF_OUT}"
no_in_leak "the unchanged-parameter diff" "${IN_SAME_DIFF_OUT}"
if [ "${IN_DIFF_RC}" -ne 1 ] || [ "${IN_SAME_DIFF_RC}" -ne 1 ] \
  || [[ "${IN_DIFF_OUT}" != *"Base64Secret"* ]] || [[ "${IN_SAME_DIFF_OUT}" != *"Base64Secret"* ]]; then
  echo "FAIL: premise: both 'cdkd diff --fail' runs must exit 1 and name the re-declared Base64Secret output (changed rc=${IN_DIFF_RC}, unchanged rc=${IN_SAME_DIFF_RC}) (issue #4543)" >&2
  diag_output "${IN_DIFF_OUT}"
  diag_output "${IN_SAME_DIFF_OUT}"
  exit 1
fi
if [[ "${IN_DIFF_OUT}" != *"B64InputUdParam"* ]] \
  || [[ "${IN_DIFF_OUT}" != *"[masked input or expression changed]"* ]]; then
  echo "FAIL: 'cdkd diff' with the new parameter value does not report B64InputUdParam, labelled -- the masked property reads as unchanged (issue #4543)" >&2
  diag_output "${IN_DIFF_OUT}"
  exit 1
fi
if [[ "${IN_SAME_DIFF_OUT}" == *"B64InputUdParam"* ]]; then
  echo "FAIL: 'cdkd diff' with the UNCHANGED parameter reports B64InputUdParam -- the row above is not evidence of the input fingerprint (issue #4543)" >&2
  diag_output "${IN_SAME_DIFF_OUT}"
  exit 1
fi
echo "    OK: the diff reports the parameter change on the masked property, and not the unchanged one"
# The DEPLOY half.
if ! DEPLOY_OUT_IN=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_UD_INPUT=two node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_in_leak "the failed changed-parameter deploy's log" "${DEPLOY_OUT_IN}"
  echo "FAIL: the changed-parameter deploy exited non-zero (issue #4543)" >&2
  diag_output "${DEPLOY_OUT_IN}"
  exit 1
fi
no_in_leak "the changed-parameter deploy's --verbose log" "${DEPLOY_OUT_IN}"
# Premise: that deploy synthesized the SAME property text and only a new
# Default, so what moved is the resolved input, not a template edit.
if [ "$(in_synth '.Resources.B64InputUdParam.Properties.Value')" != "${IN_SYNTH_ONE}" ] \
  || [ "$(in_synth '.Parameters.UdInput.Default')" != '"two"' ]; then
  echo "FAIL: premise: the changed-parameter deploy synthesized a different B64InputUdParam.Value, or UdInput's Default is not \"two\" -- the arm would test a template edit (issue #4543)" >&2
  exit 1
fi
if [ "$(in_live_value)" != "${EXPECTED_IN_TWO_B64}" ]; then
  echo "FAIL: after a green deploy with the new parameter value, B64InputUdParam does not hold the script for INPUT=two -- the changed input was never sent (issue #4543)" >&2
  exit 1
fi
IN_VERSION_AFTER=$(in_live_version)
case "${IN_VERSION_BEFORE}${IN_VERSION_AFTER}" in
  '' | *[!0-9]*)
    echo "FAIL: premise: B64InputUdParam's version did not read as a number (${IN_VERSION_BEFORE} / ${IN_VERSION_AFTER}) (issue #4543)" >&2
    exit 1
    ;;
esac
if [ "${IN_VERSION_AFTER}" -le "${IN_VERSION_BEFORE}" ]; then
  echo "FAIL: B64InputUdParam's version did not advance with the parameter change (${IN_VERSION_BEFORE} -> ${IN_VERSION_AFTER}) (issue #4543)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${IN_STATE}" --quiet
no_in_in_state "state.json after the parameter change" "${IN_STATE}"
IN_FP_AFTER=$(jq -r '.resources.B64InputUdParam.maskedPropertyInputFingerprints.Value // "<absent>"' "${IN_STATE}")
IN_TEXT_AFTER=$(jq -r '.resources.B64InputUdParam.maskedPropertyFingerprints.Value // "<absent>"' "${IN_STATE}")
if [ "$(jq -r '.resources.B64InputUdParam.properties.Value // "<absent>"' "${IN_STATE}")" != "***" ] \
  || [[ "${IN_FP_AFTER}" != inputs-sha256:* ]] || [ "${IN_FP_AFTER}" = "${IN_FP_BEFORE}" ]; then
  echo "FAIL: after the parameter change the record should hold '***' with a NEW input fingerprint (${IN_FP_BEFORE} -> ${IN_FP_AFTER}) (issue #4543)" >&2
  exit 1
fi
# The text half of the entry did not move: the template text is the same.
if [ "${IN_FP_AFTER#*+}" != "${IN_FP_BEFORE#*+}" ] || [ "${IN_TEXT_AFTER}" != "${IN_TEXT_BEFORE}" ] \
  || [ "${IN_FP_AFTER#*+}" != "${IN_TEXT_AFTER}" ]; then
  echo "FAIL: the text fingerprint moved although the property's template text did not, or the input fingerprint is not bound to it (issue #4543)" >&2
  exit 1
fi
echo "    OK: the new parameter value reached AWS (version ${IN_VERSION_BEFORE} -> ${IN_VERSION_AFTER}); the input half moved, the text half did not"
# The no-churn half: an unchanged redeploy with the new value sends nothing.
if ! DEPLOY_OUT_IN_SAME=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_UD_INPUT=two node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
  no_in_leak "the failed unchanged-parameter redeploy's log" "${DEPLOY_OUT_IN_SAME}"
  echo "FAIL: the unchanged redeploy with the new parameter value exited non-zero (issue #4543)" >&2
  diag_output "${DEPLOY_OUT_IN_SAME}"
  exit 1
fi
no_in_leak "the unchanged-parameter redeploy's --verbose log" "${DEPLOY_OUT_IN_SAME}"
if [ "$(in_live_version)" != "${IN_VERSION_AFTER}" ]; then
  echo "FAIL: an unchanged redeploy re-sent B64InputUdParam -- the input fingerprint churns (issue #4543)" >&2
  exit 1
fi
echo "    OK: the unchanged redeploy sent nothing (version stays ${IN_VERSION_AFTER})"
# Drop the two probe outputs these deploys declared again, for the later
# `diff --fail` guard.
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${IN_STATE}" --quiet
no_in_in_state "state.json after the unchanged-parameter redeploy" "${IN_STATE}"
jq 'del(.outputs.Base64Secret, .outputs.Base64Pin)' "${IN_STATE}" > "${B64_TRIMMED}"
if jq -e 'has("outputs") and ((.outputs | has("Base64Secret")) or (.outputs | has("Base64Pin")))' "${B64_TRIMMED}" >/dev/null; then
  echo "FAIL: could not drop Base64Secret / Base64Pin from the persisted outputs after Phase 1b2d -- the diff --fail guard later would red on them" >&2
  exit 1
fi
aws s3 cp "${B64_TRIMMED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b2e: two secret values OVERLAP inside one leaf (issue #4986) ----
# `CDKD_TEST_OVERLAP` declares `OverlapSecret` (`head` / `tail`, sharing the
# five characters `shr4d`) and `OverlapParam`, whose value is the literal
# `cdkd-ovl-head-` + the `tail` reference and whose description reads `head`
# whole. The value resolves to `cdkd-ovl-head-shr4d-tail-cdkd-ovl`, holding
# both plaintexts. The leftmost-first scan replaced `head` and persisted
# `{{resolve:...:head}}-tail-cdkd-ovl`: `-tail-cdkd-ovl` is the rest of `tail`,
# text the template never states. Fixed, the value persists as the mask. The
# Phase 1b2d tokens ride along, so this deploy adds the two resources and
# changes nothing else; Phase 1b3's deploy, without the token, deletes them.
echo "==> Phase 1b2e: two overlapping secret values in one leaf persist as the mask (issue #4986)"
OVL_HEAD="cdkd-ovl-head-shr4d"
OVL_TAIL="shr4d-tail-cdkd-ovl"
OVL_LEAF="cdkd-ovl-head-shr4d-tail-cdkd-ovl"
# The rest of `tail` past the shared characters: the pre-fix leak, and text
# the template does not hold.
OVL_TAIL_REST="-tail-cdkd-ovl"
OVL_SECRET_NAME="${OVERLAP_NAME}"
OVL_PARAM_NAME="${OVERLAP_NAME}"
# Premise, on the literals themselves: the two values overlap in the leaf
# without either containing the other, which is the shape under test.
if [[ "${OVL_LEAF}" != "${OVL_HEAD}"* ]] || [[ "${OVL_LEAF}" != *"${OVL_TAIL}" ]] \
  || [ $(( ${#OVL_HEAD} + ${#OVL_TAIL} )) -le ${#OVL_LEAF} ] \
  || [[ "${OVL_HEAD}" == *"${OVL_TAIL}"* ]] || [[ "${OVL_TAIL}" == *"${OVL_HEAD}"* ]] \
  || [[ "${OVL_TAIL}" != *"${OVL_TAIL_REST}" ]]; then
  echo "FAIL: premise: OVL_HEAD and OVL_TAIL do not overlap inside OVL_LEAF the way the #4986 arm needs" >&2
  exit 1
fi
ovl_live_version() {
  aws ssm get-parameter --name "${OVL_PARAM_NAME}" --region "${REGION}" \
    --query 'Parameter.Version' --output text
}
# ovl_shown <value>: the value with every overlap piece replaced, for a
# failure message. No log negative here: OverlapSecret declares both values as
# a template literal, so a verbose create line may print them by design, and
# the log maskers already mask the union of overlapping matches.
ovl_shown() {
  local v="$1"
  v=${v//"${OVL_HEAD}"/<head>}
  v=${v//"${OVL_TAIL}"/<tail>}
  v=${v//"${OVL_TAIL_REST}"/<rest-of-tail>}
  v=${v//shr4d/<shared>}
  printf '%s\n' "${v}"
}
OVL_STATE=$(mktemp)
OVL_RECORD=$(mktemp)
SCRATCH_FILES+=("${OVL_STATE}" "${OVL_RECORD}")
# ovl_assert_state <what>: OverlapParam's value is the mask, its description
# keeps the `head` reference (so `head` was recorded in this resource's map),
# and no record but OverlapSecret's own (which declares both values in the
# template, by design) holds either value or the leaked rest.
ovl_assert_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${OVL_STATE}" --quiet
  local value description
  value=$(jq -r '.resources.OverlapParam.properties.Value // "<absent>"' "${OVL_STATE}")
  description=$(jq -r '.resources.OverlapParam.properties.Description // "<absent>"' "${OVL_STATE}")
  if [ "${description}" != "{{resolve:secretsmanager:${OVL_SECRET_NAME}:SecretString:head}}" ]; then
    echo "FAIL: premise: $1: OverlapParam.Description is not the head reference -- head was not recorded beside the leaf (issue #4986)" >&2
    ovl_shown "${description}" >&2
    exit 1
  fi
  if ! jq -e '.resources | has("OverlapSecret")' "${OVL_STATE}" >/dev/null; then
    echo "FAIL: premise: $1 records no resources.OverlapSecret -- the delete below would be a no-op (issue #4986)" >&2
    exit 1
  fi
  jq 'del(.resources.OverlapSecret)' "${OVL_STATE}" > "${OVL_RECORD}"
  if grep -qF -e "${OVL_HEAD}" -e "${OVL_TAIL}" -e "${OVL_TAIL_REST}" -e "shr4d" "${OVL_RECORD}"; then
    echo "FAIL: $1 holds an overlap secret value or a piece of one in plaintext outside OverlapSecret's own record (issue #4986); OverlapParam.Value follows, pieces replaced" >&2
    ovl_shown "${value}" >&2
    exit 1
  fi
  if [ "${value}" != "***" ]; then
    echo "FAIL: $1: OverlapParam.Value is not the mask '***' (issue #4986); value follows, pieces replaced" >&2
    ovl_shown "${value}" >&2
    exit 1
  fi
}
if ! DEPLOY_OUT_OVL=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_UD_INPUT=two CDKD_TEST_OVERLAP=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_OVERLAP probe deploy exited non-zero (issue #4986)" >&2
  diag_output "$(ovl_shown "${DEPLOY_OUT_OVL}")"
  exit 1
fi
# Premise: the synthesized leaf is the literal prefix + the tail reference, and
# the description the head reference, both plain strings.
# Premise: the secret's record is `OverlapSecret` exactly, the id
# `ovl_assert_state` deletes before its grep. An L2 hash suffix (or a rename)
# would make that delete a silent no-op and the grep hit the secret's own
# by-design plaintext.
if [ "$(jq -r '.Resources.OverlapSecret.Type // "absent"' "${SYNTH_TEMPLATE}")" != "AWS::SecretsManager::Secret" ]; then
  echo "FAIL: premise: the synthesized template holds no Resources.OverlapSecret of type AWS::SecretsManager::Secret -- ovl_assert_state's delete would be a no-op (issue #4986)" >&2
  exit 1
fi
OVL_SHAPE=$(jq -r --arg s "${OVL_SECRET_NAME}" '.Resources.OverlapParam.Properties
  | if . == null then "absent"
    elif .Value == ("cdkd-ovl-head-{{resolve:secretsmanager:" + $s + ":SecretString:tail}}")
      and .Description == ("{{resolve:secretsmanager:" + $s + ":SecretString:head}}") then "ok"
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${OVL_SHAPE}" != "ok" ]; then
  echo "FAIL: premise: OverlapParam synthesized as '${OVL_SHAPE}', not the literal prefix + tail reference with a head-reference description (issue #4986)" >&2
  exit 1
fi
# Premise: AWS holds the resolved leaf, so both values really were resolved and
# overlap in it. Compared, never printed.
if [ "$(aws ssm get-parameter --name "${OVL_PARAM_NAME}" --region "${REGION}" \
  --query 'Parameter.Value' --output text)" != "${OVL_LEAF}" ]; then
  echo "FAIL: premise: the live OverlapParam value is not the resolved overlapping leaf (issue #4986)" >&2
  exit 1
fi
ovl_assert_state "state.json after the CDKD_TEST_OVERLAP deploy"
echo "    OK: the overlapping leaf persisted as the mask, with no piece of either value in state (#4986)"
# The same deploy again: the masked leaf must compare unchanged, so nothing is
# re-sent (a persisted form the next deploy cannot reproduce would be a
# perpetual UPDATE).
OVL_VERSION=$(ovl_live_version)
if ! DEPLOY_OUT_OVL_SAME=$(CDKD_TEST_BASE64_LEAK=true CDKD_TEST_UD_INPUT=two CDKD_TEST_OVERLAP=true \
  node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the unchanged CDKD_TEST_OVERLAP redeploy exited non-zero (issue #4986)" >&2
  diag_output "$(ovl_shown "${DEPLOY_OUT_OVL_SAME}")"
  exit 1
fi
if [ -z "${OVL_VERSION}" ] || [ "$(ovl_live_version)" != "${OVL_VERSION}" ]; then
  echo "FAIL: the unchanged redeploy re-sent OverlapParam (version ${OVL_VERSION} moved) -- the masked leaf does not compare unchanged (issue #4986)" >&2
  exit 1
fi
ovl_assert_state "state.json after the unchanged CDKD_TEST_OVERLAP redeploy"
echo "    OK: the unchanged redeploy sent nothing (version stays ${OVL_VERSION}) and kept the mask (#4986)"
# Drop the two Phase 1b2 outputs these deploys declared again, for the later
# `diff --fail` guard, exactly as Phase 1b2d does.
jq 'del(.outputs.Base64Secret, .outputs.Base64Pin)' "${OVL_STATE}" > "${B64_TRIMMED}"
if jq -e 'has("outputs") and ((.outputs | has("Base64Secret")) or (.outputs | has("Base64Pin")))' "${B64_TRIMMED}" >/dev/null; then
  echo "FAIL: could not drop Base64Secret / Base64Pin from the persisted outputs after Phase 1b2e -- the diff --fail guard later would red on them" >&2
  exit 1
fi
aws s3 cp "${B64_TRIMMED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- issue #2743: WHERE the password sits in a persisted document ---------
# A whole-file grep for the password cannot be the assertion: this fixture's
# own `secretsmanager.Secret` is declared from `SecretValue.unsafePlainText`,
# so `resources.<Secret>.properties.SecretString` holds it in state BY DESIGN
# (a template literal, not a resolved reference). What the #2743 phases must
# prove is that no NEW position holds it, so they compare the SET OF PATHS.
#
# assert_password_paths <what> <by-design|none> <json-or-jsonl-file>
#   by-design: exactly the one SecretString path above must hold the password
#              (its DISAPPEARING is noticed too -- then this scan is reading
#              something other than the state record it thinks it is);
#   none:      no path may hold it (journal, deployment events).
# Slurped, so a JSONL events stream is one input like any other; the leading
# document index is dropped from the by-design match and kept in the report.
# A KEY holding the password counts like a value (the whole-file grep this
# replaced caught both). On failure the PATHS are printed and never a value,
# and a path SEGMENT that itself carried the password is masked the same way.
assert_password_paths() {
  local what="$1" expect="$2" file="$3" found docs
  # CONTENT FLOOR, first: `jq -rs` slurps an EMPTY file to `[]`, prints nothing
  # and exits 0, so without this the `none` arm passes for free over a
  # zero-byte or truncated document -- the shape a failed `aws s3 cp` leaves.
  docs=$(jq -rs 'length' "${file}" 2>/dev/null) || docs=""
  if [ -z "${docs}" ] || [ "${docs}" -lt 1 ] 2>/dev/null; then
    echo "FAIL: ${what}: the document to scan held no JSON value at all (read '${docs:-<unparsable>}') -- the password scan would pass vacuously (issue #2743)" >&2
    exit 1
  fi
  found=$(jq -rs --arg pw "${EXPECTED_PASSWORD}" '
    . as $docs
    | ([paths(type == "string" and contains($pw))]
       + [paths | select((.[-1] | type) == "string" and (.[-1] | contains($pw)))])
    | unique
    | map(
        . as $p
        | if ($p | length) == 5 and $p[1] == "resources" and $p[3] == "properties"
             and $p[4] == "SecretString"
             and ($docs[$p[0]].resources[$p[2]].resourceType == "AWS::SecretsManager::Secret")
          then "BY-DESIGN"
          # `split`/`join`, never `gsub`: `gsub` reads the password as a REGEX,
          # so a future value holding `(` or `[` would make jq ERROR here and
          # the run would die under the parse message below, which is not what
          # happened. Detection above is literal (`contains`); so is this.
          else ($p | map(tostring) | join(".") | split($pw) | join("<PW>")) end)
    | sort | .[]' "${file}") || {
    echo "FAIL: ${what}: could not parse the document to locate the password (issue #2743)" >&2
    exit 1
  }
  local wanted=""
  [ "${expect}" = "by-design" ] && wanted="BY-DESIGN"
  if [ "${found}" != "${wanted}" ]; then
    echo "FAIL: ${what}: the resolved password sits at an unexpected set of paths (issue #2743). Expected '${wanted:-<none>}', found:" >&2
    printf '%s\n' "${found:-<none>}" >&2
    exit 1
  fi
}

# --- Phase 1b3: a secret in a reference's SERVICE position, as an OUTPUT (issue #2743)
# `CDKD_TEST_SERVICE_SPAN=output` declares `ServiceSpanLeak`, an `Fn::Sub`
# whose body `{{resolve:${Pw}}}` assembles `{{resolve:<password>}}`. The
# resolver's unsupported-service arm used to warn and LEAVE that token in the
# value: `state.outputs.ServiceSpanLeak` held the password and the deploy
# summary's `Outputs:` line printed it, at default verbosity, under exit 0.
# The token is now refused, so the output is warned about and skipped. Its own
# deploy, for the reason Phase 1b2 states: a failing output freezes the bag.
echo "==> Phase 1b3: CDKD_TEST_SERVICE_SPAN=output probe deploy (issue #2743)"
if ! DEPLOY_OUT_SPAN=$(CDKD_TEST_SERVICE_SPAN=output node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_SERVICE_SPAN=output probe deploy exited non-zero -- a refused OUTPUT is warned about and skipped, and the deploy exits 0 (issue #2743)" >&2
  diag_output "${DEPLOY_OUT_SPAN}"
  exit 1
fi
SPAN_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" '.Outputs.ServiceSpanLeak.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    else .["Fn::Sub"] end
  | if . == null then "absent"
    elif (type == "array" and length == 2
          and .[0] == "{{resolve:${Pw}}}"
          and .[1].Pw == ("{{resolve:secretsmanager:" + $secret + ":SecretString:password}}")) then "Fn::Sub"
    elif . == "not-an-intrinsic" or . == "absent" then .
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${SPAN_SHAPE}" != "Fn::Sub" ]; then
  echo "FAIL: premise: ServiceSpanLeak synthesized as '${SPAN_SHAPE}', not an Fn::Sub ['{{resolve:\${Pw}}}', {Pw: <password reference>}] -- the #2743 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: ServiceSpanLeak puts the password reference in the service position (${SPAN_SHAPE})"
# The log negative FIRST and over the whole `--verbose` log: it covers the
# refusal warn, the resolver's own lines and the summary's `Outputs:` rows.
if [[ "${DEPLOY_OUT_SPAN}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the service-span probe deploy's log carries the resolved password in plaintext (issue #2743)" >&2
  exit 1
fi
# LAYER 1, the resolver's refusal. The sentinel that the arm ran at all: a
# deploy that resolved the output, or left the token in place under the old
# warn, passes every negative here for free.
if [[ "${DEPLOY_OUT_SPAN}" != *"Failed to resolve output ServiceSpanLeak"*"Refusing to resolve {{resolve:***}}"* ]]; then
  echo "FAIL: the probe deploy did not report 'Failed to resolve output ServiceSpanLeak: Refusing to resolve {{resolve:***}}' -- the resolver no longer refuses a secret assembled into an unresolvable reference (issue #2743)" >&2
  diag_output "${DEPLOY_OUT_SPAN}"
  exit 1
fi
if [[ "${DEPLOY_OUT_SPAN}" == *"Unsupported dynamic reference service"* ]]; then
  echo "FAIL: the probe deploy still took the warn-and-leave arm for the tainted token (issue #2743)" >&2
  diag_output "${DEPLOY_OUT_SPAN}"
  exit 1
fi
SPAN_STATE=$(mktemp)
SCRATCH_FILES+=("${SPAN_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${SPAN_STATE}" --quiet
# Issue #2909: this deploy, without `CDKD_TEST_BASE64_LEAK`, must have DELETED
# Phase 1b2's `Base64UserDataParam` -- from state AND from AWS, where it held
# the base64 of a script carrying the password.
if ! jq -e '.resources | has("Base64UserDataParam") | not' "${SPAN_STATE}" >/dev/null; then
  echo "FAIL: state still records Base64UserDataParam after the deploy that undeclared it (issue #2909)" >&2
  exit 1
fi
assert_gone "SSM parameter '${B64_UD_PARAM_NAME}' (base64 of a script carrying the password) still exists after the deploy that undeclared it (issue #2909)" \
  aws ssm get-parameter --name "${B64_UD_PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${B64_IN_PARAM_NAME}' (base64 of a script carrying the password) still exists after the deploy that undeclared it (issue #4543)" \
  aws ssm get-parameter --name "${B64_IN_PARAM_NAME}" --region "${REGION}"
echo "    OK: Base64UserDataParam is gone from state and from AWS (#2909)"
# Issue #4986: and Phase 1b2e's two resources, undeclared by this deploy too.
if ! jq -e '.resources | (has("OverlapParam") or has("OverlapSecret")) | not' "${SPAN_STATE}" >/dev/null; then
  echo "FAIL: state still records OverlapParam or OverlapSecret after the deploy that undeclared them (issue #4986)" >&2
  exit 1
fi
assert_gone "SSM parameter '${OVL_PARAM_NAME}' still exists after the deploy that undeclared it (issue #4986)" \
  aws ssm get-parameter --name "${OVL_PARAM_NAME}" --region "${REGION}"
# The secret too. A force delete (the provider's `ForceDeleteWithoutRecovery`)
# completes asynchronously, so the probe is given a short window to settle.
for _ in 1 2 3 4 5 6; do
  gone_probe aws secretsmanager describe-secret --secret-id "${OVL_SECRET_NAME}" --region "${REGION}" && break
  sleep 5
done
assert_gone "Secrets Manager secret '${OVL_SECRET_NAME}' still exists after the deploy that undeclared it (issue #4986)" \
  aws secretsmanager describe-secret --secret-id "${OVL_SECRET_NAME}" --region "${REGION}"
assert_password_paths "state.json after the service-span OUTPUT probe deploy" by-design "${SPAN_STATE}"
SPAN_PERSISTED=$(jq -r '.outputs | has("ServiceSpanLeak")' "${SPAN_STATE}")
if [ "${SPAN_PERSISTED}" != "false" ]; then
  echo "FAIL: state.outputs has a ServiceSpanLeak key -- a refused output must not be persisted at all (issue #2743); has=${SPAN_PERSISTED}" >&2
  exit 1
fi
echo "    OK: the service-position output was refused masked, and neither the log nor state.json carries the password (#2743)"

# --- Phase 1b3b: a secret in the NAME of a RESOLVABLE reference (issue #4166)
# `CDKD_TEST_SECRET_NAMED_REF=output` declares `SecretNamedRef`, an `Fn::Sub`
# whose body `{{resolve:ssm:<prefix>${Pw}}}` assembles a reference to the
# password-named SecureString created above. The resolver used to resolve it
# and persist the assembled token, password inside, as the output's
# expression. Its secret result is now refused, so the output is warned about
# and skipped. Its own deploy, for the reason Phase 1b2 states.
echo "==> Phase 1b3b: CDKD_TEST_SECRET_NAMED_REF=output probe deploy (issue #4166)"
if ! DEPLOY_OUT_NAMED=$(CDKD_TEST_SECRET_NAMED_REF=output node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_SECRET_NAMED_REF=output probe deploy exited non-zero -- a refused OUTPUT is warned about and skipped, and the deploy exits 0 (issue #4166)" >&2
  diag_output "${DEPLOY_OUT_NAMED}"
  exit 1
fi
NAMED_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" --arg prefix "${SECRET_NAMED_PARAM_PREFIX}" '.Outputs.SecretNamedRef.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    else .["Fn::Sub"] end
  | if . == null then "absent"
    elif (type == "array" and length == 2
          and .[0] == ("{{resolve:ssm:" + $prefix + "${Pw}}}")
          and .[1].Pw == ("{{resolve:secretsmanager:" + $secret + ":SecretString:password}}")) then "Fn::Sub"
    elif . == "not-an-intrinsic" or . == "absent" then .
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${NAMED_SHAPE}" != "Fn::Sub" ]; then
  echo "FAIL: premise: SecretNamedRef synthesized as '${NAMED_SHAPE}', not an Fn::Sub ['{{resolve:ssm:<prefix>\${Pw}}}', {Pw: <password reference>}] -- the #4166 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: SecretNamedRef puts the password reference in an ssm reference's name (${NAMED_SHAPE})"
# The log negative FIRST and over the whole `--verbose` log.
if [[ "${DEPLOY_OUT_NAMED}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the secret-named probe deploy's log carries the resolved password in plaintext (issue #4166)" >&2
  exit 1
fi
# The sentinel that the refusal ran: a deploy that resolved the output passes
# every negative here for free. The lookup SUCCEEDED first, which is what
# separates this refusal from a not-found parameter.
if [[ "${DEPLOY_OUT_NAMED}" != *"Failed to resolve output SecretNamedRef: Refusing to resolve {{resolve:ssm:${SECRET_NAMED_PARAM_PREFIX}***}}: the reference was assembled from a secret value and resolves to a secret"* ]]; then
  echo "FAIL: the probe deploy did not report 'Failed to resolve output SecretNamedRef: Refusing to resolve {{resolve:ssm:<prefix>***}}: the reference was assembled from a secret value and resolves to a secret' (issue #4166)" >&2
  diag_output "${DEPLOY_OUT_NAMED}"
  exit 1
fi
NAMED_STATE=$(mktemp)
SCRATCH_FILES+=("${NAMED_STATE}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${NAMED_STATE}" --quiet
assert_password_paths "state.json after the secret-named OUTPUT probe deploy" by-design "${NAMED_STATE}"
NAMED_PERSISTED=$(jq -r '.outputs | has("SecretNamedRef")' "${NAMED_STATE}")
if [ "${NAMED_PERSISTED}" != "false" ]; then
  echo "FAIL: state.outputs has a SecretNamedRef key -- a refused output must not be persisted at all (issue #4166); has=${NAMED_PERSISTED}" >&2
  exit 1
fi
echo "    OK: the secret-named output was refused masked; the log carries no password, state.json only the Secret's own, and no SecretNamedRef key (#4166)"
# Issue #4266: `SecretNamedSecureRef` names the same SecureString through
# `ssm-secure`, a secret by spelling, so it is refused BEFORE its lookup. The
# parameter exists, so a refusal after the lookup would print the same
# warning: only the absent lookup line tells them apart. The `ssm` arm above
# IS looked up, so its lookup line is the sentinel that `--verbose` lines
# reach this log.
SECURE_SHAPE=$(jq -r --arg secret "${SECRET_NAME}" --arg prefix "${SECRET_NAMED_PARAM_PREFIX}" '.Outputs.SecretNamedSecureRef.Value
  | if . == null then "absent"
    elif type != "object" then "not-an-intrinsic"
    else .["Fn::Sub"] end
  | if . == null then "absent"
    elif (type == "array" and length == 2
          and .[0] == ("{{resolve:ssm-secure:" + $prefix + "${Pw}}}")
          and .[1].Pw == ("{{resolve:secretsmanager:" + $secret + ":SecretString:password}}")) then "ssm-secure"
    elif . == "not-an-intrinsic" or . == "absent" then .
    else "other" end' "${SYNTH_TEMPLATE}")
if [ "${SECURE_SHAPE}" != "ssm-secure" ]; then
  echo "FAIL: premise: SecretNamedSecureRef did not synthesize as Fn::Sub ['{{resolve:ssm-secure:<prefix>\${Pw}}}', ...] (got ${SECURE_SHAPE}) -- the #4266 arm is not what this deploy exercised" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_NAMED}" != *"Resolving dynamic reference: ssm:${SECRET_NAMED_PARAM_PREFIX}"* ]]; then
  echo "FAIL: sentinel: the ssm arm's lookup line is not in the --verbose log, so the absence of the ssm-secure one proves nothing (issue #4266)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_NAMED}" == *"Resolving dynamic reference: ssm-secure:"* ]]; then
  echo "FAIL: the ssm-secure reference assembled from the password was looked up before its refusal (issue #4266)" >&2
  exit 1
fi
if [[ "${DEPLOY_OUT_NAMED}" != *"Failed to resolve output SecretNamedSecureRef: Refusing to resolve {{resolve:ssm-secure:${SECRET_NAMED_PARAM_PREFIX}***}}: the reference was assembled from a secret value and resolves to a secret"* ]]; then
  echo "FAIL: the probe deploy did not report 'Failed to resolve output SecretNamedSecureRef: Refusing to resolve {{resolve:ssm-secure:<prefix>***}}: ...' (issue #4266)" >&2
  diag_output "${DEPLOY_OUT_NAMED}"
  exit 1
fi
if [ "$(jq -r '.outputs | has("SecretNamedSecureRef")' "${NAMED_STATE}")" != "false" ]; then
  echo "FAIL: state.outputs has a SecretNamedSecureRef key -- a refused output must not be persisted (issue #4266)" >&2
  exit 1
fi
echo "    OK: the ssm-secure secret-named output was refused before its lookup, masked, and not persisted (#4266)"

# --- Phase 1b4: the same token as a RESOURCE PROPERTY (issue #2743) ---------
# The higher-severity half. Before the fix the provider was handed
# `{{resolve:<password>}}` and AWS stored it -- here as an IAM role's
# `Description`, readable by anyone with `iam:GetRole` -- under a green deploy.
# The refusal fails the resource before its provider is called, so the deploy
# exits non-zero, rolls back, and the role must not exist. Probed gone BEFORE
# the deploy too, or a leftover would make the post-deploy assertion a
# statement about the previous run. The premise that IAM accepts such a
# Description at all is proven just below, before the deploy.
echo "==> Phase 1b4: CDKD_TEST_SERVICE_SPAN=resource probe deploy (issue #2743)"
# PREMISE, proven rather than assumed: IAM ACCEPTS a `{{resolve:...}}`
# Description and returns it unchanged. Without this "the role is absent" would
# not mean "cdkd refused" -- a service that rejects the text leaves the
# resource absent with or without the fix (an SSM parameter VALUE does exactly
# that, which is why it is not the vehicle). A throwaway role under its own
# exact name, created and deleted here and swept by `cleanup` by that name.
SPAN_PREMISE_DESCRIPTION='{{resolve:not-a-secret}}'
aws iam create-role --role-name "${SERVICE_SPAN_PREMISE_ROLE_NAME}" \
  --description "${SPAN_PREMISE_DESCRIPTION}" \
  --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' \
  >/dev/null
# POLLED: IAM is eventually consistent, so a `get-role` on the heels of
# `create-role` can answer `NoSuchEntity` and, under `set -e`, abort the whole
# run on a premise that in fact holds. The role is swept by exact name in
# `cleanup` on every path, so a give-up here leaks nothing.
SPAN_PREMISE_READBACK=""
for _ in 1 2 3 4 5 6; do
  SPAN_PREMISE_READBACK=$(aws iam get-role --role-name "${SERVICE_SPAN_PREMISE_ROLE_NAME}" \
    --query 'Role.Description' --output text 2>/dev/null) && break
  sleep 2
done
aws iam delete-role --role-name "${SERVICE_SPAN_PREMISE_ROLE_NAME}"
if [ "${SPAN_PREMISE_READBACK}" != "${SPAN_PREMISE_DESCRIPTION}" ]; then
  echo "FAIL: premise: IAM did not round-trip a '{{resolve:...}}' role Description (read back '${SPAN_PREMISE_READBACK}') -- an absent role would not prove cdkd refused, so Phase 1b4 needs another vehicle (issue #2743)" >&2
  exit 1
fi
echo "    OK: premise: IAM accepts and returns a '{{resolve:...}}' role Description"
assert_gone "premise: the service-span probe role ${SERVICE_SPAN_ROLE_NAME} already exists before its probe deploy (issue #2743)" \
  aws iam get-role --role-name "${SERVICE_SPAN_ROLE_NAME}"
set +e
DEPLOY_OUT_SPAN_RES=$(CDKD_TEST_SERVICE_SPAN=resource node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --verbose \
  --yes 2>&1)
SPAN_RES_RC=$?
set -e
if [[ "${DEPLOY_OUT_SPAN_RES}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the service-span RESOURCE probe deploy's log carries the resolved password in plaintext (issue #2743)" >&2
  exit 1
fi
SPAN_RES_SHAPE=$(jq -r '.Resources | to_entries
  | map(select(.value.Type == "AWS::IAM::Role" and (.value.Properties.Description | type) == "object"
               and .value.Properties.Description["Fn::Sub"][0] == "{{resolve:${Pw}}}"))
  | length' "${SYNTH_TEMPLATE}")
if [ "${SPAN_RES_SHAPE}" != "1" ]; then
  echo "FAIL: premise: expected exactly 1 AWS::IAM::Role whose Description is the service-position Fn::Sub, found ${SPAN_RES_SHAPE} -- the #2743 resource arm is not what this deploy exercised" >&2
  exit 1
fi
# The assertion that matters most, BEFORE the exit-code one: whatever else
# went wrong, a role that exists is the plaintext on AWS.
assert_gone "the service-span probe role ${SERVICE_SPAN_ROLE_NAME} EXISTS -- cdkd handed a reference assembled from a secret to the provider (issue #2743)" \
  aws iam get-role --role-name "${SERVICE_SPAN_ROLE_NAME}"
if [ "${SPAN_RES_RC}" -eq 0 ]; then
  echo "FAIL: the CDKD_TEST_SERVICE_SPAN=resource probe deploy exited 0 -- a refused resource property must fail the deploy (issue #2743)" >&2
  diag_output "${DEPLOY_OUT_SPAN_RES}"
  exit 1
fi
if [[ "${DEPLOY_OUT_SPAN_RES}" != *"Refusing to resolve {{resolve:***}}"* ]]; then
  echo "FAIL: the resource probe deploy failed, but not with 'Refusing to resolve {{resolve:***}}' -- it failed for some other reason and the #2743 arm did not run" >&2
  diag_output "${DEPLOY_OUT_SPAN_RES}"
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${SPAN_STATE}" --quiet
assert_password_paths "state.json after the refused RESOURCE probe deploy" by-design "${SPAN_STATE}"
SPAN_RES_RECORDED=$(jq -r '[.resources | to_entries[] | select(.key | startswith("ServiceSpanRole"))] | length' "${SPAN_STATE}")
if [ "${SPAN_RES_RECORDED}" != "0" ]; then
  echo "FAIL: state.json records ${SPAN_RES_RECORDED} ServiceSpanRole resource(s) after the refused deploy (issue #2743)" >&2
  exit 1
fi
echo "    OK: the refused resource property never reached AWS: no role, no state record, no plaintext (#2743)"
# The other two persisted readers of a failed deploy. The journal exists only
# between a failed deploy and its rollback, so "absent" is an answer; the
# deployment-events stream always exists, and a scan that read NOTHING would
# pass for free, hence the floor.
SPAN_JOURNAL=$(mktemp)
SCRATCH_FILES+=("${SPAN_JOURNAL}")
if gone_probe aws s3api head-object --bucket "${STATE_BUCKET}" \
  --key "${STATE_PREFIX}rollback-journal.json"; then
  echo "    (no rollback-journal.json after the automatic rollback -- nothing to scan)"
else
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_PREFIX}rollback-journal.json" "${SPAN_JOURNAL}" --quiet
  assert_password_paths "rollback-journal.json after the refused RESOURCE probe deploy" none "${SPAN_JOURNAL}"
fi
SPAN_EVENT_KEYS=$(aws s3api list-objects-v2 --bucket "${STATE_BUCKET}" \
  --prefix "${STATE_PREFIX}deployments/" --output json | jq -r '.Contents // [] | .[].Key')
SPAN_EVENTS_SCANNED=0
SPAN_EVENTS_REFUSAL=0
while IFS= read -r span_event_key || [ -n "${span_event_key}" ]; do
  [ -n "${span_event_key}" ] || continue
  SPAN_EVENT_FILE=$(mktemp)
  SCRATCH_FILES+=("${SPAN_EVENT_FILE}")
  aws s3 cp "s3://${STATE_BUCKET}/${span_event_key}" "${SPAN_EVENT_FILE}" --quiet
  assert_password_paths "deployment events object ${span_event_key}" none "${SPAN_EVENT_FILE}"
  SPAN_EVENTS_SCANNED=$((SPAN_EVENTS_SCANNED + 1))
  if grep -qF 'Refusing to resolve {{resolve:***}}' "${SPAN_EVENT_FILE}"; then
    SPAN_EVENTS_REFUSAL=$((SPAN_EVENTS_REFUSAL + 1))
  fi
done <<< "${SPAN_EVENT_KEYS}"
if [ "${SPAN_EVENTS_SCANNED}" -lt 2 ]; then
  echo "FAIL: the deployment-events scan read ${SPAN_EVENTS_SCANNED} object(s) under ${STATE_PREFIX}deployments/, fewer than the index plus one run stream -- the negative above passes for free (issue #2743)" >&2
  exit 1
fi
if [ "${SPAN_EVENTS_REFUSAL}" -lt 1 ]; then
  echo "FAIL: no deployment-events object carries the masked refusal 'Refusing to resolve {{resolve:***}}' -- the failed resource's event was not among what the scan read (issue #2743)" >&2
  exit 1
fi
echo "    OK: no journal or deployment-events object carries the password (${SPAN_EVENTS_SCANNED} events objects, ${SPAN_EVENTS_REFUSAL} with the masked refusal) (#2743)"

# --- Phase 1b5: `cdkd scrub` heals a record an OLDER binary leaked into (issue #2743)
# Phases 1b3 / 1b4 exercise the RESOLVER's refusal, which pre-empts the second
# layer of the fix every time, so neither can tell whether that layer works.
# This one SEEDS what a pre-fix binary persisted -- an output holding
# `{{resolve:<password>}}` -- and runs a real `cdkd scrub`. The value scan used
# to SPARE a recorded plaintext lying inside any complete `{{resolve:...}}`
# span, so scrub left the password where it was; it now spares only a span
# naming a service cdkd resolves.
#
# The key is one today's template does not declare, so it is repaired by the
# unaccounted-output value scan against the secrets this run's resources
# recorded. Same direct-S3 write idiom as Phase 1b2's trim, and dropped again
# below so the unchanged-stack `diff --fail` guard never sees it. The seeded
# VERSION holds the password: the success-path version sweep at the end purges
# and asserts it, and `cleanup` purges noncurrent versions on every other path.
echo "==> Phase 1b5: cdkd scrub over a seeded {{resolve:<plaintext>}} output (issue #2743)"
SPAN_SEEDED=$(mktemp)
SPAN_SCRUBBED=$(mktemp)
SPAN_DROPPED=$(mktemp)
SCRATCH_FILES+=("${SPAN_SEEDED}" "${SPAN_SCRUBBED}" "${SPAN_DROPPED}")
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${SPAN_STATE}" --quiet
jq --arg leaked "{{resolve:${EXPECTED_PASSWORD}}}" '.outputs.ServiceSpanLegacy = $leaked' \
  "${SPAN_STATE}" > "${SPAN_SEEDED}"
# Premise: the seed landed AT THE KEY, or every check below passes over
# nothing. Compared by equality on that key: a whole-file grep is satisfied by
# the Secret's own by-design `SecretString` literal alone.
SPAN_SEED_LANDED=$(jq -r --arg leaked "{{resolve:${EXPECTED_PASSWORD}}}" \
  '.outputs.ServiceSpanLegacy == $leaked' "${SPAN_SEEDED}")
if [ "${SPAN_SEED_LANDED}" != "true" ]; then
  echo "FAIL: premise: outputs.ServiceSpanLegacy in the seeded state is not the leaked token -- the #2743 scrub arm has nothing to heal" >&2
  exit 1
fi
aws s3 cp "${SPAN_SEEDED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
set +e
SPAN_SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" 2>&1)
SPAN_SCRUB_RC=$?
set -e
if [[ "${SPAN_SCRUB_OUT}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: 'cdkd scrub' output carries the resolved password (issue #2743)" >&2
  exit 1
fi
if [ "${SPAN_SCRUB_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd scrub' over the seeded record exited ${SPAN_SCRUB_RC} (issue #2743)" >&2
  diag_output "${SPAN_SCRUB_OUT}"
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${SPAN_SCRUBBED}" --quiet
# LAYER 2, the value scan's narrowed sparing rule.
# The seed's own premise, by the same instrument: BEFORE the scrub the password
# sat at the by-design path AND at the seeded key, so the scan below is known
# to see that key.
SPAN_SEEDED_PATHS=$(jq -r --arg pw "${EXPECTED_PASSWORD}" \
  '[paths(type == "string" and contains($pw))] | map(map(tostring) | join(".")) | index("outputs.ServiceSpanLegacy") != null' \
  "${SPAN_SEEDED}")
if [ "${SPAN_SEEDED_PATHS}" != "true" ]; then
  echo "FAIL: premise: the path scan does not see the password at outputs.ServiceSpanLegacy in the SEEDED state (issue #2743)" >&2
  exit 1
fi
# A red here naming `outputs.ServiceSpanLegacy` means the value scan spared a
# span of a service cdkd does not resolve.
assert_password_paths "state.json after 'cdkd scrub' over the seeded {{resolve:<password>}} output" by-design "${SPAN_SCRUBBED}"
# Positive, so the negative above cannot pass because scrub DROPPED the key or
# rewrote it to something unrelated: the plaintext became a Secrets Manager
# reference inside the same outer text. Which spelling (name or ARN form) wins
# is the secrets map's business, so only the frame is pinned.
SPAN_HEALED=$(jq -r '.outputs.ServiceSpanLegacy // "<absent>"' "${SPAN_SCRUBBED}")
if [[ "${SPAN_HEALED}" != "{{resolve:{{resolve:secretsmanager:"*"}}}}" ]]; then
  echo "FAIL: state.outputs.ServiceSpanLegacy is not '{{resolve:{{resolve:secretsmanager:...}}}}' after 'cdkd scrub' (issue #2743); value follows" >&2
  diag_output "${SPAN_HEALED}"
  exit 1
fi
echo "    OK: cdkd scrub replaced the plaintext inside the unresolvable-service span with its reference (#2743)"
jq 'del(.outputs.ServiceSpanLegacy)' "${SPAN_SCRUBBED}" > "${SPAN_DROPPED}"
if jq -e '.outputs | has("ServiceSpanLegacy")' "${SPAN_DROPPED}" >/dev/null; then
  echo "FAIL: could not drop ServiceSpanLegacy from the persisted outputs -- the diff --fail guard later would red on it" >&2
  exit 1
fi
aws s3 cp "${SPAN_DROPPED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b6: an Export.Name holding the password split by a nonspacing mark (issue #2889)
# `CDKD_TEST_MARK_SPLIT_EXPORT=true` declares `MarkSplitExport`, whose VALUE
# resolves the password (so this pass records it) and whose `Export.Name`
# resolves to the password with U+09BC (BENGALI SIGN NUKTA) inserted. An
# `Fn::Sub` over literals: CDK refuses a literal non-ASCII name at synth. That
# mark renders at zero width, so the name READS as the password. The export-
# name containment test used to miss it and PUBLISH the name as a state key and
# into the exports index; it now tests a detection space with nonspacing marks
# removed, refuses the alias and warns without printing the name. A no-change
# deploy apart from the one output, so only the outputs pass does work. Its own
# deploy, and the output is dropped from state afterwards for the reason
# Phase 1b states (the unchanged-stack `diff --fail` guard later).
echo "==> Phase 1b6: CDKD_TEST_MARK_SPLIT_EXPORT probe deploy (issue #2889)"
# U+09BC as UTF-8 bytes: bash 3.2 has no unicode escape in $'...'.
MARK_SPLIT_NAME="cdkd-dynref-mark-split-${EXPECTED_PASSWORD:0:13}"$'\xe0\xa6\xbc'"${EXPECTED_PASSWORD:13}"
MARK_SPLIT_STATE=$(mktemp)
MARK_SPLIT_INDEX=$(mktemp)
MARK_SPLIT_DROPPED=$(mktemp)
SCRATCH_FILES+=("${MARK_SPLIT_STATE}" "${MARK_SPLIT_INDEX}" "${MARK_SPLIT_DROPPED}")
if ! DEPLOY_OUT_MARK=$(CDKD_TEST_MARK_SPLIT_EXPORT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_MARK_SPLIT_EXPORT probe deploy exited non-zero -- a refused export alias is warned about and skipped, and the deploy exits 0 (issue #2889)" >&2
  diag_output "${DEPLOY_OUT_MARK}"
  exit 1
fi
# Premise: the synthesized `Fn::Sub` resolves to the password with the mark
# INSIDE it, and the literal password is NOT in it -- otherwise the pre-#2889 arms catch it
# and this phase proves nothing about the mark.
MARK_SPLIT_SHAPE=$(jq -r --arg name "${MARK_SPLIT_NAME}" --arg pw "${EXPECTED_PASSWORD}" \
  '.Outputs.MarkSplitExport.Export.Name
   | if . == null then "absent"
     elif type != "object" or (.["Fn::Sub"] | type) != "array" then "not-an-Fn::Sub"
     else .["Fn::Sub"] as [$body, $vars]
       | ($body | gsub("\\$\\{Head\\}"; $vars.Head) | gsub("\\$\\{Mark\\}"; $vars.Mark)
          | gsub("\\$\\{Tail\\}"; $vars.Tail)) as $resolved
       | if $resolved == $name and (($body + ($vars | tostring)) | contains($pw) | not)
         then "split" else "other" end
     end' "${SYNTH_TEMPLATE}")
if [ "${MARK_SPLIT_SHAPE}" != "split" ]; then
  echo "FAIL: premise: MarkSplitExport's Export.Name synthesized as '${MARK_SPLIT_SHAPE}', not the password split by U+09BC -- the #2889 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: MarkSplitExport's Export.Name is the password split by U+09BC"
# THE DISCRIMINATING ASSERTION: before #2889 no warn was emitted and the alias
# was published.
if [[ "${DEPLOY_OUT_MARK}" != *"Output MarkSplitExport has an Export.Name that resolves to a value containing a secret"* ]]; then
  echo "FAIL: the probe deploy did not refuse MarkSplitExport's Export.Name -- a password split by a nonspacing mark was treated as safe (issue #2889)" >&2
  diag_output "${DEPLOY_OUT_MARK}"
  exit 1
fi
# `mark-split` is unique to this export name, so it catches the name in ANY
# rendering (the mark blanked to a space, escaped, or stripped), not just raw.
if [[ "${DEPLOY_OUT_MARK}" == *"mark-split"* ]] || [[ "${DEPLOY_OUT_MARK}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the probe deploy's log prints the mark-split name (in some rendering) or the password (issue #2889)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${MARK_SPLIT_STATE}" --quiet
# Positive first: the output itself WAS persisted, so the negative below cannot
# pass because the whole outputs pass failed.
if ! jq -e '.outputs | has("MarkSplitExport")' "${MARK_SPLIT_STATE}" >/dev/null; then
  echo "FAIL: premise: state.outputs has no MarkSplitExport after the probe deploy -- the outputs pass did not persist it (issue #2889)" >&2
  exit 1
fi
if jq -e --arg name "${MARK_SPLIT_NAME}" '.outputs | has($name)' "${MARK_SPLIT_STATE}" >/dev/null; then
  echo "FAIL: state.outputs carries the mark-split export name as a KEY -- the password was published into state.json (issue #2889)" >&2
  exit 1
fi
# Whole document too: the name has no legitimate home ANYWHERE in state
# (`exportNames` included), so a field the key check does not read cannot hide it.
# `mark-split` too: it is unique to this name, so it also catches a writer that
# ESCAPES the mark in JSON, which the raw-bytes needle would miss.
if grep -qF -- "${MARK_SPLIT_NAME}" "${MARK_SPLIT_STATE}" || grep -qF -- "mark-split" "${MARK_SPLIT_STATE}"; then
  echo "FAIL: state.json carries the mark-split export name somewhere (issue #2889)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/cdkd/_index/${REGION}/exports.json" "${MARK_SPLIT_INDEX}" --quiet
# Premise: this is the index this stack publishes into -- its ordinary export
# is there, so an absent key below is not an unread or foreign index.
if ! jq -e --arg ok "${STACK}-function-name" '.exports | has($ok)' "${MARK_SPLIT_INDEX}" >/dev/null; then
  echo "FAIL: premise: the exports index lacks ${STACK}-function-name -- the absence check below would read the wrong document (issue #2889)" >&2
  exit 1
fi
if jq -e --arg name "${MARK_SPLIT_NAME}" '.exports | has($name)' "${MARK_SPLIT_INDEX}" >/dev/null; then
  echo "FAIL: the exports index carries the mark-split export name -- the password was published there (issue #2889)" >&2
  exit 1
fi
if grep -qF -- "${MARK_SPLIT_NAME}" "${MARK_SPLIT_INDEX}" || grep -qF -- "mark-split" "${MARK_SPLIT_INDEX}"; then
  echo "FAIL: the exports index carries the mark-split export name somewhere (issue #2889)" >&2
  exit 1
fi
echo "    OK: the mark-split Export.Name was refused, and neither state.json nor the exports index carries it (#2889)"
jq 'del(.outputs.MarkSplitExport)' "${MARK_SPLIT_STATE}" > "${MARK_SPLIT_DROPPED}"
if jq -e '.outputs | has("MarkSplitExport")' "${MARK_SPLIT_DROPPED}" >/dev/null; then
  echo "FAIL: could not drop MarkSplitExport from the persisted outputs -- the diff --fail guard later would red on it" >&2
  exit 1
fi
aws s3 cp "${MARK_SPLIT_DROPPED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b7: an Export.Name spelling the password in full-width characters (issue #4001)
# `CDKD_TEST_FULLWIDTH_EXPORT=true` declares `FullWidthExport`, whose VALUE
# resolves the password and whose `Export.Name` resolves to the password with
# its tail `-123` SUBSTITUTED by the full-width U+FF0D U+FF11 U+FF12 U+FF13.
# That folds to ASCII under NFKC, so the name READS as the password, and no
# earlier arm (printed space, raw, #2889's mark-stripped form) contains it.
# The deploy now also tests a compatibility-folded form, refuses the alias and
# warns without printing the name. Same probe shape as Phase 1b6.
echo "==> Phase 1b7: CDKD_TEST_FULLWIDTH_EXPORT probe deploy (issue #4001)"
# Full-width `-123` as UTF-8 bytes: bash 3.2 has no unicode escape in $'...'.
FW_TAIL=$'\xef\xbc\x8d\xef\xbc\x91\xef\xbc\x92\xef\xbc\x93'
FW_NAME="cdkd-dynref-fw-split-${EXPECTED_PASSWORD:0:13}${FW_TAIL}"
FW_STATE=$(mktemp)
FW_INDEX=$(mktemp)
FW_DROPPED=$(mktemp)
SCRATCH_FILES+=("${FW_STATE}" "${FW_INDEX}" "${FW_DROPPED}")
if ! DEPLOY_OUT_FW=$(CDKD_TEST_FULLWIDTH_EXPORT=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes 2>&1); then
  echo "FAIL: the CDKD_TEST_FULLWIDTH_EXPORT probe deploy exited non-zero -- a refused export alias is warned about and skipped, and the deploy exits 0 (issue #4001)" >&2
  diag_output "${DEPLOY_OUT_FW}"
  exit 1
fi
# Premise: the synthesized `Fn::Sub` resolves to the password's head plus the
# FULL-WIDTH tail, and the literal password is NOT in it -- otherwise the
# pre-#4001 arms catch it and this phase proves nothing about folding.
FW_SHAPE=$(jq -r --arg name "${FW_NAME}" --arg pw "${EXPECTED_PASSWORD}" --arg wide "${FW_TAIL}" \
  '.Outputs.FullWidthExport.Export.Name
   | if . == null then "absent"
     elif type != "object" or (.["Fn::Sub"] | type) != "array" then "not-an-Fn::Sub"
     else .["Fn::Sub"] as [$body, $vars]
       | ($body | gsub("\\$\\{Head\\}"; $vars.Head) | gsub("\\$\\{Wide\\}"; $vars.Wide)) as $resolved
       | if $resolved == $name and $vars.Wide == $wide
            and (($body + ($vars | tostring)) | contains($pw) | not)
         then "full-width" else "other" end
     end' "${SYNTH_TEMPLATE}")
if [ "${FW_SHAPE}" != "full-width" ]; then
  echo "FAIL: premise: FullWidthExport's Export.Name synthesized as '${FW_SHAPE}', not the password with a full-width tail -- the #4001 arm is not what this deploy exercised" >&2
  exit 1
fi
echo "    OK: premise: FullWidthExport's Export.Name is the password with a full-width tail"
# THE DISCRIMINATING ASSERTION: before #4001 no warn was emitted and the alias
# was published.
if [[ "${DEPLOY_OUT_FW}" != *"Output FullWidthExport has an Export.Name that resolves to a value containing a secret"* ]]; then
  echo "FAIL: the probe deploy did not refuse FullWidthExport's Export.Name -- a password spelled in full-width characters was treated as safe (issue #4001)" >&2
  diag_output "${DEPLOY_OUT_FW}"
  exit 1
fi
# `fw-split` is unique to this export name, so it catches the name in ANY
# rendering (folded, blanked, escaped), not just raw.
if [[ "${DEPLOY_OUT_FW}" == *"fw-split"* ]] || [[ "${DEPLOY_OUT_FW}" == *"${EXPECTED_PASSWORD}"* ]]; then
  echo "FAIL: the probe deploy's log prints the full-width name (in some rendering) or the password (issue #4001)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${FW_STATE}" --quiet
# Positive first: the output itself WAS persisted.
if ! jq -e '.outputs | has("FullWidthExport")' "${FW_STATE}" >/dev/null; then
  echo "FAIL: premise: state.outputs has no FullWidthExport after the probe deploy -- the outputs pass did not persist it (issue #4001)" >&2
  exit 1
fi
if jq -e --arg name "${FW_NAME}" '.outputs | has($name)' "${FW_STATE}" >/dev/null; then
  echo "FAIL: state.outputs carries the full-width export name as a KEY -- the password was published into state.json (issue #4001)" >&2
  exit 1
fi
if grep -qF -- "${FW_NAME}" "${FW_STATE}" || grep -qF -- "fw-split" "${FW_STATE}"; then
  echo "FAIL: state.json carries the full-width export name somewhere (issue #4001)" >&2
  exit 1
fi
aws s3 cp "s3://${STATE_BUCKET}/cdkd/_index/${REGION}/exports.json" "${FW_INDEX}" --quiet
if ! jq -e --arg ok "${STACK}-function-name" '.exports | has($ok)' "${FW_INDEX}" >/dev/null; then
  echo "FAIL: premise: the exports index lacks ${STACK}-function-name -- the absence check below would read the wrong document (issue #4001)" >&2
  exit 1
fi
if grep -qF -- "${FW_NAME}" "${FW_INDEX}" || grep -qF -- "fw-split" "${FW_INDEX}"; then
  echo "FAIL: the exports index carries the full-width export name (issue #4001)" >&2
  exit 1
fi
echo "    OK: the full-width Export.Name was refused, and neither state.json nor the exports index carries it (#4001)"
jq 'del(.outputs.FullWidthExport)' "${FW_STATE}" > "${FW_DROPPED}"
if jq -e '.outputs | has("FullWidthExport")' "${FW_DROPPED}" >/dev/null; then
  echo "FAIL: could not drop FullWidthExport from the persisted outputs -- the diff --fail guard later would red on it" >&2
  exit 1
fi
aws s3 cp "${FW_DROPPED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

# --- Phase 1b8: a secret read back through another resource's Fn::GetAtt (issue #9160)
# `EchoSource` holds a whole secret and `EchoPieceSource` an `Fn::Split` piece of
# it. `EchoWhole`, `EchoPiece`, `EchoJoined`, `EchoSplit` (which cuts the piece
# itself) and two outputs, one exported, read them through `Fn::GetAtt` only. The secret is created here and named by reference alone, so
# NO object of this stack may hold any of it: the checks need no exemption.
echo "==> Phase 1b8: a secret read back through Fn::GetAtt (issue #9160)"
ECHO_HEAD="echohead7q"
ECHO_TAIL="echotail9z"
ECHO_REF="{{resolve:secretsmanager:${ECHO_SECRET_NAME}:SecretString:token}}"
ECHO_EXPORT="${STACK}-echo-whole"
ECHO_INDEX=$(mktemp)
ECHO_STATE=$(mktemp)
ECHO_HEALTHY=$(mktemp)
ECHO_SEEDED=$(mktemp)
ECHO_VERSIONS_BEFORE=$(mktemp)
ECHO_OBJECT=$(mktemp)
SCRATCH_FILES+=("${ECHO_INDEX}" "${ECHO_STATE}" "${ECHO_HEALTHY}" "${ECHO_SEEDED}" "${ECHO_VERSIONS_BEFORE}" "${ECHO_OBJECT}")

# echo_diag <text>: the text with this phase's secret withheld, for a failure message.
echo_diag() {
  local v="$1"
  v=${v//"${ECHO_HEAD}"/<head>}
  v=${v//"${ECHO_TAIL}"/<tail>}
  diag_output "${v}"
}
# echo_no_leak <what> <text>
echo_no_leak() {
  if [[ "$2" == *"${ECHO_HEAD}"* ]] || [[ "$2" == *"${ECHO_TAIL}"* ]]; then
    echo "FAIL: $1 carries a secret read through Fn::GetAtt (issue #9160)" >&2
    echo_diag "$2"
    exit 1
  fi
}
# echo_live <suffix> <field> -> Value or Version of one gated parameter
echo_live() {
  aws ssm get-parameter --name "cdkd-test-dynref-echo-$1-${ACCOUNT_ID}" --region "${REGION}" \
    --query "Parameter.$2" --output text
}
echo_live_description() {
  aws ssm describe-parameters --region "${REGION}" \
    --parameter-filters "Key=Name,Values=cdkd-test-dynref-echo-$1-${ACCOUNT_ID}" \
    --query 'Parameters[0].Description' --output text
}
echo_live_versions() {
  local suffix version
  for suffix in ${ECHO_SUFFIXES}; do
    # `return`, because a failure inside the caller's `$( )` does not stop the script by itself.
    version=$(echo_live "${suffix}" Version) || return 1
    printf '%s=%s ' "${suffix}" "${version}"
  done
}
# echo_deploy <what> <CDKD_TEST_ATTR_ECHO value> -> ECHO_OUT
echo_deploy() {
  if ! ECHO_OUT=$(CDKD_TEST_ATTR_ECHO="$2" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes 2>&1); then
    echo "FAIL: $1 exited non-zero (issue #9160)" >&2
    echo_diag "${ECHO_OUT}"
    exit 1
  fi
  echo_no_leak "the --verbose log of $1" "${ECHO_OUT}"
}
# echo_deploy_fails <what> <CDKD_TEST_ATTR_ECHO value> [flag...] -> ECHO_OUT of a deploy whose queue is invalid
echo_deploy_fails() {
  if ECHO_OUT=$(CDKD_TEST_ATTR_ECHO="$2" node "${LOCAL_DIST}" deploy "${STACK}" \
    --state-bucket "${STATE_BUCKET}" --region "${REGION}" --verbose --yes "${@:3}" 2>&1); then
    echo "FAIL: premise: $1 exited 0 with an invalid SQS queue (issue #9160)" >&2
    exit 1
  fi
  echo_no_leak "the --verbose log of $1" "${ECHO_OUT}"
  if [[ "${ECHO_OUT}" == *"cannot be proven unchanged"* ]]; then
    echo "FAIL: $1 reported an unchanged reader as unproven (issue #9160)" >&2
    echo_diag "${ECHO_OUT}"
    exit 1
  fi
}
# echo_versions -> "<key> <version id>" of every object version under the stack's prefix
echo_versions() {
  aws s3api list-object-versions --bucket "${STATE_BUCKET}" --prefix "${STATE_PREFIX}" --output json \
    | jq -r '.Versions // [] | .[] | "\(.Key) \(.VersionId)"' | sort
}
# echo_scan_versions <key prefix that must be among them>...: every object version this phase wrote.
echo_scan_versions() {
  local scanned=0 keys="" key version wanted
  while read -r key version; do
    [ -n "${key}" ] || continue
    aws s3api get-object --bucket "${STATE_BUCKET}" --key "${key}" --version-id "${version}" "${ECHO_OBJECT}" >/dev/null
    if grep -qF -e "${ECHO_HEAD}" -e "${ECHO_TAIL}" "${ECHO_OBJECT}"; then
      echo "FAIL: a version of ${key} holds a secret read through Fn::GetAtt (issue #9160)" >&2
      exit 1
    fi
    scanned=$((scanned + 1))
    keys+="${key#"${STATE_PREFIX}"}"$'\n'
  done < <(echo_versions | comm -13 "${ECHO_VERSIONS_BEFORE}" -)
  for wanted in "$@"; do
    if [[ $'\n'"${keys}" != *$'\n'"${wanted}"* ]]; then
      echo "FAIL: premise: no version of ${wanted} was among the ${scanned} scanned (issue #9160)" >&2
      exit 1
    fi
  done
  echo "    OK: none of the ${scanned} object versions this phase wrote holds the secret (#9160)"
}
# echo_assert_state <what>: current state holds no plaintext, and each reader and
# output its stored form.
echo_assert_state() {
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${ECHO_STATE}" --quiet
  if grep -qF -e "${ECHO_HEAD}" -e "${ECHO_TAIL}" "${ECHO_STATE}"; then
    echo "FAIL: $1 holds a secret read through Fn::GetAtt in plaintext (issue #9160), at:" >&2
    jq -r --arg h "${ECHO_HEAD}" --arg t "${ECHO_TAIL}" \
      'paths(type == "string" and (contains($h) or contains($t))) | map(tostring) | join(".")' "${ECHO_STATE}" >&2
    exit 1
  fi
  local forms
  forms=$(jq -c '[.resources.EchoWhole.properties.Value, .resources.EchoPiece.properties.Value,
    .resources.EchoJoined.properties.Value, .resources.EchoSplit.properties.Value,
    .outputs.EchoWholeOut, .outputs.EchoPieceOut]' "${ECHO_STATE}")
  if [ "${forms}" != "$(jq -nc --arg ref "${ECHO_REF}" '[$ref, "***", "***", "***", $ref, "***"]')" ]; then
    echo "FAIL: $1 does not hold [reference, ***, ***, ***, reference, ***] for the readers and outputs (issue #9160)" >&2
    echo_diag "${forms}"
    exit 1
  fi
}
# echo_seed: write the readers and outputs the way an older cdkd recorded them.
echo_seed() {
  jq --arg whole "${ECHO_HEAD}:${ECHO_TAIL}" --arg piece "${ECHO_TAIL}" --arg export "${ECHO_EXPORT}" '
    def old($v): .properties.Value = $v
      | if (.attributes | type) == "object" then .attributes.Value = $v else . end
      | if (.observedProperties | type) == "object" then .observedProperties.Value = $v else . end
      | with_entries(select(.key | test("^(masked|derivedSecret|noEcho|referenceProvenance)") | not));
    .resources.EchoWhole |= old($whole)
    | .resources.EchoPiece |= old($piece)
    | .resources.EchoJoined |= old("app-" + $piece)
    | .resources.EchoSplit |= old($piece)
    | .outputs.EchoWholeOut = $whole
    | (if .outputs | has($export) then .outputs[$export] = $whole else . end)
    | .outputs.EchoPieceOut = $piece' "${ECHO_HEALTHY}" > "${ECHO_SEEDED}"
  if [ "$(jq -r '.resources.EchoPiece.properties.Value' "${ECHO_SEEDED}")" != "${ECHO_TAIL}" ]; then
    echo "FAIL: premise: the seeded record does not hold the piece in plaintext (issue #9160)" >&2
    exit 1
  fi
  aws s3 cp "${ECHO_SEEDED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
}

aws secretsmanager create-secret --name "${ECHO_SECRET_NAME}" --region "${REGION}" \
  --secret-string "{\"token\":\"${ECHO_HEAD}:${ECHO_TAIL}\"}" >/dev/null
echo_versions > "${ECHO_VERSIONS_BEFORE}"

echo_deploy "the deploy that creates the readers" true
ECHO_SHAPE=$(jq -r '.Resources as $r
  | [($r.EchoPieceSource.Properties.Value | .["Fn::Select"][1] | has("Fn::Split")),
     ($r.EchoWhole.Properties.Value == {"Fn::GetAtt": ["EchoSource", "Value"]}),
     ($r.EchoPiece.Properties.Value == {"Fn::GetAtt": ["EchoPieceSource", "Value"]}),
     ($r.EchoSplit.Properties.Value == {"Fn::Select": [1, {"Fn::Split": [":", {"Fn::GetAtt": ["EchoSource", "Value"]}]}]}),
     ($r.EchoJoined.Properties.Value | has("Fn::Join"))] | all' "${SYNTH_TEMPLATE}")
if [ "${ECHO_SHAPE}" != "true" ]; then
  echo "FAIL: premise: the readers did not synthesize as Fn::GetAtt over a whole secret and an Fn::Split piece (issue #9160)" >&2
  exit 1
fi
if [ "$(echo_live whole Value)" != "${ECHO_HEAD}:${ECHO_TAIL}" ] || [ "$(echo_live piece Value)" != "${ECHO_TAIL}" ] \
  || [ "$(echo_live joined Value)" != "app-${ECHO_TAIL}" ] || [ "$(echo_live split Value)" != "${ECHO_TAIL}" ]; then
  echo "FAIL: a live reader does not hold the real value (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the deploy that creates the readers"
aws s3 cp "s3://${STATE_BUCKET}/cdkd/_index/${REGION}/exports.json" "${ECHO_INDEX}" --quiet
if ! jq -e --arg name "${ECHO_EXPORT}" '.exports | has($name)' "${ECHO_INDEX}" >/dev/null; then
  echo "FAIL: premise: the exports index lacks ${ECHO_EXPORT} (issue #9160)" >&2
  exit 1
fi
if grep -qF -e "${ECHO_HEAD}" -e "${ECHO_TAIL}" "${ECHO_INDEX}"; then
  echo "FAIL: the exports index holds a secret read through Fn::GetAtt (issue #9160)" >&2
  exit 1
fi
echo "    OK: AWS holds the real values; state and the --verbose log hold none of them (#9160)"

ECHO_LIVE_VERSIONS=$(echo_live_versions)
echo_deploy "the unchanged redeploy" true
if [[ "${ECHO_OUT}" != *"No changes detected. Stack is up to date."* ]]; then
  echo "FAIL: the unchanged redeploy did not report 'No changes detected' (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
if [[ "${ECHO_OUT}" == *"cannot be proven unchanged"* ]]; then
  echo "FAIL: the unchanged redeploy reported a reader as unproven (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
if [ "$(echo_live_versions)" != "${ECHO_LIVE_VERSIONS}" ]; then
  echo "FAIL: the unchanged redeploy re-sent a parameter (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the unchanged redeploy"
set +e
ECHO_DIFF_OUT=$(CDKD_TEST_ATTR_ECHO=true node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --fail --verbose 2>&1)
ECHO_DIFF_RC=$?
set -e
echo_no_leak "the 'diff --fail' output" "${ECHO_DIFF_OUT}"
if [ "${ECHO_DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --fail' exited ${ECHO_DIFF_RC} on the unchanged readers (issue #9160)" >&2
  echo_diag "${ECHO_DIFF_OUT}"
  exit 1
fi
echo "    OK: the unchanged redeploy sent nothing, and 'diff --fail' is clean (#9160)"

echo_deploy "the deploy that edits EchoPiece's description" edit
if [ "$(echo_live piece Value)" != "${ECHO_TAIL}" ] || [ "$(echo_live_description piece)" != "edited" ]; then
  echo "FAIL: the edited reader does not hold the real value and the new description (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the edit"
echo "    OK: a reader edited for another reason was sent the real value (#9160)"

# A deploy that fails after it updated a reader of the whole secret: the journal and the rollback.
echo_deploy_fails "the deploy that fails after EchoWhole" fail
if [[ "${ECHO_OUT}" != *"Updating EchoWhole"* ]]; then
  echo "FAIL: premise: the failing deploy never updated EchoWhole (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
if [ "$(echo_live whole Value)" != "${ECHO_HEAD}:${ECHO_TAIL}" ] || [ "$(echo_live_description whole)" != "steady" ]; then
  echo "FAIL: the rollback did not put the reader back with its real value (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
echo_assert_state "state.json after the rolled-back deploy"
echo "    OK: a failed deploy rolled a reader back to the real value and printed none of it (#9160)"

# The record of a piece holds only the mask; the run that failed still knows the value.
echo_deploy_fails "the deploy that fails after EchoPiece" fail-piece
if [[ "${ECHO_OUT}" != *"Updating EchoPiece"* ]]; then
  echo "FAIL: premise: the failing deploy never updated EchoPiece (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
if [ "$(echo_live piece Value)" != "${ECHO_TAIL}" ] || [ "$(echo_live_description piece)" != "edited" ]; then
  echo "FAIL: the rollback did not put the reader of a piece back with its real value (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
echo_assert_state "state.json after the rollback of a piece's reader"
echo "    OK: a failed deploy rolled the reader of a piece back to the real value (#9160)"

# A separate rollback has only the journal, which must not hold the piece: it builds the value
# again from the reference recorded beside the mask.
echo_deploy_fails "the --no-rollback deploy that fails after EchoPiece" fail-piece --no-rollback
if [ "$(echo_live_description piece)" != "failed" ]; then
  echo "FAIL: premise: the --no-rollback deploy did not leave EchoPiece updated (issue #9160)" >&2
  exit 1
fi
# Now, because the rollback below deletes the journal and its versions when it succeeds.
echo_scan_versions state.json rollback-journal.json deployments/
set +e
ECHO_OUT=$(node "${LOCAL_DIST}" rollback "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose --force 2>&1)
ECHO_RC=$?
set -e
echo_no_leak "the output of 'cdkd rollback'" "${ECHO_OUT}"
if [ "${ECHO_RC}" -ne 0 ] || [[ "${ECHO_OUT}" != *"EchoPiece restored successfully"* ]] ||
  [[ "${ECHO_OUT}" == *"the value AWS holds now"* ]]; then
  echo "FAIL: a separate rollback did not put the reader of a piece back (exit ${ECHO_RC}, issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
if [ "$(echo_live piece Value)" != "${ECHO_TAIL}" ] || [ "$(echo_live_description piece)" != "edited" ]; then
  echo "FAIL: the rolled-back reader does not hold the real value and the earlier description (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the separate rollback"
echo_scan_versions state.json deployments/

echo_deploy "the deploy after the separate rollback" edit
if [ "$(echo_live piece Value)" != "${ECHO_TAIL}" ] || [ "$(echo_live_description piece)" != "edited" ]; then
  echo "FAIL: the deploy after the separate rollback did not restore the reader (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the deploy that followed the separate rollback"
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${ECHO_HEALTHY}" --quiet
echo "    OK: a separate rollback puts a piece's reader back, and the next deploy keeps it (#9160)"

# A record an older cdkd wrote: scrub finds and repairs it.
echo_seed
set +e
ECHO_SCRUB_OUT=$(CDKD_TEST_ATTR_ECHO=edit node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --dry-run --fail --verbose 2>&1)
ECHO_SCRUB_RC=$?
set -e
echo_no_leak "the 'scrub --dry-run' output" "${ECHO_SCRUB_OUT}"
if [ "${ECHO_SCRUB_RC}" -ne 1 ] || [[ "${ECHO_SCRUB_OUT}" != *"hold plaintext secrets and would be scrubbed"* ]]; then
  echo "FAIL: 'scrub --dry-run --fail' (exit ${ECHO_SCRUB_RC}) did not find the seeded plaintext (issue #9160)" >&2
  echo_diag "${ECHO_SCRUB_OUT}"
  exit 1
fi
if ! ECHO_SCRUB_OUT=$(CDKD_TEST_ATTR_ECHO=edit node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose 2>&1); then
  echo "FAIL: 'cdkd scrub' over the seeded record exited non-zero (issue #9160)" >&2
  echo_diag "${ECHO_SCRUB_OUT}"
  exit 1
fi
echo_no_leak "the 'scrub' output" "${ECHO_SCRUB_OUT}"
echo_assert_state "state.json after 'cdkd scrub'"
echo "    OK: cdkd scrub found and repaired a record an older cdkd wrote (#9160)"

# The same record, repaired by a deploy that sends nothing.
echo_seed
ECHO_LIVE_VERSIONS=$(echo_live_versions)
set +e
ECHO_DIFF_OUT=$(CDKD_TEST_ATTR_ECHO=edit node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose 2>&1)
ECHO_DIFF_RC=$?
set -e
echo_no_leak "the 'diff' output over the seeded record" "${ECHO_DIFF_OUT}"
if [ "${ECHO_DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff' exited ${ECHO_DIFF_RC} over the seeded record (issue #9160)" >&2
  echo_diag "${ECHO_DIFF_OUT}"
  exit 1
fi
echo_deploy "the deploy over the seeded record" edit
if [ "$(echo_live_versions)" != "${ECHO_LIVE_VERSIONS}" ]; then
  echo "FAIL: the deploy over the seeded record re-sent a parameter (issue #9160)" >&2
  exit 1
fi
echo_assert_state "state.json after the deploy over the seeded record"
echo "    OK: a deploy repaired the same record and sent nothing (#9160)"

# Back to the baseline template, which deletes the gated parameters.
if ! ECHO_OUT=$(node "${LOCAL_DIST}" deploy "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --verbose --yes 2>&1); then
  echo "FAIL: the deploy that undeclares the readers exited non-zero (issue #9160)" >&2
  echo_diag "${ECHO_OUT}"
  exit 1
fi
echo_no_leak "the --verbose log of the deploy that undeclares the readers" "${ECHO_OUT}"
for echo_suffix in ${ECHO_SUFFIXES}; do
  assert_gone "SSM parameter 'cdkd-test-dynref-echo-${echo_suffix}' still exists after the deploy that undeclared it (issue #9160)" \
    aws ssm get-parameter --name "cdkd-test-dynref-echo-${echo_suffix}-${ACCOUNT_ID}" --region "${REGION}"
done
aws secretsmanager delete-secret --secret-id "${ECHO_SECRET_NAME}" --force-delete-without-recovery \
  --region "${REGION}" >/dev/null
echo "    OK: the readers are gone from AWS (#9160)"

# --- Assertion: dynamic references resolved on the deployed Lambda ----
echo "==> Reading consumer Lambda env vars from AWS (GetFunctionConfiguration)"
FN_NAME=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null \
  | jq -r '.state.outputs.FunctionName // empty')

if [ -z "${FN_NAME}" ]; then
  echo "FAIL: could not read FunctionName output from cdkd state" >&2
  exit 1
fi
echo "    Consumer function: ${FN_NAME}"

CFG=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}")

get_env() {
  echo "${CFG}" | jq -r --arg k "$1" '.Environment.Variables[$k] // empty'
}

ENV_SECRET_PASSWORD=$(get_env SECRET_PASSWORD)
ENV_SECRET_FULL=$(get_env SECRET_FULL)
ENV_SECRET_PASSWORD_STAGED=$(get_env SECRET_PASSWORD_STAGED)
ENV_SSM_VALUE=$(get_env SSM_VALUE)
ENV_SSM_SECURE_VALUE=$(get_env SSM_SECURE_VALUE)
ENV_DB_URL=$(get_env DB_URL)
ENV_DB_DSN_LITERAL=$(get_env DB_DSN_LITERAL)
ENV_DB_PORT_LITERAL=$(get_env DB_PORT_LITERAL)
ENV_DB_PORT_SUB=$(get_env DB_PORT_SUB)
ENV_DB_PORT_JOIN=$(get_env DB_PORT_JOIN)
ENV_SECRET_PIN_STAGED=$(get_env SECRET_PIN_STAGED)
ENV_DB_PIN_BESIDE_PUBLIC=$(get_env DB_PIN_BESIDE_PUBLIC)

# The secret's ARN, for the ARN-form expression the L2 join assembles (issue
# #2745): `secretValueFromJson` renders the ARN as a `Ref`, so the token the
# resolver records -- and state must hold -- is
# `{{resolve:secretsmanager:<ARN>:SecretString:pin::}}`, which only the live
# secret can spell. A strict capture, guarded on the ARN prefix: an empty or
# `None` value would make every equality below compare against a string no
# state could ever hold, which reads as a FAIL rather than a vacuous pass, but
# the guard names the cause instead.
SECRET_ARN=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'ARN' --output text)
case "${SECRET_ARN}" in
  arn:aws:secretsmanager:*) ;;
  *) echo "FAIL: premise: could not read the secret's ARN (got '${SECRET_ARN}')" >&2; exit 1 ;;
esac
EXPECTED_DB_PORT_SUB_EXPR="${EXPECTED_DB_PORT_LITERAL_EXPR}"
EXPECTED_DB_PORT_JOIN_EXPR="port:{{resolve:secretsmanager:${SECRET_ARN}:SecretString:pin::}}"
ENV_SSM_SECURE_COPY=$(get_env SSM_SECURE_COPY)
ENV_PUBLIC_URL=$(get_env PUBLIC_URL)

fail_count=0

# Guard 1: nothing must remain a literal {{resolve:...}} token.
check_not_literal() {
  local name="$1" val="$2"
  case "${val}" in
    *'{{resolve:'*)
      echo "FAIL: env var ${name} is still the LITERAL dynamic reference (unresolved): $(mask "${val}")" >&2
      fail_count=$((fail_count + 1))
      ;;
  esac
}

# Guard 2: resolved value must equal the known expected value.
check_equals() {
  local name="$1" got="$2" want="$3"
  if [ "${got}" != "${want}" ]; then
    echo "FAIL: env var ${name} resolved to the WRONG value." >&2
    echo "      got:  $(mask "${got}")" >&2
    echo "      want: $(mask "${want}")" >&2
    fail_count=$((fail_count + 1))
  else
    echo "    OK: ${name} resolved correctly -> $(mask "${got}")"
  fi
}

check_not_literal SECRET_PASSWORD "${ENV_SECRET_PASSWORD}"
check_not_literal SECRET_FULL "${ENV_SECRET_FULL}"
check_not_literal SECRET_PASSWORD_STAGED "${ENV_SECRET_PASSWORD_STAGED}"
check_not_literal SSM_VALUE "${ENV_SSM_VALUE}"
check_not_literal SSM_SECURE_VALUE "${ENV_SSM_SECURE_VALUE}"
check_not_literal DB_URL "${ENV_DB_URL}"
check_not_literal DB_DSN_LITERAL "${ENV_DB_DSN_LITERAL}"
check_not_literal DB_PORT_LITERAL "${ENV_DB_PORT_LITERAL}"
check_not_literal DB_PORT_SUB "${ENV_DB_PORT_SUB}"
check_not_literal DB_PORT_JOIN "${ENV_DB_PORT_JOIN}"
check_not_literal SECRET_PIN_STAGED "${ENV_SECRET_PIN_STAGED}"
check_not_literal DB_PIN_BESIDE_PUBLIC "${ENV_DB_PIN_BESIDE_PUBLIC}"
check_not_literal SSM_SECURE_COPY "${ENV_SSM_SECURE_COPY}"
check_not_literal PUBLIC_URL "${ENV_PUBLIC_URL}"

check_equals "SECRET_PASSWORD (secretsmanager :SecretString:<jsonkey>)" \
  "${ENV_SECRET_PASSWORD}" "${EXPECTED_PASSWORD}"
check_equals "SECRET_FULL (secretsmanager :SecretString whole-secret)" \
  "${ENV_SECRET_FULL}" "${EXPECTED_FULL}"
# Same expected value as SECRET_PASSWORD above — that IS the collision. Both
# references must still reach AWS fully resolved; #1904 / #1910 change what
# STATE holds, never what the provider is handed.
check_equals "SECRET_PASSWORD_STAGED (secretsmanager :SecretString:<jsonkey>:AWSCURRENT)" \
  "${ENV_SECRET_PASSWORD_STAGED}" "${EXPECTED_PASSWORD}"
check_equals "SSM_VALUE (ssm:<name> plaintext param)" \
  "${ENV_SSM_VALUE}" "${EXPECTED_SSM}"
# The literal embedded leaf reaches AWS with the password spliced in (#2485
# changes what STATE holds for it, never what the provider is handed).
check_equals "DB_DSN_LITERAL (literal string embedding :SecretString:<jsonkey>)" \
  "${ENV_DB_DSN_LITERAL}" "${EXPECTED_DB_DSN_LITERAL}"
# The PREMISE of Guard 3c and of the Phase 1g readback arm (issue #2516): the
# live resource genuinely holds the two-character value spliced into the
# literal, so a readback of it carries the plaintext at that offset and the
# state assertions are about a value that exists.
check_equals "DB_PORT_LITERAL (literal string embedding a TWO-character :SecretString:<jsonkey>)" \
  "${ENV_DB_PORT_LITERAL}" "${EXPECTED_DB_PORT_LITERAL}"
# The PREMISE of Guard 3d (issue #2745): both intrinsic shapes reach AWS with
# the two-character value spliced in, exactly like the literal leaf, so the
# state assertions on them are about a value the resource holds.
check_equals "DB_PORT_SUB (Fn::Sub embedding a TWO-character :SecretString:<jsonkey>)" \
  "${ENV_DB_PORT_SUB}" "${EXPECTED_DB_PORT_LITERAL}"
check_equals "DB_PORT_JOIN (L2 Fn::Join embedding a TWO-character :SecretString:<jsonkey> by ARN)" \
  "${ENV_DB_PORT_JOIN}" "${EXPECTED_DB_PORT_LITERAL}"
check_equals "SECRET_PIN_STAGED (the two-character value, whole, :AWSCURRENT)" \
  "${ENV_SECRET_PIN_STAGED}" "${EXPECTED_PIN}"
# The PREMISE of the #5056 state assertion: the live function holds the pin
# spliced in beside the public value, so the state assertion is about a value
# that exists.
check_equals "DB_PIN_BESIDE_PUBLIC (literal: a public ssm reference beside a TWO-character :SecretString:<jsonkey>)" \
  "${ENV_DB_PIN_BESIDE_PUBLIC}" "${EXPECTED_DB_PIN_BESIDE_PUBLIC}"
# The MIXED leaf must reach AWS with the reference SUBSTITUTED INTO the
# surrounding text (issue #1926 review). This is the PREMISE of Phase 1g: the
# live resource holds the decrypted value, so a readback of it is a disclosure
# unless state redacts it. Without this assertion Phase 1g could pass because
# nothing was ever resolved.
check_equals "DB_URL (Fn::Join embedding an ssm SecureString)" \
  "${ENV_DB_URL}" "postgres://app-svc:${EXPECTED_SECURE}@db.${REGION}.internal:5432/app"
# The SecureString still has to REACH AWS decrypted — issue #1901 changes what
# STATE holds, never what the provider is handed.
check_equals "SSM_SECURE_VALUE (ssm:<name> SecureString param, decrypted)" \
  "${ENV_SSM_SECURE_VALUE}" "${EXPECTED_SECURE}"
# The PREMISE of Phase 1f2 (issue #2012). That phase asserts the key is redacted
# once its position source is removed, which proves nothing unless the LIVE
# resource genuinely holds the decrypted value at that key — the readback is
# what makes the plaintext arrive in `observedProperties` at all.
check_equals "SSM_SECURE_COPY (second reference to the same SecureString)" \
  "${ENV_SSM_SECURE_COPY}" "${EXPECTED_SECURE}"
# The PREMISE of the PUBLIC_URL arms in Phases 1f / 1f3 / 1g, for the same
# reason. Each compares the persisted value against the RESOLVED one (or, in
# 1f3, against the expression that replaced it), so if the public reference
# never resolved on the way to AWS the comparison would be about a value that
# does not exist.
check_equals "PUBLIC_URL (Fn::Join embedding a PUBLIC ssm String)" \
  "${ENV_PUBLIC_URL}" "${EXPECTED_PUBLIC_URL}"

if [ "${fail_count}" -ne 0 ]; then
  echo "FAIL: ${fail_count} dynamic-reference assertion(s) failed" >&2
  exit 1
fi
echo "    OK: all dynamic references resolved to the correct values (none left literal)"
echo "    NOTE: ssm-secure:<name> is exercised by tests/integration/ssm-secure-dynamic-ref (see header note)"

# --- Assertion 1b: baseline Description + KmsKeyId reached AWS ------------
DESC_P1=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'Description' --output text)
KMS_P1=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'KmsKeyId' --output text)
if [ "${DESC_P1}" != "cdkd f1160 removal-reset probe" ] || [ "${KMS_P1}" != "alias/aws/secretsmanager" ]; then
  echo "FAIL: expected baseline Description/'alias/aws/secretsmanager' on the secret, got '${DESC_P1}' / '${KMS_P1}'" >&2
  exit 1
fi
echo "    OK: baseline Description + KmsKeyId set on the secret"

# --- Assertion 1c: STATE stores the {{resolve:...}} expression, NOT the
#     resolved plaintext (GHSA secret-disclosure fix) --------------------
# cdkd sends the RESOLVED value to AWS (asserted above via the live Lambda
# env), but must PERSIST the unresolved expression so the plaintext never
# lands in state.json / `state show` / diff / drift. A plain `ssm:` value is
# public config and is deliberately NOT redacted, which is the discriminator.
echo "==> Reading cdkd state to assert secret redaction"
STATE_JSON=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)

# The consumer Lambda's persisted env vars.
LAMBDA_ENV=$(printf '%s' "${STATE_JSON}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.properties.Environment.Variables' | head -1)
if [ -z "${LAMBDA_ENV}" ] || [ "${LAMBDA_ENV}" = "null" ]; then
  echo "FAIL: could not read the consumer Lambda's persisted Environment.Variables from state" >&2
  exit 1
fi

STATE_SECRET_PASSWORD=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SECRET_PASSWORD // empty')
STATE_SECRET_FULL=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SECRET_FULL // empty')
STATE_SSM_VALUE=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SSM_VALUE // empty')
STATE_SSM_SECURE_VALUE=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SSM_SECURE_VALUE // empty')
STATE_SECRET_PASSWORD_STAGED=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SECRET_PASSWORD_STAGED // empty')
STATE_DB_DSN_LITERAL=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_DSN_LITERAL // empty')

# Guard 3: each secretsmanager env var in STATE must be the UNRESOLVED
# expression, not the plaintext. (We can print the expression — it names the
# secret, not its value.)
redaction_fail=0
case "${STATE_SECRET_PASSWORD}" in
  '{{resolve:secretsmanager:'*) echo "    OK: state SECRET_PASSWORD kept the expression: ${STATE_SECRET_PASSWORD}" ;;
  *) echo "FAIL: state SECRET_PASSWORD is NOT the {{resolve:...}} expression: $(mask "${STATE_SECRET_PASSWORD}")" >&2; redaction_fail=1 ;;
esac
# ...and specifically NOT its staged sibling's spelling. The case above accepts
# any secretsmanager expression, so on its own it passes on the collapsed state
# (#1904 / #1910) — the two leaves resolve to one value, so it is exactly this
# leaf that gets rewritten to the OTHER one's expression.
case "${STATE_SECRET_PASSWORD}" in
  *':AWSCURRENT}}')
    echo "FAIL: state SECRET_PASSWORD took the STAGED expression — the colliding pair collapsed (#1910)" >&2
    redaction_fail=1
    ;;
esac
case "${STATE_SECRET_FULL}" in
  '{{resolve:secretsmanager:'*) echo "    OK: state SECRET_FULL kept the expression: ${STATE_SECRET_FULL}" ;;
  *) echo "FAIL: state SECRET_FULL is NOT the {{resolve:...}} expression: $(mask "${STATE_SECRET_FULL}")" >&2; redaction_fail=1 ;;
esac
# The version-stage reference resolves to the SAME value as SECRET_PASSWORD
# (issue #1910 restored that collision deliberately — see the stack comment),
# so this assertion and the `:AWSCURRENT` guard on SECRET_PASSWORD above are a
# PAIR: together they fence both directions of the collapse. Neither is
# sufficient alone, because a collapsed state still holds a valid-looking
# secretsmanager expression at both leaves.
case "${STATE_SECRET_PASSWORD_STAGED}" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}') echo "    OK: state SECRET_PASSWORD_STAGED kept its OWN staged expression: ${STATE_SECRET_PASSWORD_STAGED}" ;;
  *) echo "FAIL: state SECRET_PASSWORD_STAGED is NOT its own {{resolve:...:AWSCURRENT}} expression: $(mask "${STATE_SECRET_PASSWORD_STAGED}")" >&2; redaction_fail=1 ;;
esac

# Guard 3a-mixed (issue #1926 review): the MIXED leaf — the reference EMBEDDED
# in surrounding text rather than being the whole value, which is what an
# `Fn::Join` around a secret renders. On the CREATE path the secrets map is
# populated, so the value SCAN redacts the embedded span; the harder path (empty
# map, position only) is Phase 1g. Asserting both halves means a regression in
# either is attributed to the right one.
STATE_DB_URL=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_URL // empty')
if [ "${STATE_DB_URL}" = "${EXPECTED_DB_URL_EXPR}" ]; then
  echo "    OK: state DB_URL kept the EMBEDDED expression: ${STATE_DB_URL}"
else
  echo "FAIL: state DB_URL is not the expected embedded form: $(mask "${STATE_DB_URL}")" >&2
  redaction_fail=1
fi

# PREMISE GUARD for Guard 3a-literal below: the leaf must have synthesized as a
# plain STRING, not an `Fn::Join` — the arm under test is the literal-string
# one, and an intrinsic-shaped leaf takes a different (skeleton) path that
# cannot fix this defect, so the assertion below would then fail for the wrong
# reason (or pass for one, if a later change made it whole-token).
# `SYNTH_TEMPLATE` is defined right after Phase 1 (Guard 1b reads it first);
# the probe deploy re-synthesizes `cdk.out`, so what it names from here on is
# the probe deploy's synth -- the same resource shapes, one output more.
if [ ! -f "${SYNTH_TEMPLATE}" ]; then
  echo "FAIL: premise: no synthesized template at ${SYNTH_TEMPLATE} to check DB_DSN_LITERAL's shape" >&2
  exit 1
fi
# `string` for the literal, `object` for an Fn::Join, `null` for a Lambda
# without the key, `absent` for no Lambda at all — each named so the message
# says what was actually found.
DSN_SHAPE=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables.DB_DSN_LITERAL | if . == null then "null" else type end] | first // "absent"' "${SYNTH_TEMPLATE}")
if [ "${DSN_SHAPE}" != "string" ]; then
  echo "FAIL: premise: DB_DSN_LITERAL synthesized as '${DSN_SHAPE}', not a plain string — the literal-leaf arm (#2485) is not what this deploy exercised (is CDK_DEFAULT_ACCOUNT reaching the app?)" >&2
  exit 1
fi
echo "    OK: premise: DB_DSN_LITERAL synthesized as a plain string"
# ...and BEFORE SECRET_PASSWORD_STAGED in the synthesized env (the template
# keeps the stack's declaration order; CDK sorts env keys only under
# `currentVersion`): the collision only collapses onto the STAGED spelling
# when STAGED resolves later, which is what makes Guard 3a-literal below able
# to fail without the fix.
DSN_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("DB_DSN_LITERAL")] | first' "${SYNTH_TEMPLATE}")
STAGED_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("SECRET_PASSWORD_STAGED")] | first' "${SYNTH_TEMPLATE}")
case "${DSN_IDX}${STAGED_IDX}" in *null*|"")
  echo "FAIL: premise: could not locate DB_DSN_LITERAL / SECRET_PASSWORD_STAGED in the synthesized env (${DSN_IDX} / ${STAGED_IDX})" >&2
  exit 1 ;;
esac
# ...and STAGED must be the LAST of EVERY key resolving to that same plaintext,
# not merely later than the literal one. The map keeps one expression per
# PLAINTEXT, so the survivor is whichever colliding key resolves last:
# `SECRET_PASSWORD` reads the same `:SecretString:password` and sits at index 0
# today, and moving it below STAGED would make the survivor a spelling that is
# NOT the staged one, leaving Guard 3a-literal green either way. Matched by
# flattening each value, because these leaves are a MIX of shapes -- the
# account-token ones synthesize as `Fn::Join` objects while DB_DSN_LITERAL is a
# plain string, which is the whole point of the shape guard above. Matched on
# each value RENDERED the way the resolver assembles it (an `Fn::Join` joined
# with its own delimiter, nested joins included) rather than its JSON text, so
# a join splitting the reference across parts still counts (issue #2516 review).
# FAIL CLOSED on a value the premise checker cannot render: `rendered` knows a
# string, an `Fn::Join` (joined with its own delimiter, nested), a
# PLACEHOLDER-FREE `Fn::Sub` (its template string verbatim -- issue #2745's
# DB_PORT_SUB), and a `Ref` to an `AWS::*` pseudo parameter or to one of the
# template's `AWS::SecretsManager::Secret` resources (either contributes no
# reference text: a secret's `Ref` is its ARN, and a secret NAME cannot carry
# a colon, so the ARN cannot spell any part of `:SecretString:` -- issue
# #2745's DB_PORT_JOIN carries the ARN that way; a `Ref` to ANY OTHER resource
# stays unrenderable, since a physical name can spell part of the reference);
# anything else -- an `Fn::Sub` with variables it would have to substitute, or
# a `Ref` to a template parameter whose default could spell part of the
# reference -- marks the value UNRENDERABLE, and a template carrying one
# cannot have its "last key resolving the reference" computed.
# ...and the survivor is decided by EVERY property the resolver walks, not by
# the env alone: a reference to the same key anywhere else in the Lambda's
# properties (a `Description`, say) would resolve after the env and move the
# survivor, so such an occurrence outside `Environment.Variables` fails the
# premise. Rendered leniently (an intrinsic contributes its string parts, an
# `Fn::Join` with its delimiter) because the fail-closed `rendered` below
# would refuse the `Role`'s `Fn::GetAtt`, which cannot spell a reference --
# and, since a lenient render can substitute neither an `Fn::Sub`'s variables
# nor a template PARAMETER's default, any `Fn::Sub` and any `Ref` to a key of
# the template's `Parameters` outside the env fail the premise on their own
# (a `Ref` to a resource yields a physical id, which cannot spell one).
OUTSIDE_ENV_PASSWORD=$(jq -r '
  def rendered_lenient: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered_lenient) | join($d)) elif type=="object" then ([.[] | rendered_lenient] | join("")) elif type=="array" then (map(rendered_lenient) | join("")) else "" end;
  (.Parameters // {} | keys) as $params
  | [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties | del(.Environment.Variables)]
  | (map(rendered_lenient) | join("") | contains(":SecretString:password"))
    or ([.[] | .. | objects | has("Fn::Sub")] | any)
    or ([.[] | .. | objects | select(has("Ref")) | .Ref | IN($params[])] | any)' "${SYNTH_TEMPLATE}")
if [ "${OUTSIDE_ENV_PASSWORD}" != "false" ]; then
  echo "FAIL: premise: a :SecretString:password reference occurs in the consumer Lambda's properties OUTSIDE Environment.Variables or an Fn::Sub / parameter Ref sits there (${OUTSIDE_ENV_PASSWORD}) -- Guard 3a-literal's survivor premise only orders the env keys" >&2
  exit 1
fi
UNRENDERABLE_PASSWORD=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secretRefs
  | def rendered: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered) | join($d)) elif type=="object" and has("Fn::Sub") and (.["Fn::Sub"] | type=="string" and (test("\\$\\{") | not)) then .["Fn::Sub"] elif type=="object" and has("Ref") and (.Ref | startswith("AWS::") or IN($secretRefs[])) then "" else "UNRENDERABLE" end;
  [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables] | first
  | to_entries | map(select((.value | rendered) | contains("UNRENDERABLE"))) | map(.key) | join(",")' "${SYNTH_TEMPLATE}")
if [ -n "${UNRENDERABLE_PASSWORD}" ]; then
  echo "FAIL: premise: Guard 3a-literal's ordering check cannot render env key(s) ${UNRENDERABLE_PASSWORD} (not a string / Fn::Join / placeholder-free Fn::Sub / AWS::* or secret-resource Ref) -- extend \`rendered\` before relying on the survivor premise" >&2
  exit 1
fi
MAX_PW_IDX=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secretRefs
  | def rendered: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered) | join($d)) elif type=="object" and has("Fn::Sub") and (.["Fn::Sub"] | type=="string" and (test("\\$\\{") | not)) then .["Fn::Sub"] elif type=="object" and has("Ref") and (.Ref | startswith("AWS::") or IN($secretRefs[])) then "" else "UNRENDERABLE" end;
  [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables] | first
  | to_entries | to_entries
  | map(select((.value.value | rendered) | contains(":SecretString:password")))
  | map(.key) | max' "${SYNTH_TEMPLATE}")
case "${MAX_PW_IDX}" in ''|null)
  echo "FAIL: premise: found no env key resolving :SecretString:password in the synthesized template" >&2
  exit 1 ;;
esac
if [ "${DSN_IDX}" -ge "${STAGED_IDX}" ] || [ "${STAGED_IDX}" -ne "${MAX_PW_IDX}" ]; then
  echo "FAIL: premise: DB_DSN_LITERAL (index ${DSN_IDX}) must precede SECRET_PASSWORD_STAGED (index ${STAGED_IDX}) AND STAGED must be the LAST key resolving to :SecretString:password (last index ${MAX_PW_IDX}); otherwise the collision does not collapse onto the staged spelling and Guard 3a-literal is vacuous" >&2
  exit 1
fi
echo "    OK: premise: DB_DSN_LITERAL (index ${DSN_IDX}) precedes SECRET_PASSWORD_STAGED (index ${STAGED_IDX}), which is the last key resolving to :SecretString:password"

# Guard 3a-literal (issue #2485): the LITERAL leaf embedding the `:password`
# reference must persist ITS OWN spelling. Before the span arm it was redacted
# by the value-keyed map, whose survivor for the shared plaintext is the STAGED
# sibling's expression (that key resolves later), so state read
# `...:password:AWSCURRENT}}@...` here and the deploy diff reported the leaf on
# every run. Exact equality, not a glob: a glob accepting any secretsmanager
# expression passes on exactly the collapsed spelling this guard exists for.
if [ "${STATE_DB_DSN_LITERAL}" = "${EXPECTED_DB_DSN_LITERAL_EXPR}" ]; then
  echo "    OK: state DB_DSN_LITERAL kept its OWN embedded expression: ${STATE_DB_DSN_LITERAL}"
else
  case "${STATE_DB_DSN_LITERAL}" in
    *':AWSCURRENT}}@'*)
      echo "FAIL: state DB_DSN_LITERAL took the STAGED sibling's expression — the embedded leaf collapsed onto the map's survivor (#2485)" >&2 ;;
    *)
      echo "FAIL: state DB_DSN_LITERAL is not the expected embedded form: $(mask "${STATE_DB_DSN_LITERAL}")" >&2 ;;
  esac
  redaction_fail=1
fi

# Guard 3c (issue #2516): the literal leaf embedding a TWO-character secret.
# Below the value scan's four-character needle floor the scan makes no claim,
# so before the fix this leaf persisted `port:<pin>` in plaintext -- with or
# without a sibling. The span arm now writes it as its token only on a bag the
# ENGINE marked as this pass's own (the record's resolved `properties`, the
# readback of the resource it just wrote, the outputs bag it resolved), which
# is what the three assertions below cover one by one. Exact equality with
# the leaf's OWN spelling: the staged sibling is the collapsed map's survivor,
# so a fix writing the survivor rather than the token shows here.
#
# PREMISE GUARD first, the same two facts Guard 3a-literal needs: the leaf
# synthesized as a plain STRING (an `Fn::Join` takes the intrinsic arms --
# Guard 3d's subject, #2745 -- not the literal one this guard is about), and
# it precedes SECRET_PIN_STAGED, the LAST key resolving
# `:SecretString:pin`, so the survivor is the staged spelling. "Resolving" is
# matched on each value RENDERED the way the resolver assembles it (an
# `Fn::Join` joined with its own delimiter, nested joins included), not on
# its JSON text, so a join that splits the reference across parts is still
# counted.
PORT_SHAPE=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables.DB_PORT_LITERAL | if . == null then "null" else type end] | first // "absent"' "${SYNTH_TEMPLATE}")
if [ "${PORT_SHAPE}" != "string" ]; then
  echo "FAIL: premise: DB_PORT_LITERAL synthesized as '${PORT_SHAPE}', not a plain string -- the literal-leaf arm (#2516) is not what this deploy exercised" >&2
  exit 1
fi
BESIDE_SHAPE=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables.DB_PIN_BESIDE_PUBLIC | if . == null then "null" else type end] | first // "absent"' "${SYNTH_TEMPLATE}")
if [ "${BESIDE_SHAPE}" != "string" ]; then
  echo "FAIL: premise: DB_PIN_BESIDE_PUBLIC synthesized as '${BESIDE_SHAPE}', not a plain string -- the mixed literal arm (#5056) is not what this deploy exercised" >&2
  exit 1
fi
PORT_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("DB_PORT_LITERAL")] | first' "${SYNTH_TEMPLATE}")
PIN_STAGED_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("SECRET_PIN_STAGED")] | first' "${SYNTH_TEMPLATE}")
case "${PORT_IDX}${PIN_STAGED_IDX}" in *null*|"")
  echo "FAIL: premise: could not locate DB_PORT_LITERAL / SECRET_PIN_STAGED in the synthesized env (${PORT_IDX} / ${PIN_STAGED_IDX})" >&2
  exit 1 ;;
esac
# FAIL CLOSED on a value the premise checker cannot render: `rendered` knows a
# string, an `Fn::Join` (joined with its own delimiter, nested), a
# PLACEHOLDER-FREE `Fn::Sub` (its template string verbatim -- issue #2745's
# DB_PORT_SUB), and a `Ref` to an `AWS::*` pseudo parameter or to one of the
# template's `AWS::SecretsManager::Secret` resources (either contributes no
# reference text: a secret's `Ref` is its ARN, and a secret NAME cannot carry
# a colon, so the ARN cannot spell any part of `:SecretString:` -- issue
# #2745's DB_PORT_JOIN carries the ARN that way; a `Ref` to ANY OTHER resource
# stays unrenderable, since a physical name can spell part of the reference);
# anything else -- an `Fn::Sub` with variables it would have to substitute, or
# a `Ref` to a template parameter whose default could spell part of the
# reference -- marks the value UNRENDERABLE, and a template carrying one
# cannot have its "last key resolving the reference" computed.
# ...and the survivor is decided by EVERY property the resolver walks, not by
# the env alone: a reference to the same key anywhere else in the Lambda's
# properties (a `Description`, say) would resolve after the env and move the
# survivor, so such an occurrence outside `Environment.Variables` fails the
# premise. Rendered leniently (an intrinsic contributes its string parts, an
# `Fn::Join` with its delimiter) because the fail-closed `rendered` below
# would refuse the `Role`'s `Fn::GetAtt`, which cannot spell a reference --
# and, since a lenient render can substitute neither an `Fn::Sub`'s variables
# nor a template PARAMETER's default, any `Fn::Sub` and any `Ref` to a key of
# the template's `Parameters` outside the env fail the premise on their own
# (a `Ref` to a resource yields a physical id, which cannot spell one).
OUTSIDE_ENV_PIN=$(jq -r '
  def rendered_lenient: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered_lenient) | join($d)) elif type=="object" then ([.[] | rendered_lenient] | join("")) elif type=="array" then (map(rendered_lenient) | join("")) else "" end;
  (.Parameters // {} | keys) as $params
  | [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties | del(.Environment.Variables)]
  | (map(rendered_lenient) | join("") | contains(":SecretString:pin"))
    or ([.[] | .. | objects | has("Fn::Sub")] | any)
    or ([.[] | .. | objects | select(has("Ref")) | .Ref | IN($params[])] | any)' "${SYNTH_TEMPLATE}")
if [ "${OUTSIDE_ENV_PIN}" != "false" ]; then
  echo "FAIL: premise: a :SecretString:pin reference occurs in the consumer Lambda's properties OUTSIDE Environment.Variables or an Fn::Sub / parameter Ref sits there (${OUTSIDE_ENV_PIN}) -- Guard 3c's survivor premise only orders the env keys" >&2
  exit 1
fi
UNRENDERABLE_PIN=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secretRefs
  | def rendered: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered) | join($d)) elif type=="object" and has("Fn::Sub") and (.["Fn::Sub"] | type=="string" and (test("\\$\\{") | not)) then .["Fn::Sub"] elif type=="object" and has("Ref") and (.Ref | startswith("AWS::") or IN($secretRefs[])) then "" else "UNRENDERABLE" end;
  [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables] | first
  | to_entries | map(select((.value | rendered) | contains("UNRENDERABLE"))) | map(.key) | join(",")' "${SYNTH_TEMPLATE}")
if [ -n "${UNRENDERABLE_PIN}" ]; then
  echo "FAIL: premise: Guard 3c's ordering check cannot render env key(s) ${UNRENDERABLE_PIN} (not a string / Fn::Join / placeholder-free Fn::Sub / AWS::* or secret-resource Ref) -- extend \`rendered\` before relying on the survivor premise" >&2
  exit 1
fi
MAX_PIN_IDX=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secretRefs
  | def rendered: if type=="string" then . elif type=="object" and has("Fn::Join") then (.["Fn::Join"][0] as $d | .["Fn::Join"][1] | map(rendered) | join($d)) elif type=="object" and has("Fn::Sub") and (.["Fn::Sub"] | type=="string" and (test("\\$\\{") | not)) then .["Fn::Sub"] elif type=="object" and has("Ref") and (.Ref | startswith("AWS::") or IN($secretRefs[])) then "" else "UNRENDERABLE" end;
  [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables] | first
  | to_entries | to_entries
  | map(select((.value.value | rendered) | contains(":SecretString:pin")))
  | map(.key) | max' "${SYNTH_TEMPLATE}")
case "${MAX_PIN_IDX}" in ''|null)
  echo "FAIL: premise: found no env key resolving :SecretString:pin in the synthesized template" >&2
  exit 1 ;;
esac
if [ "${PORT_IDX}" -ge "${PIN_STAGED_IDX}" ] || [ "${PIN_STAGED_IDX}" -ne "${MAX_PIN_IDX}" ]; then
  echo "FAIL: premise: DB_PORT_LITERAL (index ${PORT_IDX}) must precede SECRET_PIN_STAGED (index ${PIN_STAGED_IDX}) AND STAGED must be the LAST key resolving to :SecretString:pin (last index ${MAX_PIN_IDX}); otherwise the survivor is not the staged spelling and Guard 3c cannot tell the token from the survivor" >&2
  exit 1
fi
echo "    OK: premise: DB_PORT_LITERAL is a plain string at index ${PORT_IDX}, before SECRET_PIN_STAGED (index ${PIN_STAGED_IDX}), the last key resolving to :SecretString:pin"

STATE_DB_PORT_LITERAL=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_PORT_LITERAL // empty')
STATE_SECRET_PIN_STAGED=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.SECRET_PIN_STAGED // empty')
if [ "${STATE_DB_PORT_LITERAL}" = "${EXPECTED_DB_PORT_LITERAL_EXPR}" ]; then
  echo "    OK: state DB_PORT_LITERAL kept its OWN embedded expression (two-character secret, #2516): ${STATE_DB_PORT_LITERAL}"
else
  case "${STATE_DB_PORT_LITERAL}" in
    "${EXPECTED_DB_PORT_LITERAL}")
      echo "FAIL: state DB_PORT_LITERAL holds the two-character secret in PLAINTEXT -- the sub-floor residual is open (#2516)" >&2 ;;
    *':AWSCURRENT}}')
      echo "FAIL: state DB_PORT_LITERAL took the STAGED sibling's expression -- the arm wrote the survivor, not the token (#2516)" >&2 ;;
    *)
      echo "FAIL: state DB_PORT_LITERAL is not the expected embedded form: $(mask "${STATE_DB_PORT_LITERAL}")" >&2 ;;
  esac
  redaction_fail=1
fi
# Exact equality, not a glob, and the value is printed only on equality: a
# glob ending in `:pin:AWSCURRENT}}` also accepts a MIXED leaf carrying the
# framed plaintext beside a token, and an echo on that match is a disclosure.
if [ "${STATE_SECRET_PIN_STAGED}" = "${EXPECTED_SECRET_PIN_STAGED_EXPR}" ]; then
  echo "    OK: state SECRET_PIN_STAGED kept its OWN staged expression: ${STATE_SECRET_PIN_STAGED}"
else
  echo "FAIL: state SECRET_PIN_STAGED is NOT its own {{resolve:...:pin:AWSCURRENT}} expression: $(mask "${STATE_SECRET_PIN_STAGED}")" >&2
  redaction_fail=1
fi
# go-to-k/cdkd#5056: the pin beside a public reference, in `properties` and
# the readback alike. Printed only on equality; the plaintext form is the
# pre-fix answer.
STATE_DB_PIN_BESIDE_PUBLIC=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_PIN_BESIDE_PUBLIC // empty')
OBS_DB_PIN_BESIDE_PUBLIC=$(printf '%s' "${STATE_JSON}" \
  | jq -r '[.state.resources[] | select(.resourceType=="AWS::Lambda::Function")
             | .observedProperties.Environment.Variables.DB_PIN_BESIDE_PUBLIC // empty] | first // empty')
for pair in "properties:${STATE_DB_PIN_BESIDE_PUBLIC}" "observedProperties:${OBS_DB_PIN_BESIDE_PUBLIC}"; do
  where="${pair%%:*}"
  got="${pair#*:}"
  if [ "${got}" = "${EXPECTED_DB_PIN_BESIDE_PUBLIC_EXPR}" ]; then
    echo "    OK: ${where} DB_PIN_BESIDE_PUBLIC holds the public value and the pin's own token (#5056): ${got}"
  elif [ "${got}" = "${EXPECTED_DB_PIN_BESIDE_PUBLIC}" ]; then
    echo "FAIL: ${where} DB_PIN_BESIDE_PUBLIC holds the two-character secret in PLAINTEXT beside the public value (#5056)" >&2
    redaction_fail=1
  else
    echo "FAIL: ${where} DB_PIN_BESIDE_PUBLIC is not the expected mixed form: $(mask "${got}")" >&2
    redaction_fail=1
  fi
done
if grep -qF "${EXPECTED_DB_PIN_BESIDE_PUBLIC}" <<< "${STATE_JSON}"; then
  echo "FAIL: the pin beside the public value is somewhere in the persisted state document in plaintext (#5056)" >&2
  redaction_fail=1
fi
# go-to-k/cdkd#5063: the Kinesis stream's record is the PROVIDER's
# `effectiveProperties` (premise: the recorded metric list is the EXPANDED one,
# not `ALL`), and its tag embeds the two-character pin in a literal.
PIN_STREAM_JSON=$(printf '%s' "${STATE_JSON}" \
  | jq -c '[.state.resources[] | select(.resourceType=="AWS::Kinesis::Stream")] | first // empty')
if [ -z "${PIN_STREAM_JSON}" ]; then
  echo "FAIL: premise: no AWS::Kinesis::Stream record in state -- the #5063 arm did not deploy" >&2
  exit 1
fi
PIN_STREAM_METRICS=$(printf '%s' "${PIN_STREAM_JSON}" \
  | jq -r '.properties.DesiredShardLevelMetrics | if type == "array" then (map(select(. == "ALL")) | length | tostring) + ":" + (length | tostring) else "absent" end')
case "${PIN_STREAM_METRICS}" in
  0:[1-9]*) echo "    OK: premise: the stream record holds the provider's expanded metric list (${PIN_STREAM_METRICS#0:} names), so it is its effectiveProperties" ;;
  *)
    echo "FAIL: premise: the stream record's DesiredShardLevelMetrics is '${PIN_STREAM_METRICS}', not the expanded list -- the provider's effectiveProperties is not what was recorded (#5063)" >&2
    exit 1 ;;
esac
PIN_STREAM_NAME=$(printf '%s' "${PIN_STREAM_JSON}" | jq -r '.physicalId // empty')
if [ -z "${PIN_STREAM_NAME}" ]; then
  echo "FAIL: premise: the stream record carries no physical id" >&2
  exit 1
fi
# The value AWS holds: the pin spliced in, so the state assertion is about a
# value that exists. Compared, never printed.
PIN_STREAM_LIVE_TAG=$(aws kinesis list-tags-for-stream --stream-name "${PIN_STREAM_NAME}" --region "${REGION}" \
  --query "Tags[?Key=='pin'].Value | [0]" --output text) || {
  echo "FAIL: could not read the stream's tags" >&2
  exit 1
}
if [ "${PIN_STREAM_LIVE_TAG}" != "kpin=${EXPECTED_PIN}" ]; then
  echo "FAIL: premise: the stream's live 'pin' tag is not 'kpin=<pin>': $(mask "${PIN_STREAM_LIVE_TAG}")" >&2
  exit 1
fi
EXPECTED_PIN_STREAM_TAG_EXPR="kpin={{resolve:secretsmanager:${SECRET_NAME}:SecretString:pin}}"
STATE_PIN_STREAM_TAG=$(printf '%s' "${PIN_STREAM_JSON}" \
  | jq -r '[.properties.Tags[]? | select(.Key=="pin") | .Value] | first // empty')
if [ "${STATE_PIN_STREAM_TAG}" = "${EXPECTED_PIN_STREAM_TAG_EXPR}" ]; then
  echo "    OK: the provider's effectiveProperties tag holds the pin's own token (#5063): ${STATE_PIN_STREAM_TAG}"
elif [ "${STATE_PIN_STREAM_TAG}" = "kpin=${EXPECTED_PIN}" ]; then
  echo "FAIL: the provider's effectiveProperties tag holds the two-character secret in PLAINTEXT (#5063)" >&2
  redaction_fail=1
else
  echo "FAIL: the provider's effectiveProperties tag is not the expected form: $(mask "${STATE_PIN_STREAM_TAG}")" >&2
  redaction_fail=1
fi
if grep -qF "kpin=${EXPECTED_PIN}" <<< "${STATE_JSON}"; then
  echo "FAIL: the stream tag's pin is somewhere in the persisted state document in plaintext (#5063)" >&2
  redaction_fail=1
fi
# The READBACK of the same resource, installed by the deploy's own capture
# drain and walked at the persist choke point as its own bag against the
# template: a mark on `properties` alone would leave this copy in plaintext.
# Lambda's GetFunctionConfiguration echoes env vars as written (asserted
# live above), so the readback genuinely carries the value at that offset.
OBS_DB_PORT_LITERAL=$(printf '%s' "${STATE_JSON}" \
  | jq -r '[.state.resources[] | select(.resourceType=="AWS::Lambda::Function")
             | .observedProperties.Environment.Variables.DB_PORT_LITERAL // empty] | first // empty')
if [ "${OBS_DB_PORT_LITERAL}" = "${EXPECTED_DB_PORT_LITERAL_EXPR}" ]; then
  echo "    OK: observedProperties DB_PORT_LITERAL holds the embedded expression (the readback bag is marked too, #2516)"
else
  echo "FAIL: observedProperties DB_PORT_LITERAL is not the embedded expression: $(mask "${OBS_DB_PORT_LITERAL}")" >&2
  redaction_fail=1
fi
# The literal OUTPUT embedding the same token, walked by the outputs
# redaction against the template's `Outputs` on the bag this pass resolved.
STATE_PORT_OUTPUT=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.PortLiteral // empty')
if [ "${STATE_PORT_OUTPUT}" = "${EXPECTED_DB_PORT_LITERAL_EXPR}" ]; then
  echo "    OK: state.outputs.PortLiteral holds the embedded expression (the outputs bag is marked too, #2516)"
else
  echo "FAIL: state.outputs.PortLiteral is not the embedded expression: $(mask "${STATE_PORT_OUTPUT}")" >&2
  redaction_fail=1
fi
# The framed plaintext has no legitimate home ANYWHERE in the document (the
# DynRefSecret resource's own SecretString carries `"pin":"q7"`, never
# `port:q7`), so unlike the password grep this one is whole-document.
# A here-string, not `printf | grep -q`: under `pipefail` the builtin printf
# takes SIGPIPE when grep exits on an early line of a multi-line text, and a
# leak check would then read "absent" over a leak.
if grep -qF "${EXPECTED_DB_PORT_LITERAL}" <<< "${STATE_JSON}"; then
  echo "FAIL: the framed two-character secret is somewhere in the persisted state document (#2516)" >&2
  redaction_fail=1
else
  echo "    OK: the framed two-character secret is absent from the WHOLE state document"
fi

# Guard 3d (issue #2745, first site): the same `port:` + two-character
# reference through an INTRINSIC source. The literal span arm needs a source
# string to copy its frame from and the skeleton arm positions only a
# WHOLE-token leaf, so before the frame arm both leaves fell to the value scan
# and persisted `port:<pin>` -- which the whole-document grep above already
# refuses; what these assertions add is the POSITIVE half, exact equality with
# each leaf's OWN expression: the `Fn::Sub`'s name-form spelling, and the L2
# join's ARN-form one, never the staged sibling's (the collapsed map's
# survivor, which a fix writing the survivor would show).
#
# PREMISE GUARD first, per shape. DB_PORT_SUB must have synthesized as an
# `Fn::Sub` OBJECT whose template string is exactly the expected expression (a
# fold to a plain string would exercise the LITERAL arm, #2516, not this one);
# DB_PORT_JOIN as the L2 `Fn::Join` -- empty delimiter, three parts, the prefix
# FUSED into the token's opening part, a `Ref` to the stack's secret INSIDE
# the token, the closing part ending the 6-field token -- a join whose
# non-literal part lands OUTSIDE the token is the nonliteral frame the arm
# refuses (#2745's deferred shape), and a join that folded to a string is the
# literal arm's. Both must precede SECRET_PIN_STAGED for the same survivor
# premise Guard 3c states. On a shape failure the value is printed through
# `diag_output`, which withholds it if it carries a secret.
SUB_SHAPE=$(jq -r --arg expected "${EXPECTED_DB_PORT_SUB_EXPR}" '
  [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables.DB_PORT_SUB] | first
  | if type=="object" and has("Fn::Sub") and (.["Fn::Sub"] == $expected) then "fn-sub" else tojson end' "${SYNTH_TEMPLATE}")
if [ "${SUB_SHAPE}" != "fn-sub" ]; then
  echo "FAIL: premise: DB_PORT_SUB synthesized as '$(diag_output "${SUB_SHAPE}")', not an Fn::Sub over the expected expression -- the intrinsic frame arm (#2745) is not what this deploy exercised" >&2
  exit 1
fi
JOIN_SHAPE=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secrets
  | [.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables.DB_PORT_JOIN] | first
  | if type=="object" and has("Fn::Join") and (.["Fn::Join"][0] == "") and ((.["Fn::Join"][1] | length) == 3)
       and (.["Fn::Join"][1][0] == "port:{{resolve:secretsmanager:")
       and ((.["Fn::Join"][1][1] | type) == "object" and (.["Fn::Join"][1][1] | has("Ref")) and (.["Fn::Join"][1][1].Ref | IN($secrets[])))
       and (.["Fn::Join"][1][2] == ":SecretString:pin::}}")
    then "l2-join" else tojson end' "${SYNTH_TEMPLATE}")
if [ "${JOIN_SHAPE}" != "l2-join" ]; then
  echo "FAIL: premise: DB_PORT_JOIN synthesized as '$(diag_output "${JOIN_SHAPE}")', not the L2 Fn::Join [\"port:{{resolve:secretsmanager:\", {Ref: <secret>}, \":SecretString:pin::}}\"] -- the intrinsic frame arm (#2745) is not what this deploy exercised" >&2
  exit 1
fi
# The OUTPUT twin must carry the SAME L2 shape: an output folded to the
# literal expression would pass the persisted-equality assertion below
# through the literal arm (#2516) and prove nothing about this one.
OUTPUT_JOIN_SHAPE=$(jq -r '
  (.Resources | to_entries | map(select(.value.Type=="AWS::SecretsManager::Secret")) | map(.key)) as $secrets
  | .Outputs.PortJoin.Value
  | if type=="object" and has("Fn::Join") and (.["Fn::Join"][0] == "") and ((.["Fn::Join"][1] | length) == 3)
       and (.["Fn::Join"][1][0] == "port:{{resolve:secretsmanager:")
       and ((.["Fn::Join"][1][1] | type) == "object" and (.["Fn::Join"][1][1] | has("Ref")) and (.["Fn::Join"][1][1].Ref | IN($secrets[])))
       and (.["Fn::Join"][1][2] == ":SecretString:pin::}}")
    then "l2-join" else tojson end' "${SYNTH_TEMPLATE}")
if [ "${OUTPUT_JOIN_SHAPE}" != "l2-join" ]; then
  echo "FAIL: premise: Outputs.PortJoin synthesized as '$(diag_output "${OUTPUT_JOIN_SHAPE}")', not the L2 Fn::Join -- the outputs-bag arm of #2745 is not what this deploy exercised" >&2
  exit 1
fi
PORT_SUB_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("DB_PORT_SUB")] | first' "${SYNTH_TEMPLATE}")
PORT_JOIN_IDX=$(jq -r '[.Resources[] | select(.Type=="AWS::Lambda::Function") | .Properties.Environment.Variables | keys_unsorted | index("DB_PORT_JOIN")] | first' "${SYNTH_TEMPLATE}")
case "${PORT_SUB_IDX}${PORT_JOIN_IDX}" in *null*|"")
  echo "FAIL: premise: could not locate DB_PORT_SUB / DB_PORT_JOIN in the synthesized env (${PORT_SUB_IDX} / ${PORT_JOIN_IDX})" >&2
  exit 1 ;;
esac
if [ "${PORT_SUB_IDX}" -ge "${PIN_STAGED_IDX}" ] || [ "${PORT_JOIN_IDX}" -ge "${PIN_STAGED_IDX}" ]; then
  echo "FAIL: premise: DB_PORT_SUB (index ${PORT_SUB_IDX}) and DB_PORT_JOIN (index ${PORT_JOIN_IDX}) must precede SECRET_PIN_STAGED (index ${PIN_STAGED_IDX}); otherwise the survivor is not the staged spelling and Guard 3d cannot tell the token from the survivor" >&2
  exit 1
fi
echo "    OK: premise: DB_PORT_SUB is an Fn::Sub (index ${PORT_SUB_IDX}) and DB_PORT_JOIN the L2 Fn::Join (index ${PORT_JOIN_IDX}), both before SECRET_PIN_STAGED"

STATE_DB_PORT_SUB=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_PORT_SUB // empty')
STATE_DB_PORT_JOIN=$(printf '%s' "${LAMBDA_ENV}" | jq -r '.DB_PORT_JOIN // empty')
for pair in "DB_PORT_SUB|${STATE_DB_PORT_SUB}|${EXPECTED_DB_PORT_SUB_EXPR}" "DB_PORT_JOIN|${STATE_DB_PORT_JOIN}|${EXPECTED_DB_PORT_JOIN_EXPR}"; do
  key="${pair%%|*}"; rest="${pair#*|}"; got="${rest%%|*}"; want="${rest#*|}"
  if [ "${got}" = "${want}" ]; then
    echo "    OK: state ${key} kept its OWN embedded expression (two-character secret through an intrinsic, #2745): ${got}"
  else
    case "${got}" in
      "${EXPECTED_DB_PORT_LITERAL}")
        echo "FAIL: state ${key} holds the two-character secret in PLAINTEXT -- the intrinsic-source residual is open (#2745)" >&2 ;;
      *':AWSCURRENT}}')
        echo "FAIL: state ${key} took the STAGED sibling's expression -- the arm wrote the survivor, not the token (#2745)" >&2 ;;
      *)
        echo "FAIL: state ${key} is not the expected embedded form: $(mask "${got}")" >&2 ;;
    esac
    redaction_fail=1
  fi
done
# The READBACK of the same two leaves: the observed bag is marked by the
# capture drain, and the frame arm reads the mark for that object exactly as
# the literal arm does (Guard 3c's observed assertion, one arm over).
for pair in "DB_PORT_SUB|${EXPECTED_DB_PORT_SUB_EXPR}" "DB_PORT_JOIN|${EXPECTED_DB_PORT_JOIN_EXPR}"; do
  key="${pair%%|*}"; want="${pair#*|}"
  got=$(printf '%s' "${STATE_JSON}" \
    | jq -r --arg k "${key}" '[.state.resources[] | select(.resourceType=="AWS::Lambda::Function")
               | .observedProperties.Environment.Variables[$k] // empty] | first // empty')
  if [ "${got}" = "${want}" ]; then
    echo "    OK: observedProperties ${key} holds the embedded expression (#2745)"
  else
    echo "FAIL: observedProperties ${key} is not the embedded expression: $(mask "${got}")" >&2
    redaction_fail=1
  fi
done
# The L2 join as an OUTPUT, walked by the outputs redaction against the
# template's `Outputs` on the bag this pass resolved (PortLiteral's twin).
STATE_PORT_JOIN_OUTPUT=$(printf '%s' "${STATE_JSON}" | jq -r '.state.outputs.PortJoin // empty')
if [ "${STATE_PORT_JOIN_OUTPUT}" = "${EXPECTED_DB_PORT_JOIN_EXPR}" ]; then
  echo "    OK: state.outputs.PortJoin holds the ARN-form embedded expression (#2745)"
else
  echo "FAIL: state.outputs.PortJoin is not the embedded expression: $(mask "${STATE_PORT_JOIN_OUTPUT}")" >&2
  redaction_fail=1
fi

# Guard 3b (issue #1901): an ssm reference to a SECURESTRING parameter is a
# secret too, so state must hold its expression — even though the SPELLING is
# identical to the plain-ssm reference Guard 4 requires to stay RESOLVED. The
# two guards together are the discriminator: cdkd must decide by the
# parameter's TYPE, and a fix that redacted by spelling would fail Guard 4
# while one that redacted nothing fails this guard.
case "${STATE_SSM_SECURE_VALUE}" in
  '{{resolve:ssm:'*) echo "    OK: state SSM_SECURE_VALUE kept the expression: ${STATE_SSM_SECURE_VALUE}" ;;
  *) echo "FAIL: state SSM_SECURE_VALUE is NOT the {{resolve:...}} expression: $(mask "${STATE_SSM_SECURE_VALUE}")" >&2; redaction_fail=1 ;;
esac

# Guard 4: the plain ssm value IS resolved in state (public config, not a secret).
if [ "${STATE_SSM_VALUE}" = "${EXPECTED_SSM}" ]; then
  echo "    OK: state SSM_VALUE kept the resolved value (ssm String is not a secret)"
else
  echo "FAIL: state SSM_VALUE should be the resolved '${EXPECTED_SSM}' (ssm String is public config), got $(mask "${STATE_SSM_VALUE}")" >&2
  redaction_fail=1
fi

# Guard 5: the RESOLVED-REFERENCE values (the consumer Lambda's env vars) must
# NOT contain the plaintext — this is the dynamic-reference disclosure the fix
# targets. NOTE we scope this to the Lambda's persisted env, NOT the whole
# state: the AWS::SecretsManager::Secret resource's OWN `SecretString` is the
# fixture's hardcoded value (cdk `unsafePlainText`), which legitimately lands in
# that resource's state properties exactly as CloudFormation stores template
# values. Redacting a resource's own literal is a separate concern (hardcoded
# secrets in templates), out of scope for the dynamic-reference fix — and
# redacting it would be the cross-resource false-positive the per-resource
# scoping deliberately avoids. grep -q so the plaintext is never echoed.
if grep -qF "${EXPECTED_PASSWORD}" <<< "${LAMBDA_ENV}"; then
  echo "FAIL: the resolved secret plaintext LEAKED into the Lambda's persisted env (dynamic-ref disclosure)" >&2
  redaction_fail=1
else
  echo "    OK: resolved-reference plaintext is absent from the consumer Lambda's persisted state"
fi
# Same guard for the decrypted SecureString (issue #1901). Unlike the
# secretsmanager case there is no sibling resource legitimately holding this
# value, so the whole STATE document is scanned, not just the Lambda's env.
if grep -qF "${EXPECTED_SECURE}" <<< "${STATE_JSON}"; then
  echo "FAIL: the decrypted SecureString value LEAKED into persisted state (issue #1901)" >&2
  redaction_fail=1
else
  echo "    OK: decrypted SecureString value is absent from the whole state document"
fi
# The secret's OTHER json key must not survive either. Since #1910 restored the
# collision, the staged reference resolves to the password and is covered by the
# grep above; this now guards SECRET_FULL, whose whole-secret resolution carries
# the username and must likewise be stored as its expression. Scoped to
# LAMBDA_ENV, not the whole state: the DynRefSecret resource's OWN SecretString
# legitimately contains it (same rationale as the password grep above).
if grep -qF "${EXPECTED_USERNAME}" <<< "${LAMBDA_ENV}"; then
  echo "FAIL: the whole-secret reference's resolved value LEAKED into the Lambda's persisted env" >&2
  redaction_fail=1
else
  echo "    OK: whole-secret plaintext is absent from the consumer Lambda's persisted state"
fi

if [ "${redaction_fail}" -ne 0 ]; then
  echo "FAIL: state secret-redaction assertions failed" >&2
  exit 1
fi

# Guard 6: a second `cdkd diff` shows NO change (expression-vs-expression) and
# prints no plaintext. A resolved-vs-expression compare would report a spurious
# UPDATE of every secret-bearing property on every deploy.
# `--fail` is what makes the no-change half non-vacuous: it exits 1 on ANY
# change, so a perpetual UPDATE fails the run instead of only being absent from
# a plaintext grep.
echo "==> Asserting a re-diff is clean (no perpetual UPDATE) and leaks no plaintext"
set +e
DIFF_OUT=$(node "${LOCAL_DIST}" diff "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --fail 2>&1)
DIFF_RC=$?
set -e
if grep -qF "${EXPECTED_PASSWORD}" <<< "${DIFF_OUT}"; then
  echo "FAIL: 'cdkd diff' output leaked the resolved secret plaintext" >&2
  exit 1
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${DIFF_OUT}"; then
  echo "FAIL: 'cdkd diff' output leaked the decrypted SecureString value (issue #1901)" >&2
  exit 1
fi
echo "    OK: diff leaks no plaintext"
if [ "${DIFF_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd diff --fail' reported changes on an unchanged stack (spurious UPDATE — rc=${DIFF_RC})" >&2
  diag_output "${DIFF_OUT}"
  exit 1
fi
echo "    OK: diff reports no changes (secret + SecureString compare expression-vs-expression)"

# Guard 7: `cdkd scrub --dry-run` on the freshly-deployed stack finds NOTHING
# to scrub (deploy already wrote expressions), proving the command runs and the
# deploy-time redaction is complete.
echo "==> Asserting 'cdkd scrub --dry-run' finds nothing on the freshly-deployed stack"
SCRUB_OUT=$(node "${LOCAL_DIST}" scrub "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --dry-run 2>&1)
if grep -qF "${EXPECTED_PASSWORD}" <<< "${SCRUB_OUT}"; then
  echo "FAIL: 'cdkd scrub' output leaked the resolved secret plaintext" >&2
  exit 1
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${SCRUB_OUT}"; then
  echo "FAIL: 'cdkd scrub' output leaked the decrypted SecureString value (issue #1901)" >&2
  exit 1
fi
if grep -qiE 'no plaintext secrets|nothing to scrub' <<< "${SCRUB_OUT}"; then
  echo "    OK: scrub --dry-run reports the deployed state is already clean"
else
  echo "FAIL: scrub --dry-run should report nothing to scrub on a freshly-deployed stack" >&2
  diag_output "${SCRUB_OUT}"
  exit 1
fi

# Guard 7b (issue #2531): that scrub run resolved an INTRINSIC `Export.Name`
# through the outputs pass's name loop -- the arm that resolves each name
# through its own view of the pass map. Two PREMISES first, then the one
# assertion the scrub output can carry.
#
# Premise 1, from the synthesized template: the name must be the `Fn::Sub`
# intrinsic the stack declares, with the stack-name placeholder in its body
# (a plain string never enters that arm, and an arbitrary object is not a
# name scrub can resolve to the deploy's key), or the assertion below would
# pass over an arm scrub never ran.
EXPORT_NAME_SHAPE=$(jq -r '.Outputs.FunctionNameExport.Export.Name
  | if . == null then "absent"
    elif (type == "object" and (keys == ["Fn::Sub"]) and (.["Fn::Sub"] | type == "string") and (.["Fn::Sub"] | contains("${AWS::StackName}"))) then "Fn::Sub"
    else type end' "${SYNTH_TEMPLATE}")
if [ "${EXPORT_NAME_SHAPE}" != "Fn::Sub" ]; then
  echo "FAIL: premise: FunctionNameExport's Export.Name synthesized as '${EXPORT_NAME_SHAPE}', not an Fn::Sub over \${AWS::StackName} -- scrub's name-loop arm (#2531) is not what this run exercised" >&2
  exit 1
fi
echo "    OK: premise: FunctionNameExport's Export.Name is an intrinsic (${EXPORT_NAME_SHAPE})"
# Premise 2, DEPLOY-side: the deploy keyed the alias under the resolved name,
# so the key scrub's name loop has to reproduce exists in `state.outputs`.
# This measures the deploy, not the scrub: the only scrub in this fixture is
# `--dry-run`, which writes no state, so the key could not have changed under
# it -- and a clean stack writes nothing under a non-dry-run scrub either.
EXPORT_ALIAS=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null | jq -r --arg k "${STACK}-function-name" '.state.outputs[$k] // empty')
# The value is not echoed on failure: the key is the function name here, but
# a mis-keyed bag could hold any output's value, and this file prints no
# state value it has not checked.
if [ "${EXPORT_ALIAS}" != "${FN_NAME}" ]; then
  echo "FAIL: premise: state.outputs['${STACK}-function-name'] does not hold the function name (${#EXPORT_ALIAS} characters found) -- the deploy did not key the alias under the resolved Export.Name, so there is no key for scrub's name loop to reproduce" >&2
  exit 1
fi
echo "    OK: premise: the deploy keyed the Export.Name alias under '${STACK}-function-name'"
# The assertion: the name loop has three ways of falling back to the value
# scan, and two of them warn at default verbosity -- a resolution that THREW
# (`could not be resolved during scrub`, its error text masked) and one that
# came back with a placeholder still in it (`did not fully resolve during
# scrub`, which echoes nothing).
# What this pins is the ABSENCE of both warnings on an intrinsic name the
# premises above prove entered the arm. The third fallback, a resolution
# returning a NON-STRING, is silent and has no observable here; it and the
# resolution itself -- that the name went through the view -- are pinned by
# the unit suite (tests/unit/cli/commands/scrub-export-name-collision.test.ts),
# not by this run.
for NAME_FALLBACK in "could not be resolved during scrub" "did not fully resolve during scrub"; do
  if grep -qF "${NAME_FALLBACK}" <<< "${SCRUB_OUT}"; then
    echo "FAIL: scrub's name loop fell back to the value scan on the intrinsic Export.Name (#2531 arm): '${NAME_FALLBACK}'" >&2
    diag_output "${SCRUB_OUT}"
    exit 1
  fi
done
echo "    OK: scrub's name loop took the intrinsic Export.Name without either name-resolution fallback warning (#2531)"

# --- Phase 1d: `cdkd drift` and the secret expressions (issue #1914) -------
# The drift command is state-driven, so its baseline is the REDACTED record —
# `{{resolve:...}}` expressions — while `readCurrentState` returns the resolved
# plaintext AWS actually holds. Nothing reconciled the two, and all three of the
# command's modes broke on it: the comparison could not compare (PR #1899 bought
# quiet by SKIPPING every secret-bearing leaf, which also made a real console
# edit of one undetectable), `--accept` persisted the plaintext into state.json,
# and `--revert` shipped the literal `{{resolve:...}}` token to the live Lambda.
#
# Four assertions, in the order the fix has to hold them:
#   (a) a freshly deployed stack reports NO drift,
#   (b) no drift output ever carries the plaintext — nor any OTHER value at a
#       path known to carry a secret, since cdkd cannot tell an out-of-band edit
#       from the previous version of a rotated secret and must mask both,
#   (c) `--revert` leaves the live env var holding the RESOLVED value,
#   (d) `--accept` refuses a masked path and leaves no plaintext in state.json,
#       while still recording the non-secret paths in the same run.
#
# Ordered so the stack is handed back to Phase 1e exactly as it was found: the
# injected drift is reverted, and the accepted key is removed and re-accepted.
echo "==> Phase 1d: cdkd drift on a dynamic-reference stack (issue #1914)"

drift_env() { # drift_env <var> -> live value of one consumer-Lambda env var
  aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}" \
    | jq -r --arg k "$1" '.Environment.Variables[$k] // empty'
}

# Re-send the consumer Lambda's WHOLE env map with one key overridden (or added).
# The map is never echoed — it carries the resolved secrets by construction.
set_live_env() { # set_live_env <key> <value>
  local key="$1" value="$2" env_json
  env_json=$(aws lambda get-function-configuration --function-name "${FN_NAME}" \
    --region "${REGION}" \
    | jq -c --arg k "${key}" --arg v "${value}" '{Variables: (.Environment.Variables + {($k): $v})}') \
    || return 1
  aws lambda update-function-configuration --function-name "${FN_NAME}" \
    --region "${REGION}" --environment "${env_json}" >/dev/null
  aws lambda wait function-updated-v2 --function-name "${FN_NAME}" --region "${REGION}" \
    2>/dev/null || aws lambda wait function-updated --function-name "${FN_NAME}" --region "${REGION}"
}

drop_live_env() { # drop_live_env <key>
  local key="$1" env_json
  env_json=$(aws lambda get-function-configuration --function-name "${FN_NAME}" \
    --region "${REGION}" \
    | jq -c --arg k "${key}" '{Variables: (.Environment.Variables | del(.[$k]))}') \
    || return 1
  aws lambda update-function-configuration --function-name "${FN_NAME}" \
    --region "${REGION}" --environment "${env_json}" >/dev/null
  aws lambda wait function-updated-v2 --function-name "${FN_NAME}" --region "${REGION}" \
    2>/dev/null || aws lambda wait function-updated --function-name "${FN_NAME}" --region "${REGION}"
}

# grep -qF so a match is never echoed. Checks every known plaintext, including
# the SecureString one, which has no sibling resource legitimately holding it.
assert_no_plaintext() { # assert_no_plaintext "<what>" "<text>"
  local what="$1" text="$2" leaked=0
  grep -qF "${EXPECTED_PASSWORD}" <<< "${text}" && leaked=1
  grep -qF "${EXPECTED_SECURE}" <<< "${text}" && leaked=1
  grep -qF "${EXPECTED_USERNAME}" <<< "${text}" && leaked=1
  if [ "${leaked}" -ne 0 ]; then
    echo "FAIL: ${what} leaked a resolved secret plaintext" >&2
    exit 1
  fi
  echo "    OK: ${what} carries no plaintext"
}

run_drift() { # run_drift <extra args...> -> sets DRIFT_OUT / DRIFT_RC
  set +e
  DRIFT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" "$@" 2>&1)
  DRIFT_RC=$?
  set -e
}

# (a) + (b): a freshly deployed dynamic-ref stack has NO drift, and says so
# without printing anything the state record deliberately does not hold.
run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift' reported drift on a freshly deployed stack (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift' on a clean stack" "${DRIFT_OUT}"
echo "    OK: no drift on the freshly deployed stack"

# Inject drift the way a console edit would: overwrite ONE secret-bearing env
# var, leaving the rest of the map alone.
echo "==> Injecting out-of-band drift on the consumer Lambda's SECRET_PASSWORD"
DRIFT_SENTINEL="cdkd-drift-injected-not-the-secret"
set_live_env SECRET_PASSWORD "${DRIFT_SENTINEL}"

# The edit MUST be detected. Before the fix the comparator skipped every leaf
# whose state side is an expression, so this returned rc=0 — the assertion that
# makes the like-for-like comparison non-vacuous.
run_drift
if [ "${DRIFT_RC}" -eq 0 ]; then
  echo "FAIL: 'cdkd drift' saw no drift after SECRET_PASSWORD was changed out of band" >&2
  exit 1
fi
assert_no_plaintext "'cdkd drift' on a drifted secret leaf" "${DRIFT_OUT}"
if ! grep -qF "Environment.Variables.SECRET_PASSWORD" <<< "${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' did not name the drifted secret env var" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
# The state side of the diff must be the EXPRESSION (not the value it resolves
# to, and not a blind mask).
if ! grep -qF "{{resolve:secretsmanager:" <<< "${DRIFT_OUT}"; then
  echo "FAIL: the drift report's state side is not the {{resolve:...}} expression" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: the console edit is reported, with the expression on the state side"

# ...and the injected value itself must NOT be printed. cdkd cannot tell an
# out-of-band edit from the PREVIOUS version of a rotated secret — both are "a
# value at a path known to carry a secret that is not what the reference
# resolves to today" — so the AWS side of such a diff is masked. This sentinel
# is the stand-in for the rotated case, which needs no rotation to express.
if grep -qF "${DRIFT_SENTINEL}" <<< "${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' printed the AWS-current value at a secret-bearing path verbatim" >&2
  exit 1
fi
if ! grep -qF '***' <<< "${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' did not mask the AWS side of the drifted secret path" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: the unidentifiable AWS-side value is masked, not printed"

# The DRIFTED SET must be exactly that one path: every other secret-bearing env
# var compares expression-vs-plaintext too, so a fix that resolved nothing (or
# resolved only some references) shows up here as phantom drift.
set +e
DRIFT_JSON=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
set -e
DRIFT_PATHS=$(printf '%s' "${DRIFT_JSON}" \
  | jq -r '.[].drifted[] | select(.type=="AWS::Lambda::Function") | .changes[].path' \
  | sort | tr '\n' ',' | sed 's/,$//')
if [ "${DRIFT_PATHS}" != "Environment.Variables.SECRET_PASSWORD" ]; then
  echo "FAIL: expected exactly one drifted Lambda path, got: ${DRIFT_PATHS}" >&2
  exit 1
fi
assert_no_plaintext "'cdkd drift --json'" "${DRIFT_JSON}"
echo "    OK: exactly one drifted path — no phantom drift on the untouched references"

# --- The all-changes-REFUSED wording (issue #1958) -------------------------
# Everything above proves the refusal HAPPENS. This proves cdkd SAYS SO
# CONSISTENTLY. Two user-visible strings used to contradict the per-change
# `not accepting` warning printed right beside them:
#   - the PLAN header announced `update cdkd state for <stack>` over a body
#     that is nothing but `SKIPPED` lines;
#   - the SUMMARY counted DRIFTED resources rather than RECORDED ones, so it
#     reported `accepted drift on 1 resource(s)` for a run that accepted none.
# Both are read against the state this fixture is already in, which is the only
# state that can tell the two binaries apart: exactly one drifted resource,
# carrying exactly one change, and that change refused.
#
# PREMISE FIRST. Both assertions describe what cdkd says when EVERY change of
# EVERY drifted resource is refused, so a run with nothing to refuse would
# satisfy the same wording for the wrong reason. `DRIFT_JSON` was captured
# immediately above and nothing has been written since.
DRIFTED_RESOURCES=$(printf '%s' "${DRIFT_JSON}" | jq '[.[].drifted[]] | length')
DRIFTED_CHANGES=$(printf '%s' "${DRIFT_JSON}" | jq '[.[].drifted[].changes[]] | length')
if [ "${DRIFTED_RESOURCES}" != "1" ] || [ "${DRIFTED_CHANGES}" != "1" ]; then
  echo "FAIL: the all-refused premise does not hold — expected 1 drifted resource carrying 1 change, got ${DRIFTED_RESOURCES} resource(s) / ${DRIFTED_CHANGES} change(s)" >&2
  exit 1
fi
echo "    OK: exactly one drifted resource carrying exactly one change — the all-refused premise"

# The PLAN half. `printAcceptPlan` runs BEFORE the `--dry-run` short-circuit,
# so this is the very header the write path prints too.
echo "==> Asserting the --accept PLAN does not promise a write it will refuse (issue #1958)"
set +e
ACCEPT_PLAN_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --dry-run 2>&1)
ACCEPT_PLAN_RC=$?
set -e
if [ "${ACCEPT_PLAN_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept --dry-run' failed (rc=${ACCEPT_PLAN_RC})" >&2
  diag_output "${ACCEPT_PLAN_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift --accept --dry-run'" "${ACCEPT_PLAN_OUT}"
# The body really is all-SKIPPED, from the command's own mouth — a second
# reading of the premise above, taken from the output being asserted on.
if ! grep -qF "SKIPPED" <<< "${ACCEPT_PLAN_OUT}"; then
  echo "FAIL: the --accept plan printed no SKIPPED line, so its header is not being read over an all-refused body" >&2
  diag_output "${ACCEPT_PLAN_OUT}"
  exit 1
fi
# POSITIVE marker: only the fixed binary emits this header.
if ! grep -qF "no accepted values will be written to cdkd state for" <<< "${ACCEPT_PLAN_OUT}"; then
  echo "FAIL: the --accept plan did not say that no accepted values will be written" >&2
  diag_output "${ACCEPT_PLAN_OUT}"
  exit 1
fi
# ...and it names WHAT the run does still write. `no accepted values`, not
# `nothing`: the real run over this same input takes the lock, bumps
# lastModified and rewrites the bag through the positioned re-redaction, so a
# plan promising an untouched state.json would be false the other way round.
if ! grep -qF "positioned re-redaction" <<< "${ACCEPT_PLAN_OUT}"; then
  echo "FAIL: the --accept plan did not name the positioned re-redaction the run still writes" >&2
  diag_output "${ACCEPT_PLAN_OUT}"
  exit 1
fi
# NEGATIVE: the pre-change header. Paired with the two positives above so this
# arm cannot go green by asserting absences over an empty output.
if grep -qF "Plan (--accept): update cdkd state for" <<< "${ACCEPT_PLAN_OUT}"; then
  echo "FAIL: the --accept plan still promises 'update cdkd state for' over an all-refused body" >&2
  diag_output "${ACCEPT_PLAN_OUT}"
  exit 1
fi
echo "    OK: the plan describes the body it prints, and names the write it does make"

# --accept must REFUSE this path rather than persisting what it just masked:
# writing `***` into the baseline would corrupt state and make the next deploy
# push the literal mask at AWS. The drift keeps being reported, which is the
# honest outcome — `--revert` below is what actually fixes it.
echo "==> Asserting --accept refuses the unidentifiable secret-bearing path"
set +e
ACCEPT_REFUSE_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --yes 2>&1)
ACCEPT_REFUSE_RC=$?
set -e
if [ "${ACCEPT_REFUSE_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' failed instead of refusing the path (rc=${ACCEPT_REFUSE_RC})" >&2
  diag_output "${ACCEPT_REFUSE_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift --accept' on a masked path" "${ACCEPT_REFUSE_OUT}"
if ! grep -qF "not accepting" <<< "${ACCEPT_REFUSE_OUT}"; then
  echo "FAIL: --accept did not say it was refusing the secret-bearing path" >&2
  diag_output "${ACCEPT_REFUSE_OUT}"
  exit 1
fi
# The SUMMARY half (issue #1958). Same run, same all-refused input: the
# per-change warning asserted just above says nothing was accepted, so the
# summary must agree. A pre-change binary counts `driftedOutcomes.length` here
# and prints `accepted drift on 1 resource(s)` directly under that warning.
if ! grep -qF "0 resource(s) accepted" <<< "${ACCEPT_REFUSE_OUT}"; then
  echo "FAIL: --accept did not report 0 resource(s) accepted after refusing every drifted change" >&2
  diag_output "${ACCEPT_REFUSE_OUT}"
  exit 1
fi
if grep -qF "accepted drift on" <<< "${ACCEPT_REFUSE_OUT}"; then
  echo "FAIL: --accept claimed it accepted drift in the same run it refused every change" >&2
  diag_output "${ACCEPT_REFUSE_OUT}"
  exit 1
fi
# ...and the write DID happen, which is what makes `0 resource(s) accepted` the
# honest wording rather than `nothing was written`: the summary is still
# prefixed by the state-updated line. Without this, the two assertions above
# would both be satisfied by a run that had silently stopped writing.
if ! grep -qF "State updated for ${STACK} (${REGION})" <<< "${ACCEPT_REFUSE_OUT}"; then
  echo "FAIL: --accept did not report the state write it still performs" >&2
  diag_output "${ACCEPT_REFUSE_OUT}"
  exit 1
fi
echo "    OK: the summary reports 0 resource(s) accepted over the write it still made"
REFUSED_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
if grep -qF "${DRIFT_SENTINEL}" <<< "${REFUSED_STATE}"; then
  echo "FAIL: --accept persisted the injected value at a secret-bearing path" >&2
  exit 1
fi
if grep -qF '"***"' <<< "${REFUSED_STATE}"; then
  echo "FAIL: --accept persisted the MASK into state.json" >&2
  exit 1
fi
REFUSED_ENV=$(printf '%s' "${REFUSED_STATE}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.observedProperties.Environment.Variables' | head -1)
case "$(printf '%s' "${REFUSED_ENV}" | jq -r '.SECRET_PASSWORD // empty')" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}')
    echo "FAIL: --accept left SECRET_PASSWORD on its staged sibling's expression" >&2
    exit 1
    ;;
  '{{resolve:secretsmanager:'*) echo "    OK: --accept left the path on its own expression" ;;
  *)
    echo "FAIL: --accept did not leave SECRET_PASSWORD as its own {{resolve:...}} expression" >&2
    exit 1
    ;;
esac

# (c) --revert must RE-RESOLVE the expression before handing it to the provider.
# Shipping the literal token is the live-breakage half of issue #1914.
echo "==> Reverting the injected drift"
# Prove the revert updated the Lambda in place (go-to-k/cdkd#6639). The L2's
# state logical id carries an 8 hex suffix; the scratch files are removed by
# `cleanup` through SCRATCH_FILES.
REVERT_FN_LID=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json \
  | jq -r '[.state.resources | to_entries[]
            | select(.value.resourceType=="AWS::Lambda::Function" and (.key | test("^ConsumerFn[0-9A-F]{8}$")))
            | .key] | .[0] // empty')
if [ -z "${REVERT_FN_LID}" ]; then
  echo "FAIL: no ConsumerFn Lambda record in state for the revert-identity snapshot" >&2
  exit 1
fi
REVERT_IDS_BEFORE=$(mktemp)
REVERT_IDS_AFTER=$(mktemp)
REVERT_OUT_FILE=$(mktemp)
SCRATCH_FILES+=("${REVERT_IDS_BEFORE}" "${REVERT_IDS_AFTER}" "${REVERT_OUT_FILE}")
revert_identity_snapshot "${REVERT_IDS_BEFORE}" "${STACK}" "${REVERT_FN_LID}" || exit 1
set +e
REVERT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes 2>&1)
REVERT_RC=$?
set -e
printf '%s\n' "${REVERT_OUT}" > "${REVERT_OUT_FILE}"
revert_identity_verify "${REVERT_IDS_BEFORE}" "${REVERT_IDS_AFTER}" 1 "${REVERT_OUT_FILE}" || exit 1
if [ "${REVERT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --revert' failed (rc=${REVERT_RC})" >&2
  diag_output "${REVERT_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift --revert'" "${REVERT_OUT}"

REVERTED_PASSWORD=$(drift_env SECRET_PASSWORD)
case "${REVERTED_PASSWORD}" in
  '{{resolve:'*)
    echo "FAIL: --revert wrote the LITERAL {{resolve:...}} token to the live Lambda: ${REVERTED_PASSWORD}" >&2
    exit 1
    ;;
esac
if [ "${REVERTED_PASSWORD}" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: --revert left SECRET_PASSWORD as $(mask "${REVERTED_PASSWORD}"), expected the resolved secret" >&2
  exit 1
fi
echo "    OK: --revert restored the RESOLVED secret on the live Lambda"

# The whole env map is re-sent on a revert, so every OTHER reference had to be
# re-resolved too — a fix that only handled the drifted leaf corrupts these.
REVERTED_STAGED=$(drift_env SECRET_PASSWORD_STAGED)
REVERTED_SECURE=$(drift_env SSM_SECURE_VALUE)
REVERTED_FULL=$(drift_env SECRET_FULL)
if [ "${REVERTED_STAGED}" != "${EXPECTED_PASSWORD}" ] \
  || [ "${REVERTED_SECURE}" != "${EXPECTED_SECURE}" ] \
  || [ "${REVERTED_FULL}" != "${EXPECTED_FULL}" ]; then
  echo "FAIL: --revert corrupted a sibling reference the same update re-sent" >&2
  echo "      staged=$(mask "${REVERTED_STAGED}") secure=$(mask "${REVERTED_SECURE}") full=$(mask "${REVERTED_FULL}")" >&2
  exit 1
fi
echo "    OK: every sibling reference the same update re-sent stayed resolved"

# ...and the revert's own state write (the #1644 narrowing record) must not have
# persisted what it just resolved.
POST_REVERT_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
POST_REVERT_ENV=$(printf '%s' "${POST_REVERT_STATE}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.observedProperties.Environment.Variables' | head -1)
if grep -qF "${EXPECTED_PASSWORD}" <<< "${POST_REVERT_ENV}"; then
  echo "FAIL: --revert persisted the resolved secret into the observed baseline" >&2
  exit 1
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${POST_REVERT_STATE}"; then
  echo "FAIL: --revert persisted the decrypted SecureString value into state" >&2
  exit 1
fi
echo "    OK: the revert's state write kept the expressions"

run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift' still reports drift after --revert (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: the stack is clean again after --revert"

# --- A READABLE secret-reference property removed out of band IS drift ------
# Issue #9174. A Lambda env var is readable, so AWS returning the env map
# without SECRET_PASSWORD means it was removed. Only a schema write-only
# property (`MasterUserPassword`) is "cannot be checked"; that twin is unit-
# tested, since no resource here has one. Asserted in order: drift names the
# path with the expression and no plaintext, --accept refuses it (erasing the
# reference) while recording a sibling key, --revert writes the resolved value
# back, and the stack is clean again.
echo "==> Asserting a removed readable secret-bearing env var is drift (issue #9174)"
drop_live_env SECRET_PASSWORD
# A silent no-op here leaves a clean stack, and the rc=0 failure below would
# then accuse the fix.
if [ -n "$(drift_env SECRET_PASSWORD)" ]; then
  echo "FAIL: could not drop SECRET_PASSWORD from the live Lambda — the assertions below would not test the removal" >&2
  exit 1
fi
echo "    OK: SECRET_PASSWORD is absent from the live Lambda"

run_drift
if [ "${DRIFT_RC}" -ne 1 ]; then
  echo "FAIL: 'cdkd drift' did not report drift for a removed readable secret-bearing env var (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift' on a removed secret-bearing property" "${DRIFT_OUT}"
if ! grep -qF "Environment.Variables.SECRET_PASSWORD" <<< "${DRIFT_OUT}"; then
  echo "FAIL: 'cdkd drift' did not name the removed env var" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
if ! grep -qF "{{resolve:secretsmanager:" <<< "${DRIFT_OUT}"; then
  echo "FAIL: the drift report's state side is not the {{resolve:...}} expression" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: the removal is reported, with the expression on the state side"

# --accept must refuse the removal (accepting would delete the reference) while
# still recording an unrelated key in the same run.
set_live_env DRIFT_ABSENT_PROBE "cdkd-absent-probe"
set +e
ABSENT_ACCEPT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --yes 2>&1)
set -e
assert_no_plaintext "'cdkd drift --accept' on a removed secret-bearing property" "${ABSENT_ACCEPT_OUT}"
if ! grep -qE "not accepting '[^']*SECRET_PASSWORD" <<< "${ABSENT_ACCEPT_OUT}"; then
  echo "FAIL: --accept did not refuse the removed SECRET_PASSWORD" >&2
  diag_output "${ABSENT_ACCEPT_OUT}"
  exit 1
fi
ABSENT_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
ABSENT_ENV=$(printf '%s' "${ABSENT_STATE}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.observedProperties.Environment.Variables' | head -1)
# The accept must have LANDED, or the reference below survives only because
# nothing was written at all.
if [ "$(printf '%s' "${ABSENT_ENV}" | jq -r '.DRIFT_ABSENT_PROBE // empty')" != "cdkd-absent-probe" ]; then
  echo "FAIL: --accept did not record the probe key, so the reference assertion below is vacuous" >&2
  exit 1
fi
# observedProperties, NOT properties: this record HAS an observed capture, so
# that is the bag `--accept` rewrites.
ABSENT_PW=$(printf '%s' "${ABSENT_ENV}" | jq -r '.SECRET_PASSWORD // empty')
case "${ABSENT_PW}" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}')
    echo "FAIL: --accept left SECRET_PASSWORD on its staged sibling's expression" >&2
    exit 1
    ;;
  '{{resolve:secretsmanager:'*)
    echo "    OK: --accept refused the removal and kept the reference in the observed baseline"
    ;;
  '')
    echo "FAIL: --accept ERASED the {{resolve:...}} reference from state.observedProperties" >&2
    exit 1
    ;;
  *)
    echo "FAIL: state SECRET_PASSWORD is no longer its {{resolve:...}} expression: $(mask "${ABSENT_PW}")" >&2
    exit 1
    ;;
esac

# Drop the probe key and re-accept, so only the removal is left for --revert.
drop_live_env DRIFT_ABSENT_PROBE
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --yes >/dev/null 2>&1
set -e

absent_fn_physical_id() {
  node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null \
    | jq -r '[.state.resources[] | select(.resourceType=="AWS::Lambda::Function") | .physicalId] | first // empty'
}
ABSENT_FN_ID_BEFORE=$(absent_fn_physical_id)
if [ "${ABSENT_FN_ID_BEFORE}" != "${FN_NAME}" ]; then
  echo "FAIL: premise: the consumer Lambda's recorded physical id is not ${FN_NAME}" >&2
  exit 1
fi
set +e
ABSENT_REVERT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --revert --yes 2>&1)
ABSENT_REVERT_RC=$?
set -e
assert_no_plaintext "'cdkd drift --revert' of a removed secret-bearing property" "${ABSENT_REVERT_OUT}"
if [ "${ABSENT_REVERT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --revert' failed to restore the removed env var (rc=${ABSENT_REVERT_RC})" >&2
  diag_output "${ABSENT_REVERT_OUT}"
  exit 1
fi
if [ "$(drift_env SECRET_PASSWORD)" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: --revert did not write the RESOLVED value back to SECRET_PASSWORD" >&2
  exit 1
fi
if [ "$(absent_fn_physical_id)" != "${ABSENT_FN_ID_BEFORE}" ]; then
  echo "FAIL: --revert replaced the function instead of updating it" >&2
  exit 1
fi
echo "    OK: --revert wrote the resolved value back in place"

run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: could not restore a clean drift state after the removed-property arm (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: stack restored to a clean drift state"

# (d) --accept must not carry a plaintext into state.json, on either of the two
# routes it can arrive by.
#
# Route 1 is the AWS-CURRENT value: the drift is injected on a NON-secret key so
# the accepted write is a real one, and what makes the assertion bite is that
# before the fix every secret-bearing leaf ALSO drifted, so the same `--accept`
# wrote every resolved secret into state.
#
# Route 2 is the bag ALREADY IN STATE, and it cannot be produced by driving the
# CLI — it is what a user HAS after running `cdkd drift --accept` on a pre-fix
# binary: `observedProperties` holding the resolved secret while `properties`
# still holds the expression. Re-accepting for an unrelated key re-persists that
# whole bag. So the record is seeded directly into the state bucket here, which
# is the only way to reach the positioned redaction at all — the very pass a
# mutation probe was used to justify, and which had no real-AWS coverage
# without this.
echo "==> Seeding a PRE-FIX state record (plaintext in observedProperties)"
PREFIX_SEED=$(aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - \
  | jq --arg pw "${EXPECTED_PASSWORD}" '
      .resources |= with_entries(
        if .value.resourceType == "AWS::Lambda::Function"
           and (.value.observedProperties.Environment.Variables.SECRET_PASSWORD? != null)
        then .value.observedProperties.Environment.Variables.SECRET_PASSWORD = $pw
        else . end)') || {
  echo "FAIL: could not read the state document to seed the pre-fix shape" >&2
  exit 1
}
# Fail loudly rather than seeding nothing: every assertion below would pass
# vacuously against an unmodified record.
if ! grep -qF "${EXPECTED_PASSWORD}" <<< "${PREFIX_SEED}"; then
  echo "FAIL: the pre-fix seed did not take — no plaintext in the patched document" >&2
  exit 1
fi
printf '%s' "${PREFIX_SEED}" | aws s3 cp - "s3://${STATE_BUCKET}/${STATE_KEY}"
echo "    OK: state now holds the plaintext an older binary would have written"

echo "==> Accepting an out-of-band env addition"
set_live_env DRIFT_EXTRA "cdkd-drift-extra"
set +e
ACCEPT_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --yes 2>&1)
ACCEPT_RC=$?
set -e
if [ "${ACCEPT_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' failed (rc=${ACCEPT_RC})" >&2
  diag_output "${ACCEPT_OUT}"
  exit 1
fi
assert_no_plaintext "'cdkd drift --accept'" "${ACCEPT_OUT}"

POST_ACCEPT_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
POST_ACCEPT_ENV=$(printf '%s' "${POST_ACCEPT_STATE}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.observedProperties.Environment.Variables' | head -1)
# Non-vacuous: the accept really did write something.
if [ "$(printf '%s' "${POST_ACCEPT_ENV}" | jq -r '.DRIFT_EXTRA // empty')" != "cdkd-drift-extra" ]; then
  echo "FAIL: --accept did not record the out-of-band env addition" >&2
  exit 1
fi
if grep -qF "${EXPECTED_PASSWORD}" <<< "${POST_ACCEPT_ENV}"; then
  echo "FAIL: --accept persisted the resolved secret plaintext into state.json" >&2
  exit 1
fi
if grep -qF "${EXPECTED_USERNAME}" <<< "${POST_ACCEPT_ENV}"; then
  echo "FAIL: --accept persisted the whole-secret plaintext into state.json" >&2
  exit 1
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${POST_ACCEPT_STATE}"; then
  echo "FAIL: --accept persisted the decrypted SecureString value into state.json" >&2
  exit 1
fi
ACCEPT_STATE_PASSWORD=$(printf '%s' "${POST_ACCEPT_ENV}" | jq -r '.SECRET_PASSWORD // empty')
case "${ACCEPT_STATE_PASSWORD}" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}')
    echo "FAIL: --accept left SECRET_PASSWORD on its staged sibling's expression" >&2
    exit 1
    ;;
  '{{resolve:secretsmanager:'*) : ;;
  *)
    echo "FAIL: --accept did not keep SECRET_PASSWORD as its own {{resolve:...}} expression" >&2
    exit 1
    ;;
esac
echo "    OK: --accept wrote the AWS-current value and left every secret leaf on its expression"
# ...and specifically: the plaintext SEEDED into observedProperties above is
# gone, re-redacted onto its own expression by the positioned pass. The
# `EXPECTED_PASSWORD` grep on `POST_ACCEPT_ENV` a few lines up is what proves
# it, but only because of the seed — without it that grep passes on a bag that
# never held the plaintext in the first place. This line records the dependency
# so the seed is not tidied away as setup noise.
echo "    OK: the seeded pre-fix plaintext was re-redacted out of the observed baseline"

# Restore: drop the injected key and re-accept, so Phase 1e starts from the
# baseline Phase 1 deployed.
drop_live_env DRIFT_EXTRA
set +e
node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --accept --yes >/dev/null 2>&1
set -e
run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: could not restore the stack to a clean drift state (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: stack restored to a clean drift state"

# --- Phase 1e: standalone rollback RE-RESOLVES secret expressions (GHSA #1899) ---
# The journal (and each state record) stores the REDACTED {{resolve:...}}
# expression, never the plaintext. A standalone `cdkd rollback` must re-resolve
# that expression to the concrete secret for the provider replay — replaying the
# literal token would corrupt the Lambda's env. This phase proves it end to end:
#   1. A CDKD_TEST_ROLLBACK deploy adds a non-secret env var (ROLLBACK_EXTRA,
#      forcing a real Lambda UPDATE whose whole env map is re-sent) plus a
#      failing SQS queue that depends on the Lambda. --no-rollback leaves the
#      journal (Lambda previousState secret env = the redacted expression).
#   2. `cdkd rollback` reverts the Lambda; the fix re-resolves the expression.
#   3. The live Lambda must carry the RESOLVED secret (never the literal), and
#      the probe env var must be gone; state must still hold the expression.
echo "==> Phase 1e: --no-rollback failing deploy + standalone rollback re-resolves the secret"
set +e
CDKD_TEST_ROLLBACK=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --no-rollback --yes
ROLLBACK_DEPLOY_RC=$?
set -e
if [ "${ROLLBACK_DEPLOY_RC}" -eq 0 ]; then
  echo "FAIL: the CDKD_TEST_ROLLBACK deploy was expected to FAIL (invalid SQS queue) but exited 0" >&2
  exit 1
fi
echo "    OK: rollback-probe deploy failed as expected (rc=${ROLLBACK_DEPLOY_RC})"

# The Lambda UPDATE must have completed (ROLLBACK_EXTRA live) before the rollback,
# else there is nothing to re-resolve on the revert.
RB_BEFORE=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}")
EXTRA_BEFORE=$(printf '%s' "${RB_BEFORE}" | jq -r '.Environment.Variables.ROLLBACK_EXTRA // empty')
if [ "${EXTRA_BEFORE}" != "v2" ]; then
  echo "FAIL: expected the Lambda UPDATE (ROLLBACK_EXTRA=v2) to have completed before rollback, got '$(mask "${EXTRA_BEFORE}")'" >&2
  exit 1
fi
echo "    OK: Lambda UPDATE completed pre-rollback (ROLLBACK_EXTRA live)"

# Standalone rollback reads the REDACTED journal and must re-resolve.
node "${LOCAL_DIST}" rollback "${STACK}" \
  --state-bucket "${STATE_BUCKET}" --region "${REGION}" --yes

RB_CFG=$(aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}")
rb_env() { printf '%s' "${RB_CFG}" | jq -r --arg k "$1" '.Environment.Variables[$k] // empty'; }
RB_PW=$(rb_env SECRET_PASSWORD)
RB_PW_STAGED=$(rb_env SECRET_PASSWORD_STAGED)
RB_SECURE=$(rb_env SSM_SECURE_VALUE)
RB_EXTRA=$(rb_env ROLLBACK_EXTRA)
case "${RB_PW}" in
  *'{{resolve:'*)
    echo "FAIL: after rollback the Lambda SECRET_PASSWORD is the LITERAL expression — the replay did NOT re-resolve: $(mask "${RB_PW}")" >&2
    exit 1
    ;;
esac
if [ "${RB_PW}" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: after rollback the Lambda SECRET_PASSWORD is not the resolved value: got $(mask "${RB_PW}")" >&2
  exit 1
fi
# Issue #1901 makes the SecureString reference a SECOND thing the journal now
# stores redacted, so the replay has to re-resolve it too. Without these two
# checks a replay that shipped the literal `{{resolve:ssm:...}}` to the Lambda
# passes on the secretsmanager assertions alone.
case "${RB_SECURE}" in
  *'{{resolve:'*)
    echo "FAIL: after rollback the Lambda SSM_SECURE_VALUE is the LITERAL expression — the replay did NOT re-resolve the SecureString: $(mask "${RB_SECURE}")" >&2
    exit 1
    ;;
esac
if [ "${RB_SECURE}" != "${EXPECTED_SECURE}" ]; then
  echo "FAIL: after rollback the Lambda SSM_SECURE_VALUE is not the decrypted value: got $(mask "${RB_SECURE}")" >&2
  exit 1
fi
# Issue #1910: the journal is the writer whose collapse is not merely cosmetic.
# `resolveReplayProps` RE-RESOLVES these expressions and ships the result to the
# live Lambda, so a staged/unstaged pair collapsed onto one spelling makes the
# replay resolve the WRONG reference for one of the two leaves. Both must come
# back as the resolved value, and neither may still be a literal expression.
case "${RB_PW_STAGED}" in
  *'{{resolve:'*)
    echo "FAIL: after rollback the Lambda SECRET_PASSWORD_STAGED is the LITERAL expression — the replay did NOT re-resolve: $(mask "${RB_PW_STAGED}")" >&2
    exit 1
    ;;
esac
if [ "${RB_PW_STAGED}" != "${EXPECTED_PASSWORD}" ]; then
  echo "FAIL: after rollback the Lambda SECRET_PASSWORD_STAGED is not the resolved value: got $(mask "${RB_PW_STAGED}")" >&2
  exit 1
fi
if [ -n "${RB_EXTRA}" ]; then
  echo "FAIL: rollback did not revert the Lambda env (ROLLBACK_EXTRA still '$(mask "${RB_EXTRA}")')" >&2
  exit 1
fi
echo "    OK: standalone rollback re-resolved the secret (live SECRET_PASSWORD=RESOLVED, ROLLBACK_EXTRA gone)"

# STATE must still hold the {{resolve:...}} expression after the rollback write.
RB_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
RB_LAMBDA_ENV=$(printf '%s' "${RB_STATE}" | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.properties.Environment.Variables' | head -1)
RB_STATE_PW=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.SECRET_PASSWORD // empty')
RB_STATE_SECURE=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.SSM_SECURE_VALUE // empty')
RB_STATE_PW_STAGED=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.SECRET_PASSWORD_STAGED // empty')
RB_STATE_DSN=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.DB_DSN_LITERAL // empty')
# Issue #2485: the rollback replay re-resolves the journal's OWN tokens and
# persists through the same span arm, so the literal embedded leaf must come
# back on its own spelling here too — a collapsed re-persist in THIS phase
# would otherwise pass silently behind the Phase 1 assertion.
if [ "${RB_STATE_DSN}" != "${EXPECTED_DB_DSN_LITERAL_EXPR}" ]; then
  echo "FAIL: post-rollback state DB_DSN_LITERAL is not its own embedded expression (#2485): $(mask "${RB_STATE_DSN}")" >&2
  exit 1
fi
echo "    OK: post-rollback state kept DB_DSN_LITERAL's OWN embedded expression"
# Issue #2516: the rollback's UPDATE arm persists the JOURNALED record itself
# (the Lambda provider substitutes no `effectiveProperties`), so this leaf
# comes back as the token the failed deploy's journal already held. Pinned so
# a provider or an arm that started re-persisting a resolved replay bag here
# cannot re-open the sub-floor plaintext silently.
RB_STATE_PORT=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.DB_PORT_LITERAL // empty')
if [ "${RB_STATE_PORT}" != "${EXPECTED_DB_PORT_LITERAL_EXPR}" ]; then
  echo "FAIL: post-rollback state DB_PORT_LITERAL is not its own embedded expression (#2516): $(mask "${RB_STATE_PORT}")" >&2
  exit 1
fi
echo "    OK: post-rollback state kept DB_PORT_LITERAL's OWN embedded expression (two-character secret)"
# Issue #2745: the two intrinsic-source twins of that leaf ride the same
# journaled record, so each must come back as its OWN expression here too --
# a replay that re-persisted a resolved bag through the value scan alone would
# leave `port:` + the two-character secret in PLAINTEXT, below the scan's
# needle floor (maintainer review of PR 3052).
RB_STATE_PORT_SUB=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.DB_PORT_SUB // empty')
RB_STATE_PORT_JOIN=$(printf '%s' "${RB_LAMBDA_ENV}" | jq -r '.DB_PORT_JOIN // empty')
for pair in "DB_PORT_SUB|${RB_STATE_PORT_SUB}|${EXPECTED_DB_PORT_SUB_EXPR}" "DB_PORT_JOIN|${RB_STATE_PORT_JOIN}|${EXPECTED_DB_PORT_JOIN_EXPR}"; do
  rb_key="${pair%%|*}"; rb_rest="${pair#*|}"; rb_got="${rb_rest%%|*}"; rb_want="${rb_rest#*|}"
  if [ "${rb_got}" != "${rb_want}" ]; then
    echo "FAIL: post-rollback state ${rb_key} is not its own embedded expression (#2745): $(mask "${rb_got}")" >&2
    exit 1
  fi
  echo "    OK: post-rollback state kept ${rb_key}'s OWN embedded expression (intrinsic source, two-character secret)"
done
if grep -qF "${EXPECTED_DB_PORT_LITERAL}" <<< "${RB_STATE}"; then
  echo "FAIL: post-rollback state carries the framed two-character secret (#2516)" >&2
  exit 1
fi
case "${RB_STATE_PW}" in
  '{{resolve:secretsmanager:'*) echo "    OK: post-rollback state kept the SECRET_PASSWORD expression" ;;
  *) echo "FAIL: post-rollback state SECRET_PASSWORD is NOT the {{resolve:...}} expression: $(mask "${RB_STATE_PW}")" >&2; exit 1 ;;
esac
# Issue #1910: the rollback WRITES state after re-resolving, so it is a redaction
# site of its own — and the colliding pair is what makes this assertion bite. A
# plain `:AWSCURRENT}}` suffix check is what discriminates: without a position
# source BOTH leaves come back on whichever expression the replay recorded last,
# so SECRET_PASSWORD would hold the staged spelling and this leaf the unstaged
# one. Checking only "is it an expression" would pass on the collapsed state.
case "${RB_STATE_PW_STAGED}" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}') echo "    OK: post-rollback state kept SECRET_PASSWORD_STAGED's OWN staged expression" ;;
  *) echo "FAIL: post-rollback state SECRET_PASSWORD_STAGED is NOT its own {{resolve:...:AWSCURRENT}} expression: $(mask "${RB_STATE_PW_STAGED}")" >&2; exit 1 ;;
esac
case "${RB_STATE_PW}" in
  *':AWSCURRENT}}') echo "FAIL: post-rollback state SECRET_PASSWORD took the STAGED expression — the pair collapsed (#1910)" >&2; exit 1 ;;
esac
# The rollback WRITES a state record, so it is its own redaction site (issue
# #1901): re-resolving for the provider must not leave the decrypted value in
# what gets persisted.
case "${RB_STATE_SECURE}" in
  '{{resolve:ssm:'*) echo "    OK: post-rollback state kept the SSM_SECURE_VALUE expression" ;;
  *) echo "FAIL: post-rollback state SSM_SECURE_VALUE is NOT the {{resolve:...}} expression: $(mask "${RB_STATE_SECURE}")" >&2; exit 1 ;;
esac
# Scope the plaintext-leak grep to the CONSUMER Lambda's env, NOT the whole
# state — same rationale as Guard 5 above: the DynRefSecret resource's OWN
# SecretString legitimately holds the fixture's hardcoded password, which is out
# of scope for the dynamic-reference (consumer-side) disclosure this fix targets.
if grep -qF "${EXPECTED_PASSWORD}" <<< "${RB_LAMBDA_ENV}"; then
  echo "FAIL: post-rollback the Lambda's persisted env leaked the resolved secret plaintext" >&2
  exit 1
fi
# The SecureString has no such sibling holding it legitimately, so scan the
# WHOLE post-rollback state document (issue #1901).
if grep -qF "${EXPECTED_SECURE}" <<< "${RB_STATE}"; then
  echo "FAIL: post-rollback state leaked the decrypted SecureString value (issue #1901)" >&2
  exit 1
fi
echo "    OK: post-rollback state carries no resolved plaintext (secret + SecureString)"

# --- Phase 1f: `cdkd state refresh-observed` REDACTS (GHSA residual #1926) ---
# `refresh-observed` writes the provider readback into `observedProperties` and
# saves. The readback is what AWS actually holds — for this fixture's consumer
# Lambda that is the DECRYPTED secret, because the deploy sent the resolved
# value — so before issue #1926 this command persisted the plaintext into
# state.json with no redaction pass of any kind. It is the only observed-writer
# the #1910 sweep never reached, and unlike #1915 it leaked SCALARS too.
#
# Its secrets map is EMPTY by construction (the command neither synthesizes nor
# resolves), so what this arm really exercises is the PATH pass: the record's
# own `properties` still hold the expressions and position the observed bag
# against them.
#
# ORDERING. This runs after Phase 1e and before Phase 2 because it WRITES
# `observedProperties`. The drift phase (1d) reads that field as its baseline,
# so placing this arm before it would change what drift compares; Phase 2
# (a redeploy asserting AWS-side removal resets) and Phase 3 (destroy) read
# only `properties` and the live AWS state, so neither is affected.
echo "==> Phase 1f: cdkd state refresh-observed redacts the readback (issue #1926)"
# STALENESS GUARD. The deploy ALREADY wrote a correctly-redacted
# `observedProperties` for this Lambda, so every assertion below is satisfied by
# the pre-existing bag — a `refresh-observed` that wrote nothing at all would
# pass this phase. Stamp a sentinel into the persisted bag first, and require it
# to be GONE afterwards: only an actual refresh can remove it.
#
# Written directly to S3 rather than through the CLI because no command edits
# `observedProperties` in place — that is the point. Safe here: nothing else
# holds the lock between phases, and the next `saveState` reads its own etag.
echo "    stamping a staleness sentinel into the persisted observedProperties"
RO_STAMP_BEFORE=$(mktemp)
RO_STAMP_AFTER=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${RO_STAMP_BEFORE}" --quiet
# Resolve the logical id FIRST. An assignment cannot be written THROUGH
# `to_entries[]`: that builds a new array rather than a path back into the
# document, and jq rejects it with "Invalid path expression". Phase 1g below
# already uses this shape; Phase 1f now matches it.
RO_LID=$(jq -r '.resources | to_entries[]
                  | select(.value.resourceType=="AWS::Lambda::Function")
                  | .key' "${RO_STAMP_BEFORE}" | head -1)
if [ -z "${RO_LID}" ]; then
  echo "FAIL: no AWS::Lambda::Function record in state — Phase 1f cannot stamp" >&2
  exit 1
fi
# Assert the bag EXISTS before stamping. A plain assignment would CREATE the
# path, so the post-stamp grep would succeed on a record that never had a
# deploy-time capture — turning the freshness guard into a no-op.
if ! jq -e --arg lid "${RO_LID}" \
     '.resources[$lid].observedProperties.Environment.Variables | objects | has("SSM_VALUE")' \
     "${RO_STAMP_BEFORE}" >/dev/null; then
  echo "FAIL: the Lambda has no persisted observedProperties.Environment.Variables to stamp" >&2
  echo "      (the deploy-time capture is expected to have written one; without it this phase cannot prove freshness)" >&2
  exit 1
fi
jq --arg lid "${RO_LID}" \
  '.resources[$lid].observedProperties.Environment.Variables.SSM_VALUE = "STALE-SENTINEL"' \
  "${RO_STAMP_BEFORE}" > "${RO_STAMP_AFTER}"
if ! grep -q 'STALE-SENTINEL' "${RO_STAMP_AFTER}"; then
  echo "FAIL: the sentinel stamp produced no sentinel — jq path expression is wrong" >&2
  exit 1
fi
aws s3 cp "${RO_STAMP_AFTER}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
rm -f "${RO_STAMP_BEFORE}" "${RO_STAMP_AFTER}"

# No `set +e` window around this call. An earlier revision wrapped it to tolerate
# a transient per-resource readback failure; the sentinel above makes that
# tolerance harmful, because a refresh that skipped this Lambda would leave the
# sentinel behind and the failure should be reported as what it is. Removing the
# wrapper simply lets the script's own `set -euo pipefail` (line 63) do it —
# there is no assertion added here beyond that.
node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

RO_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
RO_OBSERVED=$(printf '%s' "${RO_STATE}" \
  | jq -c '.state.resources | to_entries[]
             | select(.value.resourceType=="AWS::Lambda::Function")
             | .value.observedProperties.Environment.Variables' | head -1)
# A missing / null observed bag would make every assertion below vacuously
# pass, so the run FAILS instead: `LambdaFunctionProvider.readCurrentState`
# reports `Environment.Variables`, and if that ever stops being true this arm
# stops testing anything.
if [ -z "${RO_OBSERVED}" ] || [ "${RO_OBSERVED}" = "null" ]; then
  echo "FAIL: refresh-observed wrote no observedProperties.Environment.Variables for the consumer Lambda" >&2
  exit 1
fi

RO_PASSWORD=$(printf '%s' "${RO_OBSERVED}" | jq -r '.SECRET_PASSWORD // empty')
RO_SECURE=$(printf '%s' "${RO_OBSERVED}" | jq -r '.SSM_SECURE_VALUE // empty')
RO_SSM=$(printf '%s' "${RO_OBSERVED}" | jq -r '.SSM_VALUE // empty')

RO_PASSWORD_STAGED=$(printf '%s' "${RO_OBSERVED}" | jq -r '.SECRET_PASSWORD_STAGED // empty')

refresh_fail=0
# The staleness guard's payoff: the sentinel is only gone if this command
# actually re-read AWS and rewrote the bag.
if grep -q 'STALE-SENTINEL' <<< "${RO_OBSERVED}"; then
  echo "FAIL: refresh-observed did not rewrite observedProperties — the staleness sentinel survived" >&2
  echo "      (every redaction assertion below would have passed on the deploy-time bag)" >&2
  refresh_fail=1
else
  echo "    OK: the staleness sentinel is gone — this bag was written by refresh-observed"
fi
case "${RO_PASSWORD}" in
  '{{resolve:secretsmanager:'*) echo "    OK: observed SECRET_PASSWORD kept the expression: ${RO_PASSWORD}" ;;
  *) echo "FAIL: observed SECRET_PASSWORD is NOT the {{resolve:...}} expression: $(mask "${RO_PASSWORD}")" >&2; refresh_fail=1 ;;
esac
# The COLLAPSE pair, exactly as Guard 3 spells it on `properties`. The prefix
# check above accepts ANY secretsmanager expression, so on its own it passes on
# the collapsed state (#1904 / #1910): SECRET_PASSWORD and its staged sibling
# resolve to ONE value, so a value-keyed rewrite hands this leaf the OTHER
# one's expression and the prefix still matches. `refresh-observed` is a NEW
# writer of this bag, so it needs both directions fenced here too — and the
# plaintext greps below cannot see this one, since both spellings are valid
# expressions carrying no plaintext at all.
case "${RO_PASSWORD}" in
  *':AWSCURRENT}}')
    echo "FAIL: observed SECRET_PASSWORD took the STAGED expression — the colliding pair collapsed (#1910)" >&2
    refresh_fail=1
    ;;
esac
case "${RO_PASSWORD_STAGED}" in
  '{{resolve:secretsmanager:'*':AWSCURRENT}}') echo "    OK: observed SECRET_PASSWORD_STAGED kept its OWN staged expression: ${RO_PASSWORD_STAGED}" ;;
  *) echo "FAIL: observed SECRET_PASSWORD_STAGED is NOT its own {{resolve:...:AWSCURRENT}} expression: $(mask "${RO_PASSWORD_STAGED}")" >&2; refresh_fail=1 ;;
esac
# The ssm/ssm discriminator, same pair as Guards 3b + 4 on `properties`: the
# SecureString reference must be an expression while the plain String one must
# stay RESOLVED. A redaction that keyed on the SPELLING would fail the second.
case "${RO_SECURE}" in
  '{{resolve:ssm:'*) echo "    OK: observed SSM_SECURE_VALUE kept the expression: ${RO_SECURE}" ;;
  *) echo "FAIL: observed SSM_SECURE_VALUE is NOT the {{resolve:...}} expression: $(mask "${RO_SECURE}")" >&2; refresh_fail=1 ;;
esac
if [ "${RO_SSM}" = "${EXPECTED_SSM}" ]; then
  echo "    OK: observed SSM_VALUE kept the resolved value (ssm String is public config)"
else
  echo "FAIL: observed SSM_VALUE should be the resolved '${EXPECTED_SSM}', got $(mask "${RO_SSM}")" >&2
  refresh_fail=1
fi
# The PUBLIC mixed leaf, and what this arm can HONESTLY assert about it — which
# is NOT issue #2036's residual, though an earlier revision of this phase said
# so and FAILED on both fixed code and `main` (PR #2415's pre-merge run, rc=1 at
# exactly this line).
#
# The reason is one step upstream of the redaction: `properties` holds this key
# RESOLVED. A public ssm `String` is persisted resolved by construction (issue
# #1901 — otherwise every parameter-backed property is a perpetual spurious
# UPDATE), and the `Fn::Join` around it declines the skeleton pass, so the
# POSITION SOURCE for PUBLIC_URL carries no reference at all.
# `refuseUncertifiedReadbackPositions` never reaches its mixed-leaf arm here:
# `isDynamicReferenceString(source)` is false and the readback value passes
# straight through. The verdict store is not consulted either way.
#
# #2036's shape needs a source that CARRIES the expression, which in the wild
# only a legacy `cdkd import` warn-path record holds. Phase 1f3 stamps exactly that shape
# and asserts the proof-backed answer there, on a premise that holds.
#
# This arm is a PREMISE PIN, not a discriminator: `origin/main` answers the same,
# for the same reason. It is kept because it is falsifiable by a FUTURE
# over-reach — a blanket needle, or a pairing rule that starts substituting at a
# non-reference source leaf — and because the premise it states is the one two
# earlier arms got wrong.
RO_PUBLIC_URL=$(printf '%s' "${RO_OBSERVED}" | jq -r '.PUBLIC_URL // empty')
if [ "${RO_PUBLIC_URL}" = "${EXPECTED_PUBLIC_URL}" ]; then
  echo "    OK: observed PUBLIC_URL kept the resolved value (premise pin; its source carries no expression)"
else
  echo "FAIL: observed PUBLIC_URL should be '${EXPECTED_PUBLIC_URL}', got $(mask "${RO_PUBLIC_URL}")" >&2
  refresh_fail=1
fi
# Both whole-token SecureString references, each on its OWN expression. They
# spell the same reference, so this is not a collapse fence; it is the baseline
# Phase 1f2 perturbs — that phase orphans SSM_SECURE_COPY from the position
# source, and an arm that never checked it here could not tell "the derived
# needle reached it" from "it was fine all along".
RO_SECURE_COPY=$(printf '%s' "${RO_OBSERVED}" | jq -r '.SSM_SECURE_COPY // empty')
if [ "${RO_SECURE_COPY}" = "${EXPECTED_SECURE_EXPR}" ]; then
  echo "    OK: observed SSM_SECURE_COPY kept the expression (positioned by its own source key)"
else
  echo "FAIL: observed SSM_SECURE_COPY should be '${EXPECTED_SECURE_EXPR}', got $(mask "${RO_SECURE_COPY}")" >&2
  refresh_fail=1
fi

# Same scoping split as Guard 5: the secret's own resource legitimately holds
# the fixture's hardcoded password, so the password grep is scoped to the
# consumer Lambda's observed bag, while the decrypted SecureString has no such
# sibling and the WHOLE state document is scanned for it.
if grep -qF "${EXPECTED_PASSWORD}" <<< "${RO_OBSERVED}"; then
  echo "FAIL: refresh-observed persisted the DECRYPTED secret into observedProperties (#1926)" >&2
  refresh_fail=1
else
  echo "    OK: no resolved secret plaintext in the refreshed observed bag"
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${RO_STATE}"; then
  echo "FAIL: refresh-observed persisted the decrypted SecureString into state (#1926)" >&2
  refresh_fail=1
else
  echo "    OK: no decrypted SecureString anywhere in the refreshed state document"
fi

if [ "${refresh_fail}" -ne 0 ]; then
  echo "FAIL: refresh-observed redaction assertions failed" >&2
  exit 1
fi

# --- Phase 1f2: an observed KEY the SOURCE does not carry (issue #2012) ---
# The residual row this lane closes, exercised against a REAL readback rather
# than a hand-built bag. `refuseUncertifiedReadbackPositions` substitutes only
# where the position source carries the key; a key AWS reports and the source
# does not has no source leaf to take, and with an EMPTY secrets map the value
# scan it falls back to had no needles — so the DECRYPTED SecureString was
# persisted into `observedProperties` and stayed there.
#
# What closes it is a needle DERIVED from a position the same pass certifies:
# SSM_SECURE_VALUE is in the source as a whole `{{resolve:...}}` token, so
# certifying it establishes that AWS's value there IS that expression resolved,
# and SSM_SECURE_COPY — which holds the same plaintext — matches by value.
#
# HOW THE SHAPE IS PRODUCED. In the wild the extra key comes from AWS itself
# (`FunctionArn`, `LastModified`, a defaulted field). A Lambda's
# `Environment.Variables` is echoed back key-for-key, so the fixture instead
# DELETES one key from the persisted `properties` before refreshing, which is
# the same input configuration: source lacks a key the readback has. The deletion
# is reverted immediately afterwards so Phase 1g starts from the state Phase 1f
# left, and the live Lambda is never touched.
#
# The direct S3 write is the idiom Phase 1f already uses for its staleness
# sentinel, and is safe for the same reason: nothing holds the lock between
# phases and the next `saveState` reads its own etag.
echo "==> Phase 1f2: refresh-observed redacts a key the position source does not carry (issue #2012)"

F2_BEFORE=$(mktemp)
F2_ORPHANED=$(mktemp)
F2_RESTORED=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${F2_BEFORE}" --quiet
F2_LID=$(jq -r '.resources | to_entries[]
                  | select(.value.resourceType=="AWS::Lambda::Function")
                  | .key' "${F2_BEFORE}" | head -1)
if [ -z "${F2_LID}" ]; then
  echo "FAIL: no AWS::Lambda::Function record in state — Phase 1f2 cannot run" >&2
  exit 1
fi
# Assert the key is THERE before deleting it. `del` on an absent path is a
# silent no-op, so without this the phase would refresh an unperturbed record
# and pass on the position pass alone — proving nothing about the needle.
if ! jq -e --arg lid "${F2_LID}" \
     '.resources[$lid].properties.Environment.Variables | objects | has("SSM_SECURE_COPY")' \
     "${F2_BEFORE}" >/dev/null; then
  echo "FAIL: properties.Environment.Variables.SSM_SECURE_COPY is absent — nothing to orphan" >&2
  exit 1
fi
jq --arg lid "${F2_LID}" \
  'del(.resources[$lid].properties.Environment.Variables.SSM_SECURE_COPY)' \
  "${F2_BEFORE}" > "${F2_ORPHANED}"
if jq -e --arg lid "${F2_LID}" \
     '.resources[$lid].properties.Environment.Variables | objects | has("SSM_SECURE_COPY")' \
     "${F2_ORPHANED}" >/dev/null; then
  echo "FAIL: could not orphan SSM_SECURE_COPY from the position source" >&2
  exit 1
fi
# Stamp the observed side with the PLAINTEXT the pre-fix code would have left
# there. Two things this buys, and neither is available without it: the refresh
# has something to CHANGE at this key (so a no-op refresh cannot pass), and the
# starting state is exactly the leak being closed rather than a bag Phase 1f
# already cleaned.
jq --arg lid "${F2_LID}" --arg plain "${EXPECTED_SECURE}" \
  '.resources[$lid].observedProperties.Environment.Variables.SSM_SECURE_COPY = $plain' \
  "${F2_ORPHANED}" > "${F2_RESTORED}"
mv "${F2_RESTORED}" "${F2_ORPHANED}"
if ! grep -qF "${EXPECTED_SECURE}" "${F2_ORPHANED}"; then
  echo "FAIL: the plaintext stamp produced no plaintext — jq path expression is wrong" >&2
  exit 1
fi
aws s3 cp "${F2_ORPHANED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

F2_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
F2_OBSERVED=$(printf '%s' "${F2_STATE}" \
  | jq -c --arg lid "${F2_LID}" '.state.resources[$lid].observedProperties.Environment.Variables')
if [ -z "${F2_OBSERVED}" ] || [ "${F2_OBSERVED}" = "null" ]; then
  echo "FAIL: refresh-observed wrote no observed Environment.Variables for ${F2_LID}" >&2
  exit 1
fi

orphan_fail=0
F2_COPY=$(printf '%s' "${F2_OBSERVED}" | jq -r '.SSM_SECURE_COPY // empty')
if [ "${F2_COPY}" = "${EXPECTED_SECURE_EXPR}" ]; then
  echo "    OK: the orphaned SSM_SECURE_COPY took the expression by DERIVED NEEDLE (#2012)"
else
  echo "FAIL: orphaned SSM_SECURE_COPY should be '${EXPECTED_SECURE_EXPR}', got $(mask "${F2_COPY}")" >&2
  orphan_fail=1
fi
# The sibling that SUPPLIED the needle must still be right: a regression that
# reached the orphan by rewriting everything would show here first.
F2_SECURE=$(printf '%s' "${F2_OBSERVED}" | jq -r '.SSM_SECURE_VALUE // empty')
if [ "${F2_SECURE}" = "${EXPECTED_SECURE_EXPR}" ]; then
  echo "    OK: the certifying sibling SSM_SECURE_VALUE still holds its own expression"
else
  echo "FAIL: SSM_SECURE_VALUE should be '${EXPECTED_SECURE_EXPR}', got $(mask "${F2_SECURE}")" >&2
  orphan_fail=1
fi
# The CONTROL, and it is the half that separates a value-keyed needle from a
# blanket rewrite: a public leaf must not be dragged along. SSM_VALUE is stored
# RESOLVED and is not the learned plaintext, so it must survive untouched.
F2_SSM=$(printf '%s' "${F2_OBSERVED}" | jq -r '.SSM_VALUE // empty')
if [ "${F2_SSM}" = "${EXPECTED_SSM}" ]; then
  echo "    OK: the public SSM_VALUE was not dragged along by the needle"
else
  echo "FAIL: SSM_VALUE should still be the resolved '${EXPECTED_SSM}', got $(mask "${F2_SSM}")" >&2
  orphan_fail=1
fi
# WHOLE-DOCUMENT: the decrypted SecureString has no legitimate home in state.
if grep -qF "${EXPECTED_SECURE}" <<< "${F2_STATE}"; then
  echo "FAIL: the decrypted SecureString survived at a position the source does not carry (#2012)" >&2
  orphan_fail=1
else
  echo "    OK: the decrypted SecureString is absent from the WHOLE state document"
fi

# RESTORE the position source before anything else runs. Done from the bag read
# at the top of this phase rather than by re-adding the key, so a jq slip cannot
# leave a subtly different value behind — and asserted, because a silent restore
# failure would make Phase 1g deploy an UPDATE it is not expecting.
F2_AFTER=$(mktemp)
F2_FINAL=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${F2_AFTER}" --quiet
jq --arg lid "${F2_LID}" --slurpfile before "${F2_BEFORE}" \
  '.resources[$lid].properties = $before[0].resources[$lid].properties' \
  "${F2_AFTER}" > "${F2_FINAL}"
if ! jq -e --arg lid "${F2_LID}" \
     '.resources[$lid].properties.Environment.Variables | objects | has("SSM_SECURE_COPY")' \
     "${F2_FINAL}" >/dev/null; then
  echo "FAIL: could not restore the orphaned key into the position source" >&2
  exit 1
fi
aws s3 cp "${F2_FINAL}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
rm -f "${F2_BEFORE}" "${F2_ORPHANED}" "${F2_AFTER}" "${F2_FINAL}"

if [ "${orphan_fail}" -ne 0 ]; then
  echo "FAIL: derived-needle redaction assertions failed" >&2
  exit 1
fi

# --- Phase 1f3: a PUBLIC mixed leaf on refresh-observed is PROVEN public (issue #2036) ---
# Issue [#2036](https://github.com/go-to-k/cdkd/issues/2036): a MIXED leaf
# embedding a PUBLIC ssm reference, on an empty-map readback path. This command
# resolves nothing, so absence from any verdict store is not evidence of
# anything, and the leaf used to be refused: the expression won over the value
# AWS holds. It now asks `ssm:GetParameter` with `WithDecryption: false`, in the
# stack's region, for every plain `ssm` reference embedded in a longer leaf of
# the record's `properties`, and keeps the readback only where the type is
# `String` / `StringList`. Phase 1f could not reach this shape: `properties`
# holds PUBLIC_URL RESOLVED (issue #1901), so its position source carries no
# reference and the mixed-leaf arm is never consulted.
#
# HOW THE SHAPE IS PRODUCED. A public ssm EXPRESSION survives in `properties`
# only in a LEGACY record: one an older `cdkd import` warn path wrote verbatim
# (since #2944 a current import refuses that record's baseline, and this command
# skips a refused record), one an older binary wrote, or a hand edit. The STAMP
# below models exactly that legacy shape. It is unreachable from a
# template-declared leaf on the deploy path, because a properties-borne
# expression makes the resource read as CHANGED and the next UPDATE rewrites it
# resolved (issue #2425). So the fixture stamps it, the same S3 write/restore
# idiom Phases 1f and 1f2 use: no command edits this field in place.
#
# WHICH ARMS DISCRIMINATE. On `origin/main` before this fix, PUBLIC_URL takes the
# expression and SSM_VALUE takes its parameter's expression too (the refused
# leaf LEARNED a needle from the public value and the scan propagated it). Both
# arms below assert the opposite, so both are red there. The observed side of
# both keys is STAMPED with a sentinel first, so a refresh that wrote nothing
# cannot pass them by leaving the earlier resolved values in place. DB_URL is
# the NEGATIVE CONTROL in the same run: a SecureString mixed leaf, asked about
# the same way, must still take its expression — the proof must never admit a
# `SecureString`.
echo "==> Phase 1f3: refresh-observed keeps a PROVEN-public mixed leaf (issue #2036)"

F3_SENTINEL="cdkd-2036-stale-observed-sentinel"
F3_BEFORE=$(mktemp)
F3_STAMPED=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${F3_BEFORE}" --quiet
F3_LID=$(jq -r '.resources | to_entries[]
                  | select(.value.resourceType=="AWS::Lambda::Function")
                  | .key' "${F3_BEFORE}" | head -1)
if [ -z "${F3_LID}" ]; then
  echo "FAIL: no AWS::Lambda::Function record in state — Phase 1f3 cannot run" >&2
  exit 1
fi
# ASSERT the pre-stamp value is the RESOLVED one. This is the phase's own
# premise stated as a check rather than a comment: if `properties` already held
# the expression, the stamp would be a no-op.
F3_PRE=$(jq -r --arg lid "${F3_LID}" \
  '.resources[$lid].properties.Environment.Variables.PUBLIC_URL // empty' "${F3_BEFORE}")
if [ "${F3_PRE}" != "${EXPECTED_PUBLIC_URL}" ]; then
  echo "FAIL: properties PUBLIC_URL should start RESOLVED as '${EXPECTED_PUBLIC_URL}', got $(mask "${F3_PRE}")" >&2
  echo "      (Phase 1f3 stamps the expression OVER the resolved value; without that start it proves nothing)" >&2
  exit 1
fi
jq --arg lid "${F3_LID}" --arg expr "${EXPECTED_PUBLIC_URL_EXPR}" --arg s "${F3_SENTINEL}" \
  '.resources[$lid].properties.Environment.Variables.PUBLIC_URL = $expr
   | .resources[$lid].observedProperties.Environment.Variables.PUBLIC_URL = $s
   | .resources[$lid].observedProperties.Environment.Variables.SSM_VALUE = $s' \
  "${F3_BEFORE}" > "${F3_STAMPED}"
if ! grep -qF "${EXPECTED_PUBLIC_URL_EXPR}" "${F3_STAMPED}" \
   || [ "$(grep -oF "${F3_SENTINEL}" "${F3_STAMPED}" | wc -l | tr -d ' ')" != "2" ]; then
  echo "FAIL: the PUBLIC_URL stamp or the observed sentinels did not land — jq path expression is wrong" >&2
  exit 1
fi
aws s3 cp "${F3_STAMPED}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet

node "${LOCAL_DIST}" state refresh-observed "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

F3_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
F3_OBSERVED=$(printf '%s' "${F3_STATE}" \
  | jq -c --arg lid "${F3_LID}" '.state.resources[$lid].observedProperties.Environment.Variables')

# RESTORE `properties` FIRST, before a single assertion runs. Phase 1g's plain
# deploy must not see the stamped expression: it would read the resource as
# CHANGED and issue an UPDATE that phase is not expecting. Restoring here rather
# than after the assertions means an assertion failure cannot leave the stamp
# behind either. Every command between the stamp and the upload below aborts the
# script under `set -e`; what bounds those paths is the EXIT trap, which
# destroys the stack and its state, so do not move assertions above this block.
# Done from the bag read at the TOP of this phase rather than by un-stamping, so
# a jq slip cannot leave a subtly different value behind, and asserted.
F3_AFTER=$(mktemp)
F3_FINAL=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${F3_AFTER}" --quiet
jq --arg lid "${F3_LID}" --slurpfile before "${F3_BEFORE}" \
  '.resources[$lid].properties = $before[0].resources[$lid].properties' \
  "${F3_AFTER}" > "${F3_FINAL}"
F3_RESTORED=$(jq -r --arg lid "${F3_LID}" \
  '.resources[$lid].properties.Environment.Variables.PUBLIC_URL // empty' "${F3_FINAL}")
if [ "${F3_RESTORED}" != "${EXPECTED_PUBLIC_URL}" ]; then
  echo "FAIL: could not restore the RESOLVED PUBLIC_URL into the position source" >&2
  exit 1
fi
aws s3 cp "${F3_FINAL}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
rm -f "${F3_BEFORE}" "${F3_STAMPED}" "${F3_AFTER}" "${F3_FINAL}"

if [ -z "${F3_OBSERVED}" ] || [ "${F3_OBSERVED}" = "null" ]; then
  echo "FAIL: refresh-observed wrote no observed Environment.Variables for ${F3_LID}" >&2
  exit 1
fi

proof_fail=0
# THE CLOSURE: the public parameter was proven `String`, so the value AWS holds
# is the baseline. On a tree without the fix this is the expression.
F3_PUBLIC_URL=$(printf '%s' "${F3_OBSERVED}" | jq -r '.PUBLIC_URL // empty')
if [ "${F3_PUBLIC_URL}" = "${EXPECTED_PUBLIC_URL}" ]; then
  echo "    OK: observed PUBLIC_URL kept the value AWS holds (proven public, #2036)"
elif [ "${F3_PUBLIC_URL}" = "${EXPECTED_PUBLIC_URL_EXPR}" ]; then
  echo "FAIL: observed PUBLIC_URL took the expression — the public parameter was not proven (#2036 over-redaction)" >&2
  proof_fail=1
else
  echo "FAIL: observed PUBLIC_URL should be '${EXPECTED_PUBLIC_URL}', got $(mask "${F3_PUBLIC_URL}")" >&2
  proof_fail=1
fi
# NO NEEDLE FROM A PROVEN LEAF. Refused, PUBLIC_URL used to teach the value scan
# `<public value> -> {{resolve:ssm:<name>}}`, which rewrote SSM_VALUE (holding
# that same value) onto the expression. A proven-public leaf is not a secret's
# resolved form, so nothing is learned and SSM_VALUE keeps what AWS holds.
F3_SSM=$(printf '%s' "${F3_OBSERVED}" | jq -r '.SSM_VALUE // empty')
if [ "${F3_SSM}" = "${EXPECTED_SSM}" ]; then
  echo "    OK: SSM_VALUE kept its resolved value (a proven leaf teaches no needle)"
else
  echo "FAIL: SSM_VALUE should be the resolved '${EXPECTED_SSM}', got $(mask "${F3_SSM}")" >&2
  proof_fail=1
fi
# NEGATIVE CONTROL: the SecureString mixed leaf, asked about in the same run.
F3_DB_URL=$(printf '%s' "${F3_OBSERVED}" | jq -r '.DB_URL // empty')
if [ "${F3_DB_URL}" = "${EXPECTED_DB_URL_EXPR}" ]; then
  echo "    OK: DB_URL (SecureString inside text) still took its expression"
else
  echo "FAIL: DB_URL should be '${EXPECTED_DB_URL_EXPR}', got $(mask "${F3_DB_URL}")" >&2
  proof_fail=1
fi
F3_SECURE=$(printf '%s' "${F3_OBSERVED}" | jq -r '.SSM_SECURE_VALUE // empty')
if [ "${F3_SECURE}" = "${EXPECTED_SECURE_EXPR}" ]; then
  echo "    OK: SSM_SECURE_VALUE still holds its own expression"
else
  echo "FAIL: SSM_SECURE_VALUE should be '${EXPECTED_SECURE_EXPR}', got $(mask "${F3_SECURE}")" >&2
  proof_fail=1
fi
# WHOLE-DOCUMENT: admitting a public leaf may never come with a disclosure.
if grep -qF "${EXPECTED_SECURE}" <<< "${F3_STATE}"; then
  echo "FAIL: the decrypted SecureString reached state in the #2036 proof phase (#1926)" >&2
  proof_fail=1
else
  echo "    OK: the decrypted SecureString is absent from the WHOLE state document"
fi
if grep -qF "${F3_SENTINEL}" <<< "${F3_STATE}"; then
  echo "FAIL: an observed sentinel survived — refresh-observed did not rewrite the stamped keys" >&2
  proof_fail=1
fi

if [ "${proof_fail}" -ne 0 ]; then
  echo "FAIL: issue #2036 refresh-observed proof assertions failed" >&2
  exit 1
fi

# --- Phase 1f4: `cdkd drift --accept` on a PUBLIC mixed leaf with an EMPTY map (issue #2036) ---
# The drift half of issue #2036, and the end-to-end arm issue #2425 asked for.
# `cdkd drift` resolves each record's references into a PER-RESOURCE map; the
# consumer Lambda can never leave that map empty (it carries secret references),
# and on a POPULATED map a public mixed leaf was never over-redacted. So this
# phase runs on PublicMixedParam, an `AWS::SSM::Parameter` whose ONLY reference
# is a public ssm one inside its `Value`: its map stays empty, and only the
# per-bag proof the resolver files while resolving that record's baseline can
# keep the value. The proof carries the parameter's CURRENT value, and a leaf is
# admitted only when AWS holds exactly the source with that value in place.
#
# TWO RUNS, one per direction. In both, `properties.Value` is stamped with the
# expression (the legacy import warn-path record; a current import refuses it,
# #2944, and so does `--accept`) and `observedProperties.Value`
# with a stale sentinel, so drift reports the leaf and `--accept` writes it.
#  (A) AWS still holds the deployed value: `--accept` must record it. A tree
#      without the fix substitutes the expression back and warns the change
#      "was NOT recorded".
#  (B) the live value is moved out of band first: the proof does not vouch for
#      that value (a type read today says nothing about a value resolved
#      earlier), so the expression must win and the warning must appear. This
#      is the live negative control for the admission rule.
#
# `--revert` is not exercised live, deliberately: its redaction runs only over a
# NARROWING delta — keys whose provider-reported effective value differs from
# what was sent (`collectNarrowedTopLevelKeys`) — and no provider this fixture
# deploys reports one for an equal mixed leaf. Its wiring is pinned by
# `tests/unit/cli/drift-secret-redaction.test.ts`.
echo "==> Phase 1f4: drift --accept on a PROVEN-public mixed leaf with an empty map (issue #2036)"

F4_PARAM="${PARAM_NAME}-mixed"
F4_RESOLVED="cfg-${EXPECTED_SSM}-${REGION}"
F4_EXPR="cfg-{{resolve:ssm:${PARAM_NAME}}}-${REGION}"
F4_STALE="cdkd-2036-stale-observed-value"
F4_MOVED="cfg-moved-out-of-band-${REGION}"
F4_BEFORE=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${F4_BEFORE}" --quiet
F4_LID=$(jq -r --arg n "${F4_PARAM}" '.resources | to_entries[]
                  | select(.value.resourceType=="AWS::SSM::Parameter"
                           and .value.properties.Name==$n)
                  | .key' "${F4_BEFORE}" | head -1)
if [ -z "${F4_LID}" ]; then
  echo "FAIL: no AWS::SSM::Parameter record named '${F4_PARAM}' in state — Phase 1f4 cannot run" >&2
  exit 1
fi
# PREMISE: deployed RESOLVED on both sides (issue #1901), so the stamp below is
# what puts the expression there.
for f4_side in properties observedProperties; do
  F4_PRE=$(jq -r --arg lid "${F4_LID}" --arg side "${f4_side}" \
    '.resources[$lid][$side].Value // empty' "${F4_BEFORE}")
  if [ "${F4_PRE}" != "${F4_RESOLVED}" ]; then
    echo "FAIL: ${f4_side}.Value of ${F4_LID} should start RESOLVED as '${F4_RESOLVED}', got $(mask "${F4_PRE}")" >&2
    exit 1
  fi
done

# Stamp the record from the bag read above; assert both stamps landed.
f4_stamp() {
  local stamped
  stamped=$(mktemp) || return 1
  jq --arg lid "${F4_LID}" --arg expr "${F4_EXPR}" --arg stale "${F4_STALE}" \
    '.resources[$lid].properties.Value = $expr
     | .resources[$lid].observedProperties.Value = $stale' \
    "${F4_BEFORE}" > "${stamped}" || return 1
  if [ "$(jq -r --arg lid "${F4_LID}" \
          '.resources[$lid].properties.Value + "|" + .resources[$lid].observedProperties.Value' \
          "${stamped}")" != "${F4_EXPR}|${F4_STALE}" ]; then
    echo "FAIL: the PublicMixedParam stamp did not land on both sides — jq path expression is wrong" >&2
    return 1
  fi
  aws s3 cp "${stamped}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet || return 1
  rm -f "${stamped}"
}

# Run --accept, capture what it wrote, then RESTORE both halves (the live value
# and the record) before the caller asserts anything, so Phase 1g's plain
# deploy sees an UNCHANGED resource whatever the assertions say.
f4_accept_and_restore() {
  local after final restored
  set +e
  F4_OUT=$(node "${LOCAL_DIST}" drift "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --accept --yes 2>&1)
  F4_RC=$?
  set -e
  F4_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
    --region "${REGION}" --json 2>/dev/null) || return 1
  F4_OBSERVED_VALUE=$(printf '%s' "${F4_STATE}" \
    | jq -r --arg lid "${F4_LID}" '.state.resources[$lid].observedProperties.Value // empty') || return 1
  aws ssm put-parameter --name "${F4_PARAM}" --value "${F4_RESOLVED}" --overwrite \
    --region "${REGION}" >/dev/null || return 1
  after=$(mktemp) || return 1
  final=$(mktemp) || return 1
  aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${after}" --quiet || return 1
  jq --arg lid "${F4_LID}" --slurpfile before "${F4_BEFORE}" \
    '.resources[$lid].properties = $before[0].resources[$lid].properties
     | .resources[$lid].observedProperties = $before[0].resources[$lid].observedProperties' \
    "${after}" > "${final}" || return 1
  restored=$(jq -r --arg lid "${F4_LID}" '.resources[$lid].properties.Value // empty' "${final}")
  if [ "${restored}" != "${F4_RESOLVED}" ]; then
    echo "FAIL: could not restore PublicMixedParam's record" >&2
    return 1
  fi
  aws s3 cp "${final}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet || return 1
  rm -f "${after}" "${final}"
}

accept_fail=0

# (A) AWS holds the deployed value: the proof vouches for it.
f4_stamp
f4_accept_and_restore
if [ "${F4_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' (run A) failed (rc=${F4_RC})" >&2
  diag_output "${F4_OUT}"
  accept_fail=1
fi
assert_no_plaintext "'cdkd drift --accept' in Phase 1f4 run A" "${F4_OUT}"
if [ "${F4_OBSERVED_VALUE}" = "${F4_RESOLVED}" ]; then
  echo "    OK: run A: --accept recorded the proven public value on an empty map (#2036)"
elif [ "${F4_OBSERVED_VALUE}" = "${F4_EXPR}" ]; then
  echo "FAIL: run A: --accept wrote the expression back over the public value (#2036 over-redaction)" >&2
  accept_fail=1
else
  echo "FAIL: run A: observed Value of ${F4_LID} should be '${F4_RESOLVED}', got $(mask "${F4_OBSERVED_VALUE}")" >&2
  accept_fail=1
fi
# WHOLE-DOCUMENT, on the run that ADMITS a value: the only run where a wrong
# admission could put plaintext into state.
if grep -qF "${EXPECTED_SECURE}" <<< "${F4_STATE}"; then
  echo "FAIL: run A: the decrypted SecureString reached state (#1926)" >&2
  accept_fail=1
fi
# Two independent signals beside the value: no "NOT recorded" warning for THIS
# record (the line names its logical id; another resource's warning is not
# evidence about this one), and the summary that counts an accepted resource.
# No pipe into `grep -q` (SIGPIPE under pipefail; see the note near diag_output).
f4_lid_lines=$(grep -F "${F4_LID}" <<< "${F4_OUT}" || true)
if [[ "${f4_lid_lines}" == *"was NOT recorded"* ]]; then
  echo "FAIL: run A: --accept reported the public change as NOT recorded" >&2
  accept_fail=1
fi
if ! grep -qF "accepted drift on" <<< "${F4_OUT}"; then
  echo "FAIL: run A: --accept output lacks its 'accepted drift on' summary — wording drifted, or nothing was accepted" >&2
  diag_output "${F4_OUT}"
  accept_fail=1
fi

# (B) the live value moved: the proof does not vouch for it.
f4_stamp
aws ssm put-parameter --name "${F4_PARAM}" --value "${F4_MOVED}" --overwrite \
  --region "${REGION}" >/dev/null
f4_accept_and_restore
if [ "${F4_RC}" -ne 0 ]; then
  echo "FAIL: 'cdkd drift --accept' (run B) failed (rc=${F4_RC})" >&2
  diag_output "${F4_OUT}"
  accept_fail=1
fi
if [ "${F4_OBSERVED_VALUE}" = "${F4_EXPR}" ]; then
  echo "    OK: run B: a value the proof does not vouch for kept the expression"
else
  echo "FAIL: run B: observed Value of ${F4_LID} should be the expression '${F4_EXPR}', got $(mask "${F4_OBSERVED_VALUE}")" >&2
  accept_fail=1
fi
assert_no_plaintext "'cdkd drift --accept' in Phase 1f4 run B" "${F4_OUT}"
f4_lid_lines=$(grep -F "${F4_LID}" <<< "${F4_OUT}" || true)
if [[ "${f4_lid_lines}" != *"was NOT recorded"* ]]; then
  echo "FAIL: run B: --accept did not warn that ${F4_LID}'s unvouched value was NOT recorded — wording drifted?" >&2
  diag_output "${F4_OUT}"
  accept_fail=1
fi
if grep -qF "${EXPECTED_SECURE}" <<< "${F4_STATE}"; then
  echo "FAIL: run B: the decrypted SecureString reached state (#1926)" >&2
  accept_fail=1
fi
rm -f "${F4_BEFORE}"
if [ "${accept_fail}" -ne 0 ]; then
  echo "FAIL: issue #2036 drift --accept assertions failed" >&2
  exit 1
fi
run_drift
if [ "${DRIFT_RC}" -ne 0 ]; then
  echo "FAIL: Phase 1f4 did not leave the stack drift-clean (rc=${DRIFT_RC})" >&2
  diag_output "${DRIFT_OUT}"
  exit 1
fi
echo "    OK: stack restored to a clean drift state after Phase 1f4"

# --- Phase 1g: the DEFAULT `cdkd deploy` path redacts a MIXED leaf (#1926 review) ---
# Phase 1f drives the command; this drives the path that matters more. The
# refusal was hoisted into `secret-redaction.ts` precisely because the leak is
# NOT specific to `cdkd state refresh-observed`: a plain `cdkd deploy`
# auto-refreshes the baseline of any resource whose `observedProperties` is
# ABSENT (`DeployEngine.observedCapture.kickOffAutoRefreshObservedProperties`, on by default via
# `captureObservedState`). Such a resource is UNCHANGED this deploy, so it has
# no secrets map and no template bag, and its readback drains through the
# persist choke point with exactly the configuration Phase 1f exercises by hand.
# Verifying only the command would leave the default path on unit tests alone.
#
# Reaching that path needs the bag ABSENT, which after Phase 1 it is not — so
# this arm clears it, then runs an ordinary deploy with no template change.
echo "==> Phase 1g: a plain deploy re-captures the baseline WITHOUT the plaintext (issue #1926)"

PRE_G_STATE=$(mktemp)
POST_G_STATE=$(mktemp)
aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" "${PRE_G_STATE}" --quiet

# ASSERT, do not assume, that the deploy captures a baseline at all: a silently
# empty bag would make every assertion below vacuous. `captureObservedState`
# defaults ON, and Phase 1f has just refreshed it, so absence here means the
# capture broke rather than that this fixture opted out.
G_LID=$(jq -r '.resources | to_entries[]
                 | select(.value.resourceType=="AWS::Lambda::Function")
                 | .key' "${PRE_G_STATE}" | head -1)
if [ -z "${G_LID}" ]; then
  echo "FAIL: no AWS::Lambda::Function record in state — Phase 1g cannot run" >&2
  exit 1
fi
G_HAD_OBSERVED=$(jq -r --arg lid "${G_LID}" \
  '.resources[$lid].observedProperties.Environment.Variables.DB_URL // empty' "${PRE_G_STATE}")
if [ -z "${G_HAD_OBSERVED}" ]; then
  echo "FAIL: the deploy captured no observedProperties.Environment.Variables.DB_URL for ${G_LID}" >&2
  echo "      (captureObservedState is ON by default; an empty bag makes this phase vacuous)" >&2
  exit 1
fi
echo "    OK: a baseline exists to re-capture (${G_LID})"

# Clear ONLY that resource's observed bag — the auto-refresh keys on its absence.
jq --arg lid "${G_LID}" 'del(.resources[$lid].observedProperties)' "${PRE_G_STATE}" > "${POST_G_STATE}"
if jq -e --arg lid "${G_LID}" 'has("resources") and (.resources[$lid] | has("observedProperties"))' \
     "${POST_G_STATE}" >/dev/null; then
  echo "FAIL: could not clear observedProperties for ${G_LID}" >&2
  exit 1
fi
aws s3 cp "${POST_G_STATE}" "s3://${STATE_BUCKET}/${STATE_KEY}" --quiet
rm -f "${PRE_G_STATE}" "${POST_G_STATE}"

# A PLAIN deploy: no CDKD_TEST_* mode, no template change. Every resource is
# NO_CHANGE, which is the point — an unchanged resource has no secrets map.
node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

G_STATE=$(node "${LOCAL_DIST}" state show "${STACK}" --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" --json 2>/dev/null)
G_OBSERVED=$(printf '%s' "${G_STATE}" \
  | jq -c --arg lid "${G_LID}" '.state.resources[$lid].observedProperties.Environment.Variables')
if [ -z "${G_OBSERVED}" ] || [ "${G_OBSERVED}" = "null" ]; then
  echo "FAIL: the plain deploy did NOT re-capture observedProperties for ${G_LID}" >&2
  echo "      (this phase cleared the bag; a deploy that leaves it empty proves nothing)" >&2
  exit 1
fi
echo "    OK: the plain deploy re-captured the baseline"

deploy_redaction_fail=0
G_DB_URL=$(printf '%s' "${G_OBSERVED}" | jq -r '.DB_URL // empty')
G_DSN_LITERAL=$(printf '%s' "${G_OBSERVED}" | jq -r '.DB_DSN_LITERAL // empty')
if [ "${G_DB_URL}" = "${EXPECTED_DB_URL_EXPR}" ]; then
  echo "    OK: re-captured DB_URL kept the EMBEDDED expression: ${G_DB_URL}"
else
  echo "FAIL: re-captured observed DB_URL is not the expected embedded expression: $(mask "${G_DB_URL}")" >&2
  deploy_redaction_fail=1
fi
# The literal embedded leaf on the EMPTY-map readback path. This is NOT a
# #2485 fence — with no map the span arm has no evidence and never fires; the
# spelling here comes from the same-generation POSITIONAL refusal
# (`refuseUncertifiedReadbackPositions`), which substitutes the source leaf
# whole, and it passes with or without the span arm. It is pinned as the
# invariant the arm must not break: the #2485 fences are Phase 1 (persist) and
# Phase 1e (rollback replay), where the map IS populated.
if [ "${G_DSN_LITERAL}" = "${EXPECTED_DB_DSN_LITERAL_EXPR}" ]; then
  echo "    OK: re-captured DB_DSN_LITERAL kept its embedded expression (empty-map positional invariant)"
else
  echo "FAIL: re-captured DB_DSN_LITERAL is not its embedded expression: $(mask "${G_DSN_LITERAL}")" >&2
  deploy_redaction_fail=1
fi
# The two-character twin on the same EMPTY-map readback path (issue #2516).
# Same invariant, not a #2516 fence: the resource is UNCHANGED this deploy, so
# there is no pair for the mark to pair with, and the spelling comes from the
# positional refusal substituting the source leaf whole. Its #2516 fences are
# Guard 3c (the CREATE deploy's own readback) and Phase 1e.
G_PORT_LITERAL=$(printf '%s' "${G_OBSERVED}" | jq -r '.DB_PORT_LITERAL // empty')
if [ "${G_PORT_LITERAL}" = "${EXPECTED_DB_PORT_LITERAL_EXPR}" ]; then
  echo "    OK: re-captured DB_PORT_LITERAL kept its embedded expression (empty-map positional invariant, two-character secret)"
else
  echo "FAIL: re-captured DB_PORT_LITERAL is not its embedded expression: $(mask "${G_PORT_LITERAL}")" >&2
  deploy_redaction_fail=1
fi
# The two intrinsic-source twins on the same EMPTY-map readback path (issue
# #2745). The readback is positioned against the record's own `properties`,
# where both already hold their expression STRING, so the positional refusal
# substitutes each whole exactly as it does the literal leaf above. Not a
# #2745 fence either; pinned so the invariant holds for the arm's own leaves
# (maintainer review of PR 3052).
G_PORT_SUB=$(printf '%s' "${G_OBSERVED}" | jq -r '.DB_PORT_SUB // empty')
G_PORT_JOIN=$(printf '%s' "${G_OBSERVED}" | jq -r '.DB_PORT_JOIN // empty')
for pair in "DB_PORT_SUB|${G_PORT_SUB}|${EXPECTED_DB_PORT_SUB_EXPR}" "DB_PORT_JOIN|${G_PORT_JOIN}|${EXPECTED_DB_PORT_JOIN_EXPR}"; do
  g_key="${pair%%|*}"; g_rest="${pair#*|}"; g_got="${g_rest%%|*}"; g_want="${g_rest#*|}"
  if [ "${g_got}" = "${g_want}" ]; then
    echo "    OK: re-captured ${g_key} kept its embedded expression (empty-map positional invariant, intrinsic source)"
  else
    echo "FAIL: re-captured ${g_key} is not its embedded expression: $(mask "${g_got}")" >&2
    deploy_redaction_fail=1
  fi
done

# CONTROL 1: the persisted bag must still be AWS's READBACK, not a copy of the
# record's own `properties`. This is the control that catches a blanket
# "substitute the source wherever it carries a reference" regression, and it
# works because source and bag genuinely DIFFER here: the template sets only
# Code / Environment / Handler / Role / Runtime / Timeout, so `FunctionName` and
# `MemorySize` exist ONLY on the AWS side. A take-source-wholesale bug drops
# them; a mask/drop bug mangles them.
#
# The SSM_VALUE control below cannot do this job on its own, and the review was
# right about why: that leaf is stored RESOLVED, so `source === bag` there and a
# take-source bug writes back the identical string.
G_FN_NAME=$(printf '%s' "${G_STATE}" \
  | jq -r --arg lid "${G_LID}" '.state.resources[$lid].observedProperties.FunctionName // empty')
G_MEM=$(printf '%s' "${G_STATE}" \
  | jq -r --arg lid "${G_LID}" '.state.resources[$lid].observedProperties.MemorySize // empty')
if [ "${G_FN_NAME}" = "${FN_NAME}" ] && [ -n "${G_MEM}" ]; then
  echo "    OK: the persisted bag is AWS's readback (carries FunctionName + MemorySize, which the template never sets)"
else
  echo "FAIL: the re-captured bag lost AWS-only keys — FunctionName='${G_FN_NAME}' (want '${FN_NAME}'), MemorySize='${G_MEM}'" >&2
  echo "      (a bag missing keys the template never set is the record's own properties, not a readback)" >&2
  deploy_redaction_fail=1
fi

# CONTROL 2: a PUBLIC ssm String must still be RESOLVED — this one catches a
# mask/drop regression at a leaf whose correct answer is the plaintext.
G_SSM=$(printf '%s' "${G_OBSERVED}" | jq -r '.SSM_VALUE // empty')
if [ "${G_SSM}" = "${EXPECTED_SSM}" ]; then
  echo "    OK: re-captured SSM_VALUE stayed RESOLVED (public config is not redacted)"
else
  echo "FAIL: re-captured SSM_VALUE should be the resolved '${EXPECTED_SSM}', got $(mask "${G_SSM}")" >&2
  deploy_redaction_fail=1
fi

# CONTROL 3: the mixed leaf carrying a PUBLIC ssm reference keeps AWS's value.
#
# LABELLED AS A SANITY CONTROL, NOT AS ISSUE #2036 COVERAGE, and the distinction
# was measured: this arm passes IDENTICALLY on `origin/main`. An earlier revision
# claimed it as the #2036 closure and said the failure form "means the public
# verdict was not consulted". Both were wrong for the same upstream reason Phase
# 1f's arm was: `properties` holds PUBLIC_URL RESOLVED (issue #1901), so the
# POSITION SOURCE carries no reference, `refuseUncertifiedReadbackPositions`
# never reaches its mixed-leaf arm, and the readback passes straight through.
#
# What it DOES still catch is a mask/drop regression at a leaf whose correct
# answer is the plaintext, on the DEPLOY path rather than the command path —
# worth keeping, worth not overselling.
#
# Issue #2036's closure is exercised in Phases 1f3 (refresh-observed) and 1f4
# (drift --accept), on stamped sources that genuinely carry the expression. This
# deploy-path site is not one of them: the unchanged resource's persist receives
# a fresh map with no type proof, and a properties-borne public expression makes
# the resource read as CHANGED anyway (issue #2425).
G_PUBLIC_URL=$(printf '%s' "${G_OBSERVED}" | jq -r '.PUBLIC_URL // empty')
if [ "${G_PUBLIC_URL}" = "${EXPECTED_PUBLIC_URL}" ]; then
  echo "    OK: re-captured PUBLIC_URL kept the RESOLVED public value (sanity control, not #2036 coverage)"
else
  echo "FAIL: re-captured PUBLIC_URL should be '${EXPECTED_PUBLIC_URL}', got $(mask "${G_PUBLIC_URL}")" >&2
  deploy_redaction_fail=1
fi

# ...and its SECRET twin on the same deploy, which is what stops the arm above
# from being satisfied by a blanket "keep the readback for every mixed leaf"
# regression. Same shape, same empty map, opposite answer.
G_SECURE_COPY=$(printf '%s' "${G_OBSERVED}" | jq -r '.SSM_SECURE_COPY // empty')
if [ "${G_SECURE_COPY}" = "${EXPECTED_SECURE_EXPR}" ]; then
  echo "    OK: re-captured SSM_SECURE_COPY still holds the expression (the SecureString twin)"
else
  echo "FAIL: re-captured SSM_SECURE_COPY should be '${EXPECTED_SECURE_EXPR}', got $(mask "${G_SECURE_COPY}")" >&2
  deploy_redaction_fail=1
fi

# ...and the properties half, unchanged by this deploy, so a regression that
# rewrote `properties` instead of `observedProperties` cannot hide.
G_PROPS_DB_URL=$(printf '%s' "${G_STATE}" \
  | jq -r --arg lid "${G_LID}" '.state.resources[$lid].properties.Environment.Variables.DB_URL // empty')
case "${G_PROPS_DB_URL}" in
  'postgres://app-svc:{{resolve:ssm:'*'@db.'*'.internal:5432/app')
    echo "    OK: properties DB_URL still holds the embedded expression" ;;
  *) echo "FAIL: properties DB_URL is not the embedded expression: $(mask "${G_PROPS_DB_URL}")" >&2
     deploy_redaction_fail=1 ;;
esac

# WHOLE-DOCUMENT, not just the key. The SecureString's decrypted value has no
# legitimate home anywhere in state — unlike the secret's own `SecretString`,
# which the DynRefSecret resource genuinely holds (the reason Guard 5 scopes ITS
# password grep to the Lambda's env). That is why the MIXED leaf was built on
# the SecureString: it makes this assertion available.
if grep -qF "${EXPECTED_SECURE}" <<< "${G_STATE}"; then
  echo "FAIL: a plain deploy persisted the decrypted SecureString into state (#1926)" >&2
  deploy_redaction_fail=1
else
  echo "    OK: the decrypted SecureString is absent from the WHOLE state document"
fi

if [ "${deploy_redaction_fail}" -ne 0 ]; then
  echo "FAIL: default-deploy redaction assertions failed" >&2
  exit 1
fi

# --- Phase 2: removal redeploy, values retained (issues #1160, #5004) ---
echo "==> Phase 2: re-deploy dropping Description + KmsKeyId (must be RETAINED, issue #5004)"
CDKD_TEST_REMOVAL=true node "${LOCAL_DIST}" deploy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

# Real CloudFormation KEEPS both on removal (issue #5004 A/B), and
# UpdateSecret merges absent fields, so cdkd must send no reset: DescribeSecret
# still reports the baseline Description and KmsKeyId asserted in Assertion 1b.
DESC_P2=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'Description' --output text)
KMS_P2=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
  --region "${REGION}" --query 'KmsKeyId' --output text)
if [ "${DESC_P2}" != "${DESC_P1}" ] || [ "${KMS_P2}" != "${KMS_P1}" ]; then
  echo "FAIL: expected Description/KmsKeyId RETAINED ('${DESC_P1}' / '${KMS_P1}') after removal redeploy (CloudFormation keeps them, issue #5004), got '${DESC_P2}' / '${KMS_P2}'" >&2
  exit 1
fi
echo "    OK: Description + KmsKeyId retained on AWS after removal (CloudFormation parity)"

# --- Phase 3: destroy -------------------------------------------------
echo "==> Phase 3: destroy"
node "${LOCAL_DIST}" destroy "${STACK}" \
  --state-bucket "${STATE_BUCKET}" \
  --region "${REGION}" \
  --yes

assert_gone "consumer Lambda '${FN_NAME}' still exists after destroy" aws lambda get-function-configuration --function-name "${FN_NAME}" --region "${REGION}"
echo "    OK: consumer Lambda is gone"
assert_gone "Kinesis stream '${PIN_STREAM_NAME}' (go-to-k/cdkd#5063) still exists after destroy" aws kinesis describe-stream-summary --stream-name "${PIN_STREAM_NAME}" --region "${REGION}"
echo "    OK: the #5063 Kinesis stream is gone"

# cdkd's secret provider deletes with ForceDeleteWithoutRecovery
# (src/provisioning/providers/secretsmanager-secret/delete.ts), but Secrets
# Manager finishes that deletion asynchronously: right after destroy,
# describe-secret can still return the secret with a non-empty DeletedDate.
# Therefore "deleted" (DeletedDate set) is a PASS; only a secret that is still
# ACTIVE with no DeletedDate is a real failure.
if gone_probe aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" --region "${REGION}"; then
  SECRET_DELETED_DATE="GONE"
elif ! SECRET_DELETED_DATE=$(aws secretsmanager describe-secret --secret-id "${SECRET_NAME}" \
    --region "${REGION}" --query 'DeletedDate' --output text 2>&1); then
  # TOCTOU: the secret can vanish between gone_probe and this requery.
  grep -qiE 'not ?found|no ?such|does ?not ?exist|non ?existent|\(404' <<< "${SECRET_DELETED_DATE}" \
    && SECRET_DELETED_DATE="GONE" \
    || { echo "FAIL: describe-secret requery undetermined: ${SECRET_DELETED_DATE}" >&2; exit 1; }
fi
if [ "${SECRET_DELETED_DATE}" = "GONE" ]; then
  echo "    OK: secret is gone (describe-secret reports it no longer exists)"
elif [ -n "${SECRET_DELETED_DATE}" ] && [ "${SECRET_DELETED_DATE}" != "None" ]; then
  echo "    OK: secret is scheduled for deletion (DeletedDate=${SECRET_DELETED_DATE}) - SecretsManager recovery-window semantics"
else
  echo "FAIL: secret '${SECRET_NAME}' still ACTIVE after destroy (no DeletedDate set)" >&2
  exit 1
fi

assert_gone "SSM parameter '${PARAM_NAME}' still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}" --region "${REGION}"
assert_gone "SSM parameter '${PARAM_NAME}-mixed' (issue #2036 Phase 1f4) still exists after destroy" aws ssm get-parameter --name "${PARAM_NAME}-mixed" --region "${REGION}"
echo "    OK: SSM parameter is gone"

# The SecureString parameter is NOT in the stack (this script created it), so
# destroy must have left it alone — deleting a resource cdkd does not manage
# would be the real failure here. Then remove it ourselves and prove it is gone,
# so the run ends with no orphan (the cleanup trap is a backstop, not the proof).
if gone_probe aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}"; then
  echo "FAIL: destroy deleted the out-of-band SecureString parameter '${SECURE_PARAM_NAME}' — cdkd must not touch a resource it does not manage" >&2
  exit 1
fi
echo "    OK: destroy left the unmanaged SecureString parameter intact"
aws ssm delete-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}" >/dev/null
assert_gone "out-of-band SecureString parameter '${SECURE_PARAM_NAME}' still exists after its explicit delete" aws ssm get-parameter --name "${SECURE_PARAM_NAME}" --region "${REGION}"
# Issue #4166: the password-named parameter, deleted and proven gone the same
# way. Not through `gone_probe`, which prints the command and AWS's text on an
# undetermined answer, and both name the parameter. `get-parameters` answers a
# missing name with an empty `Parameters` list rather than an error, so the
# count alone settles it and nothing that names the parameter is printed.
if ! NAMED_OUT=$(aws ssm delete-parameter --name "${SECRET_NAMED_PARAM_PREFIX}${EXPECTED_PASSWORD}" --region "${REGION}" 2>&1); then
  echo "FAIL: could not delete the password-named SecureString parameter (issue #4166)" >&2
  diag_output "${NAMED_OUT}"
  exit 1
fi
if ! NAMED_LEFT=$(aws ssm get-parameters --names "${SECRET_NAMED_PARAM_PREFIX}${EXPECTED_PASSWORD}" --region "${REGION}" \
  --query 'length(Parameters)' --output text 2>&1); then
  echo "FAIL: could not probe whether the password-named SecureString parameter is gone (issue #4166)" >&2
  diag_output "${NAMED_LEFT}"
  exit 1
fi
if [ "${NAMED_LEFT}" != "0" ]; then
  echo "FAIL: the password-named SecureString parameter still exists after its explicit delete (issue #4166)" >&2
  exit 1
fi
echo "    OK: out-of-band SecureString parameter is gone"

assert_gone "state file s3://${STATE_BUCKET}/${STATE_KEY} still exists after destroy" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "    OK: state file is gone"

# --- Teardown + VERSION sweep, ON THE SUCCESS PATH -------------------------
# "state file is gone" above is a head-object on the CURRENT object, and that
# is exactly the assertion that let issue #2096 stand: the bucket is VERSIONED,
# so it was green while 304 versions of this key still carried
# cdkd-known-pw-123. The sweep therefore runs HERE, on the normal path, and not
# only in `cleanup` -- a fixture that disarms its trap on success never runs a
# trap-only cleanup, which is how a sibling key reached 30 versions on
# 2026-08-19. `cleanup` is invoked explicitly first (it force-deletes the
# secret and drops the state/lock objects), then the trap is disarmed so
# nothing can write a new delete marker after the count is taken.
echo "==> Final teardown + state-version sweep"
cleanup
trap - EXIT INT TERM
s3_purge_prefix_versions "${STATE_BUCKET}" "${STATE_PREFIX}" all || true
s3_assert_versions_swept "${STATE_BUCKET}" "${STATE_PREFIX}" "secrets-dynamic-ref state teardown"

echo ""
echo "==> secrets-dynamic-ref test passed (dynamic references resolved correctly + clean destroy + zero surviving state versions)"
