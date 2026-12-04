# 0302 Audit export admission

F-FND-16 applies DEC-22 to Audit CSV exports through the shared PostgreSQL rate limiter. The organization's effective `audit.export_rate_limit` rule sets the request count and window. An authorized first export initializes a five-request, sixty-second policy and records the configuration event. A configured organization controls subsequent versions through the existing configuration service.

The service checks current export authorization before charging the actor's tenant-scoped bucket. The charge commits before the source read so a failed export still consumes its allowance. The original CSV flow independently rechecks current authority and commits the export audit record before returning the file. Throttled attempts return HTTP 429 and a retry interval. A retired or inactive rule disables export until an active version takes effect.

Inventory Procurement uses the same admission rule resolver with its own organization policy, inventory.procurement_export_rate_limit, and per-actor bucket. The native export checks permission and source location before admission. Ordinary list reads retain their existing behavior. The export still verifies the original data and current scope before returning rows to the CSV generator.

The browser shows the quota response in the current Audit or Procurement view in EN, FR, and AR. Audit refreshes the current server-rendered view when export authorization fails so the displayed history reflects current authority.
