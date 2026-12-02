import censorFullWords from "./censorFullWords";

describe("censorFullWords", () => {
  it("masks English profanity and preserves punctuation and spacing", () => {
    expect(censorFullWords("SH1T!  Copy, class.")).toBe("****!  Copy, class.");
    expect(censorFullWords("Ah, shit!")).toBe("Ah, ****!");
  });

  it("leaves clean text unchanged", () => {
    expect(censorFullWords("Houston, copy that.")).toBe("Houston, copy that.");
  });
});
