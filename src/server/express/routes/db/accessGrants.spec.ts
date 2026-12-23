import { EmssUser } from "@emss/oauth2-proxy-common";
import fetchWithTimeout from "utils/fetch-with-timeout";
import { getORM } from "server/express/global";
import {
  applyMemberChange,
  auidsMissingDisplayNames,
  backfillAccessGrantDisplayNames,
  lookUpDisplayNames,
  directoryUserMatchesAllWords,
  sanitizeAuids,
  searchDirectory,
  toDirectoryUser,
  toDisplayNameQuery,
  updateDisplayNames,
  userCanManageGrant,
  userIsInGrant,
} from "./accessGrants";

vi.mock("utils/fetch-with-timeout", () => ({ default: vi.fn() }));
const mockedFetchWithTimeout = vi.mocked(fetchWithTimeout);
vi.mock("server/express/global", () => ({ getORM: vi.fn() }));
const mockedGetORM = vi.mocked(getORM);

const createAdProxyUser = (auid: string, givenName: string, surname: string) => ({
  auid,
  displayName: `${surname}, ${givenName} (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]`,
  givenName,
  surname,
});

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Responds to AD proxy requests from a map of AUID to user; name searches return every user */
const mockAdProxy = (usersByAuid: Record<string, ReturnType<typeof createAdProxyUser>>) => {
  mockedFetchWithTimeout.mockImplementation(async (url: string) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.searchParams.has("q")) {
      return jsonResponse(200, { users: Object.values(usersByAuid), truncated: false });
    }
    const auid = decodeURIComponent(parsedUrl.pathname.split("/").pop() ?? "");
    const user = usersByAuid[auid];
    return user ? jsonResponse(200, { user }) : jsonResponse(404, { error: "not found" });
  });
};

const createUser = (auid: string, roles: string[] = []): EmssUser => ({
  uupic: "1234",
  email: "test@nasa.gov",
  auid,
  givenname: "Test",
  surname: "User",
  display_name: "User, Test (JSC-XX)",
  roles: roles as EmssUser["roles"],
  uscitizen: true,
  legal_permanent_resident: true,
  usperson: true,
  ip_address: "1.2.3.4",
});

describe("sanitizeAuids", () => {
  it("returns an empty array for an empty array", () => {
    expect(sanitizeAuids([])).toEqual([]);
  });

  it("trims whitespace and drops entries that are blank after trimming", () => {
    expect(sanitizeAuids(["  narmstra  ", "   ", "\t\n", "ealdrin"])).toEqual([
      "narmstra",
      "ealdrin",
    ]);
  });

  it("lowercases every AUID", () => {
    expect(sanitizeAuids(["NArmstra", "EAldrin"])).toEqual(["narmstra", "ealdrin"]);
  });

  it("returns null when any entry is not a string", () => {
    expect(sanitizeAuids(["narmstra", 42])).toBeNull();
    expect(sanitizeAuids(["narmstra", null])).toBeNull();
    expect(sanitizeAuids(["narmstra", { auid: "ealdrin" }])).toBeNull();
  });

  it("returns null when input is not an array", () => {
    expect(sanitizeAuids("narmstra")).toBeNull();
    expect(sanitizeAuids(undefined)).toBeNull();
    expect(sanitizeAuids(null)).toBeNull();
    expect(sanitizeAuids({})).toBeNull();
  });
});

