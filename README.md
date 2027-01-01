# PulseWatch

API uptime and performance monitoring. A TypeScript monorepo with npm workspaces.

## Layout

| Workspace | Responsibility | Depends on |
|---|---|---|
| `apps/api` | HTTP API: authentication and monitor management. Never creates or changes schedules. | database, queue, health-engine |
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
`apps/api/.env`. They create their own user and monitors and delete them afterwards, and use their
own Redis key prefix.
