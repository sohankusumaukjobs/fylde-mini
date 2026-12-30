import { describe, expect, it } from "vitest";
import { nextDispatchDate } from "../src/lib/dispatch";

const XMAS = [
  "2026-12-23", "2026-12-24", "2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28",
  "2026-12-31", "2027-01-01", "2027-01-02",
];

describe("nextDispatchDate (Part 2)", () => {
  it("same day when approved on a weekday morning (winter, GMT)", () => {
    expect(nextDispatchDate(new Date("2027-01-11T09:00:00Z"))).toBe("2027-01-11");
  });
  it("next day when approved in the afternoon", () => {
    expect(nextDispatchDate(new Date("2027-01-11T12:30:00Z"))).toBe("2027-01-12");
  });
  it("Friday afternoon goes out on Monday", () => {
    expect(nextDispatchDate(new Date("2027-01-15T13:00:00Z"))).toBe("2027-01-18");
  });
  it("weekend approvals go out on Monday", () => {
    expect(nextDispatchDate(new Date("2027-01-16T09:00:00Z"))).toBe("2027-01-18");
  });
  it("skips closure dates", () => {
    expect(nextDispatchDate(new Date("2026-12-22T13:00:00Z"), XMAS)).toBe("2026-12-29");
  });

  // Exact cutoff and midnight (GMT)
  it("handles exact midday cutoff and midnight in winter (GMT)", () => {
    expect(nextDispatchDate(new Date("2027-01-11T00:00:00.000Z"))).toBe("2027-01-11");
    expect(nextDispatchDate(new Date("2027-01-11T11:59:59.999Z"))).toBe("2027-01-11");
    expect(nextDispatchDate(new Date("2027-01-11T12:00:00.000Z"))).toBe("2027-01-12");
    expect(nextDispatchDate(new Date("2027-01-11T12:00:00.001Z"))).toBe("2027-01-12");
  });

  // British Summer Time (BST = UTC+1)
  it("uses 11:00 UTC as the midday cutoff during BST", () => {
    expect(nextDispatchDate(new Date("2027-07-12T10:59:59.999Z"))).toBe("2027-07-12");
    expect(nextDispatchDate(new Date("2027-07-12T11:00:00.000Z"))).toBe("2027-07-13");
    expect(nextDispatchDate(new Date("2027-07-12T11:30:00.000Z"))).toBe("2027-07-13");
  });

  it("handles UTC instants near midnight that fall on the next UK day during BST", () => {
    // Thu 23:30 UTC = Fri 00:30 BST -> same UK day (Friday)
    expect(nextDispatchDate(new Date("2027-07-15T23:30:00Z"))).toBe("2027-07-16");
    // Fri 23:30 UTC = Sat 00:30 BST -> Monday
    expect(nextDispatchDate(new Date("2027-07-16T23:30:00Z"))).toBe("2027-07-19");
    // Sun 23:30 UTC = Mon 00:30 BST -> same UK day (Monday)
    expect(nextDispatchDate(new Date("2027-07-18T23:30:00Z"))).toBe("2027-07-19");
  });

  // DST transition weekends
  it("handles UK spring-forward DST transition (2027-03-28)", () => {
    expect(nextDispatchDate(new Date("2027-03-26T12:00:00Z"))).toBe("2027-03-29");
    expect(nextDispatchDate(new Date("2027-03-28T01:30:00Z"))).toBe("2027-03-29");
    expect(nextDispatchDate(new Date("2027-03-29T10:59:59.999Z"))).toBe("2027-03-29");
    expect(nextDispatchDate(new Date("2027-03-29T11:00:00.000Z"))).toBe("2027-03-30");
  });

  it("handles UK fall-back DST transition (2027-10-31)", () => {
    // Fri 11:30 UTC = 12:30 BST -> Monday
    expect(nextDispatchDate(new Date("2027-10-29T11:30:00Z"))).toBe("2027-11-01");
    // Sun 23:30 UTC = 23:30 GMT (still Sunday) -> Monday
    expect(nextDispatchDate(new Date("2027-10-31T23:30:00Z"))).toBe("2027-11-01");
    // Mon 11:30 UTC = 11:30 GMT -> same day
    expect(nextDispatchDate(new Date("2027-11-01T11:30:00Z"))).toBe("2027-11-01");
    // Mon 12:00 UTC = 12:00 GMT -> Tuesday
    expect(nextDispatchDate(new Date("2027-11-01T12:00:00Z"))).toBe("2027-11-02");
  });

  // Closures and bank holidays
  it("moves morning approvals on a closed weekday to the next open weekday", () => {
    expect(nextDispatchDate(new Date("2026-12-25T09:00:00Z"), XMAS)).toBe("2026-12-29");
    // Afternoon approval on a closed weekday must not skip an extra day
    expect(nextDispatchDate(new Date("2026-12-28T15:00:00Z"), XMAS)).toBe("2026-12-29");
    // Sun 23:30 UTC = Mon 00:30 BST on Spring Bank Holiday
    expect(nextDispatchDate(new Date("2027-05-30T23:30:00Z"), ["2027-05-31"])).toBe("2027-06-01");
  });

  it("skips Easter bank holidays and New Year closures", () => {
    // 2027 Good Friday (Mar 26) and Easter Monday (Mar 29)
    const easter = ["2027-03-26", "2027-03-29"];
    expect(nextDispatchDate(new Date("2027-03-25T12:00:00Z"), easter)).toBe("2027-03-30");
    // 2026-12-30 afternoon with XMAS closures -> skips Dec 31, Jan 1, Sat Jan 2, Sun Jan 3
    expect(nextDispatchDate(new Date("2026-12-30T13:00:00Z"), XMAS)).toBe("2027-01-04");
  });

  it("handles unsorted and duplicate closure entries without mutating input", () => {
    const closures = ["2027-05-04", "2027-05-03", "2027-05-03"];
    const copy = [...closures];
    expect(nextDispatchDate(new Date("2027-05-03T08:00:00Z"), closures)).toBe("2027-05-05");
    expect(closures).toEqual(copy);
  });

  // Calendar boundaries
  it("handles leap days and year boundaries", () => {
    expect(nextDispatchDate(new Date("2028-02-28T13:00:00Z"))).toBe("2028-02-29");
    expect(nextDispatchDate(new Date("2028-02-29T13:00:00Z"))).toBe("2028-03-01");
    expect(nextDispatchDate(new Date("2027-12-31T13:00:00Z"))).toBe("2028-01-03");
  });

  it("handles Saturday afternoon and Sunday evening approvals", () => {
    expect(nextDispatchDate(new Date("2027-01-16T15:00:00Z"))).toBe("2027-01-18");
    expect(nextDispatchDate(new Date("2027-01-17T23:59:59Z"))).toBe("2027-01-18");
  });

  it("throws RangeError for an invalid Date", () => {
    expect(() => nextDispatchDate(new Date("not-a-date"))).toThrow(RangeError);
  });
});
