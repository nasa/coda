type AccessGrant = {
  id: number;
  name: string;
  auids: string[];
  /** AUIDs of non-superusers allowed to add and remove AUIDs in this group */
  managerAuids: string[];
  /** Directory display name for each AUID in auids or managerAuids, looked up when the AUID is added */
  auidDisplayNames: Record<string, string>;
  notes?: string;
};

type AccessGrantUpsertRequest = {
  id?: number;
  name: string;
  auids: string[];
  /**
   * On update, the member list as it was when the form was loaded. The server applies only the
   * difference between it and auids, so members changed by someone else in the meantime are kept.
   */
  loadedAuids?: string[];
  managerAuids?: string[];
  notes?: string;
};

type AccessGrantListItem = {
  id: number;
  name: string;
  auidCount: number;
  managerCount: number;
  notes?: string;
};

/** Access group as shown to a group manager: members are editable, managers are read-only */
type ManagedAccessGrant = Pick<AccessGrant, "id" | "name" | "auids" | "auidDisplayNames" | "notes">;

/** Members to add to and remove from an access group, applied against the stored list */
type ManagedAccessGrantMemberChange = {
  add?: string[];
  remove?: string[];
};

/** A user found in the NASA Active Directory through the EMSS AD proxy */
type DirectoryUser = {
  auid: string;
  displayName: string;
};

/** Response from the access group directory search endpoint */
type DirectoryUserSearchResult = {
  users: DirectoryUser[];
  /** True when the directory returned the maximum number of results, so more may exist */
  truncated: boolean;
};

/** Summary of a restricted-override eligibility for a single visitor */
type VisitorRestrictedAccess = {
  overrideId: number;
  overrideType: MediaMedium;
  grantId: number;
  grantName: string;
};
