# @pulsewatch/health-engine

Runs one HTTP health check against a user-supplied URL and returns a normalized result. It knows
nothing about Express, BullMQ or Prisma, so both the API and a worker can use it.

```ts
const engine = createHealthCheckEngine();                       // strict defaults
const runner = createCheckRunner({ engine, store });            // store: your CheckStore
const { result, stored } = await runner.run(monitor);           // { id, url, timeoutMs, expectedStatus }
```

`engine.check()` never rejects. `runner.run()` rejects only when a result cannot be saved.

After changing this package, run `npm run build -w @pulsewatch/health-engine`. The API's `test`,
`typecheck`, `build` and `check:run` scripts do it automatically; `dev` does not.

## What a check does

1. **URL gate** (`destination.ts`): http/https only, no credentials, no internal host names.
2. **Resolve** (`resolver.ts`): direct A and AAAA queries. Every address must be public
   (`address-policy.ts`), otherwise nothing is contacted.
3. **Connect** (`probe.ts`): only to those addresses, without resolving again. SNI, `Host` and the
   certificate check use the original name.
4. **GET**: fixed headers, no redirects, no proxy, body discarded and capped.
5. **Result** (`engine.ts`): success only if the status equals `expectedStatus`.

One timer covers all of it (the monitor's `timeoutMs`, at most 60 s). Latency runs from the start
of the check, including DNS, until the response headers arrive.

## This does not make SSRF impossible

The engine decides by IP address. It cannot know which public addresses are *yours*, and a bug or a
new address range could defeat it. **Production workers must also be restricted at the network
level**, so that a mistake here does not matter.

### Egress rules to apply to the worker

- Run workers in their own network segment with no route to databases, Redis admin ports, internal
  APIs or the control plane. Allow exactly the connections the worker needs (PostgreSQL, Redis).
- Deny outbound traffic to `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`,
  `169.254.0.0/16`, `127.0.0.0/8`, `fc00::/7`, `fe80::/10`, with exceptions only for the
  dependencies above.
- **Also deny your own public IPv4 and global IPv6 ranges.** Cloud VPCs often give internal
  machines global IPv6 addresses, and the engine treats those as public.
- Cloud metadata: block it in the firewall. On AWS additionally require IMDSv2 with hop limit 1.
  Give the worker no cloud IAM role it does not need.
- Send worker traffic out through its own address, and never put that address on an allow-list of
  any service you own.
- Point the worker at a DNS resolver that cannot resolve internal zones.
- If you use NAT64 with your own prefix, block it: only the well-known `64:ff9b::/96` is understood.
- Consider allowing only the ports you want to support (for example 80, 443, 8080, 8443).
- Do not require an HTTP proxy: the engine deliberately ignores proxy settings. Use a NAT or a
  transparent egress gateway.

## Other known limits

- **Any port on any public host** can be probed, and the error type reveals whether it is open.
- **Abuse of third parties:** there is no limit yet on monitors per user or checks per destination.
- **DNS names:** `BLOCKED_DESTINATION` versus `DNS_FAILURE` reveals whether a name resolves in the
  DNS the worker sees. DNS answers are not DNSSEC-validated.
- **No certificate revocation check** (CRL or OCSP): Node.js does not do one by default.
- **Scope:** HTTP/1.1 GET only, no custom headers or authentication, response body not inspected.
- `/etc/hosts` is not consulted, by design.

`addressPolicy`, `resolver` and `extraCaCertificates` are constructor options for code, never for
user input. A looser `addressPolicy` re-opens SSRF; only the tests use one.
