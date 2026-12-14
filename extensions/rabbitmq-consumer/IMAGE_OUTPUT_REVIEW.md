# Image output review

RabbitMQ interactive turns bind the current task text to `imageRequirements` on
`file_share`, `chart_render`, and `image_generate`. The binding is scoped to the
isolated execution key and replaces any model-supplied requirements. Other tools
and non-image file shares retain their existing behavior.

The host tools use the configured `image` capability to inspect the final image
bytes before publishing a URL or returning automatically delivered `MEDIA` paths.
The review checks visible subject matter, titles, dates, key numbers, units,
readability, and unrelated/loading/error pages against the request. The model
must return a valid structured passing verdict without issues. Rejection,
uncertainty, invalid results, missing vision configuration, provider failures,
and cancellation prevent delivery. A successful upload is not a passing review.

`file_share` uploads the buffer inspected by the reviewer instead of rereading
the path after the model call. `chart_render` likewise uploads its rendered
buffer. Passing tool results include a SHA-256 digest in `imageReview` (or
`imageReviews` for `image_generate`) for correlation with the delivered file.

Review uses the existing image-model configuration. Each candidate is reviewed
up to three times when the verdict is uncertain, the service fails, or its response
is invalid. Rechecks keep identical image bytes and requirements, with cancellable
250 ms and 500 ms backoff. An explicit rejection is never retried on the same
candidate in hopes of a different verdict.

`image_generate` automatically regenerates rejected images, or images still
uncertain after rechecking, at most twice per tool invocation (three generations
total). It retains the original prompt, references, dimensions, and source facts,
and includes review findings in the repair prompt. Every output in the final batch
must pass before any image is saved or exposed. Service/configuration failures do
not regenerate images. Candidate bytes remain in memory during review retries;
exhausted unpublished generated candidates are not saved as deliverable artifacts.
Results include review and generation attempt counts.

For `file_share` and `chart_render`, the agent must repair the original page,
source data, or layout and recapture/rerender before submitting another candidate.
These tools cannot recreate arbitrary source content themselves. The runtime
instructions limit these agent-led repairs to two and prohibit reopening an
exhausted `image_generate` retry cycle. The automatic counters are per invocation,
not a persistent budget across separate agent tool calls.

This is a model-based content check, not a guarantee of exact OCR or numerical
correctness. Without reference pixels it cannot verify an exact reference-layout
match, and it does not repair shared-browser isolation. The gate covers these
three tool delivery paths; it is not an OS sandbox for arbitrary shell uploads.

Regression tests mock the vision service and uploader to check withholding,
passing delivery, cross-session requirement binding, cancellation, and stable
upload bytes. Deployment still requires checking the production vision-model
configuration and testing representative correct and incorrect images.
