import { describe, expect, it } from "vitest";
import { formatDateTimeInput, formatTime, parseJapanDateTimeInput } from "../src/lib/format";

describe("Japan payment time", () => {
  it.each([
    ["2026-12-24T14:59:00.000Z", "2026-12-24T23:59"],
    ["2026-12-24T15:00:00.000Z", "2026-12-25T00:00"],
    ["2024-02-28T15:01:00.000Z", "2024-02-29T00:01"],
  ])("round-trips %s through the displayed Japan time", (instant, local) => {
    expect(formatDateTimeInput(instant)).toBe(local);
    expect(formatTime(instant)).toBe(local.slice(11));
    expect(parseJapanDateTimeInput(local)).toBe(instant);
  });

  it.each(["", "2026-12-24", "2026-12-24T", "2026-12-24T24:00", "2026-12-24T12:60", "2026-02-29T09:00", "2026-12-24T12:34Z"])(
    "rejects incomplete or invalid local datetime %s", (value) => {
      expect(parseJapanDateTimeInput(value)).toBeNull();
    },
  );
});
