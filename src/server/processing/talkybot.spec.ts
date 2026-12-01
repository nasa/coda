import { vi } from "vitest";
import { getMediaOverridesList } from "server/express/routes/db/mediaOverrides";
import fetchWithTimeout from "utils/fetch-with-timeout";
import getTalkybotData from "./talkybot";

vi.mock("server/express/routes/db/mediaOverrides", () => ({ getMediaOverridesList: vi.fn() }));
vi.mock("utils/fetch-with-timeout", () => ({ default: vi.fn() }));

// The repo never commits real profanity. Instead the matcher is mocked so a few
// benign words ("apple", "car", "pie") stand in for profanity, and "apple pie"
// stands in for a multi-word whitelisted phrase — exercising the same code paths
// (token matching at \b seams, asterisk masking, whitelist-span protection).
const FAKE_WHITELIST = vi.hoisted(() => ["apple pie"]);
vi.mock("obscenity", () => {
  const fakeBanned = new Set(["apple", "car", "pie"]);
  class RegExpMatcher {
    // Mirrors obscenity's shape for what censorFullWords uses: hasMatch for the
    // main matcher, getAllMatches for the whitelist-span detector.
    hasMatch(text: string): boolean {
      return fakeBanned.has(text.toLowerCase());
    }
    getAllMatches(input: string): Array<{
      startIndex: number;
      endIndex: number;
      matchLength: number;
      termId: number;
    }> {
      const spans: Array<{
        startIndex: number;
        endIndex: number;
        matchLength: number;
        termId: number;
      }> = [];
      const lower = input.toLowerCase();
      for (const phrase of FAKE_WHITELIST) {
        let i = lower.indexOf(phrase);
        while (i !== -1) {
          spans.push({
            startIndex: i,
            endIndex: i + phrase.length - 1,
            matchLength: phrase.length,
            termId: 1,
          });
          i = lower.indexOf(phrase, i + 1);
        }
      }
      return spans;
    }
  }
  return {
    englishDataset: { build: () => ({ blacklistedTerms: [], whitelistedTerms: FAKE_WHITELIST }) },
    englishRecommendedTransformers: {
      blacklistMatcherTransformers: [],
      whitelistMatcherTransformers: [],
    },
    RegExpMatcher,
    parseRawPattern: (p: string) => p,
    assignIncrementingIds: (patterns: string[]) =>
      patterns.map((pattern, id) => ({ id: id + 1, pattern })),
  };
});

const makeTranscription = (
  segments: NonNullable<TbAudioFileNative["transcription"]>["segments"],
  nativeLanguageSegments?: NonNullable<TbAudioFileNative["transcription"]>["nativeLanguageSegments"]
): TbAudioFileNative["transcription"] => ({
  uuid: "tx-1",
  requested: "2025-01-01T00:00:00Z",
  received: "2025-01-01T00:00:01Z",
  updated: "2025-01-01T00:00:01Z",
  language: "en",
  aligned: true,
  diarized: false,
  translated: false,
  segments,
  nativeLanguageSegments,
  text: "",
});

const makeNativeFile = (transcription?: TbAudioFileNative["transcription"]): TbAudioFileNative => ({
  uuid: "uuid-1",
  version: 1,
  added: "2025-01-01T00:00:00Z",
  updated: "2025-01-01T00:00:00Z",
  startTime: "2025-01-01T00:00:10Z",
  deleted: false,
  channel: { id: 1, name: "SG1", slug: "sg1" },
  transcription: transcription ?? null,
});

const mockTalkybotFetch = (audioFiles: TbAudioFileNative[]) => {
  vi.mocked(fetchWithTimeout).mockResolvedValue(Response.json({ audioFiles }));
};

