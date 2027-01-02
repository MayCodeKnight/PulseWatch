# PulseWatch

API uptime and performance monitoring. A TypeScript monorepo with npm workspaces.

## Layout

| Workspace | Responsibility | Depends on |
|---|---|---|
| `apps/api` | HTTP API: authentication, monitor management and metrics. Never creates or changes schedules. | database, queue, health-engine |
| `apps/worker` | Background process: keeps the check schedules in Redis and runs the checks. | database, queue, health-engine |
| `packages/database` | Prisma schema, migrations, Prisma CLI config, the one function that builds a `PrismaClient`, and check-result storage. | health-engine |
| `packages/queue` | Redis settings and connections; the health-check queue's names, job schema and options. | - |
| `packages/health-engine` | Runs one SSRF-safe HTTP health check ([details](packages/health-engine/README.md)). | - |

The API and the worker are separate processes. Each has its own database pool and its own Redis
connections; they share code, not objects. PostgreSQL holds the monitors and their check history;
Redis holds only schedules and jobs, and can be rebuilt from PostgreSQL.

## Requirements

- Node.js 22 or newer
- PostgreSQL 16, with a database for PulseWatch
- Redis 7, via Docker: `docker compose -f infra/compose.yaml up -d` (Docker must be running)

## Setup

```sh
npm install
# create apps/api/.env and apps/worker/.env from the .env.example next to each
npm run build
npm run migrate:deploy -w packages/database
```

## Run

```sh
npm run dev:api       # http://localhost:4000
npm run dev:worker
```

Compiled: `npm run build`, then `npm start -w apps/api` and `npm start -w apps/worker`.

The apps use the packages' compiled output. `dev`, `build`, `test` and `typecheck` build what they
need first, but `dev` does not rebuild when a package changes: restart it.

Both start even if Redis is down, log the outage and keep retrying. The worker also keeps running
if PostgreSQL is down. It exits with code 1 only for invalid settings.

## How monitoring works

1. Every `RECONCILE_INTERVAL_SECONDS` (30 by default), and whenever Redis comes back, the worker
   compares the active monitors in PostgreSQL with the BullMQ job schedulers in Redis. It creates,
   replaces and removes schedulers until they match. There is one per monitor, `monitor-<id>`.
2. A job carries only the monitor's id. When it runs, the worker reads the monitor's current URL,
   timeout and expected status from PostgreSQL. A deleted or paused monitor is skipped.
3. The health engine makes the request and the result becomes one `Check` row. An unexpected status,
   a timeout or a network error is a result like any other; the job succeeds.

**Timing**

- A schedule's first check runs as soon as the schedule is created: within one reconciliation
  interval of creating or reactivating a monitor. Later checks follow every `intervalSeconds`.
- Changing `intervalSeconds` replaces the schedule, so one check runs at once.
- A new URL, timeout or expected status applies from the next check.
- After downtime each monitor gets one check at once and then continues. Missed checks are not
  replayed, so the history has a gap for that period.
- Checks can start late when more are due than `WORKER_CONCURRENCY` allows. A monitor never has
  more than one check waiting.

**Failures**

- If a result cannot be saved, it is kept in the job and saving is retried (6 attempts, waits
  doubling from 5 s, about 2.5 minutes in all) without repeating the request. The row id comes from the job, so retries
  cannot create a second row. After the last attempt the result is logged (`check.persist_failed`)
  and stays only in Redis's failed jobs.
- Execution is at least once, not exactly once. If the worker dies, or Redis fails, between the
  request and saving or retaining its result, the request is made again.

**Stopping**

On SIGINT or SIGTERM the worker takes no new jobs, gives running checks
`SHUTDOWN_TIMEOUT_SECONDS` (30 by default) to finish and be saved, then closes Redis and the
database. Jobs that did not finish run again later. A second signal ends the process at once.

Running several workers is safe for results. Each one reconciles, so a schedule that was just
removed can briefly be created again from an older read; its jobs are skipped and the next cycle
removes it.

## Metrics

`GET /api/monitors/:id/metrics?period=24h|7d|30d` (default `24h`). It needs the owner's access
token. A monitor that does not exist and one that is somebody else's give the same 404.

The window is rolling and ends when the request is made: `from <= checkedAt < to`, in UTC.

```json
{
  "metrics": {
    "monitorId": "cmb1x2y3z0000abcd1234efgh",
    "period": "24h",
    "window": { "from": "2027-01-14T09:30:00.000Z", "to": "2027-01-15T09:30:00.000Z" },
    "checks": { "total": 1438, "successful": 1425, "failed": 10, "excluded": 3 },
    "availability": { "eligibleChecks": 1435, "uptimePercentage": 99.3031, "downtimePercentage": 0.6969 },
    "latencyMs": { "sampleCount": 1425, "average": 187.42, "min": 91, "max": 2210, "p50": 164, "p95": 402.8, "p99": 911.52 },
    "freshness": {
      "status": "FRESH",
      "latestCheckAt": "2027-01-15T09:29:21.000Z",
      "secondsSinceLastCheck": 39,
      "staleAfterSeconds": 90
    },
    "coverage": {
      "unavailableReason": null,
      "assessedFrom": "2027-01-14T09:30:00.000Z",
      "partial": false,
      "intervalSeconds": 60,
      "expectedChecks": 1440,
      "observedChecks": 1438,
      "coveragePercentage": 99.86,
      "gapThresholdSeconds": 90,
      "gapCount": 1,
      "longestGapSeconds": 181
    }
  }
}
```

