A maintenance-scoped service token (`MAINTENANCE_TOKEN`) lets an unattended updater drain and update the farm without a personal login.
Job submission is idempotent: `POST /run` accepts an `Idempotency-Key` header, and a repeated key returns the existing job instead of queueing a second run. Duplicate protection for retried submissions needs a farm on this version or later (an older farm ignores `Idempotency-Key`).
The CLI and the MCP server now retry for up to 5 minutes through a farm restart (connection refused, timeouts, HTTP 502/503/504), so CI jobs no longer fail while the farm updates.
The CLI prints one stderr line per retry, and `run_flows` notes the retries in its result.
