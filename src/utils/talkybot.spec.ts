import { filterAudioFilesForSource, toTbAudioFileConverted } from "./talkybot";

function buildNativeAudioFile(overrides: Partial<TbAudioFileNative> = {}): TbAudioFileNative {
  return {
    uuid: "file-uuid-1",
    version: 1,
    added: "2025-01-15T10:00:00Z",
    updated: "2025-01-15T10:00:00Z",
    startTime: "2025-01-15T10:00:00",
    deleted: false,
    channel: {
      id: 1,
      name: "SG-1",
      slug: "1-sg-1",
      sim: false,
      groups: [{ id: 1, name: "ISS", slug: "iss" }],
    },
    ...overrides,
  };
}

describe("talkybot", () => {
  describe("toTbAudioFileConverted", () => {
    it("should append a Z to a startTime with no timezone so it parses as UTC", () => {
      const converted = toTbAudioFileConverted(buildNativeAudioFile());
      expect(converted.startTime.toISOString()).toBe("2025-01-15T10:00:00.000Z");
    });

    it("should not double-append Z when startTime already ends with Z", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({ startTime: "2025-01-15T10:00:00Z" })
      );
      expect(converted.startTime.toISOString()).toBe("2025-01-15T10:00:00.000Z");
    });

    it("should prefer mediaInfo.duration when present", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          mediaInfo: {
            codec: "aac",
            sampleRate: 44100,
            sampleFormat: "fltp",
            bitRate: 128000,
            channels: 1,
            duration: 12.5,
          },
          transcription: {
            uuid: "t1",
            requested: "2025-01-15T10:00:00Z",
            received: "2025-01-15T10:00:05Z",
            updated: "2025-01-15T10:00:05Z",
            language: "en",
            aligned: true,
            diarized: false,
            translated: false,
            segments: [{ type: "segment", start: 0, end: 99, text: "should not be used" }],
            text: "should not be used",
          },
        })
      );
      expect(converted.duration).toBe(12.5);
    });

    it("should fall back to the last transcription segment's end time when mediaInfo is absent", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          transcription: {
            uuid: "t1",
            requested: "2025-01-15T10:00:00Z",
            received: "2025-01-15T10:00:05Z",
            updated: "2025-01-15T10:00:05Z",
            language: "en",
            aligned: true,
            diarized: false,
            translated: false,
            segments: [
              { type: "segment", start: 0, end: 3, text: "hello" },
              { type: "segment", start: 3, end: 7.5, text: "world" },
            ],
            text: "hello world",
          },
        })
      );
      expect(converted.duration).toBe(7.5);
    });

    it("should default duration to 0 when there is no mediaInfo or transcription", () => {
      const converted = toTbAudioFileConverted(buildNativeAudioFile());
      expect(converted.duration).toBe(0);
    });

    it("should concatenate only 'segment'-type entries for the transcript text", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          transcription: {
            uuid: "t1",
            requested: "2025-01-15T10:00:00Z",
            received: "2025-01-15T10:00:05Z",
            updated: "2025-01-15T10:00:05Z",
            language: "en",
            aligned: true,
            diarized: true,
            translated: false,
            segments: [
              { type: "segment", start: 0, end: 3, text: "hello" },
              { type: "diarized", start: 0, end: 3, text: "hello (speaker)", speaker: "A" },
              { type: "segment", start: 3, end: 6, text: "world" },
            ],
            text: "hello world",
          },
        })
      );
      expect(converted.text).toBe("hello world");
    });

    it("should populate textOriginalLanguage from nativeLanguageSegments when translated", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          transcription: {
            uuid: "t1",
            requested: "2025-01-15T10:00:00Z",
            received: "2025-01-15T10:00:05Z",
            updated: "2025-01-15T10:00:05Z",
            language: "en",
            aligned: true,
            diarized: false,
            translated: true,
            segments: [{ type: "segment", start: 0, end: 3, text: "hello" }],
            nativeLanguageSegments: [{ type: "segment", start: 0, end: 3, text: "привет" }],
            text: "hello",
          },
        })
      );
      expect(converted.text).toBe("hello");
      expect(converted.textOriginalLanguage).toBe("привет");
    });

    it("should mask English profanity in both displayed transcripts", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          transcription: {
            uuid: "t1",
            requested: "2025-01-15T10:00:00Z",
            received: "2025-01-15T10:00:05Z",
            updated: "2025-01-15T10:00:05Z",
            language: "fr",
            aligned: true,
            diarized: false,
            translated: true,
            segments: [{ type: "segment", start: 0, end: 1, text: "SH1T!  Copy, class." }],
            nativeLanguageSegments: [{ type: "segment", start: 0, end: 1, text: "Ah, shit!" }],
            text: "SH1T!  Copy, class.",
          },
        })
      );
      expect(converted.text).toBe("****!  Copy, class.");
      expect(converted.textOriginalLanguage).toBe("Ah, ****!");
    });

    it("should carry over channel slug, groups, and sim flag", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          channel: {
            id: 2,
            name: "Sim SG-1",
            slug: "sim-1-sg-1",
            sim: true,
            groups: [{ id: 2, name: "Artemis", slug: "artemis" }],
          },
        })
      );
      expect(converted.channel).toBe("sim-1-sg-1");
      expect(converted.groups).toEqual([{ id: 2, name: "Artemis", slug: "artemis" }]);
      expect(converted.sim).toBe(true);
    });

    it("should default groups to [] and sim to false when the channel omits them", () => {
      const converted = toTbAudioFileConverted(
        buildNativeAudioFile({
          channel: { id: 3, name: "Unknown", slug: "unknown" },
        })
      );
      expect(converted.groups).toEqual([]);
      expect(converted.sim).toBe(false);
    });
  });

  describe("filterAudioFilesForSource", () => {
    function buildConvertedFile(
      overrides: Partial<TbAudioFileConverted> = {}
    ): TbAudioFileConverted {
      return {
        fileUuid: "f1",
        startTime: new Date("2025-01-15T10:00:00Z"),
        duration: 5,
        channel: "1-sg-1",
        text: "hello",
        textOriginalLanguage: "",
        language: "en",
        groups: [{ id: 1, name: "ISS", slug: "iss" }],
        sim: false,
        ...overrides,
      };
    }

    it("should keep a real ISS file when filtering for ISS", () => {
      const file = buildConvertedFile();
      expect(filterAudioFilesForSource([file], "ISS")).toEqual([file]);
    });

    it("should drop a real ISS file when filtering for a non-ISS source", () => {
      const file = buildConvertedFile();
      expect(filterAudioFilesForSource([file], "TEST_EVENTS")).toEqual([]);
    });

    it("should show ISS and Artemis simulation files together in Test Events", () => {
      const mission = buildConvertedFile();
      const issSim = buildConvertedFile({ fileUuid: "f2", channel: "sim-1-sg-1", sim: true });
      const artemisSim = buildConvertedFile({
        fileUuid: "f3",
        channel: "sim-xpl-afd-1",
        groups: [{ id: 2, name: "Artemis", slug: "artemis" }],
        sim: true,
      });
      const files = [mission, issSim, artemisSim];

      expect(filterAudioFilesForSource(files, "ISS")).toEqual([mission]);
      expect(filterAudioFilesForSource(files, "TEST_EVENTS")).toEqual([issSim, artemisSim]);
      expect(filterAudioFilesForSource(files, "ARTEMIS")).toEqual([artemisSim]);
      expect(filterAudioFilesForSource(files, "ORION")).toEqual([artemisSim]);
    });

    it("should route a non-ISS mission file to Artemis only", () => {
      const file = buildConvertedFile({ groups: [{ id: 3, name: "Test", slug: "test" }] });
      expect(filterAudioFilesForSource([file], "TEST_EVENTS")).toEqual([]);
      expect(filterAudioFilesForSource([file], "ARTEMIS")).toEqual([file]);
      expect(filterAudioFilesForSource([file], "ISS")).toEqual([]);
      expect(filterAudioFilesForSource([file], "ORION")).toEqual([]);
    });

    it("should apply the sim flag to ungrouped Talkybot files", () => {
      const mission = buildConvertedFile({ groups: [] });
      const sim = buildConvertedFile({ fileUuid: "f2", sim: true, groups: [] });
      expect(filterAudioFilesForSource([mission, sim], "TEST_EVENTS")).toEqual([sim]);
      expect(filterAudioFilesForSource([mission, sim], "ISS")).toEqual([mission]);
      expect(filterAudioFilesForSource([mission, sim], "ARTEMIS")).toEqual([mission, sim]);
      expect(filterAudioFilesForSource([mission, sim], "ORION")).toEqual([sim]);
    });

    it("should give ORION non-ISS sim files and ungrouped sim files, but not mission or ISS sim files", () => {
      const mission = buildConvertedFile();
      const issSim = buildConvertedFile({ fileUuid: "f2", channel: "sim-1-sg-1", sim: true });
      const nonIssSim = buildConvertedFile({
        fileUuid: "f3",
        channel: "sim-xpl-afd-1",
        groups: [{ id: 2, name: "Artemis", slug: "artemis" }],
        sim: true,
      });
      const ungroupedSim = buildConvertedFile({ fileUuid: "f4", sim: true, groups: [] });
      const ungroupedMission = buildConvertedFile({ fileUuid: "f5", sim: false, groups: [] });
      const files = [mission, issSim, nonIssSim, ungroupedSim, ungroupedMission];

      expect(filterAudioFilesForSource(files, "ORION")).toEqual([nonIssSim, ungroupedSim]);
    });

    it("should include a file that matches via any of its multiple groups", () => {
      const file = buildConvertedFile({
        groups: [
          { id: 1, name: "ISS", slug: "iss" },
          { id: 3, name: "Test", slug: "test" },
        ],
      });
      expect(filterAudioFilesForSource([file], "ARTEMIS")).toEqual([file]);
      expect(filterAudioFilesForSource([file], "ISS")).toEqual([file]);
      expect(filterAudioFilesForSource([file], "TEST_EVENTS")).toEqual([]);
    });
  });
});
