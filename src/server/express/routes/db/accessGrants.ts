import express, { Request, Response } from "express";
import { getORM } from "server/express/global";
import { AccessGrant_db } from "server/database/models/AccessGrant.model";
import { MediaOverride_db } from "server/database/models/mediaOverride.model";
import { requireSuperuser } from "server/express/middleware/requireSuperuser";
import { getUser } from "packages/getUser";
import { getApplicableMediaOverrides } from "server/processing/mediaOverrideResolver";
import { MEDIA_TYPES } from "utils/consts";
import { isSuperuser } from "utils/user";
import ConsoleLogger from "utils/logging/consoleLogger";
import serverLogger from "utils/logging/serverLogger";

const router = express.Router();

/**
 * True if the given user should be treated as a member of the given access grant:
 * either the user is a superuser (which bypasses all grants) or their AUID appears
 * in the grant's auids list. Shared by the restricted-video endpoint and the
 * visitor-data restricted-access lookup so the membership rule only lives in one place.
 */
export const userIsInGrant = (
  user: EmssUser | null | undefined,
  grant: Pick<AccessGrant, "auids">
): boolean => {
  if (isSuperuser(user)) return true;
  const auid = user?.auid;
  if (!auid) return false;
  return Array.isArray(grant.auids) && grant.auids.includes(auid.toLowerCase());
};

export const sanitizeAuids = (raw: unknown): string[] | null => {
  if (!Array.isArray(raw)) return null;
  const cleaned: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") return null;
    const trimmed = v.trim();
    if (trimmed.length === 0) continue;
    cleaned.push(trimmed.toLowerCase());
  }
  return cleaned;
};

/**
 * True if the given user may add and remove AUIDs in the given access grant:
 * either the user is a superuser or their AUID appears in the grant's managerAuids list.
 */
export const userCanManageGrant = (
  user: EmssUser | null | undefined,
  grant: Pick<AccessGrant, "managerAuids">
): boolean => {
  if (isSuperuser(user)) return true;
  const auid = user?.auid;
  if (!auid) return false;
  return Array.isArray(grant.managerAuids) && grant.managerAuids.includes(auid.toLowerCase());
};

/**
 * Applies a manager's add/remove request to the stored member list. Working from the
 * stored list (rather than replacing it with a list sent by the browser) keeps two managers
 * editing the same group at the same time from overwriting each other's changes.
 * alreadyMembers lists requested additions that are already in the group (after removals),
 * so the caller can reject the request. AUIDs repeated within the request are added once.
 * Returns null if the request body is malformed.
 */
export const applyMemberChange = (
  currentAuids: string[],
  change: unknown
): { auids: string[]; added: string[]; removed: string[]; alreadyMembers: string[] } | null => {
  if (typeof change !== "object" || change === null) return null;
  const { add, remove } = change as ManagedAccessGrantMemberChange;
  const auidsToAdd = add === undefined ? [] : sanitizeAuids(add);
  const auidsToRemove = remove === undefined ? [] : sanitizeAuids(remove);
  if (auidsToAdd === null || auidsToRemove === null) return null;

  const removeSet = new Set(auidsToRemove);
  const removed = currentAuids.filter((auid) => removeSet.has(auid));
  const remaining = currentAuids.filter((auid) => !removeSet.has(auid));
  const remainingSet = new Set(remaining);
  const addedSet = new Set<string>();
  const alreadyMembersSet = new Set<string>();
  for (const auid of auidsToAdd) {
    if (remainingSet.has(auid)) alreadyMembersSet.add(auid);
    else addedSet.add(auid);
  }
  const added = [...addedSet];
  return {
    auids: [...remaining, ...added],
    added,
    removed,
    alreadyMembers: [...alreadyMembersSet],
  };
};

