# PulseWatch

API uptime and performance monitoring. A TypeScript monorepo with npm workspaces.

## Layout

| Workspace | Responsibility | Depends on |
|---|---|---|
| `apps/api` | HTTP API: authentication and monitor management. Produces queue jobs. | database, queue, health-engine |
| `apps/worker` | Background process. Today it connects to PostgreSQL and Redis and then waits. | database, queue |
| `packages/database` | Prisma schema, migrations, Prisma CLI config and the one function that builds a `PrismaClient`. | - |
| `packages/queue` | Redis settings and connections; the health-check queue's names, job type and options. | - |
| `packages/health-engine` | Runs one SSRF-safe HTTP health check ([details](packages/health-engine/README.md)). | - |

The API and the worker are separate processes. Each has its own database pool and its own Redis
connection; they share code, not objects. **Nothing schedules or processes health checks yet.**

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

The API starts even if Redis is down (it logs the outage and retries). The worker does not: it
exits with code 1 if PostgreSQL or Redis does not answer at startup. Once running, both reconnect.

## Check connectivity

| What | How |
|---|---|
| PostgreSQL and Redis, with the worker's settings | `npm run check:infra -w apps/worker` (exit code 0 or 1) |
| PostgreSQL through the running API | `GET http://localhost:4000/health/db` |
| Redis container | `docker compose -f infra/compose.yaml exec redis redis-cli ping` |
| API and worker connections | `docker compose -f infra/compose.yaml exec redis redis-cli client list` shows `name=pulsewatch-api` and `name=pulsewatch-worker` |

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

The remaining API settings are described in [apps/api/.env.example](apps/api/.env.example).

## Tests

```sh
npm test                                    # no PostgreSQL, Redis or internet needed
npm run test:integration -w packages/queue  # needs a running Redis
```
