# Access Groups and Restricted Video Access

Access groups control who can view restricted media (for example, restricted video).
This document covers the data model, the two admin pages, the API, and the permission rules.

## Data model

Table `access_grant_db` (entity `AccessGrant_db`, global type `AccessGrant`):

| Column               | Type   | Meaning                                                              |
| -------------------- | ------ | -------------------------------------------------------------------- |
| `id`                 | serial | Primary key                                                          |
| `name`               | text   | Display name, shown in the media override form's group dropdown      |
| `auids`              | jsonb  | Lowercased LaunchPad AUIDs allowed to view media linked to the group |
| `manager_auids`      | jsonb  | Lowercased AUIDs of non-superusers allowed to edit `auids`           |
| `auid_display_names` | jsonb  | Map of AUID to directory display name, for AUIDs in either list      |
| `notes`              | text   | Optional free-form notes                                             |

A media override with `visibility: "restricted"` points to one group through
`media_override_db.access_grant_id`. Overrides with no group are public.

## Roles

| Who           | How identified                                      | Can do                                                                  |
| ------------- | --------------------------------------------------- | ----------------------------------------------------------------------- |
| Superuser     | `EMSS-Superuser` or `CODA-Superuser` LaunchPad role | Everything: create, rename, delete groups; set members; assign managers |
| Group manager | AUID is in the group's `managerAuids`               | Add and remove members (`auids`) of that group only                     |
| Group member  | AUID is in the group's `auids`                      | View restricted media linked to the group                               |

Superusers are always treated as members and managers of every group
(`userIsInGrant`, `userCanManageGrant` in the access grants route module).

## Pages

- **Access Groups** (`/admin/accessGrants`, `/admin/accessGrantUpsert`) — superuser only.
  Create, edit, and delete groups. The edit form has a "Group Members" section and a
  "Managers (optional)" section (`AuidTextListField`), each laid out the same way:
  - Two labeled ways to add, separated by an "or" divider: "Search the directory" (an
    `AuidPicker`; choosing a match appends its AUID to the list text with `appendAuidsToText`)
    and "Edit the AUID list" (a comma-separated textarea, so many AUIDs can be added or
    removed at once).
  - Below, in a separate shaded box, "Current members" / "Current managers" with a count and
    an `AuidList` showing the stored name and a remove button for each AUID. Removing an AUID
    rewrites the list text. Clicking the "Current ..." heading collapses or expands the list
    (`CollapsibleSection`, a native `details` element that starts expanded).
  - On blur and on submit the list is lowercased and repeats removed
    (`toUniqueLowercaseAuids`). A malformed list (see `parseAuidsInput`) blocks submit and
    hides the current list. AUIDs typed into the text have no name until the form is
    submitted, when the server looks them up. Changes are saved when the form is submitted.
- **Restricted Video Access** (`/admin/restrictedVideoAccess`) — superusers and group
  managers. Lists only the groups the current user manages (all groups for a superuser).
  Each group has an "Add AUIDs" `AuidPicker`; choosing a match sends the PATCH right away.
  Members are shown in an `AuidList` with a remove button per member, inside a
  `CollapsibleSection` whose "N AUIDs with access" heading collapses or expands the list. Users who manage no groups are redirected to `/`. The `/admin`
  index is superuser-only, so managers must be given the direct URL. On the `/admin` index,
  both pages are in the "Permission Management" section, before System Management. The "← Admin" back
  link only appears for superusers.

## AUID search (AD proxy)

`AuidPicker` and `AuidList` are exported from the access group edit form module and used
by both pages.

- `AuidPicker` searches as the user types (at least 2 characters, 300 ms debounce) and lists
  each match's display name and AUID. Arrow keys and Enter, or a click, choose a match.
  Matches already in the list are shown as "already added" and cannot be chosen.
- All text of 2 or more characters is searched, including text with commas, so
  "last name, first name" works. When the search finds no matches (or the directory is
  unavailable), Enter adds the text as comma-separated AUIDs (parsed by `parseAuidsInput`);
  a list of AUIDs such as `narmstra, ealdrin` finds no single user matching every word, so
  pasting a list still works. When matches are listed and none is chosen, Enter asks the
  user to choose one, so a name is not added as an AUID by mistake.
- `AuidList` sorts entries by display name. AUIDs with no stored name show only the AUID.
  The remove button per entry is shown only when `onRemove` is passed (both pages pass it).
  An empty list shows its empty text in one muted row styled like a list row
  (`auidListEmpty`), so it does not stand out more than a full list.

The browser never calls the AD proxy directly. `GET /directorySearch?q=` calls the EMSS AD
proxy (`AD_PROXY_URL`, default `https://emss-labs.fit.nasa.gov/ad-proxy`) with
`x-api-key: EMSS_TOKEN` and `x-emss-app: coda`:

- A single word that looks like an AUID is also looked up exactly (`/users/{auid}`), and that
  match is listed first.
