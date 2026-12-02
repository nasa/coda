import { vi } from "vitest";
import { getApplicableMediaOverrides } from "server/processing/mediaOverrideResolver";
import fetchWithTimeout from "utils/fetch-with-timeout";
import getTalkybotData from "./talkybot";

vi.mock("server/processing/mediaOverrideResolver", () => ({
  getApplicableMediaOverrides: vi.fn(),
}));
vi.mock("utils/fetch-with-timeout", () => ({ default: vi.fn() }));

describe("Talkybot transcript filtering", () => {
  const dateWanted = "2025-01-01";

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it("masks English profanity in both displayed transcripts and preserves punctuation", async () => {
    vi.stubEnv("EMSS_TOKEN", "test");
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      Response.json({
        audioFiles: [
          {
            startTime: dateWanted,
            channel: { slug: "sg1" },
            transcription: {
              language: "fr",
              segments: [{ type: "segment", end: 1, text: "SH1T!  Copy, class." }],
              nativeLanguageSegments: [{ type: "segment", end: 1, text: "Ah, shit!" }],
            },
          },
        ],
      })
    );

    const { data } = await getTalkybotData({ source: "ISS", dateWanted });

    expect(data).toMatchObject([
      { text: "****!  Copy, class.", textOriginalLanguage: "Ah, ****!" },
    ]);
  });

  it("applies the same word matching to legacy transcript overrides", async () => {
    vi.mocked(getApplicableMediaOverrides).mockImplementation(async ({ type }) =>
      type === "transcript"
        ? [
            {
              date: dateWanted,
              source: "TEST_EVENTS",
              type: "transcript",
              matchMode: "exact",
              url: "https://example.test",
            },
          ]
        : []
    );
    vi.mocked(fetchWithTimeout).mockImplementation(async (url) =>
      Response.json(url.endsWith("SG1.json") ? [[0, "crew", "SH1T!  Copy, class."]] : [])
    );

    const { data } = await getTalkybotData({ source: "TEST_EVENTS", dateWanted });

    expect(data).toMatchObject([{ text: "****!  Copy, class.", override: true }]);
  });
});
