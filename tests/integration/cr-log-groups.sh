# Keep a flat file (a directory counts as a fixture). CloudFormation-named Lambdas cut the stack
# name to 25 chars: also sweep ${STACK:0:25} if unique.
sweep_stack_lambda_log_groups() {
  (
    set +eu
    # In a UTF-8 locale bash's `[a-z]` can match upper-case, which would let the guards below
    # accept `US-east-1`.
    LC_ALL=C
    stack="$1"
    region="$2"
    case "${stack}" in
      [A-Za-z]???*) ;;
      *)
        echo "    WARN: teardown sweep refused a stack scope shorter than 4 characters: '${stack:-<empty>}'" >&2
        exit 0
        ;;
    esac
    # A `<stack>-` that starts `capacity-provider/` would widen the first prefix to every capacity
    # provider's log groups.
    case "capacity-provider/" in
      "${stack}-"*)
        echo "    WARN: teardown sweep refused a stack scope that is the capacity-provider log group family: '${stack}'" >&2
        exit 0
        ;;
    esac
    case "${stack}" in
      [Cc]apacity-[Pp]rovider*)
        echo "    WARN: teardown sweep refused a stack scope that is the capacity-provider log group family: '${stack}'" >&2
        exit 0
        ;;
    esac
    case "${stack}" in
      *[!A-Za-z0-9-]*)
        echo "    WARN: teardown sweep refused a stack scope with a character outside [A-Za-z0-9-]: '${stack}'" >&2
        exit 0
        ;;
    esac
    case "${region}" in
      [a-z][a-z]-?*-[0-9] | [a-z][a-z]-?*-[0-9][0-9]) ;;
      *)
        echo "    WARN: teardown sweep refused a region that is not an AWS region code: '${region:-<empty>}'" >&2
        exit 0
        ;;
    esac
    case "${region}" in
      *[!a-z0-9-]*)
        echo "    WARN: teardown sweep refused a region with a character outside [a-z0-9-]: '${region}'" >&2
        exit 0
        ;;
    esac

    for prefix in "/aws/lambda/${stack}-" "/aws/lambda/capacity-provider/${stack}-"; do
      if ! names=$(aws logs describe-log-groups --log-group-name-prefix "${prefix}" --region "${region}" \
        --query 'logGroups[].logGroupName' --output text 2>/dev/null); then
        echo "    WARN: could not list Lambda log groups under ${prefix} in ${region}; nothing swept" >&2
        continue
      fi
      deleted=0
      for lg in ${names}; do
        case "${lg}" in
          "${prefix}"?*) ;;
          *) continue ;;
        esac
        if aws logs delete-log-group --log-group-name "${lg}" --region "${region}" >/dev/null 2>&1; then
          deleted=$((deleted + 1))
        fi
      done
      echo "    swept ${deleted} Lambda log group(s) under ${prefix}"
    done
  )
}

if [ "${BASH_SOURCE[0]:-}" = "${0}" ]; then
  if [ "$#" -lt 2 ]; then
    echo "usage: bash tests/integration/cr-log-groups.sh <region> <stack> [<stack>...]" >&2
    exit 2
  fi
  sweep_region="$1"
  shift
  for sweep_stack in "$@"; do
    sweep_stack_lambda_log_groups "${sweep_stack}" "${sweep_region}"
  done
fi