describe("userIsInGrant", () => {
  it("returns true for a superuser even when not in the grant's auids", () => {
    const user = createUser("narmstra", ["CODA-Superuser"]);
    expect(userIsInGrant(user, { auids: ["ealdrin"] })).toBe(true);
  });

  it("returns true for a superuser when the grant has no auids at all", () => {
    const user = createUser("narmstra", ["EMSS-Superuser"]);
    expect(userIsInGrant(user, { auids: [] })).toBe(true);
  });

  it("returns true when the user's AUID is in the grant", () => {
    const user = createUser("narmstra");
    expect(userIsInGrant(user, { auids: ["ealdrin", "narmstra"] })).toBe(true);
  });

  it("is case-insensitive when matching the user's AUID against the grant", () => {
    const user = createUser("NArmstra");
    expect(userIsInGrant(user, { auids: ["narmstra"] })).toBe(true);
  });

  it("returns false when the user is not a superuser and not in the grant", () => {
    const user = createUser("narmstra");
    expect(userIsInGrant(user, { auids: ["ealdrin"] })).toBe(false);
  });

  it("returns false when the user has no auid", () => {
    const user = createUser("");
    expect(userIsInGrant(user, { auids: ["narmstra"] })).toBe(false);
  });

  it("returns false for a null or undefined user", () => {
    expect(userIsInGrant(null, { auids: ["narmstra"] })).toBe(false);
    expect(userIsInGrant(undefined, { auids: ["narmstra"] })).toBe(false);
  });

  it("returns false when grant.auids is not an array", () => {
    const user = createUser("narmstra");
    expect(userIsInGrant(user, { auids: undefined as unknown as string[] })).toBe(false);
  });
});

describe("userCanManageGrant", () => {
  it("returns true for a superuser even when not in the grant's managerAuids", () => {
    const user = createUser("narmstra", ["CODA-Superuser"]);
    expect(userCanManageGrant(user, { managerAuids: [] })).toBe(true);
  });

  it("returns true when the user's AUID is in managerAuids, case-insensitively", () => {
    const user = createUser("NArmstra");
    expect(userCanManageGrant(user, { managerAuids: ["ealdrin", "narmstra"] })).toBe(true);
  });

  it("returns false when the user is only a member of the grant, not a manager", () => {
    const user = createUser("narmstra");
    expect(userCanManageGrant(user, { managerAuids: ["ealdrin"] })).toBe(false);
  });

  it("returns false when the user has no auid or is missing", () => {
    expect(userCanManageGrant(createUser(""), { managerAuids: [""] })).toBe(false);
    expect(userCanManageGrant(null, { managerAuids: ["narmstra"] })).toBe(false);
  });

  it("returns false when managerAuids is missing on a record created before managers existed", () => {
    const user = createUser("narmstra");
    expect(userCanManageGrant(user, { managerAuids: undefined as unknown as string[] })).toBe(
      false
    );
  });
});

describe("applyMemberChange", () => {
  it("adds new AUIDs after the existing ones, lowercased and trimmed", () => {
    expect(applyMemberChange(["narmstra"], { add: [" EAldrin "] })).toEqual({
      auids: ["narmstra", "ealdrin"],
      added: ["ealdrin"],
      removed: [],
      alreadyMembers: [],
    });
  });

  it("adds an AUID repeated in the request only once", () => {
    expect(applyMemberChange(["narmstra"], { add: ["ealdrin", "EALDRIN"] })).toEqual({
      auids: ["narmstra", "ealdrin"],
      added: ["ealdrin"],
      removed: [],
      alreadyMembers: [],
    });
  });

  it("reports AUIDs that are already members, case-insensitively", () => {
    expect(
      applyMemberChange(["narmstra", "mcollins"], { add: ["NArmstra", "ealdrin", "narmstra"] })
        ?.alreadyMembers
    ).toEqual(["narmstra"]);
  });

  it("does not report an AUID as already a member when the same request removes it", () => {
    expect(
      applyMemberChange(["narmstra"], { add: ["narmstra"], remove: ["narmstra"] })?.alreadyMembers
    ).toEqual([]);
  });

  it("removes only AUIDs that are members", () => {
    expect(applyMemberChange(["narmstra", "ealdrin"], { remove: ["ealdrin", "mcollins"] })).toEqual(
      {
        auids: ["narmstra"],
        added: [],
        removed: ["ealdrin"],
        alreadyMembers: [],
      }
    );
  });

  it("keeps members added by someone else since the page was loaded", () => {
    // Stored list already includes "mcollins", added by another manager
    expect(applyMemberChange(["narmstra", "mcollins"], { add: ["ealdrin"] })?.auids).toEqual([
      "narmstra",
      "mcollins",
      "ealdrin",
    ]);
  });

  it("returns null for malformed requests", () => {
    expect(applyMemberChange(["narmstra"], null)).toBeNull();
    expect(applyMemberChange(["narmstra"], "ealdrin")).toBeNull();
    expect(applyMemberChange(["narmstra"], { add: "ealdrin" })).toBeNull();
    expect(applyMemberChange(["narmstra"], { remove: [42] })).toBeNull();
  });
});

