# Unset means the staged flag has not reached the machine, so it cannot prove a target.
MANAGED_FEEDBACK_STATE_COMMAND="bun -e 'const v = process.env.POSTIL_REVIEW_FEEDBACK_ENABLED; process.stdout.write(v === undefined ? \"unset\" : v === \"0\" ? \"off\" : v === \"1\" ? \"on\" : \"other\")'"

# Only the web process declares health checks in fly.toml.
managed_runtime_health_failures() {
  jq -e 'all(.[] | select(.config.metadata.fly_platform_version == "v2");
    .state == "started" and .host_status == "ok" and
    (if .config.metadata.fly_process_group == "web"
      then ((.checks // [] | length) > 0 and all(.checks[]?; .status == "passing"))
      else true end)
  )' >/dev/null 2>/dev/null
}

report_managed_runtime_health() {
  local failures
  failures=$(jq -r '
    [.[] | select(.config.metadata.fly_platform_version == "v2") | . as $machine |
      .config.metadata.fly_process_group as $group |
      (if .state != "started" then "state" else empty end),
      (if .host_status != "ok" then "host_status" else empty end),
      (if $group == "web" and ((.checks // [] | length) == 0)
        then "checks.length" else empty end),
      (if $group == "web" and any(.checks[]?; .status != "passing")
        then "checks.status" else empty end) |
      {group: $group, field: ., id: $machine.id}] |
    group_by([.group, .field])[] |
    "::error::Managed group \(.[0].group) field \(.[0].field) failed on machines: \(map(.id) | join(" "))."
  ' 2>/dev/null) || {
    echo '::error::Managed runtime health evaluation failed.' >&2
    return 1
  }
  [[ -z "$failures" ]] || { printf '%s\n' "$failures" >&2; return 1; }
}

# Reuse the latest fleet snapshot and refresh it while checks settle.
wait_for_managed_runtime_health() {
  local budget="${1-}" deadline remaining status limit
  if [[ ! "$budget" =~ ^(0|[1-9][0-9]*)$ ]] || (( ${#budget} > 3 )) || (( budget > 120 )); then
    echo '::error::MANAGED_RUNTIME_HEALTH_SECONDS must be a canonical decimal integer from 0 to 120 seconds.' >&2
    return 1
  fi
  deadline=$((SECONDS + budget))
  while :; do
    if managed_runtime_health_failures <<<"$machines"; then
      return 0
    else
      status=$?
    fi
    if (( status != 1 )); then
      echo '::error::Managed runtime health evaluation failed.' >&2
      return 1
    fi
    remaining=$((deadline - SECONDS))
    # Keep at least one second for a read instead of sleeping to the deadline.
    (( remaining > 1 )) || break
    sleep "$((remaining > 5 ? 5 : remaining - 1))"
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || break
    limit=$((remaining < 15 ? remaining : 15))
    export -f read_deploy_machines
    if ! machines=$(timeout "${limit}s" bash -c 'read_deploy_machines active' 2> >(classify_managed_runtime_error >&2)); then
      echo '::error::Managed runtime health fleet read failed.' >&2
      return 1
    fi
  done
  # A failure verdict always uses one final fresh snapshot, even at zero budget.
  export -f read_deploy_machines
  if ! machines=$(timeout 15s bash -c 'read_deploy_machines active' 2> >(classify_managed_runtime_error >&2)); then
    echo '::error::Managed runtime health fleet read failed.' >&2
    return 1
  fi
  if managed_runtime_health_failures <<<"$machines"; then
    return 0
  else
    status=$?
  fi
  if (( status != 1 )); then
    echo '::error::Managed runtime health evaluation failed.' >&2
    return 1
  fi
  report_managed_runtime_health <<<"$machines"
  return 1
}

# Probe unresolved machines concurrently so one round costs at most 15 seconds.
wait_for_managed_runtime() {
  local budget="${1-${MANAGED_RUNTIME_READINESS_SECONDS-90}}"
  shift
  if [[ ! "$budget" =~ ^[1-9][0-9]*$ ]] || (( ${#budget} > 3 )) || (( budget > 120 )) || (( $# == 0 )); then
    echo '::error::MANAGED_RUNTIME_READINESS_SECONDS must be a canonical decimal integer from 1 to 120 seconds; machine IDs are required.' >&2
    return 1
  fi
  local deadline=$((SECONDS + budget)) remaining limit id output status index
  local -a pending=("$@") pids=() retry=()
  while (( ${#pending[@]} > 0 && SECONDS < deadline )); do
    pids=()
    for id in "${pending[@]}"; do
      remaining=$((deadline - SECONDS))
      (( remaining > 0 )) || break
      limit=$((remaining < 15 ? remaining : 15))
      (
        if output=$(timeout "${limit}s" flyctl machine exec "$id" true --app postil-web --timeout 15 2> >(classify_managed_runtime_error >&2)); then
          exit 0
        else
          status=$?
        fi
        printf '%s\n' "$output" | classify_managed_runtime_error >&2
        exit "$status"
      ) &
      pids+=("$!")
    done
    retry=()
    for ((index=0; index<${#pending[@]}; index++)); do
      if [[ -z "${pids[index]:-}" ]] || ! wait "${pids[index]}"; then
        retry+=("${pending[index]}")
      fi
    done
    pending=("${retry[@]}")
    (( ${#pending[@]} > 0 )) || return 0
    remaining=$((deadline - SECONDS))
    if (( remaining > 0 )); then sleep "$((remaining < 5 ? remaining : 5))"; fi
  done
  printf '::error::Runtime readiness expired; machines never accepted exec: %s.\n' "${pending[*]}" >&2
  return 1
}

# Provider text stays in the pipe; only fixed categories and terms are emitted.
classify_managed_runtime_error() {
  awk '
      {
        line = tolower($0)
        if (line ~ /error|failed|failure|timeout|deadline|denied|unauthorized|forbidden/) seen = 1
        if (line ~ /unauthorized|forbidden|permission denied|authentication/) auth = 1
        if (line ~ /timeout|timed out|deadline exceeded/) deadline = 1
        if (line ~ /connection refused|connection reset|dial tcp|no route|network unreachable/) connection = 1
        if (line ~ /(^|[^a-z])(not ready|starting|lease|capacity|unavailable|try again)([^a-z]|$)/) { readiness = 1; seen = 1 }
        if (line ~ /exit code|non-zero exit|executable.*not found/) remote = 1
        count = split("agent api argument attach body busy canceled command decode deserialize directory empty eof exec executable exit file flag gateway handshake internal invalid json lease limit locked machine malformed marshal missing network parameter process protocol proxy rate request response rpc server service socket started starting status stdin stopped stopping syntax terminal token tty unavailable unexpected unknown unmarshal unsupported version websocket", allowed, " ")
        for (i = 1; i <= count; i++) {
          if (line ~ ("(^|[^a-z])" allowed[i] "([^a-z]|$)")) terms[allowed[i]] = 1
        }
      }
      END {
        if (seen) {
          printf "Runtime probe failure category: %s.\n", \
            auth ? "authentication" : deadline ? "timeout" : connection ? "connectivity" : readiness ? "starting" : remote ? "remote-execution" : "unknown"
          printf "Runtime probe diagnostic terms:"
          for (i = 1; i <= count; i++) if (terms[allowed[i]]) printf " %s", allowed[i]
          printf ".\n"
        }
      }
  '
}

# Read-only transport retries leave successful output validation to the caller.
probe_managed_runtime() {
  local attempt status output remaining
  local -a bounded=()
  if [[ ${MANAGED_RUNTIME_PROBE_DEADLINE+x} ]]; then
    if [[ ! "$MANAGED_RUNTIME_PROBE_DEADLINE" =~ ^(0|[1-9][0-9]*)$ ]] ||
      (( ${#MANAGED_RUNTIME_PROBE_DEADLINE} > 19 )) ||
      { (( ${#MANAGED_RUNTIME_PROBE_DEADLINE} == 19 )) && [[ "$MANAGED_RUNTIME_PROBE_DEADLINE" > 9223372036854775807 ]]; }; then
      echo '::error::MANAGED_RUNTIME_PROBE_DEADLINE must be a canonical decimal integer from 0 to 9223372036854775807 seconds.' >&2
      return 1
    fi
  fi
  for attempt in 1 2 3; do
    if [[ -n "${MANAGED_RUNTIME_PROBE_DEADLINE:-}" ]]; then
      remaining=$((MANAGED_RUNTIME_PROBE_DEADLINE - SECONDS))
      (( remaining > 0 )) || { echo '::error::Managed runtime verification budget expired.' >&2; return 1; }
      bounded=(timeout "${remaining}s")
    fi
    if output=$(
      "${bounded[@]}" flyctl machine exec "$1" "$2" --app postil-web --timeout 15 2> >(classify_managed_runtime_error >&2)
      status=$?
      wait
      exit "$status"
    ); then
      printf '%s' "$output"
      return 0
    else
      status=$?
    fi
    # Some CLI failures put diagnostics on stdout instead of stderr.
    printf '%s\n' "$output" | classify_managed_runtime_error >&2
    printf 'Runtime probe transport failed (attempt %s/3, exit %s).\n' "$attempt" "$status" >&2
    if (( attempt < 3 )); then
      sleep 2
    fi
  done
  return "$status"
}
