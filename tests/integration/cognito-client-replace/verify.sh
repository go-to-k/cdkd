#!/usr/bin/env bash
# go-to-k/cdkd#9536: AWS keys an identity pool's role mappings by the provider, not by the
# template's key. go-to-k/cdkd#9537: replacing a type that holds no data needs no flag.
# go-to-k/cdkd#9715: a changed token validity travels with its declared unit.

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
fail() { echo "FAIL: $*" >&2; exit 1; }

cd "$(dirname "$0")"

STACK="CdkdCognitoClientReplaceExample"
REGION="${AWS_REGION:-us-east-1}"
STATE_KEY="cdkd/${STACK}/${REGION}/state.json"
LOCAL_DIST="${PWD}/../../../dist/cli.js"

cleanup() {
  echo "==> Cleanup"
  set +eu
  [ -f "${LOCAL_DIST}" ] && node "${LOCAL_DIST}" state destroy "${STACK}" --state-bucket "${STATE_BUCKET:-}" --region "${REGION}" --stack-region "${REGION}" --yes >/dev/null 2>&1
  if [ -n "${STATE_BUCKET:-}" ]; then
    aws s3 rm "s3://${STATE_BUCKET}/cdkd/${STACK}/${REGION}/lock.json" >/dev/null 2>&1
  fi
  set -eu
}
trap cleanup EXIT
trap '(exit 130); cleanup; exit 130' INT
trap '(exit 143); cleanup; exit 143' TERM

[ -z "${STATE_BUCKET:-}" ] && fail "STATE_BUCKET required"
[ -f "${LOCAL_DIST}" ] || fail "build dist first"
[ -d node_modules ] || npm install
echo "==> Pre-run cleanup"; cleanup

ARGS=(--state-bucket "${STATE_BUCKET}" --region "${REGION}")
STATE_ARGS=(--state-bucket "${STATE_BUCKET}" --stack-region "${REGION}")
state() { aws s3 cp "s3://${STATE_BUCKET}/${STATE_KEY}" - ; }
physical() { state | jq -er --arg id "$1" '.resources[$id].physicalId'; }
mappings() { aws cognito-identity get-identity-pool-roles --region "${REGION}" --identity-pool-id "${POOL_ID}" --query RoleMappings --output json; }
drift() { # usage: drift <expected rc> <log text or ''> [flags...]
  local want="$1" text="$2" rc=0 out
  shift 2
  out="$(node "${LOCAL_DIST}" drift "${STACK}" "${STATE_ARGS[@]}" "$@" 2>&1)" || rc=$?
  printf '%s\n' "${out}"
  [ "${rc}" -eq "${want}" ] || fail "drift $* exited ${rc}, expected ${want}"
  [ -z "${text}" ] || grep -qF -- "${text}" <<<"${out}" || fail "drift $* does not print: ${text}"
}
set_resolution() { # by hand: the mapping under AWS's own key
  local provider="$1" resolution="$2" role
  role="$(aws cognito-identity get-identity-pool-roles --region "${REGION}" --identity-pool-id "${POOL_ID}" --query Roles.authenticated --output text)" || return 1
  aws cognito-identity set-identity-pool-roles --region "${REGION}" --identity-pool-id "${POOL_ID}" \
    --roles "authenticated=${role}" \
    --role-mappings "$(jq -nc --arg p "${provider}" --arg r "${resolution}" '{($p): {Type: "Token", AmbiguousRoleResolution: $r}}')"
}

echo "==> Phase 1: deploy without a drift baseline"
env -u CDKD_TEST_UPDATE node "${LOCAL_DIST}" deploy "${STACK}" "${ARGS[@]}" --no-capture-observed-state --yes
POOL_ID="$(physical Identities)"
PROVIDER="$(mappings | jq -r 'keys[0]')"
[[ "${PROVIDER}" == cognito-idp.* ]] || fail "premise: AWS keys the mapping by ${PROVIDER}"
[ "$(state | jq '.resources.Roles | has("observedProperties")')" = "false" ] || fail "premise: a baseline was captured"

echo "==> Phase 2: the mapping is not drift (#9536)"
drift 0 ""

echo "==> Phase 3: a hand change of the mapping is reported and reverted"
set_resolution "${PROVIDER}" Deny
drift 1 "RoleMappings.web.AmbiguousRoleResolution"
drift 0 "1 reverted" --revert --yes
[ "$(mappings | jq -c '[to_entries[] | [.key, .value.AmbiguousRoleResolution]]')" = "[[\"${PROVIDER}\",\"AuthenticatedRole\"]]" ] || fail "the revert left $(mappings)"
drift 0 ""