describe("toDisplayNameQuery", () => {
  it("rewrites last name, first name in the directory display name format", () => {
    expect(toDisplayNameQuery("Doe, Jane")).toBe("Doe, Jane");
    expect(toDisplayNameQuery("doe,jane")).toBe("doe, jane");
    expect(toDisplayNameQuery("  Van   Buren ,  Martin ")).toBe("Van Buren, Martin");
  });

  it("returns null without exactly one comma between two parts", () => {
    expect(toDisplayNameQuery("Jane Doe")).toBeNull();
    expect(toDisplayNameQuery("Doe,")).toBeNull();
    expect(toDisplayNameQuery("narmstra, ealdrin, mcollins")).toBeNull();
  });
});

describe("toDirectoryUser", () => {
  it("lowercases the AUID and uses the directory display name", () => {
    expect(toDirectoryUser(createAdProxyUser("JDoe", "Jane", "Doe"))).toEqual({
      auid: "jdoe",
      displayName: "Doe, Jane (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]",
    });
  });

  it("falls back to first and last name, then the AUID, when the display name is missing", () => {
    expect(
      toDirectoryUser({ auid: "jdoe", displayName: null, givenName: "Jane", surname: "Doe" })
        .displayName
    ).toBe("Jane Doe");
    expect(
      toDirectoryUser({ auid: "jdoe", displayName: null, givenName: null, surname: null })
        .displayName
    ).toBe("jdoe");
  });
});

describe("directoryUserMatchesAllWords", () => {
  const jane = createAdProxyUser("jdoe", "Jane", "Doe");

  it("matches when every word is a prefix of the AUID, a name, or a display name word", () => {
    expect(directoryUserMatchesAllWords(jane, ["jan", "do"])).toBe(true);
    expect(directoryUserMatchesAllWords(jane, ["jdo"])).toBe(true);
    expect(directoryUserMatchesAllWords(jane, ["jsc-xx000"])).toBe(true);
  });

  it("does not match when any word is not a prefix of a field", () => {
    expect(directoryUserMatchesAllWords(jane, ["jane", "smith"])).toBe(false);
    expect(directoryUserMatchesAllWords(jane, ["oe"])).toBe(false);
  });
});

