# What the optional monitoring sends

Off by default. `SENTRY_DSN` turns on the first part and `POSTHOG_KEY` the second, each to a project of your own. Without them the service calls nobody.

### Backend, Sentry

One report for each line the running service logs at error level, a crash and a failed start
included, but at most one a minute for the same event and reason: agents retry through an
outage, and the log has every line. A database that cannot be reached while a key is checked
(`auth.database_unavailable`), a failed cleanup (`files.sweep_failed`) and a download the storage
cut short (`files.download_interrupted`) are error lines. The readiness lines stay warnings,
because a health check repeats them. The `migrate` and `setup-code` commands report nothing.

| Field | Value |
| --- | --- |
| `event_id`, `timestamp`, `platform` | Random ID, time, `node` |
| `level` | `error`, or `fatal` for a crash |
| `environment`, `release` | `SENTRY_ENVIRONMENT` (`production`), `SENTRY_RELEASE` (`model-me-core@<version>`) |
| `exception`: type and value | The log event's name; the reason or SQLSTATE, from the closed list in `src/diagnostics.ts` |
| `exception`: stack frames | Function, file inside this repository, line. Frames in dependencies and in Node are left out. |
| `fingerprint` | Event name and reason, so equal faults are one issue |
| `tags` | `reason`, `version`, `operation`, `request_id` |
| `sdk` | Our name and version, and `infer_ip: never`, which tells Sentry not to add the sender's address |

A caller may choose the `X-Request-Id`, and could put a name, a key or an ID that means something
elsewhere in it. It is sent only when this service made it.

### Backend, PostHog

Recorded in the shared service when the outcome is known. Calls without a valid agent key are
not counted, because there is nobody to count.

| Event | Fields |
| --- | --- |
| `owner_signed_in`, `workspace_created` | none |
| `agent_created`, `agent_revoked` | `agent` |
| `operation_completed` | `agent`, `operation` (`unknown` for a name that is not registered), `transport` (`rest`, `mcp`), `ok`, `error_code`, `duration_ms`, `replayed` (successful mutations), `empty` (successful `library_search` and `reference_retrieve`) |
| `limit_reached` | `agent`, `limit` (`agent`, `workspace`). At most one a minute for each agent, however many calls were refused; those are no `operation_completed` |
| `file_uploaded` | `agent`, `ok`, `error_code` (a catalogue code, or `interrupted`), `media_type`, `size_band` (`under_1_mb`, `under_10_mb`, `under_100_mb`, `under_1_gb`, `over_1_gb`) |
| `file_downloaded` | `agent`, `ok`, `media_type`, `saved_by` (`same_agent`, `another_agent`), `saved_age` (`under_1_hour`, `under_1_day`, `under_7_days`, `older`) |

- `file_downloaded` is one event for each whole file. A part of an export is none. A request with a `Range` header, a `HEAD`
  request and an unknown reference are not counted. **It is the event that shows whether a saved
  character is used again in a later session.**
- `distinct_id` is an HMAC of the workspace ID and `agent` one of the agent ID, with a key
  derived from `AUTH_SECRET`. Changing that secret starts new identities. A sign-in belongs to
  the owner's oldest workspace, or to `no_workspace` before there is one.
- Every event also has `timestamp` and three constants: `$process_person_profile: false`,
  `$geoip_disable: true`, and `$ip: 0.0.0.0`, which keeps the server's own address out.

### When a service is slow or down

It affects nothing. Reports wait in a small queue in memory, a full queue drops them, and a failed delivery is not repeated. It is
logged as `monitoring.delivery_failed` at most once an hour.
