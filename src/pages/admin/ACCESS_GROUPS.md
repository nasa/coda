# Access Groups and Restricted Video Access

Access groups control who can view restricted media (for example, restricted video).
This document covers the data model, the two admin pages, the API, and the permission rules.

## Data model

Table `access_grant_db` (entity `AccessGrant_db`, global type `AccessGrant`):

| Column          | Type    | Meaning                                                              |
| --------------- | ------- | -------------------------------------------------------------------- |
| `id`            | serial  | Primary key                                                          |
| `name`          | text    | Display name, shown in the media override form's group dropdown      |
| `auids`         | jsonb   | Lowercased LaunchPad AUIDs allowed to view media linked to the group |
| `manager_auids` | jsonb   | Lowercased AUIDs of non-superusers allowed to edit `auids`           |
| `notes`         | text    | Optional free-form notes                                             |

A media override with `visibility: "restricted"` points to one group through
`media_override_db.access_grant_id`. Overrides with no group are public.

## Roles

| Who                      | How identified                                       | Can do                                                                  |
| ------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------- |
| Superuser                | `EMSS-Superuser` or `CODA-Superuser` LaunchPad role   | Everything: create, rename, delete groups; set members; assign managers |
| Group manager            | AUID is in the group's `managerAuids`                | Add and remove members (`auids`) of that group only                     |
| Group member             | AUID is in the group's `auids`                       | View restricted media linked to the group                               |

Superusers are always treated as members and managers of every group
(`userIsInGrant`, `userCanManageGrant` in the access grants route module).

## Pages

- **Access Groups** (`/admin/accessGrants`, `/admin/accessGrantUpsert`) — superuser only.
  Create, edit, and delete groups. The edit form has a "Managers" field where the
  superuser assigns group managers by AUID.
- **Restricted Video Access** (`/admin/restrictedVideoAccess`) — superusers and group
  managers. Lists only the groups the current user manages (all groups for a superuser).
  Each group has an "Add AUIDs" input (comma-separated, parsed by `parseAuidsInput`) and a
  remove button per member. Users who manage no groups are redirected to `/`. The `/admin`
  index is superuser-only, so managers must be given the direct URL. The "← Admin" back
  link only appears for superusers.

## API (`/api/v1/db/accessGrants`)

| Method | Path                    | Guard                     | Purpose                                         |
| ------ | ----------------------- | ------------------------- | ----------------------------------------------- |
| GET    | `/`                     | `requireSuperuser`        | List summaries (`auidCount`, `managerCount`)    |
| GET    | `/:id`                  | `requireSuperuser`        | Full record                                     |
| POST   | `/`                     | `requireSuperuser`        | Create or update; `managerAuids` is optional and left unchanged on update when omitted |
| DELETE | `/:id`                  | `requireSuperuser`        | Delete; refused (409) while overrides reference it |
| GET    | `/managed`              | authenticated user        | Groups the user manages (`ManagedAccessGrant[]`, no manager list) |
| PATCH  | `/managed/:id/members`  | `userCanManageGrant`      | Body `{ add?: string[], remove?: string[] }`    |

`/managed` routes are declared before `/:id` so Express does not treat "managed" as an id.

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

- Access grants route spec: `sanitizeAuids`, `userIsInGrant`, `userCanManageGrant`, `applyMemberChange`.
- Access grant upsert page spec: `parseAuidsInput`.
