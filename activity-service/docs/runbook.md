# Activity Service – Runbook

> Full runbook populated in Step 8 (observability).

## Alerts

| Alert | Meaning | Action |
|---|---|---|
| `activity_pending_stuck_total` high | Reaper not running or verification-service down | Check jobs module |
| `outbox_unpublished_age_seconds` high | Relay not publishing | Check RabbitMQ connection |
| `s3_upload_errors_total` high | MinIO / S3 unreachable | Check storage credentials |

## Error codes

| Code | HTTP | Description |
|---|---|---|
| VALIDATION_FAILED | 400 | Request body or params failed validation |
| UNAUTHORIZED | 401 | Missing or invalid JWT |
| FORBIDDEN | 403 | Authenticated but not authorised |
| ACCOUNT_REQUIRED | 403 | Guest user tried to submit an activity |
| NOT_FOUND | 404 | Activity does not exist or is deleted |
| CLIENT_RUN_ID_TAKEN | 409 | client_run_id reused by a different owner |
| TRACK_TOO_LARGE | 413 | Compressed body > MAX_BODY_BYTES |
| UNSUPPORTED_MEDIA | 415 | Content-Type is not application/gzip |
| RATE_LIMITED | 429 | Too many requests |
| INTERNAL_ERROR | 500 | Unexpected server error |
| STORAGE_UNAVAILABLE | 503 | S3 / MinIO temporarily unreachable |
