# First-text ordering inside the quality band

`ROUTING_QUALITY_BAND_FIRST_TEXT=1` is an opt-in candidate; default is off. It also requires the existing quality-first and quality-band settings. It does not choose named models, change eligibility, alter quality scores, or displace an existing prior-model continuity choice.

For a request without a prior model, every member of the existing quality band must have at least ten successful, valid first_text_delta_ms observations for the same request class in the seven-day window. Only then does median first-text time order the band. Missing evidence keeps the whole band in the existing hash order; equal medians retain that order. Existing exploration and escalation still run afterward, so band-order telemetry is not proof of the dispatched model.

The first-text reader uses the existing shared database query. When this feature alone widens its window, all other evidence readers receive the original 24-hour / 20,000-row view, using the exact same SQL timestamp boundary. When disabled, existing query options and clock handling remain unchanged.

Do not use latency_ms or historical ttft_ms as first-text evidence. Recorded full-duration fields can be equal even when speech starts sooner. No live speed improvement is established by a historical ranking replay.

Qualification requires exact source tests, default-off parity, real dispatch through Headroom, and actual decoded voice while background research runs. Keep the flag off until the qualified rollout; rollback disables the flag or restores the previous pinned gateway package. Shared activation remains with the gateway owner.
