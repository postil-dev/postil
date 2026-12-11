# Read-only transport retries leave successful output validation to the caller.
probe_managed_runtime() {
  local attempt status output
  for attempt in 1 2 3; do
    # Keep provider text in the pipe and emit only fixed error categories.
    if output=$(
      flyctl machine exec "$1" "$2" --app postil-web --timeout 15 2> >(awk '
      {
        line = tolower($0)
        if (line ~ /error|failed|failure|timeout|deadline|denied|unauthorized|forbidden/) seen = 1
        if (line ~ /unauthorized|forbidden|permission denied|authentication/) auth = 1
        if (line ~ /timeout|timed out|deadline exceeded/) deadline = 1
        if (line ~ /connection refused|connection reset|dial tcp|no route|network unreachable/) connection = 1
        if (line ~ /exit code|non-zero exit|executable.*not found/) remote = 1
      }
      END {
        if (seen) printf "Runtime probe failure category: %s.\n", \
          auth ? "authentication" : deadline ? "timeout" : connection ? "connectivity" : remote ? "remote-execution" : "unknown"
      }
      ' >&2)
      status=$?
      wait
      exit "$status"
    ); then
      printf '%s' "$output"
      return 0
    else
      status=$?
    fi
    printf 'Runtime probe transport failed (attempt %s/3, exit %s).\n' "$attempt" "$status" >&2
    if (( attempt < 3 )); then
      sleep 2
    fi
  done
  return "$status"
}
