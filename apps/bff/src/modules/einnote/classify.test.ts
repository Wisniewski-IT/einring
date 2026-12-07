import { describe, expect, it } from "vitest";
import { classifyNote } from "./classify.js";

describe("classifyNote", () => {
  it("covers noop, local, remote, conflict and missing states", () => {
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "a",
        remoteBlobSha: "a",
        hasOpenConflict: false,
      }).action,
    ).toBe("noop");
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "b",
        remoteBlobSha: "a",
        hasOpenConflict: false,
      }).action,
    ).toBe("push");
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "a",
        remoteBlobSha: "b",
        hasOpenConflict: false,
      }).action,
    ).toBe("pull");
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "b",
        remoteBlobSha: "c",
        hasOpenConflict: false,
      }).action,
    ).toBe("conflict");
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "b",
        remoteBlobSha: null,
        hasOpenConflict: false,
      }).action,
    ).toBe("missing");
  });

  it("uses equality recovery before an open conflict", () => {
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "c",
        remoteBlobSha: "c",
        hasOpenConflict: true,
      }).action,
    ).toBe("noop");
    expect(
      classifyNote({
        baseBlobSha: "a",
        mirrorBlobSha: "b",
        remoteBlobSha: "c",
        hasOpenConflict: true,
      }).action,
    ).toBe("conflict");
  });
});