// list the groups whose members the current user may edit (all groups for a superuser)
router.get("/managed", async (req: Request, res: Response): Promise<void> => {
  const user = getUser(req);
  if (user instanceof Error) {
    res.status(401).json({ status: "error", message: "Unauthorized: Authentication required" });
    return;
  }

  try {
    const em = getORM().em;
    const records = await em.find(AccessGrant_db, {}, { orderBy: { name: "ASC" } });
    const managed: ManagedAccessGrant[] = records
      .filter((record) => userCanManageGrant(user, record))
      .map((record) => ({
        id: record.id,
        name: record.name,
        auids: record.auids,
        notes: record.notes,
      }));
    res.status(200).json(managed);
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the GET request ${e}` });
  }
});

// add and remove members of a group the current user manages
router.patch("/managed/:id/members", async (req: Request, res: Response): Promise<void> => {
  const user = getUser(req);
  if (user instanceof Error) {
    res.status(401).json({ status: "error", message: "Unauthorized: Authentication required" });
    return;
  }

  const em = getORM().em;

  try {
    const record = await em.findOne(AccessGrant_db, { id: Number(req.params.id) });
    if (!record) {
      res.status(404).json({ status: "error", message: "Access group not found" });
      return;
    }
    if (!userCanManageGrant(user, record)) {
      ConsoleLogger.warn(
        `Access group members: unauthorized change attempt by ${user.auid} on group ${record.id} "${record.name}"`
      );
      res
        .status(403)
        .json({ status: "error", message: "Forbidden: You do not manage this access group" });
      return;
    }

    const result = applyMemberChange(record.auids ?? [], req.body);
    if (result === null) {
      res
        .status(400)
        .json({ status: "error", message: "add and remove must be arrays of strings" });
      return;
    }
    // Reject the whole request so the manager sees which AUIDs were already in the group
    if (result.alreadyMembers.length > 0) {
      res.status(409).json({
        status: "error",
        message: `Already in "${record.name}": ${result.alreadyMembers.join(", ")}`,
      });
      return;
    }

    if (result.added.length > 0 || result.removed.length > 0) {
      record.auids = result.auids;
      await em.persist(record).flush();
      serverLogger.info(
        {
          logId: "accessGrantMembersChanged",
          grantId: record.id,
          grantName: record.name,
          addedAuids: result.added,
          removedAuids: result.removed,
        },
        user
      );
    }

    const managed: ManagedAccessGrant = {
      id: record.id,
      name: record.name,
      auids: record.auids,
      notes: record.notes,
    };
    res
      .status(200)
      .json({ status: "success", message: "Access group members updated", data: managed });
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the PATCH request ${e}` });
  }
});

// list
router.get("/", requireSuperuser, async (_req: Request, res: Response): Promise<void> => {
  try {
    const records = await getAccessGrantsList();
    res.status(200).json(records);
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the GET request ${e}` });
  }
});

// get full record by id
router.get("/:id", requireSuperuser, async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id;
  const em = getORM().em;

  try {
    const record = await em.findOne(AccessGrant_db, { id: Number(id) });
    if (record) {
      res.status(200).json(record);
    } else {
      res.status(404).json({ status: "error", message: "Access group not found" });
    }
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the GET request ${e}` });
  }
});

