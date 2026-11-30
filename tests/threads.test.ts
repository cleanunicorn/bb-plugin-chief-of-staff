import { describe, expect, it } from "vitest";
import { describeInteraction, plainTextQuestion } from "../src/threads";

describe("plainTextQuestion", () => {
  it("clips a long question to 600 characters, with no space before the ellipsis", () => {
    // "Question: " is 10 characters, so the space lands just before the cut.
    const question = plainTextQuestion(`${"a".repeat(588)} ${"b".repeat(100)}?`)!;
    expect(question.length).toBeLessThanOrEqual(600);
    expect(question.endsWith("…")).toBe(true);
    expect(question).not.toMatch(/\s…$/);
  });
});

describe("describeInteraction", () => {
  it("clips a long request title to 600 characters", () => {
    const text = describeInteraction({ payload: { kind: "x/y", title: "t".repeat(700) } });
    expect(text.length).toBeLessThanOrEqual(600);
    expect(text.startsWith("Input needed: ttt")).toBe(true);
  });
});
