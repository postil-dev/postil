#!/usr/bin/env bash

# Keep retained workers outside every runtime probe and image replacement.
read_deploy_machines() {
  local mode="${1:-verify}" machines retained expected digest baseline
  machines=$(flyctl machine list --app postil-web --json) || return 1
  retained="${RETAINED_MACHINE_IDS:-[]}"
  if ! jq -e --arg approved "${APPROVED_MACHINE_IDS}" --arg retained "$retained" --arg mode "$mode" \
      --arg source "${ROLLBACK_SOURCE_IMAGE}" --arg target "${TARGET_IMAGE:-}" '
    ($approved | fromjson) as $active |
    ($retained | fromjson) as $held |
    ($active + $held) as $known |
    def ids: type == "array" and all(.[]; type == "string" and test("^[0-9a-f]+$")) and (unique | length) == length;
    def image: .image_ref.registry + "/" + .image_ref.repository + "@" + .image_ref.digest;
    ($active | ids and length == 5) and ($held | ids) and
    ($known | ids) and
    (type == "array") and
    ([.[].id] | ids) and
    ([.[] | select(.id as $id | $known | index($id) != null) | .id] | sort) == ($known | sort) and
    ([.[] | select(.id as $id | $known | index($id) == null)] | length) <= 1 and
    all(.[] | select(.id as $id | $known | index($id) == null);
      .state == "stopped" and .config.metadata.fly_platform_version == "v2" and
      .config.metadata.fly_process_group == "fly_app_release_command" and
      (image == $source or image == $target) and
      (.config.image == null or .config.image == image) and
      ((.config.mounts // []) == []) and ((.config.services // []) == [])) and
    (if $mode == "rollback" or $mode == "active" then
      ([.[] | select(.id as $id | $active | index($id)) | .id] | sort) == ($active | sort)
    else all(.[] | select(.id as $id | $held | index($id));
      .state == "stopped" and .config.metadata.fly_platform_version == "v2" and
      .config.metadata.fly_process_group == "worker") end)
  ' <<<"$machines" >/dev/null; then
    echo '::error::Fleet membership or retained worker state differs from the approved release.' >&2
    return 1
  fi
  if [[ "$mode" == rollback || "$mode" == active ]]; then
    jq -c --arg approved "${APPROVED_MACHINE_IDS}" '
      ($approved | fromjson) as $active | [.[] | select(.id as $id | $active | index($id))]
    ' <<<"$machines"
    return
  fi
  digest=$(jq -cS --arg retained "$retained" '
    ($retained | fromjson) as $held |
    [.[] | select(.id as $id | $held | index($id)) | {id, region, state, config, image_ref}] | sort_by(.id)
  ' <<<"$machines" | sha256sum) || return 1
  baseline="${RUNNER_TEMP}/postil-retained-machines.sha256"
  if [[ "$mode" == capture && ! -e "$baseline" && ! -L "$baseline" ]]; then
    (umask 077; set -o noclobber; printf '%s\n' "$digest" > "$baseline") || return 1
  fi
  if [[ ! -f "$baseline" || -L "$baseline" ]]; then
    echo '::error::Retained worker baseline is unavailable.' >&2
    return 1
  fi
  IFS= read -r expected < "$baseline" || return 1
  if [[ "$digest" != "$expected" ]]; then
    echo '::error::Retained worker configuration or image changed during release.' >&2
    return 1
  fi
  jq -c --arg approved "${APPROVED_MACHINE_IDS}" '
    ($approved | fromjson) as $active | [.[] | select(.id as $id | $active | index($id))]
  ' <<<"$machines"
}
