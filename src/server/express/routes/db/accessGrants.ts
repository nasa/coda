import express, { Request, Response } from "express";
import { LockMode } from "@mikro-orm/postgresql";
import { getORM } from "server/express/global";
import { AccessGrant_db } from "server/database/models/AccessGrant.model";
import { MediaOverride_db } from "server/database/models/mediaOverride.model";
import { requireSuperuser } from "server/express/middleware/requireSuperuser";
import { getUser } from "packages/getUser";
import { getApplicableMediaOverrides } from "server/processing/mediaOverrideResolver";
import { MEDIA_TYPES } from "utils/consts";
import { isSuperuser } from "utils/user";
import fetchWithTimeout from "utils/fetch-with-timeout";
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

/**
 * Applies the edit made on the superuser form to the stored member list. Only the difference
 * between the list the form loaded and the list it submitted is applied, so members added
 * or removed by someone else while the form was open are kept.
 */
export const applyMemberListEdit = (
  storedAuids: string[],
  loadedAuids: string[],
  editedAuids: string[]
): string[] => {
  const loadedSet = new Set(loadedAuids);
  const editedSet = new Set(editedAuids);
  const remaining = storedAuids.filter((auid) => editedSet.has(auid) || !loadedSet.has(auid));
  const remainingSet = new Set(remaining);
  const added = [...editedSet].filter((auid) => !loadedSet.has(auid) && !remainingSet.has(auid));
  return [...remaining, ...added];
};

/** User object returned by the EMSS AD proxy (only the fields CODA reads) */
type AdProxyUser = {
  auid: string;
  displayName: string | null;
  givenName: string | null;
  surname: string | null;
};

/** Thrown when the AD proxy is not configured, unreachable, or returns an unexpected status */
class DirectoryUnavailableError extends Error {}

export const toDirectoryUser = (adProxyUser: AdProxyUser): DirectoryUser => ({
  auid: adProxyUser.auid.toLowerCase(),
  displayName:
    adProxyUser.displayName ||
    [adProxyUser.givenName, adProxyUser.surname].filter(Boolean).join(" ") ||
    adProxyUser.auid,
});

const fetchFromAdProxy = async (path: string): Promise<globalThis.Response> => {
  const baseUrl = process.env.AD_PROXY_URL;
  const token = process.env.EMSS_TOKEN;
  if (process.env.OFFLINE_MODE === "true" || !baseUrl || !token) {
    throw new DirectoryUnavailableError("Directory search is not configured on this server");
  }
  const response = await fetchWithTimeout(`${baseUrl.replace(/\/$/, "")}/api/v1${path}`, {
    headers: { "x-api-key": token, "x-emss-app": "coda" },
  });
  // 400 means the AD proxy rejected the input format, which is treated as no match
  if (!response.ok && response.status !== 400 && response.status !== 404) {
    throw new DirectoryUnavailableError(`AD proxy returned HTTP ${response.status}`);
  }
  return response;
};

/** Looks up one user by exact AUID. Returns null if the directory has no such AUID. */
const lookUpDirectoryUser = async (auid: string): Promise<DirectoryUser | null> => {
  const response = await fetchFromAdProxy(`/users/${encodeURIComponent(auid)}`);
  if (!response.ok) return null;
  const body = (await response.json()) as { user: AdProxyUser };
  return toDirectoryUser(body.user);
};

const searchDirectoryByName = async (
  namePrefix: string
): Promise<{ users: AdProxyUser[]; truncated: boolean }> => {
  const response = await fetchFromAdProxy(`/users?q=${encodeURIComponent(namePrefix)}`);
  if (!response.ok) return { users: [], truncated: false };
  return (await response.json()) as { users: AdProxyUser[]; truncated: boolean };
};

/**
 * True if every word in the query is a prefix of the user's AUID, first name, last name,
 * or display name. The AD proxy only prefix-matches one name field at a time, so a query
 * like "jane doe" is searched one word at a time and the results are filtered with this.
 */