describe("directory lookups through the AD proxy", () => {
  const originalEnvironment = { ...process.env };

  beforeEach(() => {
    process.env.AD_PROXY_URL = "https://ad-proxy.example.com/ad-proxy";
    process.env.EMSS_TOKEN = "test-emss-token";
    delete process.env.OFFLINE_MODE;
    mockedFetchWithTimeout.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnvironment };
  });

  it("sends the EMSS token and lists an exact AUID match before name matches", async () => {
    // The name search returns "jdoering" first; the exact AUID match should still lead
    mockAdProxy({
      jdoering: createAdProxyUser("jdoering", "John", "Doering"),
      jdoe: createAdProxyUser("jdoe", "Jane", "Doe"),
    });
    const result = await searchDirectory("jdoe");
    expect(result.users.map((user) => user.auid)).toEqual(["jdoe", "jdoering"]);
    const [, requestInit] = mockedFetchWithTimeout.mock.calls[0];
    expect(requestInit?.headers).toMatchObject({ "x-api-key": "test-emss-token" });
  });

  it("filters name matches to users matching every word of the query", async () => {
    mockAdProxy({
      jdoe: createAdProxyUser("jdoe", "Jane", "Doe"),
      jsmith: createAdProxyUser("jsmith", "Jane", "Smith"),
    });
    const result = await searchDirectory("Jane Doe");
    expect(result.users).toEqual([
      { auid: "jdoe", displayName: "Doe, Jane (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]" },
    ]);
  });

  it("finds a user by last name, first name when single-word searches hit the result limit", async () => {
    const jane = createAdProxyUser("jdoe", "Jane", "Doe");
    const others = Array.from({ length: 25 }, (_, index) =>
      createAdProxyUser(`other${index}`, "Jane", `Other${index}`)
    );
    const requestedQueries: string[] = [];
    mockedFetchWithTimeout.mockImplementation(async (url: string) => {
      const parsedUrl = new URL(url);
      const nameQuery = parsedUrl.searchParams.get("q");
      if (nameQuery === null) return jsonResponse(404, { error: "not found" });
      requestedQueries.push(nameQuery);
      // Only the display name search returns Jane Doe; the word searches are truncated without her
      if (nameQuery === "Doe, Jane") return jsonResponse(200, { users: [jane], truncated: false });
      return jsonResponse(200, { users: others, truncated: true });
    });

    const result = await searchDirectory("Doe, Jane");
    expect(requestedQueries).toContain("Doe, Jane");
    expect(result).toEqual({
      users: [{ auid: "jdoe", displayName: "Doe, Jane (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]" }],
      truncated: false,
    });
  });

  it("finds no users for a comma-separated list of AUIDs", async () => {
    mockAdProxy({
      narmstra: createAdProxyUser("narmstra", "Neil", "Armstrong"),
      ealdrin: createAdProxyUser("ealdrin", "Edwin", "Aldrin"),
    });
    expect((await searchDirectory("narmstra, ealdrin")).users).toEqual([]);
  });

  it("refuses to search when the AD proxy is not configured", async () => {
    delete process.env.AD_PROXY_URL;
    await expect(searchDirectory("jane")).rejects.toThrow("not configured");
    expect(mockedFetchWithTimeout).not.toHaveBeenCalled();
  });

  it("keeps names for remaining AUIDs, drops removed ones, and looks up only added AUIDs", async () => {
    mockAdProxy({ ealdrin: createAdProxyUser("ealdrin", "Edwin", "Aldrin") });
    const displayNames = await updateDisplayNames(
      { narmstra: "Armstrong, Neil", mcollins: "Collins, Michael" },
      ["narmstra", "mcollins", "unnamed"],
      ["narmstra", "unnamed", "ealdrin", "notindirectory"]
    );
    expect(displayNames).toEqual({
      narmstra: "Armstrong, Neil",
      ealdrin: "Aldrin, Edwin (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]",
    });
    expect(mockedFetchWithTimeout).toHaveBeenCalledTimes(2);
  });

  it("stops looking up names when the AD proxy is unavailable", async () => {
    mockedFetchWithTimeout.mockResolvedValue(jsonResponse(429, { error: "rate limited" }));
    const displayNames = await updateDisplayNames({}, [], ["ealdrin", "mcollins", "narmstra"]);
    expect(displayNames).toEqual({});
    expect(mockedFetchWithTimeout).toHaveBeenCalledTimes(1);
  });
});

describe("auidsMissingDisplayNames", () => {
  it("lists member and manager AUIDs with no stored name, once each", () => {
    expect(
      auidsMissingDisplayNames({
        auids: ["narmstra", "ealdrin", "mcollins"],
        managerAuids: ["mcollins", "gkranz"],
        auidDisplayNames: { narmstra: "Armstrong, Neil", ealdrin: "" },
      })
    ).toEqual(["ealdrin", "mcollins", "gkranz"]);
  });
});

