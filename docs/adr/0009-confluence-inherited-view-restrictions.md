# ADR 0009 — Confluence permissions: inherited view restrictions, v2 API, fail closed

- Status: accepted
- Date: 2026-12-18

## Context

The first Confluence connector read only the restrictions set **on the page itself**, through the v1 endpoint `GET /wiki/rest/api/content/{id}/restriction/byOperation/read`. Two problems:

1. **Inheritance.** In Confluence, view restrictions cascade: a child of a view-restricted page is readable only by people who can read the parent ("View restrictions added to the parent item or folder are inherited down to all content items nested under it. Editing doesn't work this way." — [Atlassian Support, Change who can find content](https://support.atlassian.com/confluence-cloud/docs/add-or-remove-page-restrictions/)). A child page without restrictions of its own therefore received the space-wide default readers in Atlas: **content restricted in Confluence became visible to the whole space**.
2. **Deprecation.** Every endpoint of the v1 *Content restrictions* group is deprecated; public access is removed on 15 June 2027 ([Confluence Cloud changelog, 15 December 2026](https://developer.atlassian.com/cloud/confluence/changelog/)). The replacement is the v2 *Content Permissions* group ([REST v2 reference](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-content-permissions/)).

The v2 endpoints return **direct** restrictions only: `RestrictionStateResponse` is "the direct restriction state of a content item. Inherited restrictions are not included", and `OPEN` means "no direct restrictions. Effective access may still be restricted by a parent" (Confluence v2 OpenAPI, `ContentRestrictionState`). Inheritance has to be computed by the client.

## Decision

For each page, `ConfluenceConnector.getPermissions()` (`src/lib/connectors/confluence.ts`):

1. Reads the chain: `GET /wiki/api/v2/pages/{id}/ancestors` (top to bottom; when a call returns `limit` results, the higher ones are the ancestors of the first result — [REST v2 Ancestors](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-ancestors/)), then the page itself.
2. For every level (page, folder, whiteboard, database): `GET /wiki/api/v2/{type}s/{id}/restriction-state`. `OPEN` and `EDIT_RESTRICTED` do not restrict viewing (edit restrictions are not inherited). For `VIEW_RESTRICTED`: `GET …/permissions?operation=read` (cursor-paginated), group ids resolved to names with `GET /wiki/rest/api/group/by-id` (v1 *Group* API, not deprecated).
3. Effective readers = the **intersection** of the groups allowed at every view-restricted level. No view restriction anywhere → the data source's default principals (space access).
4. **Fail closed**: any failure to read the chain (HTTP error after retries, unknown ancestor type such as `embed`, unknown state) gives the document **no principal** — invisible to everyone except admin screens. Rejected credentials (401/403) still stop the sync and flag the connection, as before.

## Consequences

- A restricted parent now restricts its children in Atlas, as in Confluence. Fixture tests cover the restricted parent + unrestricted child case, intersection, edit-only restrictions, user-only restrictions and every fail-closed path (`tests/unit/connectors-and-tools.test.ts`).
- The intersection of **group sets** is conservative: in Confluence a person in group A (parent) *and* group B (child) can read the child even when A ∩ B is empty; Atlas ACLs are an OR over principals and cannot express "A and B", so that person loses access in Atlas. Atlas may hide a page someone could read; it never shows a page they could not.
- Individual-user restrictions are still not mapped (no Atlassian account → Atlas identity table): a level restricted to users only leaves no principal.
- Cost: 1 ancestors call + 1 state call per level, plus the permission and group lookups of restricted levels, for every changed page. Nothing is cached across pages yet; with Atlassian's points-based rate limits, cache restriction results per sync run if a space has deep trees.
- **Known gap (unchanged by this ADR):** permissions are computed when a page is (re)ingested, and the cursor skips pages whose version did not change. A restriction added later — on the page or on an ancestor — reaches Atlas only when that page changes or the cursor is reset. A periodic permission-only refresh of unchanged pages (or Confluence webhooks for restriction events) is future work, listed in `docs/STATUS.md`.
- Still fixture-tested only: no live Atlassian site in this repository.