describe("Talkybot transcript filtering", () => {
  const dateWanted = "2025-01-01";

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it("masks stand-in profanity in displayed transcripts and preserves punctuation", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription(
          [{ type: "segment", start: 0, end: 1, text: "APPLE!  Copy, class." }],
          [{ type: "segment", start: 0, end: 1, text: "Ah, apple!" }]
        )
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data).toMatchObject([
      { text: "*****!  Copy, class.", textOriginalLanguage: "Ah, *****!" },
    ]);
  });

  it("joins segments before masking, so a banned word in a later segment is still masked", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription([
          { type: "segment", start: 0, end: 1, text: "Copy that." },
          { type: "segment", start: 1, end: 2, text: "car" },
          // A banned word split across a segment boundary never matches (segments
          // are joined, but the split happens at the segment seam's space — the
          // two halves end up in different tokens). Pinned, not endorsed.
          { type: "segment", start: 2, end: 3, text: "app" },
          { type: "segment", start: 3, end: 4, text: "le" },
        ])
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].text).toBe("Copy that. *** app le");
  });

  it("excludes diarized segments from the displayed text", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription([
          { type: "diarized", speaker: "A", start: 0, end: 1, text: "apple" },
          { type: "segment", start: 1, end: 2, text: "car" },
        ])
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].text).toBe("***");
  });

  it("handles missing transcription without crashing", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([makeNativeFile(undefined)]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data).toMatchObject([{ text: "", textOriginalLanguage: "", duration: 0 }]);
  });

  it("handles null nativeLanguageSegments without crashing", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription([{ type: "segment", start: 0, end: 1, text: "Copy." }], null)
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].textOriginalLanguage).toBe("");
  });

  it("leaves multi-word whitelisted phrases intact while masking standalone banned words", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription([{ type: "segment", start: 0, end: 1, text: "apple pie and pie" }])
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].text).toBe("apple pie and ***");
  });

  it("masks English stand-ins in native-language text but leaves non-English text untouched", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    // Accepted scope (see talkybot.ts): the English matcher runs over
    // original-language text — English profanity is masked, non-English text is
    // not (and can be over-masked). Pinned so the choice is visible.
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription(
          [{ type: "segment", start: 0, end: 1, text: "Copy." }],
          [{ type: "segment", start: 0, end: 1, text: "строгий человек and apple" }]
        )
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].textOriginalLanguage).toBe("строгий человек and *****");
  });

  it("does not mask lookalike innocent words (over-masking guard)", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    mockTalkybotFetch([
      makeNativeFile(
        makeTranscription([{ type: "segment", start: 0, end: 1, text: "assessment of assistant" }])
      ),
    ]);

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data[0].text).toBe("assessment of assistant");
  });

  it("applies the same word matching to legacy transcript overrides", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    vi.mocked(getMediaOverridesList).mockResolvedValue([
      { date: dateWanted, source: "TEST_EVENTS", type: "transcript", url: "https://example.test" },
    ]);
    // Only SG1 has content; the channel number is parsed from the URL, not a
    // substring match, so SG10+ channels can't shadow SG1.
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
      const u = String(url);
      const match = /transcript-SG(\d+)\.json$/.exec(u);
      const entries = match?.[1] === "1" ? [[0, "crew", "CAR!  Copy, class."]] : [];
      return Response.json(entries);
    });

    const { data, fetchMetadata, origin } = await getTalkybotData({
      source: "TEST_EVENTS",
      dateWanted,
    });

    expect(origin).toBe("override");
    expect(fetchMetadata.success).toBe(true);
    expect(data).toMatchObject([{ text: "***!  Copy, class.", override: true }]);
  });

  it("skips malformed legacy transcript entries instead of dropping the whole channel", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    vi.mocked(getMediaOverridesList).mockResolvedValue([
      { date: dateWanted, source: "TEST_EVENTS", type: "transcript", url: "https://example.test" },
    ]);
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
      const u = String(url);
      const match = /transcript-SG(\d+)\.json$/.exec(u);
      const entries =
        match?.[1] === "1"
          ? [[0, "crew", null], [1, "crew", "apple"], ["bad", "shape"], "not-an-entry"]
          : [];
      return Response.json(entries);
    });

    const { data } = await getTalkybotData({ source: "TEST_EVENTS", dateWanted });

    expect(data).toHaveLength(1);
    expect(data[0].text).toBe("*****");
    expect(data[0].channel).toBe("sg1");
  });

  it("merges legacy audio manifests with censored transcripts in the manifest branch", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.stubEnv("VITE_PUBLIC_TALKYBOT_URL", "https://tb.test");
    vi.mocked(getMediaOverridesList).mockResolvedValue([
      { date: dateWanted, source: "TEST_EVENTS", type: "audio", url: "https://audio.test" },
      { date: dateWanted, source: "TEST_EVENTS", type: "transcript", url: "https://tx.test" },
    ]);
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) => {
      const u = String(url);
      if (u.endsWith("/audioManifest.json")) {
        return Response.json([
          {
            start_seconds: 0,
            cue_start_seconds: 0,
            cue_end_seconds: 10,
            sgChannels: [
              {
                sgChannel: 1,
                activity_ranges: [
                  { sound_start_secs: 0, sound_stop_secs: 10, aacSegmentFilename: "a.aac" },
                ],
              },
            ],
          },
        ]);
      }
      const match = /transcript-SG(\d+)\.json$/.exec(u);
      const entries = match?.[1] === "1" ? [[1, "crew", "apple pie and car"]] : [];
      return Response.json(entries);
    });

    const { data, origin } = await getTalkybotData({ source: "TEST_EVENTS", dateWanted });

    expect(origin).toBe("override");
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      channel: "sg1",
      text: "apple pie and ***",
      override: true,
      audioUrl: "https://audio.test/audio/a.aac",
    });
  });
});