describe("startup display name audit", () => {
  const originalEnvironment = { ...process.env };

  beforeEach(() => {
    process.env.AD_PROXY_URL = "https://ad-proxy.example.com/ad-proxy";
    process.env.EMSS_TOKEN = "test-emss-token";
    delete process.env.OFFLINE_MODE;
    mockedFetchWithTimeout.mockReset();
    mockedGetORM.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnvironment };
  });

  /** Mocks the ORM so the first fork reads readRecords and the second reads writeRecords */
  const mockAccessGrantRecords = (
    readRecords: Partial<AccessGrant>[],
    writeRecords: Partial<AccessGrant>[]
  ) => {
    const flush = vi.fn();
    const forks = [readRecords, writeRecords].map((records) => ({
      find: vi.fn().mockResolvedValue(records),
      flush,
    }));
    const fork = vi.fn();
    forks.forEach((forkedEm) => fork.mockReturnValueOnce(forkedEm));
    mockedGetORM.mockReturnValue({ em: { fork } } as unknown as ReturnType<typeof getORM>);
    return { flush };
  };

  it("looks up each unnamed AUID once and saves the names on every group listing it", async () => {
    mockAdProxy({
      ealdrin: createAdProxyUser("ealdrin", "Edwin", "Aldrin"),
      mcollins: createAdProxyUser("mcollins", "Michael", "Collins"),
    });
    const groups = (): Partial<AccessGrant>[] => [
      {
        id: 1,
        auids: ["narmstra", "ealdrin"],
        managerAuids: ["mcollins"],
        auidDisplayNames: { narmstra: "Armstrong, Neil" },
      },
      { id: 2, auids: ["ealdrin", "notindirectory"], managerAuids: [], auidDisplayNames: {} },
    ];
    const writeRecords = groups();
    const { flush } = mockAccessGrantRecords(groups(), writeRecords);

    await backfillAccessGrantDisplayNames();

    // ealdrin, mcollins, and notindirectory are each looked up once
    expect(mockedFetchWithTimeout).toHaveBeenCalledTimes(3);
    expect(writeRecords[0].auidDisplayNames).toEqual({
      narmstra: "Armstrong, Neil",
      ealdrin: "Aldrin, Edwin (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]",
      mcollins: "Collins, Michael (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]",
    });
    expect(writeRecords[1].auidDisplayNames).toEqual({
      ealdrin: "Aldrin, Edwin (JSC-XX000)[EXAMPLE CONTRACTOR, LLC]",
    });
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("keeps edits saved while the lookups ran", async () => {
    mockAdProxy({ ealdrin: createAdProxyUser("ealdrin", "Edwin", "Aldrin") });
    // By the time names are written, ealdrin was removed and narmstra was added with a name
    const writeRecord: Partial<AccessGrant> = {
      id: 1,
      auids: ["narmstra"],
      managerAuids: [],
      auidDisplayNames: { narmstra: "Armstrong, Neil" },
    };
    mockAccessGrantRecords(
      [{ id: 1, auids: ["ealdrin"], managerAuids: [], auidDisplayNames: {} }],
      [writeRecord]
    );

    await backfillAccessGrantDisplayNames();

    expect(writeRecord.auidDisplayNames).toEqual({ narmstra: "Armstrong, Neil" });
  });

  it("makes no directory requests when every AUID has a name", async () => {
    mockAccessGrantRecords(
      [{ id: 1, auids: ["narmstra"], managerAuids: [], auidDisplayNames: { narmstra: "N" } }],
      []
    );
    await backfillAccessGrantDisplayNames();
    expect(mockedFetchWithTimeout).not.toHaveBeenCalled();
  });

  it("starts lookups no faster than the AD proxy rate limit", async () => {
    const lookupStartTimes: number[] = [];
    mockedFetchWithTimeout.mockImplementation(async () => {
      lookupStartTimes.push(Date.now());
      return jsonResponse(404, { error: "not found" });
    });
    await lookUpDisplayNames(["one", "two", "three"]);
    expect(lookupStartTimes).toHaveLength(3);
    // Allow a few milliseconds for timer imprecision
    expect(lookupStartTimes[1] - lookupStartTimes[0]).toBeGreaterThanOrEqual(95);
    expect(lookupStartTimes[2] - lookupStartTimes[1]).toBeGreaterThanOrEqual(95);
  });
});
