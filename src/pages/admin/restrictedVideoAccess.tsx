import { faTrashAlt } from "@fortawesome/free-regular-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { FunctionComponent, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { getCurrentUser } from "packages/getCurrentUser";
import { isSuperuser } from "utils/user";
import { parseAuidsInput } from "./accessGrantUpsert";
import adminCommon from "./adminCommon.module.css";

/**
 * Page where access group managers (and superusers) add and remove the AUIDs allowed to
 * view restricted video. A group is shown only to users whose AUID is in the group's manager
 * list; superusers see every group. Managers are assigned on the superuser Access Groups page.
 */
const RestrictedVideoAccess: FunctionComponent = () => {
  const navigate = useNavigate();
  const [userIsSuperuser, setUserIsSuperuser] = useState<boolean>(false);
  const [managedGrants, setManagedGrants] = useState<ManagedAccessGrant[] | null>(null);
  const [addInputByGrantId, setAddInputByGrantId] = useState<Record<number, string>>({});
  const [errorByGrantId, setErrorByGrantId] = useState<Record<number, string | null>>({});
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const user = await getCurrentUser();
      if (user instanceof Error) {
        navigate("/");
        return;
      }
      const superuser = isSuperuser(user);
      setUserIsSuperuser(superuser);

      const response = await fetch(`/api/v1/db/accessGrants/managed`);
      if (!response.ok) {
        setLoadError(`Unable to load access groups: ${response.statusText}`);
        return;
      }
      const data: ManagedAccessGrant[] = await response.json();
      // Users who manage no groups have no reason to be on this page
      if (!superuser && data.length === 0) {
        navigate("/");
        return;
      }
      setManagedGrants(data);
    })();
  }, [navigate]);

  const setGrantError = (grantId: number, message: string | null) =>
    setErrorByGrantId((previous) => ({ ...previous, [grantId]: message }));

  const submitMemberChange = async (
    grantId: number,
    change: ManagedAccessGrantMemberChange
  ): Promise<boolean> => {
    setGrantError(grantId, null);
    const res = await fetch(`/api/v1/db/accessGrants/managed/${grantId}/members`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(change),
    });
    const body = await res.json().catch(() => ({ message: res.statusText }));
    if (!res.ok) {
      setGrantError(grantId, body.message ?? res.statusText);
      return false;
    }
    const updatedGrant: ManagedAccessGrant = body.data;
    setManagedGrants((previous) =>
      (previous ?? []).map((grant) => (grant.id === grantId ? updatedGrant : grant))
    );
    return true;
  };

  const handleAdd = async (event: React.FormEvent, grantId: number) => {
    event.preventDefault();
    const parsed = parseAuidsInput(addInputByGrantId[grantId] ?? "");
    if (parsed.error) {
      setGrantError(grantId, parsed.error);
      return;
    }
    if (parsed.auids.length === 0) return;
    const succeeded = await submitMemberChange(grantId, { add: parsed.auids });
    if (succeeded) setAddInputByGrantId((previous) => ({ ...previous, [grantId]: "" }));
  };

  const handleRemove = async (grant: ManagedAccessGrant, auid: string) => {
    if (!confirm(`Remove ${auid} from "${grant.name}"? They will lose access to its video.`))
      return;
    await submitMemberChange(grant.id, { remove: [auid] });
  };

  return (
    <main className={adminCommon.page}>
      <div className={adminCommon.container}>
        {userIsSuperuser ? (
          <Link to="/admin" className={adminCommon.backLink}>
            ← Admin
          </Link>
        ) : null}
        <h1 className={adminCommon.pageTitle}>Restricted Video Access</h1>
        <p className={adminCommon.introText}>
          Add or remove LaunchPad AUIDs for the access groups you manage. Users in a group can view
          the restricted video assigned to that group. Changes apply the next time the user loads
          CODA.
        </p>

        {loadError ? <div className={adminCommon.statusErrorMessage}>{loadError}</div> : null}

        {managedGrants !== null && managedGrants.length === 0 ? (
          <p className={adminCommon.emptyState}>
            No access groups defined. Create one on the Access Groups admin page.
          </p>
        ) : null}

        {(managedGrants ?? []).map((grant) => {
          const addInput = addInputByGrantId[grant.id] ?? "";
          const grantError = errorByGrantId[grant.id];
          return (
            <section
              key={grant.id}
              className={adminCommon.section}
              aria-labelledby={`grant-${grant.id}-heading`}
            >
              <h2 id={`grant-${grant.id}-heading`} className={adminCommon.sectionHeading}>
                {grant.name}
              </h2>
              <div className={adminCommon.details}>
                {grant.notes ? <p className={adminCommon.descriptionText}>{grant.notes}</p> : null}

                <form onSubmit={(event) => handleAdd(event, grant.id)} className={adminCommon.form}>
                  <div className={adminCommon.formGroup}>
                    <label htmlFor={`grant-${grant.id}-add`} className={adminCommon.formLabel}>
                      Add AUIDs
                    </label>
                    <input
                      id={`grant-${grant.id}-add`}
                      type="text"
                      value={addInput}
                      onChange={(event) =>
                        setAddInputByGrantId((previous) => ({
                          ...previous,
                          [grant.id]: event.target.value,
                        }))
                      }
                      className={adminCommon.formInput}
                      spellCheck={false}
                      placeholder="narmstra, ealdrin"
                      aria-describedby={`grant-${grant.id}-add-hint`}
                    />
                    <span id={`grant-${grant.id}-add-hint`} className={adminCommon.formHint}>
                      Separate multiple AUIDs with commas.
                    </span>
                  </div>
                  {grantError ? (
                    <div className={adminCommon.statusErrorMessage}>{grantError}</div>
                  ) : null}
                  <div className={adminCommon.formActions}>
                    <button
                      type="submit"
                      className={adminCommon.buttonSubmit}
                      disabled={addInput.trim().length === 0}
                    >
                      Add
                    </button>
                  </div>
                </form>

                <h3 className={adminCommon.formLabel} style={{ marginTop: "16px" }}>
                  {grant.auids.length} AUID{grant.auids.length === 1 ? "" : "s"} with access
                </h3>
                {grant.auids.length === 0 ? (
                  <p className={adminCommon.emptyState}>No AUIDs in this group.</p>
                ) : (
                  <ul className={adminCommon.dateGroupRecords}>
                    {[...grant.auids].sort().map((auid) => (
                      <li key={auid} className={adminCommon.recordItem}>
                        <span className={adminCommon.recordLink}>{auid}</span>
                        <button
                          type="button"
                          className={adminCommon.deleteButton}
                          onClick={() => handleRemove(grant, auid)}
                          aria-label={`Remove ${auid} from ${grant.name}`}
                        >
                          <FontAwesomeIcon icon={faTrashAlt} />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </main>
  );
};

export default RestrictedVideoAccess;
