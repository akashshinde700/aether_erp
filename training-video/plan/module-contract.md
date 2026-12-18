# Mandatory contract for every training module

Copy this block into every module script. Do not mark a module ready with empty fields.

```yaml
module_id:
title_hindi:
title_english:
series_part:
route_entries: []             # primary route strings; each source route appears once across the course
related_route_entries: []     # cross-cutting panels only; never duplicate a primary assignment
prerequisites: []
roles:
  - role: ADMIN               # use only the actual seven roles
    login_demonstrated: false
    allowed: []
    denied: []
    scoped_records: "describe party/department/jobcard restrictions"
learning_outcomes: []
demo_data:
  database: "disposable copy path/identifier; never original dev.db"
  records_before: []
  cleanup_or_reset: "restore fresh seed after recording"
screen_steps:
  - route:
    cursor_target:
    zoom_or_highlight:
    input_values:
    button_or_action:
    expected_validation:
    expected_status_before:
    expected_status_after:
    data_change_to_show: "list/detail/stock/journal/payment/notification"
    evidence_file:
    narration_id:
common_errors:
  - action:
    exact_observed_message:
    reason:
    recovery:
functionality_status: "existing | incomplete | unavailable | mixed"
limitations: []
captions_file:
chapter_start: "HH:MM:SS — set after measured render"
measured_duration_seconds: null
verification:
  route_coverage: false
  scoped_control_reviews: []   # exact control/role/data boundary; never generalize to a whole component
  every_button_form_action: false
  permissions_tested: false
  validation_tested: false
  resulting_data_checked: false
  errors_captured: false
  narration_reviewed: false
  natural_voice_approved: false
  captions_aligned: false
  final_video_checked: false
```

## Recording direction

- Use a clean 1440×900 or larger browser viewport; hide bookmarks, notifications and unrelated tabs. Use only fictional seed data.
- Show the pointer moving to the actual control. Pause briefly before clicking. Zoom or highlight the current field/action; do not cover the value or error with the highlight.
- For each submit, show the waiting state, resulting detail/status and the related list/stock/journal/report change. A toast alone is insufficient evidence.
- For denied access, show both the hidden/disabled UI and the server-side result. Do not treat a redirect or HTTP 200 as successful access.
- For validation, capture the exact message and preserve the entered values long enough to read. Then correct the value and complete the action where safe.
- Keep sensitive credentials out of the video, script, screenshots and logs. Training credentials may be listed only in an access-controlled local runbook, not committed.
- Cross-cutting modules 18–19 and 34–38 use `related_route_entries`; they must not receive duplicate primary routes. A scoped control review applies only to its stated route, role, record state and data checks.
- Record at a stable frame rate and resolution. Do not speed up form filling so much that values become unreadable; remove only dead waiting time.
- Generate captions from the final approved narration and align them to measured audio, not estimated timestamps.

## Narration direction

Simple Hindi, natural conversational pace, common English terms such as `login`, `role`, `form`, `save`, `stock`, `GRN`, `invoice`, `status`, `validation`, `report` and `export`. Explain why a step matters before clicking, then state what changed. Avoid reading every visible label verbatim. Do not claim a feature is automatic, real-time, government-submitted or synchronised unless the implementation and a live test prove it.

## Evidence naming

`NN-module/slug/step-YY-short-description.png` and matching `.json` for before/after data. Store final evidence under `training-video/evidence/`; temporary `/tmp` captures are working files and may disappear.