export const directoryUserMatchesAllWords = (
  adProxyUser: AdProxyUser,
  queryWords: string[]
): boolean => {
  const fields = [
    adProxyUser.auid,
    adProxyUser.givenName,
    adProxyUser.surname,
    ...(adProxyUser.displayName ?? "").split(/[\s,()[\]]+/),
  ]
    .filter((field): field is string => Boolean(field))
    .map((field) => field.toLowerCase());
  return queryWords.every((word) => fields.some((field) => field.startsWith(word)));
};

/**
 * Rewrites a "last name, first name" query in the directory's display name format
 * ("Doe, Jane"), which the AD proxy prefix-matches against display names. Returns null
 * unless the query has exactly one comma with text on both sides.
 */
export const toDisplayNameQuery = (query: string): string | null => {
  const parts = query.split(",").map((part) => part.trim().replace(/\s+/g, " "));
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) return null;
  return `${parts[0]}, ${parts[1]}`;
};

/**
 * Searches the directory by first name, last name, display name ("last name, first name"),
 * or exact AUID. An exact AUID match is listed first, then display name matches.
 */
export const searchDirectory = async (query: string): Promise<DirectoryUserSearchResult> => {
  const queryWords = query
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((word) => word.length > 0);
  if (queryWords.length === 0) return { users: [], truncated: false };

  const looksLikeAuid = queryWords.length === 1 && /^[a-z0-9._-]+$/.test(queryWords[0]);
  const displayNameQuery = toDisplayNameQuery(query);
  // Two words are enough to narrow the results; searching more would only add requests
  const [exactAuidUser, displayNameResult, ...wordResults] = await Promise.all([
    looksLikeAuid ? lookUpDirectoryUser(queryWords[0]) : Promise.resolve(null),
    displayNameQuery ? searchDirectoryByName(displayNameQuery) : Promise.resolve(null),
    ...queryWords.slice(0, 2).map(searchDirectoryByName),
  ]);

  const usersByAuid = new Map<string, DirectoryUser>();
  if (exactAuidUser) usersByAuid.set(exactAuidUser.auid, exactAuidUser);
  const nameResults = displayNameResult ? [displayNameResult, ...wordResults] : wordResults;
  for (const result of nameResults) {
    for (const adProxyUser of result.users) {
      if (!directoryUserMatchesAllWords(adProxyUser, queryWords)) continue;
      const directoryUser = toDirectoryUser(adProxyUser);
      if (!usersByAuid.has(directoryUser.auid)) usersByAuid.set(directoryUser.auid, directoryUser);
    }
  }
  return {
    users: [...usersByAuid.values()],
    // A display name search is the most specific, so only its limit means matches may be missing
    truncated: displayNameResult
      ? displayNameResult.truncated
      : wordResults.some((result) => result.truncated),
  };
};

/** The AD proxy allows 10 requests per second, so exact AUID lookups start at most this often */
const DIRECTORY_LOOKUP_INTERVAL_MS = 100;

/**
 * Looks up the directory name of each AUID, one at a time and no faster than the AD proxy's
 * rate limit, so a long list of AUIDs does not exhaust its burst allowance. AUIDs not in the
 * directory are left out. If the directory becomes unavailable, the names found so far are
 * returned with stoppedEarly set.
 */
export const lookUpDisplayNames = async (
  auids: string[]
): Promise<{ displayNames: Record<string, string>; stoppedEarly: boolean }> => {
  const displayNames: Record<string, string> = {};
  let previousLookupStartedAt = 0;
  for (const auid of auids) {
    const waitMs = previousLookupStartedAt + DIRECTORY_LOOKUP_INTERVAL_MS - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    previousLookupStartedAt = Date.now();
    try {
      const directoryUser = await lookUpDirectoryUser(auid);
      if (directoryUser) displayNames[auid] = directoryUser.displayName;
    } catch (e) {
      ConsoleLogger.warn(`Access group display names: directory lookup stopped at ${auid}: ${e}`);
      return { displayNames, stoppedEarly: true };
    }
  }
  return { displayNames, stoppedEarly: false };
};

