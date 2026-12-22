# Source this in a fixture that creates an AWS::SCN::Instance and defines gone_probe. The service creates
# two versioned buckets with an instance and leaves them behind when it is deleted, also under
# CloudFormation (measured).

supply_chain_buckets() { # instance id
  [[ "$1" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || return 1
  printf '%s\n' "aws-supply-chain-accesslogs$1" "aws-supply-chain-data-$1"
}
supply_chain_instance_id() { # instance name, region; for a deploy that failed before its state was read
  aws supplychain list-instances --region "$2" --output json |
    jq -r --arg n "$1" '.instances[]? | select(.instanceName == $n) | .instanceId'
}
supply_chain_instance_gone() { # instance id, region; a failed listing proves nothing
  local listed
  listed="$(aws supplychain list-instances --region "$2" --output json)" || return 1
  jq -e --arg i "$1" '.instances | type == "array" and (any(.[]; .instanceId == $i and .state != "Deleted") | not)' \
    <<<"${listed}" >/dev/null
}
supply_chain_delete_buckets() { # instance id, region; deletes nothing while the instance exists
  local bucket batch names gone=false region="$2"
  names="$(supply_chain_buckets "$1")" || { echo "WARN: no Supply Chain instance id: '$1'" >&2; return 1; }
  for _ in $(seq 1 60); do
    if supply_chain_instance_gone "$1" "${region}"; then gone=true && break; fi
    sleep 5
  done
  [ "${gone}" = true ] || { echo "WARN: the instance $1 is not proven gone; kept its buckets" >&2; return 1; }
  for bucket in ${names}; do
    # An access log can still arrive between the emptying and the delete.
    for _ in $(seq 1 12); do
      if (gone_probe aws s3api head-bucket --bucket "${bucket}" --region "${region}"); then continue 2; fi
      for _ in $(seq 1 20); do
        batch="$(aws s3api list-object-versions --bucket "${bucket}" --region "${region}" --max-items 500 --output json |
          jq -ce '[(.Versions // [])[], (.DeleteMarkers // [])[] | {Key, VersionId}] | select(length > 0) | {Objects: ., Quiet: true}')" || break
        aws s3api delete-objects --bucket "${bucket}" --region "${region}" --delete "${batch}" >/dev/null || break
      done
      aws s3api delete-bucket --bucket "${bucket}" --region "${region}" || sleep 5
    done
    echo "WARN: the bucket ${bucket} may still exist" >&2
  done
}
supply_chain_assert_buckets_gone() { # instance id, region
  local bucket names gone region="$2"
  names="$(supply_chain_buckets "$1")" || { echo "FAIL: no Supply Chain instance id: '$1'" >&2; exit 1; }
  for bucket in ${names}; do
    # A deleted bucket can show once more for a moment, so one read that finds it proves nothing.
    gone=false
    for _ in $(seq 1 12); do
      if gone_probe aws s3api head-bucket --bucket "${bucket}" --region "${region}"; then gone=true && break; fi
      sleep 5
    done
    [ "${gone}" = true ] || { echo "FAIL: bucket ${bucket} still exists" >&2; exit 1; }
  done
}