# The call resets what it does not name, so it repeats the OAuth settings.
echo "==> Phase 3b: by hand, the token client counts its access token in hours (#9715)"
TOKENS="$(state | jq -er '.resources | to_entries[] | select(.key | startswith("UsersTokens")) | .value.physicalId')"
token_lifetime() { aws cognito-idp describe-user-pool-client --region "${REGION}" --user-pool-id "${TOKENS%|*}" --client-id "${TOKENS##*|}" --output json | jq -c '.UserPoolClient | [.AccessTokenValidity, .TokenValidityUnits.AccessToken]'; }
[ "$(token_lifetime)" = '[30,"minutes"]' ] || fail "premise: the token client holds $(token_lifetime)"
aws cognito-idp update-user-pool-client --region "${REGION}" --user-pool-id "${TOKENS%|*}" --client-id "${TOKENS##*|}" \
  --access-token-validity 2 --token-validity-units AccessToken=hours --allowed-o-auth-flows-user-pool-client \
  --allowed-o-auth-flows implicit code --callback-urls https://example.com --supported-identity-providers COGNITO \
  --allowed-o-auth-scopes profile phone email openid aws.cognito.signin.user.admin >/dev/null
[ "$(token_lifetime)" = '[2,"hours"]' ] || fail "premise: the hand change left $(token_lifetime)"

echo "==> Phase 4: three replacements that lose nothing need no flag (#9537)"
CLIENT="$(physical UsersWebA39D1A70)"
OLD_GROUP="$(physical CacheParameters)"
CDKD_TEST_UPDATE=true node "${LOCAL_DIST}" deploy "${STACK}" "${ARGS[@]}" --yes
[ "$(token_lifetime)" = '[45,"minutes"]' ] || fail "#9715: the deploy left the token client at $(token_lifetime)"
NEW_CLIENT="$(physical UsersWebA39D1A70)"
[ "${NEW_CLIENT}" != "${CLIENT}" ] || fail "the client was not replaced"
[ "$(mappings | jq -r 'keys | join(",")')" = "${PROVIDER%:*}:${NEW_CLIENT##*|}" ] || fail "the mapping does not follow the new client: $(mappings)"
assert_gone "the old client still exists" aws cognito-idp describe-user-pool-client --region "${REGION}" --user-pool-id "${CLIENT%|*}" --client-id "${CLIENT##*|}"
GROUP="$(physical CacheParameters)"
[ "$(aws elasticache describe-cache-parameter-groups --region "${REGION}" --cache-parameter-group-name "${GROUP}" --query 'CacheParameterGroups[0].CacheParameterGroupFamily' --output text)" = "valkey8" ] || fail "the parameter group kept its family"
[[ "$(physical GuardrailVersion)" == *"|2" ]] || fail "no second guardrail version"
assert_gone "the old parameter group still exists" aws elasticache describe-cache-parameter-groups --region "${REGION}" --cache-parameter-group-name "${OLD_GROUP}"
drift 0 ""

echo "==> Phase 5: a hand change is reverted with a recorded baseline too"
[ "$(state | jq '.resources.Roles | has("observedProperties")')" = "true" ] || fail "premise: no baseline was captured"
PROVIDER="$(mappings | jq -r 'keys[0]')"
set_resolution "${PROVIDER}" Deny
drift 1 "AmbiguousRoleResolution"
drift 0 "1 reverted" --revert --yes
[ "$(mappings | jq -c '[to_entries[] | [.key, .value.AmbiguousRoleResolution]]')" = "[[\"${PROVIDER}\",\"AuthenticatedRole\"]]" ] || fail "the revert left $(mappings)"
drift 0 ""

echo "==> Phase 6: destroy"
USERS="$(physical Users0A0EEA89)"
GUARDRAIL="$(physical Guardrail)"
ROLE="$(physical Authenticated233B8AAC)"
node "${LOCAL_DIST}" destroy "${STACK}" "${ARGS[@]}" --force
assert_gone "identity pool ${POOL_ID} still exists" aws cognito-identity describe-identity-pool --region "${REGION}" --identity-pool-id "${POOL_ID}"
assert_gone "user pool ${USERS} still exists" aws cognito-idp describe-user-pool --region "${REGION}" --user-pool-id "${USERS}"
assert_gone "guardrail still exists" aws bedrock get-guardrail --region "${REGION}" --guardrail-identifier "${GUARDRAIL}"
assert_gone "role ${ROLE} still exists" aws iam get-role --role-name "${ROLE}"
assert_gone "parameter group ${GROUP} still exists" aws elasticache describe-cache-parameter-groups --region "${REGION}" --cache-parameter-group-name "${GROUP}"
assert_gone "state remains" aws s3api head-object --bucket "${STATE_BUCKET}" --key "${STATE_KEY}"
echo "[verify] PASS — cognito-client-replace"