/** The stored display names of the AUIDs still in a group's member or manager list */
export const displayNamesOfCurrentAuids = (
  grant: Pick<AccessGrant, "auids" | "managerAuids" | "auidDisplayNames">
): Record<string, string> => {
  const currentAuids = new Set([...(grant.auids ?? []), ...(grant.managerAuids ?? [])]);
  return Object.fromEntries(
    Object.entries(grant.auidDisplayNames ?? {}).filter(([auid]) => currentAuids.has(auid))
  );
};

/** AUIDs in a group's member or manager list that have no stored display name */
export const auidsMissingDisplayNames = (
  grant: Pick<AccessGrant, "auids" | "managerAuids" | "auidDisplayNames">
): string[] => {
  const displayNames = grant.auidDisplayNames ?? {};
  const allAuids = new Set([...(grant.auids ?? []), ...(grant.managerAuids ?? [])]);
  return [...allAuids].filter((auid) => !displayNames[auid]);
};

/**
 * Adds the directory names found to a group for the AUIDs it lists with no stored name.
 * Returns true if any name was added.
 */
const addFoundDisplayNames = (
  record: AccessGrant_db,
  foundDisplayNames: Record<string, string>
): boolean => {
  const newDisplayNames: Record<string, string> = {};
  for (const auid of auidsMissingDisplayNames(record)) {
    if (foundDisplayNames[auid]) newDisplayNames[auid] = foundDisplayNames[auid];
  }
  if (Object.keys(newDisplayNames).length === 0) return false;
  record.auidDisplayNames = { ...(record.auidDisplayNames ?? {}), ...newDisplayNames };
  return true;
};

/**
 * Looks up directory names for AUIDs of a group and saves the names found. The lookups run
 * outside any transaction; the group is then re-read under a row lock, so changes saved while
 * the lookups ran are kept. Names are not required, so a failure is logged and the AUIDs stay
 * without a name until the next startup audit.
 */
const saveDisplayNames = async (grantId: number, auids: string[]): Promise<void> => {
  try {
    const { displayNames: foundDisplayNames } = await lookUpDisplayNames(auids);
    if (Object.keys(foundDisplayNames).length === 0) return;
    await getORM()
      .em.fork()
      .transactional(async (transactionEm) => {
        const record = await transactionEm.findOne(
          AccessGrant_db,
          { id: grantId },
          { lockMode: LockMode.PESSIMISTIC_WRITE }
        );
        if (record) addFoundDisplayNames(record, foundDisplayNames);
      });
  } catch (e) {
    ConsoleLogger.error(
      `Access group display names: unable to save names for group ${grantId}:`,
      e
    );
  }
};

/** Writes the audit log entry for a member change, if the change added or removed anyone */
const logMembersChanged = (
  record: AccessGrant_db,
  addedAuids: string[],
  removedAuids: string[],
  user: EmssUser | undefined
): void => {
  if (addedAuids.length === 0 && removedAuids.length === 0) return;
  serverLogger.info(
    {
      logId: "accessGrantMembersChanged",
      grantId: record.id,
      grantName: record.name,
      addedAuids,
      removedAuids,
    },
    user
  );
};

const toManagedAccessGrant = (record: AccessGrant_db): ManagedAccessGrant => ({
  id: record.id,
  name: record.name,
  auids: record.auids,
  auidDisplayNames: record.auidDisplayNames ?? {},
  notes: record.notes,
});

