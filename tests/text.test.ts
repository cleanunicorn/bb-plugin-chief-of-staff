import { describe, expect, it } from "vitest";
import { clipEnd, clipStart, errorText, repoName } from "../src/text";

describe("clipStart", () => {
  it("keeps text of exactly max characters", () => {
    expect(clipStart("abcdef", 6)).toBe("abcdef");
  });

  it("clips one character over max to exactly max, ellipsis included", () => {
    expect(clipStart("abcdefg", 6)).toBe("abcde…");
  });

  it("trims trailing whitespace before the ellipsis", () => {
    expect(clipStart("abc   def", 6)).toBe("abc…");
  });

  it("gives only the ellipsis at max = 1", () => {
    expect(clipStart("abc", 1)).toBe("…");
  });

  it("passes an empty string through", () => {
    expect(clipStart("", 5)).toBe("");
  });
});

describe("clipEnd", () => {
  it("keeps text of exactly max characters", () => {
    expect(clipEnd("abcdef", 6)).toBe("abcdef");
  });

  it("clips one character over max to exactly max, keeping the end", () => {
    expect(clipEnd("abcdefg", 6)).toBe("…cdefg");
  });

  it("gives only the ellipsis at max = 1", () => {
    expect(clipEnd("abc", 1)).toBe("…");
  });

  it("passes an empty string through", () => {
    expect(clipEnd("", 5)).toBe("");
  });
});

describe("clip lengths", () => {
  it("never returns more than max characters", () => {
    for (let length = 0; length <= 20; length++) {
      const text = "a b ".repeat(5).slice(0, length);
      for (let max = 1; max <= 10; max++) {
        expect(clipStart(text, max).length, `clipStart(${length}, ${max})`).toBeLessThanOrEqual(max);
        expect(clipEnd(text, max).length, `clipEnd(${length}, ${max})`).toBeLessThanOrEqual(max);
      }
    }
  });
});

describe("errorText", () => {
  it("reads an Error's message", () => {
    expect(errorText(new Error("boom"))).toBe("boom");
  });

  it("passes a string through and stringifies anything else", () => {
    expect(errorText("plain")).toBe("plain");
    expect(errorText(42)).toBe("42");
    expect(errorText(null)).toBe("null");
  });
});

describe("repoName", () => {
  it("drops the owner", () => {
    expect(repoName("acme/app")).toBe("app");
  });

  it("keeps a name without an owner", () => {
    expect(repoName("app")).toBe("app");
  });
});