// create or update
router.post("/", requireSuperuser, async (req: Request, res: Response): Promise<void> => {
  const { id, name, auids, managerAuids, notes } = req.body as AccessGrantUpsertRequest;

  if (typeof name !== "string" || name.trim().length === 0) {
    res.status(400).json({ status: "error", message: "name is required" });
    return;
  }
  const cleanedAuids = sanitizeAuids(auids);
  if (cleanedAuids === null) {
    res.status(400).json({ status: "error", message: "auids must be an array of strings" });
    return;
  }
  // managerAuids is optional so older clients that do not send it leave the managers unchanged
  const cleanedManagerAuids = managerAuids === undefined ? undefined : sanitizeAuids(managerAuids);
  if (cleanedManagerAuids === null) {
    res.status(400).json({ status: "error", message: "managerAuids must be an array of strings" });
    return;
  }
  const cleanedNotes = typeof notes === "string" ? notes.trim() || undefined : undefined;

  const em = getORM().em;

  try {
    if (id) {
      const record = await em.findOne(AccessGrant_db, { id: Number(id) });
      if (record) {
        record.name = name.trim();
        record.auids = cleanedAuids;
        if (
          cleanedManagerAuids !== undefined &&
          cleanedManagerAuids.join(",") !== (record.managerAuids ?? []).join(",")
        ) {
          const user = getUser(req);
          serverLogger.info(
            {
              logId: "accessGrantManagersChanged",
              grantId: record.id,
              grantName: record.name,
              previousManagerAuids: record.managerAuids ?? [],
              managerAuids: cleanedManagerAuids,
            },
            user instanceof Error ? undefined : user
          );
          record.managerAuids = cleanedManagerAuids;
        }
        record.notes = cleanedNotes;
        await em.persist(record).flush();
        res.status(200).json({ status: "success", message: "Access group updated", data: record });
      } else {
        res.status(404).json({ status: "error", message: "Access group not found" });
      }
    } else {
      const record = em.create(AccessGrant_db, {
        name: name.trim(),
        auids: cleanedAuids,
        managerAuids: cleanedManagerAuids ?? [],
        notes: cleanedNotes,
      });
      await em.persist(record).flush();
      res.status(201).json({ status: "success", message: "Access group created", data: record });
    }
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the POST request ${e}` });
  }
});

// delete
router.delete("/:id", requireSuperuser, async (req: Request, res: Response): Promise<void> => {
  const id = req.params.id;
  const em = getORM().em;

  try {
    const record = await em.findOne(AccessGrant_db, { id: Number(id) });
    if (!record) {
      res.status(404).json({ status: "error", message: "Access group not found" });
      return;
    }
    // Refuse to delete if any MediaOverride still references this grant
    const refCount = await em.count(MediaOverride_db, { accessGrantId: Number(id) });
    if (refCount > 0) {
      res.status(409).json({
        status: "error",
        message: `Cannot delete: ${refCount} media override(s) still reference this access group`,
      });
      return;
    }
    await em.remove(record).flush();
    res.status(200).json({ status: "success", message: "Access group deleted" });
  } catch (e) {
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the DELETE request ${e}` });
  }
});

export default router;

/**
 * Returns lightweight summaries of all access grants (no AUID lists).
 * Used by the admin list page.
 */
export async function getAccessGrantsList(): Promise<AccessGrantListItem[]> {
  const em = getORM().em.fork();
  const records = await em.find(AccessGrant_db, {}, { orderBy: { name: "ASC" } });
  return records.map((r) => ({
    id: r.id,
    name: r.name,
    auidCount: Array.isArray(r.auids) ? r.auids.length : 0,
    managerCount: Array.isArray(r.managerAuids) ? r.managerAuids.length : 0,
    notes: r.notes,
  }));
}

/**
 * Find every restricted MediaOverride for (source, date) for which the given user
 * is in the linked AccessGrant (or is a superuser). Used to populate VisitorData.restrictedAccesses.
 */
export async function findRestrictedAccessesForUser(
  user: EmssUser | undefined,
  source: Source,
  date: string
): Promise<VisitorRestrictedAccess[]> {
  const auid = user?.auid;
  if (!auid) return [];
  const em = getORM().em.fork();
  const overrides = (
    await Promise.all(
      MEDIA_TYPES.map((type) =>
        getApplicableMediaOverrides({
          source,
          type,
          requestedDate: date,
          visibility: "restricted",
        })
      )
    )
  ).flat();
  if (overrides.length === 0) return [];

  const grantIds = Array.from(
    new Set(overrides.map((o) => o.accessGrantId).filter((v): v is number => typeof v === "number"))
  );
  const grants = await em.find(AccessGrant_db, { id: { $in: grantIds } });
  const grantsById = new Map(grants.map((g) => [g.id, g]));

  const results: VisitorRestrictedAccess[] = [];
  for (const o of overrides) {
    if (typeof o.id !== "number") continue;
    if (typeof o.accessGrantId !== "number") continue;
    const grant = grantsById.get(o.accessGrantId);
    if (!grant) continue;
    if (!userIsInGrant(user, grant)) continue;
    results.push({
      overrideId: o.id,
      overrideType: o.type,
      grantId: grant.id,
      grantName: grant.name,
    });
  }
  return results;
}