// search the NASA directory by name or AUID, for superusers and group managers
router.get("/directorySearch", async (req: Request, res: Response): Promise<void> => {
  const user = getUser(req);
  if (user instanceof Error) {
    res.status(401).json({ status: "error", message: "Unauthorized: Authentication required" });
    return;
  }

  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (query.length < 2) {
    res.status(400).json({ status: "error", message: "q must be at least 2 characters" });
    return;
  }

  try {
    if (!isSuperuser(user)) {
      const em = getORM().em;
      const records = await em.find(AccessGrant_db, {});
      if (!records.some((record) => userCanManageGrant(user, record))) {
        res
          .status(403)
          .json({ status: "error", message: "Forbidden: You do not manage any access groups" });
        return;
      }
    }
    const result = await searchDirectory(query);
    res.status(200).json(result);
  } catch (e) {
    if (e instanceof DirectoryUnavailableError) {
      ConsoleLogger.warn(`Directory search unavailable: ${e.message}`);
      res.status(503).json({ status: "error", message: "Directory search is unavailable" });
      return;
    }
    ConsoleLogger.error(e);
    res.status(500).json({ status: "error", message: `Error processing the GET request ${e}` });
  }
});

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
      .map(toManagedAccessGrant);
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
    // The group is read, changed, and saved under a row lock, so two changes sent at the
    // same time are applied one after the other instead of one overwriting the other
    const saved = await em.transactional(async (transactionEm) => {
      const record = await transactionEm.findOne(
        AccessGrant_db,
        { id: Number(req.params.id) },
        { lockMode: LockMode.PESSIMISTIC_WRITE }
      );
      if (!record) {
        res.status(404).json({ status: "error", message: "Access group not found" });
        return null;
      }
      if (!userCanManageGrant(user, record)) {
        ConsoleLogger.warn(
          `Access group members: unauthorized change attempt by ${user.auid} on group ${record.id} "${record.name}"`
        );
        res
          .status(403)
          .json({ status: "error", message: "Forbidden: You do not manage this access group" });
        return null;
      }

      const result = applyMemberChange(record.auids ?? [], req.body);
      if (result === null) {
        res
          .status(400)
          .json({ status: "error", message: "add and remove must be arrays of strings" });
        return null;
      }
      // Reject the whole request so the manager sees which AUIDs were already in the group
      if (result.alreadyMembers.length > 0) {
        res.status(409).json({
          status: "error",
          message: `Already in "${record.name}": ${result.alreadyMembers.join(", ")}`,
        });
        return null;
      }

      record.auids = result.auids;
      record.auidDisplayNames = displayNamesOfCurrentAuids(record);
      return { record, result };
    });
    if (saved === null) return;
    const { record, result } = saved;

    logMembersChanged(record, result.added, result.removed, user);
    if (result.added.length > 0) {
      await saveDisplayNames(record.id, result.added);
      await em.refresh(record);
    }

    res.status(200).json({
      status: "success",
      message: "Access group members updated",
      data: toManagedAccessGrant(record),
    });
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
  const { id, name, auids, loadedAuids, managerAuids, notes } =
    req.body as AccessGrantUpsertRequest;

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
  // loadedAuids is optional so older clients that do not send it replace the member list
  const cleanedLoadedAuids = loadedAuids === undefined ? undefined : sanitizeAuids(loadedAuids);
  if (cleanedLoadedAuids === null) {
    res.status(400).json({ status: "error", message: "loadedAuids must be an array of strings" });
    return;
  }
  const cleanedNotes = typeof notes === "string" ? notes.trim() || undefined : undefined;

  const requestUser = getUser(req);
  const user = requestUser instanceof Error ? undefined : requestUser;
  const em = getORM().em;

  try {
    if (id) {
      // The group is read, changed, and saved under a row lock, so a manager's change sent at
      // the same time is not overwritten
      const saved = await em.transactional(async (transactionEm) => {
        const record = await transactionEm.findOne(
          AccessGrant_db,
          { id: Number(id) },
          { lockMode: LockMode.PESSIMISTIC_WRITE }
        );
        if (!record) return null;
        const previousAuids = record.auids ?? [];
        const previousManagerAuids = record.managerAuids ?? [];
        // The same managers in a different order are not a change
        const managersChanged =
          cleanedManagerAuids !== undefined &&
          [...cleanedManagerAuids].sort().join(",") !== [...previousManagerAuids].sort().join(",");
        record.name = name.trim();
        record.auids = applyMemberListEdit(
          previousAuids,
          cleanedLoadedAuids ?? previousAuids,
          cleanedAuids
        );
        if (managersChanged) record.managerAuids = cleanedManagerAuids;
        record.auidDisplayNames = displayNamesOfCurrentAuids(record);
        record.notes = cleanedNotes;
        return { record, previousAuids, previousManagerAuids, managersChanged };
      });
      if (saved === null) {
        res.status(404).json({ status: "error", message: "Access group not found" });
        return;
      }
      const { record, previousAuids, previousManagerAuids, managersChanged } = saved;

      const previousAuidSet = new Set(previousAuids);
      const currentAuidSet = new Set(record.auids);
      logMembersChanged(
        record,
        record.auids.filter((auid) => !previousAuidSet.has(auid)),
        previousAuids.filter((auid) => !currentAuidSet.has(auid)),
        user
      );
      if (managersChanged) {
        serverLogger.info(
          {
            logId: "accessGrantManagersChanged",
            grantId: record.id,
            grantName: record.name,
            previousManagerAuids,
            managerAuids: record.managerAuids,
          },
          user
        );
      }
      res.status(200).json({ status: "success", message: "Access group updated", data: record });
      // Names are looked up after the response so a long list of new AUIDs does not delay it
      void saveDisplayNames(record.id, auidsMissingDisplayNames(record));
    } else {
      const record = em.create(AccessGrant_db, {
        name: name.trim(),
        auids: cleanedAuids,
        managerAuids: cleanedManagerAuids ?? [],
        auidDisplayNames: {},
        notes: cleanedNotes,
      });
      await em.persist(record).flush();
      serverLogger.info(
        {
          logId: "accessGrantCreated",
          grantId: record.id,
          grantName: record.name,
          auids: record.auids,
          managerAuids: record.managerAuids,
        },
        user
      );
      res.status(201).json({ status: "success", message: "Access group created", data: record });
      // Names are looked up after the response so a long list of new AUIDs does not delay it
      void saveDisplayNames(record.id, auidsMissingDisplayNames(record));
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
    const user = getUser(req);
    serverLogger.info(
      {
        logId: "accessGrantDeleted",
        grantId: record.id,
        grantName: record.name,
        auids: record.auids,
        managerAuids: record.managerAuids,
      },
      user instanceof Error ? undefined : user
    );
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
 * Startup audit: looks up directory names for every AUID in any access group that has no
 * stored name (for example, AUIDs added before names were stored, or added while the
 * directory was unavailable) and saves them. Each AUID is looked up once even if it is in
 * several groups. AUIDs not in the directory, and any left when the directory becomes
 * unavailable, stay without a name and are tried again at the next startup.
 */
export async function backfillAccessGrantDisplayNames(): Promise<void> {
  const readEm = getORM().em.fork();
  const records = await readEm.find(AccessGrant_db, {});
  const missingAuids = [...new Set(records.flatMap(auidsMissingDisplayNames))];
  if (missingAuids.length === 0) {
    ConsoleLogger.info("Access group display names: every AUID has a stored name");
    return;
  }

  ConsoleLogger.info(
    `Access group display names: looking up ${missingAuids.length} AUID(s) with no stored name`
  );
  const { displayNames: foundDisplayNames, stoppedEarly } = await lookUpDisplayNames(missingAuids);

  // Re-read the groups after the lookups so edits saved while they ran are kept
  const writeEm = getORM().em.fork();
  const currentRecords = await writeEm.find(AccessGrant_db, {});
  let updatedGroupCount = 0;
  for (const record of currentRecords) {
    if (addFoundDisplayNames(record, foundDisplayNames)) updatedGroupCount++;
  }
  await writeEm.flush();

  ConsoleLogger.info(
    `Access group display names: found ${Object.keys(foundDisplayNames).length} of ${
      missingAuids.length
    } name(s), updated ${updatedGroupCount} group(s)${
      stoppedEarly
        ? "; the directory became unavailable, the rest will be tried at next startup"
        : ""
    }`
  );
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
