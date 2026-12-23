import { faTrashAlt } from "@fortawesome/free-regular-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { FunctionComponent, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useLocation } from "react-router";
import { getCurrentUser } from "packages/getCurrentUser";
import { isSuperuser } from "utils/user";
import adminCommon from "./adminCommon.module.css";

function useQuery() {
  return new URLSearchParams(useLocation().search);
}

export const parseAuidsInput = (raw: string): { auids: string[]; error: string | null } => {
  if (raw.trim().length === 0) return { auids: [], error: null };

  const auids = raw.split(",").map((auid) => auid.trim());
  if (auids.some((auid) => auid.length === 0 || /[\s;"'[\]]/.test(auid))) {
    return { auids: [], error: "Enter one unquoted AUID per comma-separated entry." };
  }
  return { auids, error: null };
};

/** Directory search results for one query, kept with the query so stale results are not shown */
type AuidPickerSearchState = {
  query: string;
  result: DirectoryUserSearchResult | null;
  failed: boolean;
};

/**
 * Search box that finds users in the NASA directory (through CODA's AD proxy endpoint) by
 * first name, last name, "last name, first name", or AUID, and lists each match with its
 * name and AUID. Choosing a match calls onAdd. When nothing matches, or the directory is
 * unavailable, pressing Enter adds the typed text as comma-separated AUIDs.
 */
export const AuidPicker: FunctionComponent<{
  inputId: string;
  /** AUIDs already in the list; shown as already added and rejected if typed */
  existingAuids: string[];
  onAdd: (auids: string[], displayNames: Record<string, string>) => void;
  describedBy?: string;
}> = ({ inputId, existingAuids, onAdd, describedBy }) => {
  const [searchText, setSearchText] = useState<string>("");
  const [searchState, setSearchState] = useState<AuidPickerSearchState | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [entryError, setEntryError] = useState<string | null>(null);
  const [inputIsFocused, setInputIsFocused] = useState<boolean>(false);

  const listboxId = `${inputId}-results`;
  const existingAuidSet = useMemo(() => new Set(existingAuids), [existingAuids]);
  const trimmedSearchText = searchText.trim();
  // Text with a comma is searched too: it may be "last name, first name" or a list of AUIDs,
  // and a list of AUIDs finds no matches, so Enter then adds it as AUIDs
  const isSearchable = trimmedSearchText.length >= 2;
  const currentSearch =
    isSearchable && searchState?.query === trimmedSearchText ? searchState : null;
  const isSearching = isSearchable && currentSearch === null;
  const matchingUsers = currentSearch?.result?.users ?? [];
  const showDropdown = inputIsFocused && isSearchable;

  useEffect(() => {
    if (!isSearchable) return;
    const abortController = new AbortController();
    // Wait for a pause in typing so each keystroke does not query the rate-limited directory
    const debounceTimer = setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/v1/db/accessGrants/directorySearch?q=${encodeURIComponent(trimmedSearchText)}`,
          { signal: abortController.signal }
        );
        if (!response.ok) throw new Error(response.statusText);
        const result: DirectoryUserSearchResult = await response.json();
        setSearchState({ query: trimmedSearchText, result, failed: false });
      } catch {
        if (abortController.signal.aborted) return;
        setSearchState({ query: trimmedSearchText, result: null, failed: true });
      }
      setHighlightedIndex(-1);
    }, 300);
    return () => {
      clearTimeout(debounceTimer);
      abortController.abort();
    };
  }, [trimmedSearchText, isSearchable]);

  const clearSearch = () => {
    setSearchText("");
    setHighlightedIndex(-1);
    setEntryError(null);
  };

  const chooseUser = (directoryUser: DirectoryUser) => {
    if (existingAuidSet.has(directoryUser.auid)) return;
    onAdd([directoryUser.auid], { [directoryUser.auid]: directoryUser.displayName });
    clearSearch();
  };

  const addTypedAuids = () => {
    const parsed = parseAuidsInput(searchText);
    if (parsed.error) {
      setEntryError(parsed.error);
      return;
    }
    const typedAuids = [...new Set(parsed.auids.map((auid) => auid.toLowerCase()))];
    const alreadyAdded = typedAuids.filter((auid) => existingAuidSet.has(auid));
    if (alreadyAdded.length > 0) {
      setEntryError(`Already added: ${alreadyAdded.join(", ")}`);
      return;
    }
    if (typedAuids.length > 0) onAdd(typedAuids, {});
    clearSearch();
  };

  const handleEnter = () => {
    if (highlightedIndex >= 0 && matchingUsers[highlightedIndex]) {
      chooseUser(matchingUsers[highlightedIndex]);
      return;
    }
    if (!isSearchable || currentSearch?.failed) {
      addTypedAuids();
      return;
    }
    if (isSearching) return;
    const exactAuidMatch = matchingUsers.find(
      (directoryUser) => directoryUser.auid === trimmedSearchText.toLowerCase()
    );
    if (exactAuidMatch) {
      chooseUser(exactAuidMatch);
      return;
    }
    // With matches listed, the search text is usually a name, so adding it as an AUID
    // would be wrong; ask the user to choose a match instead
    if (matchingUsers.length > 0) {
      setEntryError("Choose a match from the list.");
      return;
    }
    addTypedAuids();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" && matchingUsers.length > 0) {
      event.preventDefault();
      setHighlightedIndex((previous) => (previous + 1) % matchingUsers.length);
    } else if (event.key === "ArrowUp" && matchingUsers.length > 0) {
      event.preventDefault();
      setHighlightedIndex((previous) => (previous <= 0 ? matchingUsers.length - 1 : previous - 1));
    } else if (event.key === "Escape") {
      clearSearch();
    } else if (event.key === "Enter") {
      // Keep Enter from submitting a surrounding form
      event.preventDefault();
      handleEnter();
    }
  };

  let dropdownStatus: string | null = null;
  if (isSearching) {
    dropdownStatus = "Searching…";
  } else if (currentSearch?.failed) {
    dropdownStatus =
      "Directory search is unavailable. Type AUIDs separated by commas and press Enter to add them.";
  } else if (matchingUsers.length === 0) {
    const typedAuids = parseAuidsInput(trimmedSearchText);
    dropdownStatus =
      typedAuids.error || typedAuids.auids.length === 0
        ? "No matches."
        : `No matches. Press Enter to add ${typedAuids.auids.join(", ")} as ${
            typedAuids.auids.length === 1 ? "an AUID" : "AUIDs"
          }.`;
  }

  return (
    <div className={adminCommon.auidPicker}>
      <input
        id={inputId}
        type="text"
        role="combobox"
        aria-expanded={showDropdown && matchingUsers.length > 0}
        aria-controls={listboxId}
        aria-autocomplete="list"
        aria-activedescendant={
          highlightedIndex >= 0 ? `${listboxId}-${highlightedIndex}` : undefined
        }
        aria-describedby={describedBy}
        aria-invalid={entryError !== null}
        value={searchText}
        onChange={(event) => {
          setSearchText(event.target.value);
          setHighlightedIndex(-1);
          setEntryError(null);
        }}
        onKeyDown={handleKeyDown}
        onFocus={() => setInputIsFocused(true)}
        onBlur={() => setInputIsFocused(false)}
        className={adminCommon.formInput}
        spellCheck={false}
        autoComplete="off"
        placeholder="Search by first name, last name, or AUID"
      />
      {showDropdown ? (
        <div className={adminCommon.auidPickerDropdown}>
          {dropdownStatus ? (
            <div className={adminCommon.auidPickerStatus} aria-live="polite">
              {dropdownStatus}
            </div>
          ) : null}
          <ul id={listboxId} role="listbox" className={adminCommon.auidPickerResults}>
            {matchingUsers.map((directoryUser, index) => {
              const alreadyAdded = existingAuidSet.has(directoryUser.auid);
              const optionClassNames = [adminCommon.auidPickerOption];
              if (index === highlightedIndex)
                optionClassNames.push(adminCommon.auidPickerOptionHighlighted);
              if (alreadyAdded) optionClassNames.push(adminCommon.auidPickerOptionDisabled);
              return (
                <li
                  key={directoryUser.auid}
                  id={`${listboxId}-${index}`}
                  role="option"
                  aria-selected={index === highlightedIndex}
                  aria-disabled={alreadyAdded}
                  className={optionClassNames.join(" ")}
                  // mousedown instead of click so the input keeps focus and the list stays open
                  onMouseDown={(event) => {
                    event.preventDefault();
                    chooseUser(directoryUser);
                  }}
                  onMouseEnter={() => setHighlightedIndex(index)}
                >
                  <span className={adminCommon.auidName}>{directoryUser.displayName}</span>
                  <span className={adminCommon.recordMeta}>
                    {directoryUser.auid}
                    {alreadyAdded ? " (already added)" : ""}
                  </span>
                </li>
              );
            })}
          </ul>
          {currentSearch?.result?.truncated ? (
            <div className={adminCommon.auidPickerStatus}>
              More matches exist. Type more of the name to narrow the list.
            </div>
          ) : null}
        </div>
      ) : null}
      {entryError ? <div className={adminCommon.statusErrorMessage}>{entryError}</div> : null}
    </div>
  );
};

/**
 * List of AUIDs with the directory name stored for each, sorted by name, with a remove
 * button per entry. AUIDs added before names were stored show only the AUID.
 */
export const AuidList: FunctionComponent<{
  auids: string[];
  displayNames: Record<string, string>;
  onRemove: (auid: string) => void;
  /** Group or list name used in each remove button's accessible label */
  listName: string;
  emptyText: string;
}> = ({ auids, displayNames, onRemove, listName, emptyText }) => {
  if (auids.length === 0) return <p className={adminCommon.emptyState}>{emptyText}</p>;
  const sortedAuids = [...auids].sort((first, second) =>
    (displayNames[first] ?? first).localeCompare(displayNames[second] ?? second)
  );
  return (
    <ul className={adminCommon.recordList}>
      {sortedAuids.map((auid) => (
        <li key={auid} className={adminCommon.recordItem}>
          <span className={adminCommon.auidName}>
            {displayNames[auid] ?? auid}
            {displayNames[auid] ? <span className={adminCommon.recordMeta}> {auid}</span> : null}
          </span>
          <button
            type="button"
            className={adminCommon.deleteButton}
            onClick={() => onRemove(auid)}
            aria-label={`Remove ${displayNames[auid] ?? auid} (${auid}) from ${listName}`}
          >
            <FontAwesomeIcon icon={faTrashAlt} />
          </button>
        </li>
      ))}
    </ul>
  );
};

export const EditAccessGrantRecord: FunctionComponent = () => {
  const [name, setName] = useState<string>("");
  const [auids, setAuids] = useState<string[]>([]);
  const [managerAuids, setManagerAuids] = useState<string[]>([]);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<string>("");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const navigate = useNavigate();
  const query = useQuery();
  const id = query.get("id");

  useEffect(() => {
    (async () => {
      const user = await getCurrentUser();
      if (user instanceof Error || !isSuperuser(user)) {
        navigate("/");
        return;
      }
      if (id) {
        const response = await fetch(`/api/v1/db/accessGrants/${id}`);
        if (!response.ok) return;
        const data: AccessGrant = await response.json();
        setName(data.name);
        setAuids(data.auids);
        setManagerAuids(data.managerAuids ?? []);
        setDisplayNames(data.auidDisplayNames ?? {});
        setNotes(data.notes ?? "");
      }
    })();
  }, [navigate, id]);

  const addDisplayNames = (newDisplayNames: Record<string, string>) =>
    setDisplayNames((previous) => ({ ...previous, ...newDisplayNames }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    const data: AccessGrantUpsertRequest = {
      id: id ? parseInt(id, 10) : undefined,
      name: name.trim(),
      auids,
      managerAuids,
      notes: notes.trim() || undefined,
    };
    const res = await fetch(`/api/v1/db/accessGrants`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ message: res.statusText }));
      setSubmitError(body.message ?? res.statusText);
      return;
    }
    navigate("/admin/accessGrants");
  };

  return (
    <main className={adminCommon.page}>
      <div className={adminCommon.container}>
        <Link to="/admin/accessGrants" className={adminCommon.backLink}>
          ← Access Groups
        </Link>
        <h1 className={adminCommon.pageTitle}>{id ? "Edit" : "Create"} Access Group</h1>
        <p className={adminCommon.introText}>
          Define a named list of LaunchPad AUIDs. Assign this group to a media override to restrict
          it to group members.
        </p>

        <section className={adminCommon.section}>
          <h2 className={adminCommon.sectionHeading}>Group Details</h2>
          <div className={adminCommon.details}>
            <form onSubmit={handleSubmit} className={adminCommon.form}>
              <div className={adminCommon.formGroup}>
                <label htmlFor="name" className={adminCommon.formLabel}>
                  Name
                </label>
                <input
                  id="name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={adminCommon.formInput}
                  placeholder="e.g. Artemis Video Reviewers"
                  required
                />
                <span className={adminCommon.formHint}>
                  Display name. Shown in the Media Override form&apos;s access group dropdown.
                </span>
              </div>

              <div className={adminCommon.formGroup}>
                <label htmlFor="auids" className={adminCommon.formLabel}>
                  AUIDs ({auids.length})
                </label>
                <AuidPicker
                  inputId="auids"
                  existingAuids={auids}
                  onAdd={(addedAuids, addedDisplayNames) => {
                    setAuids((previous) => [...previous, ...addedAuids]);
                    addDisplayNames(addedDisplayNames);
                  }}
                  describedBy="auids-format"
                />
                <span id="auids-format" className={adminCommon.formHint}>
                  Search by first name, last name, <code>last name, first name</code>, or AUID and
                  choose a match, or type AUIDs separated by commas, for example{" "}
                  <code>narmstra, ealdrin</code>, and press Enter.
                </span>
                <AuidList
                  auids={auids}
                  displayNames={displayNames}
                  onRemove={(auid) =>
                    setAuids((previous) => previous.filter((existing) => existing !== auid))
                  }
                  listName="the group"
                  emptyText="No AUIDs in this group."
                />
              </div>

              <div className={adminCommon.formGroup}>
                <label htmlFor="managerAuids" className={adminCommon.formLabel}>
                  Managers (optional, {managerAuids.length})
                </label>
                <AuidPicker
                  inputId="managerAuids"
                  existingAuids={managerAuids}
                  onAdd={(addedAuids, addedDisplayNames) => {
                    setManagerAuids((previous) => [...previous, ...addedAuids]);
                    addDisplayNames(addedDisplayNames);
                  }}
                  describedBy="managerAuids-format"
                />
                <span id="managerAuids-format" className={adminCommon.formHint}>
                  Users who may add and remove AUIDs in this group from the Restricted Video Access
                  page. Managers cannot rename or delete the group. Superusers can always manage
                  every group.
                </span>
                <AuidList
                  auids={managerAuids}
                  displayNames={displayNames}
                  onRemove={(auid) =>
                    setManagerAuids((previous) => previous.filter((existing) => existing !== auid))
                  }
                  listName="the managers"
                  emptyText="No managers."
                />
              </div>

              <div className={adminCommon.formGroup}>
                <label htmlFor="notes" className={adminCommon.formLabel}>
                  Notes (optional)
                </label>
                <textarea
                  id="notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className={adminCommon.formTextarea}
                  rows={3}
                  placeholder="Free-form notes about this access group"
                />
              </div>

              {submitError ? (
                <div className={adminCommon.statusErrorMessage}>{submitError}</div>
              ) : null}

              <div className={adminCommon.formActions}>
                <button type="submit" className={adminCommon.buttonSubmit}>
                  {id ? "Update Group" : "Create Group"}
                </button>
                <Link to="/admin/accessGrants" className={adminCommon.buttonCancel}>
                  Cancel
                </Link>
              </div>
            </form>
          </div>
        </section>
      </div>
    </main>
  );
};
