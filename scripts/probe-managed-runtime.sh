# Provider text stays in the pipe; only fixed categories and terms are emitted.
classify_managed_runtime_error() {
  awk '
      {
        line = tolower($0)
        if (line ~ /error|failed|failure|timeout|deadline|denied|unauthorized|forbidden/) seen = 1
        if (line ~ /unauthorized|forbidden|permission denied|authentication/) auth = 1
        if (line ~ /timeout|timed out|deadline exceeded/) deadline = 1
        if (line ~ /connection refused|connection reset|dial tcp|no route|network unreachable/) connection = 1
        if (line ~ /exit code|non-zero exit|executable.*not found/) remote = 1
        count = split("agent api argument attach body busy canceled command decode deserialize directory empty eof exec executable exit file flag gateway handshake internal invalid json lease limit locked machine malformed marshal missing network parameter process protocol proxy rate request response rpc server service socket started starting status stdin stopped stopping syntax terminal token tty unavailable unexpected unknown unmarshal unsupported version websocket", allowed, " ")
        for (i = 1; i <= count; i++) {
          if (line ~ ("(^|[^a-z])" allowed[i] "([^a-z]|$)")) terms[allowed[i]] = 1
        }
      }
      END {
        if (seen) {
          printf "Runtime probe failure category: %s.\n", \
            auth ? "authentication" : deadline ? "timeout" : connection ? "connectivity" : remote ? "remote-execution" : "unknown"
          printf "Runtime probe diagnostic terms:"
          for (i = 1; i <= count; i++) if (terms[allowed[i]]) printf " %s", allowed[i]
          printf ".\n"
        }
      }
  '
}

# Read-only transport retries leave successful output validation to the caller.
probe_managed_runtime() {
  local attempt status output
  for attempt in 1 2 3; do
    if output=$(
      flyctl machine exec "$1" "$2" --app postil-web --timeout 15 2> >(classify_managed_runtime_error >&2)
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
