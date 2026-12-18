---
title: Production Deployment Runbook
lang: en
acl: [group:engineering]
status: current
effective_date: 2026-09-15
owner: Platform Engineering
---
# Production Deployment Runbook

This runbook describes how to deploy a service of the Atlas platform to production.

## Prerequisites

- The main branch pipeline is green, including integration tests.
- A change ticket (CHG) is approved by the release manager.
- The deployment is outside a freeze window. Freeze windows are published in the release calendar; the end-of-year freeze runs from 18 December to 4 January.

## Deploy

1. Announce the deployment in the #deployments channel with the CHG number.
2. Run `atlas-cli deploy --env production --service <service-name> --version <tag>`.
3. The command creates a new Container Apps revision and sends 10% of the traffic to it (canary).
4. Watch the "Service health" dashboard for 30 minutes: error rate must stay below 1% and p95 latency below 800 ms.
5. Promote with `atlas-cli promote --service <service-name>` to send 100% of the traffic to the new revision.

## Rollback

Run `atlas-cli rollback --service <service-name>`. Traffic returns to the previous revision within one minute. Database migrations are forward-only: a rollback never reverts the schema, so every migration must be backward compatible with the previous release.

## Known errors

### ERR-DEPLOY-4012 — migration lock timeout

The deployment waited more than 120 seconds for the migration lock. Another deployment or a long-running migration holds the lock. Check the "Migrations" job in the Container Apps environment, wait for it to finish, then retry. Never delete the lock row manually.

### ERR-DEPLOY-5003 — image not found

The image tag does not exist in the container registry. Check that the build pipeline published the tag.

## After the deployment

Close the change ticket and post the release notes link in #deployments.
