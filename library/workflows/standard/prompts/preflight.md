# Stage: Environment Preflight

Harness-owned environment preflight for the `standard` workflow. Runs deterministic implementation, testing, and QA readiness probes against the bound workspace after plan ratification and before implementation dispatch, auto-advancing on green with zero worker launches and pausing only on an unrecoverable environment blocker.