- The AD proxy's `?q=` only prefix-matches one name field, so the first two words are searched
  separately and the results are kept only if every word is a prefix of the AUID, first
  name, last name, or a display name word (`directoryUserMatchesAllWords`).
- AD display names are formatted "Doe, Jane A (JSC-XX000)[COMPANY]". A query with exactly
  one comma is rewritten as "last, first" with one space after the comma
  (`toDisplayNameQuery`) and also sent as `?q=`, which prefix-matches the display name. The
  AD proxy matches `smith, j` but not `smith,j`, hence the rewrite. These matches are listed
  first, and only this search's `truncated` flag is reported, because single-word searches
  such as `jane` often hit the 25-result limit.
- AD proxy 400 (input format rejected) and 404 count as no match. Other failures, a missing
  `AD_PROXY_URL`/`EMSS_TOKEN`, or `OFFLINE_MODE=true` return 503 and the picker says search
  is unavailable.
- The AD proxy returns at most 25 matches; `truncated` is passed through and the picker asks
  the user to type more.

Display names are looked up on the server, not taken from the browser. When AUIDs are added
(PATCH members, or POST create/update), `updateDisplayNames` looks up each newly added AUID
and stores its name in `auidDisplayNames`; names of removed AUIDs are dropped.

`lookUpDisplayNames` does the exact AUID lookups one at a time, starting at most one every
100 ms, because the AD proxy is rate limited (10 requests/second, burst 20) and a pasted list
can hold many AUIDs. If a lookup fails, it stops and the remaining AUIDs are saved without a
name. A request that adds 50 AUIDs therefore takes about 5 seconds.

### Startup display name audit

`backfillAccessGrantDisplayNames` runs once when the API server starts listening (skipped
when `OFFLINE_MODE=true`). It collects every AUID in any group's `auids` or `managerAuids`
that has no stored name (`auidsMissingDisplayNames`), looks each one up once even if it is in
several groups, then re-reads the groups and adds the names found to every group that still
lists the AUID with no name. The re-read keeps edits saved while the lookups ran. It writes a
summary to the console log. AUIDs not in the directory, and any left when the directory
becomes unavailable, stay without a name and are tried again at the next startup. Failures
are logged and do not stop the server.

## API (`/api/v1/db/accessGrants`)

| Method | Path                   | Guard                             | Purpose                                                                                |
| ------ | ---------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| GET    | `/`                    | `requireSuperuser`                | List summaries (`auidCount`, `managerCount`)                                           |
| GET    | `/:id`                 | `requireSuperuser`                | Full record                                                                            |
| POST   | `/`                    | `requireSuperuser`                | Create or update; `managerAuids` is optional and left unchanged on update when omitted |
| DELETE | `/:id`                 | `requireSuperuser`                | Delete; refused (409) while overrides reference it                                     |
| GET    | `/directorySearch?q=`  | superuser or manager of any group | Directory search (`DirectoryUserSearchResult`)                                         |
| GET    | `/managed`             | authenticated user                | Groups the user manages (`ManagedAccessGrant[]`, no manager list)                      |
| PATCH  | `/managed/:id/members` | `userCanManageGrant`              | Body `{ add?: string[], remove?: string[] }`                                           |

`/directorySearch` and `/managed` routes are declared before `/:id` so Express does not treat
them as an id.

The PATCH endpoint applies add/remove operations to the stored list (`applyMemberChange`)
instead of replacing the list with one sent by the browser. This keeps two managers
editing the same group at the same time from overwriting each other.

If any AUID in `add` is already in the group (after applying `remove`), the endpoint
returns 409 with a message listing those AUIDs and applies none of the request. The
Restricted Video Access page shows that message under the group's Add field. AUIDs
repeated within one request are added once and do not cause an error.

## Audit logging

Changes are sent to the EMSS logging server through `serverLogger.info` with the acting
user attached:

- `logId: "accessGrantMembersChanged"` — `grantId`, `grantName`, `addedAuids`, `removedAuids`.
  Only written when the change actually adds or removes something.
- `logId: "accessGrantManagersChanged"` — `grantId`, `grantName`, `previousManagerAuids`,
  `managerAuids`. Written when a superuser changes a group's managers on update.

Restricted video deliveries are logged separately with `logId: "restrictedOverrideAccess"`.

## When changes take effect

The restricted video route and the visitor restricted-access lookup read the group from the
database on each request, so a newly added AUID gets access the next time that user loads
or changes the date in CODA. No cache needs to be cleared.

## Tests

- Access grants route spec: `sanitizeAuids`, `userIsInGrant`, `userCanManageGrant`, `applyMemberChange`,
  `toDirectoryUser`, `directoryUserMatchesAllWords`, `toDisplayNameQuery`,
  `searchDirectory`/`updateDisplayNames`/`lookUpDisplayNames` (including the 100 ms spacing)
  with the AD proxy request mocked, `auidsMissingDisplayNames`, and
  `backfillAccessGrantDisplayNames` with the ORM mocked.
- Access grant upsert page spec: `parseAuidsInput`, `toUniqueLowercaseAuids`,
  `appendAuidsToText`.
