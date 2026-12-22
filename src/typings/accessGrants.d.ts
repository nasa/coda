type AccessGrant = {
  id: number;
  name: string;
  auids: string[];
  /** AUIDs of non-superusers allowed to add and remove AUIDs in this group */
  managerAuids: string[];
  notes?: string;
};

type AccessGrantUpsertRequest = {
  id?: number;
  name: string;
  auids: string[];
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
type ManagedAccessGrant = Pick<AccessGrant, "id" | "name" | "auids" | "notes">;

/** Members to add to and remove from an access group, applied against the stored list */
type ManagedAccessGrantMemberChange = {
  add?: string[];
  remove?: string[];
};

/** Summary of a restricted-override eligibility for a single visitor */
type VisitorRestrictedAccess = {
  overrideId: number;
  overrideType: MediaMedium;
  grantId: number;
  grantName: string;
};
