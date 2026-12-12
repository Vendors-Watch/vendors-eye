# Background jobs and production rollout

## Required hosting choice

This product must use a **Reserved VM (always-running)** deployment while its
recurring jobs are hosted in this project. Autoscale can stop when idle; a
separate process inside an Autoscale container does not prevent that.

Before publishing this change:

1. In Publishing settings, select the Reserved VM deployment type using the
   available deployment-type change/replacement flow. Preserve the public
   domain, production database, secrets, and existing artifact routes.
2. Publish the project. The API artifact's production command must run
   `artifacts/api-server/dist/production.mjs`, not `index.mjs`.
3. Check startup logs for both `Managed process ready` roles and
   `Background worker started`. Confirm `/api/healthz` returns HTTP 200.
4. With no customer traffic, observe at least two notification cycles and the
   next six-hour provider-scan cycle. Verify actual delivery with approved test
   recipients, without sending fabricated alerts to real customers.

Changing source code does not change the existing live deployment type.
Do not call the rollout complete while production still reports Autoscale.

## Runtime ownership

- `production.mjs` supervises independent HTTP API and background-worker children.
- `index.mjs` serves HTTP only; requests do not start recurring timers.
- `worker.mjs` owns provider scans, notification cycles, rejected-invitation
  cleanup, and unsent-invitation recovery.
- Each job starts immediately, never overlaps itself in that worker, and retries
  on the next interval after a failed cycle.
- Existing database advisory/row locks, bounded scan fan-out, outbox records,
  recipient rules, and provider idempotency identities remain authoritative.
  Process supervision is not a replacement for those safeguards.

## Health and failures

Workers send an IPC heartbeat every ten seconds. The supervisor marks worker
health unavailable on exit, missed heartbeat, overdue jobs, or a failed cycle
that has not subsequently succeeded. `/api/healthz` responds with HTTP 503 while
worker health is unavailable, including during startup/restart.

A missing heartbeat for more than 45 seconds or a child that has not become
ready within 60 seconds triggers termination and restart. Child crashes are
restarted with bounded exponential backoff. Six consecutive short-lived
failures terminate the supervisor so the hosting platform can restart it.

Long-running job warnings are emitted after the greater of ten minutes or the
job interval. Inspect `Background job cycle failed`, `Background job overdue`,
and `Managed process exited` logs. A live process is not proof that every source
or every delivery succeeded: continue monitoring existing source-health and
delivery history.

On shutdown, new cycles stop and active cycles get up to 25 seconds to finish.
The supervisor allows 30 seconds before force-killing children. If interrupted,
PostgreSQL releases connection-held locks and existing recovery/idempotency
paths handle unfinished work on restart.

For a future return to Autoscale, first move the worker into an independently
always-running project or supported external schedule with the correct shared
database and integration access. Do not simply turn the timers back on in HTTP
instances.