A figure that cannot be computed is `null`, never 0.

### Availability

**This is an estimate from checks, not measured wall-clock availability.**
`uptimePercentage` is the share of eligible checks that succeeded. An outage shorter than the
check interval can be missed entirely, and one failed check says nothing about how long the
failure lasted. All checks come from one place, so a network or DNS problem near the worker looks
like downtime.

`uptimePercentage = successful / (successful + failed)`, and `downtimePercentage` is the rest.

| Check outcome | Counts as | Why |
|---|---|---|
| success | `successful` | Expected status received |
| `HTTP_STATUS` | `failed` | Answered with another status |
| `TIMEOUT` | `failed` | No answer in time, whichever step was slow |
| `CONNECTION_REFUSED`, `CONNECTION_RESET` | `failed` | The connection was refused or dropped |
| `NETWORK_UNREACHABLE`, `DNS_FAILURE` | `failed` | A visitor could not reach it either (see the caveat above) |
| `TLS_ERROR`, `INVALID_RESPONSE` | `failed` | No secure or valid HTTP exchange |
| `INVALID_CONFIG`, `INVALID_URL` | `excluded` | The monitor's settings prevent the request |
| `BLOCKED_DESTINATION` | `excluded` | PulseWatch refuses the address (SSRF protection) |
| `INTERNAL_ERROR` | `excluded` | Our fault |
| a failure with no or an unknown type | `excluded` | Never assumed to be downtime |

### Latency

From successful checks that have a latency, in milliseconds, measured from the start of the check
(DNS included) until the response headers. Percentiles use PostgreSQL's `percentile_cont`, which
interpolates linearly between the two nearest samples, so they need not be observed values. With
few samples (see `sampleCount`) p95 and p99 are close to the maximum.

### Freshness and gaps

Missing checks are **not** failures: they do not change availability.

- `freshness.status`: `FRESH` if the last check is at most 1.5 intervals old, `STALE` if older,
  `PENDING` if the monitor was created or changed too recently to tell, `PAUSED`.
  `latestCheckAt` can lie before the window.
- `coverage` compares checks with the schedule. Past intervals and pauses are **not stored**, so
  only the time since the monitor was last changed can be assessed: `assessedFrom`, with
  `partial: true` when that is later than the window's start. Any change counts, also a rename.
  A gap is more than 1.5 intervals without a check, including before the first and up to now.
  `expectedChecks` counts the whole intervals in the assessed part, so it is only accurate to
  within one check (a new schedule also runs at once). `coveragePercentage` is capped at 100, which
  on a short assessed part can hide one missed check; `gapCount` is the better signal there.
- `coverage` is empty, with `unavailableReason`, for a paused monitor (`MONITOR_PAUSED`) and
  within one interval of a change (`RECENTLY_CHANGED`).
- `checks.total` covers the whole window, `coverage.observedChecks` only the assessed part.

A gap means no result was stored: the worker or Redis was down, the worker was overloaded, or
saving failed. The metrics cannot tell which.

## Check connectivity

| What | How |
|---|---|
| PostgreSQL and Redis, with the worker's settings | `npm run check:infra -w apps/worker` (exit code 0 or 1) |
| PostgreSQL through the running API | `GET http://localhost:4000/health/db` |
| Redis container | `docker compose -f infra/compose.yaml exec redis redis-cli ping` |
| API and worker connections | `docker compose -f infra/compose.yaml exec redis redis-cli client list` shows `name=pulsewatch-api`, `name=pulsewatch-worker` and `name=pulsewatch-scheduler` |

There is deliberately no HTTP endpoint that reports on Redis or the queue.

## Database

Run Prisma through the database package:

```sh
npm run validate -w packages/database
npm run migrate:status -w packages/database
npm run migrate:dev -w packages/database      # after editing prisma/schema.prisma
npm run generate -w packages/database
```

The Prisma CLI takes `DATABASE_URL` from the environment, else from `packages/database/.env`, else
from `apps/api/.env`. The running apps read only their own `.env`.

Sessions are forced to UTC, so `DATABASE_URL` must not contain an `options` parameter.

## Environment variables

| Variable | Used by | Required | Default |
|---|---|---|---|
| `DATABASE_URL` | API, worker | yes | - |
| `REDIS_URL` | API, worker | no | `redis://127.0.0.1:6379` |
| `JWT_SECRET` | API | yes | - |
| `WORKER_CONCURRENCY` | worker | no | `5` (1-100) |
| `RECONCILE_INTERVAL_SECONDS` | worker | no | `30` (5-3600) |
| `SHUTDOWN_TIMEOUT_SECONDS` | worker | no | `30` (1-300) |

The remaining API settings are described in [apps/api/.env.example](apps/api/.env.example).

## Tests

```sh
npm test                                    # no PostgreSQL, Redis or internet needed
npm run test:integration                    # needs a running Redis and a migrated PostgreSQL
```

The integration tests use `DATABASE_URL` from the environment, else from `apps/worker/.env` or
`apps/api/.env`. They create their own users and monitors and delete them afterwards, and the
worker's tests use their own Redis key prefix.
