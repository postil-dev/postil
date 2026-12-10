def release_group:
  [.[] | select(
    .config.metadata.fly_process_group == "web" or
    .config.metadata.fly_process_group == "worker" or
    .config.metadata.fly_process_group == "monitor"
  )];

def resolved_image:
  .image_ref |
  if (.registry | type == "string" and length > 0) and
     (.repository | type == "string" and length > 0) and
     (.digest | type == "string" and test("^sha256:[0-9a-f]{64}$"))
  then .registry + "/" + .repository + "@" + .digest
  else error("managed image identity is unresolved") end;

release_group as $release
| [$release[] | select(.config.metadata.fly_platform_version == "v2")] as $managed
| [$managed[] | resolved_image] | unique as $images
| [$managed[] | select(
    .config.metadata.fly_process_group == "web" and .state == "started"
  )] as $web
| [$managed[] | select(
    .config.metadata.fly_process_group == "worker"
  )] as $all_workers
| [$all_workers[] | select(.state == "started")] as $started_workers
| [$managed[] | select(
    .config.metadata.fly_process_group == "monitor" and .state == "started"
  )] as $started_monitors
| [$started_monitors[] | select(
    ([.config.mounts[]? | select(.path == "/var/lib/postil-monitor")] | length) == 1
  )] as $mounted_monitors
| [$all_workers[].config.env.POSTIL_HOSTED_INFERENCE_ENABLED] | unique as $worker_modes
| [$all_workers[].config.env.POSTIL_PROVISIONAL_HOSTED_ROSTER] | unique as $worker_roster_modes
| [$web[].config.env.POSTIL_HOSTED_INFERENCE_ENABLED] | unique as $web_modes
| [$web[].config.env.POSTIL_PROVISIONAL_HOSTED_ROSTER] | unique as $web_roster_modes
| {
    release_group_count: ($release | length),
    managed_count: ($managed | length),
    image_count: ($images | length),
    web_started: ($web | length),
    worker_started: ($started_workers | length),
    monitor_started: ($started_monitors | length),
    monitor_state_mounted: ($mounted_monitors | length),
    worker_hosted_inference_modes: $worker_modes,
    worker_provisional_roster_modes: $worker_roster_modes,
    web_hosted_inference_modes: $web_modes,
    web_provisional_roster_modes: $web_roster_modes
  } as $summary
| if (
    $summary.release_group_count == $summary.managed_count and
    $summary.managed_count >= 4 and
    $summary.image_count == 1 and
    $summary.web_started >= 2 and
    $summary.worker_started >= 1 and
    $summary.monitor_started == 1 and
    $summary.monitor_state_mounted == 1 and
    $summary.worker_hosted_inference_modes == ["1"] and
    $summary.worker_provisional_roster_modes == ["1"] and
    $summary.web_hosted_inference_modes == ["1"] and
    $summary.web_provisional_roster_modes == ["1"]
  ) then
    $summary
  else
    error("managed fleet failed release activation checks")
  end
