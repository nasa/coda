import { describe, expect, it } from "vitest";
import { isProductionServerURL } from "./SocketClient";

describe("isProductionServerURL", () => {
  it("matches the production origin, which is what window.location.origin returns", () => {
    expect(isProductionServerURL("https://coda.fit.nasa.gov")).toBe(true);
  });

  it("matches a bare production hostname", () => {
    expect(isProductionServerURL("coda.fit.nasa.gov")).toBe(true);
  });

  it("does not match other environments", () => {
    expect(isProductionServerURL("https://coda-int.fit.nasa.gov")).toBe(false);
    expect(isProductionServerURL("https://coda-local.fit.nasa.gov:3000")).toBe(false);
    expect(isProductionServerURL("https://coda.fit.nasa.gov.example.com")).toBe(false);
  });
});
