import { describe, expect, it } from "vitest";
import { db, resetDb } from "../src/db";
import {
  computeTotals,
  formatPence,
  isPriceLockActive,
  lastSinglePenDispatch,
  moneyToPence,
  unitPriceFor,
} from "../src/lib/pricing";
import type { Order } from "../src/types";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2027-01-20T10:00:00Z");

function makeOrder(overrides: Partial<Order> & Pick<Order, "id" | "lines">): Order {
  return {
    userId: "u_alice",
    status: "dispatched",
    subtotal: "149.00",
    vat: "0.00",
    delivery: "4.99",
    total: "153.99",
    createdAt: new Date("2026-12-01T10:00:00Z"),
    dispatchedAt: null,
    paymentId: "pay_test",
    ...overrides,
  };
}

describe("money helpers", () => {
  it("parses and formats exact integer pence", () => {
    expect(moneyToPence("0.00")).toBe(0);
    expect(moneyToPence("4.99")).toBe(499);
    expect(moneyToPence("19.99")).toBe(1999);
    expect(moneyToPence("12.5")).toBe(1250);
    expect(moneyToPence("5")).toBe(500);
    expect(formatPence(0)).toBe("0.00");
    expect(formatPence(5)).toBe("0.05");
    expect(formatPence(11400)).toBe("114.00");
    expect(formatPence(11399)).toBe("113.99");
  });

  it("rejects malformed money strings", () => {
    expect(() => moneyToPence("abc")).toThrow();
    expect(() => moneyToPence("1.999")).toThrow();
    expect(() => moneyToPence("")).toThrow();
  });
});

describe("lastSinglePenDispatch", () => {
  resetDb();

  it("returns null when there are no dispatched single-pen orders", () => {
    const orders = [
      makeOrder({ id: 1, status: "paid", dispatchedAt: null, lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
      makeOrder({ id: 2, dispatchedAt: new Date("2027-01-15T10:00:00Z"), lines: [{ productId: 3, quantity: 1, unitPrice: "12.00" }] }),
    ];
    expect(lastSinglePenDispatch(orders, db.products)).toBeNull();
  });

  it("returns the most recent single-pen dispatch even when older orders appear first", () => {
    const oldDispatch = new Date("2026-12-01T10:00:00Z");
    const recentDispatch = new Date("2027-01-10T10:00:00Z");
    const orders = [
      makeOrder({ id: 1, dispatchedAt: oldDispatch, lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
      makeOrder({ id: 2, dispatchedAt: recentDispatch, lines: [{ productId: 2, quantity: 1, unitPrice: "199.00" }] }),
    ];
    expect(lastSinglePenDispatch(orders, db.products)).toEqual(recentDispatch);
  });

  it("picks the latest dispatchedAt even if an earlier-created order dispatched later", () => {
    const dispatchedFirst = new Date("2027-01-02T10:00:00Z");
    const dispatchedSecond = new Date("2027-01-12T10:00:00Z");
    const orders = [
      makeOrder({ id: 1, createdAt: new Date("2026-12-20T10:00:00Z"), dispatchedAt: dispatchedSecond, lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
      makeOrder({ id: 2, createdAt: new Date("2027-01-01T10:00:00Z"), dispatchedAt: dispatchedFirst, lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
    ];
    expect(lastSinglePenDispatch(orders, db.products)).toEqual(dispatchedSecond);
  });

  it("ignores supplement-only and cancelled orders", () => {
    const validDispatch = new Date("2027-01-05T10:00:00Z");
    const orders = [
      makeOrder({ id: 1, dispatchedAt: validDispatch, lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
      makeOrder({ id: 2, dispatchedAt: new Date("2027-01-18T10:00:00Z"), lines: [{ productId: 3, quantity: 1, unitPrice: "12.00" }] }),
      makeOrder({ id: 3, status: "cancelled", dispatchedAt: new Date("2027-01-19T10:00:00Z"), lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }] }),
    ];
    expect(lastSinglePenDispatch(orders, db.products)).toEqual(validDispatch);
  });

  it("counts mixed baskets containing a single pen and a supplement", () => {
    const mixedDispatch = new Date("2027-01-14T10:00:00Z");
    const orders = [
      makeOrder({
        id: 1,
        dispatchedAt: mixedDispatch,
        lines: [
          { productId: 3, quantity: 1, unitPrice: "12.00" },
          { productId: 1, quantity: 1, unitPrice: "149.00" },
        ],
      }),
    ];
    expect(lastSinglePenDispatch(orders, db.products)).toEqual(mixedDispatch);
  });
});

describe("isPriceLockActive", () => {
  it("is off when there was no previous single pen", () => {
    expect(isPriceLockActive(null, now)).toBe(false);
  });
  it("is on at the exact moment of dispatch", () => {
    expect(isPriceLockActive(now, now)).toBe(true);
  });
  it("is off if dispatch timestamp is in the future", () => {
    expect(isPriceLockActive(new Date(now.getTime() + 1), now)).toBe(false);
  });
  it("is on 24 days after dispatch", () => {
    expect(isPriceLockActive(new Date(now.getTime() - 24 * DAY), now)).toBe(true);
  });
  it("is on 1 millisecond before 25 days", () => {
    expect(isPriceLockActive(new Date(now.getTime() - 25 * DAY + 1), now)).toBe(true);
  });
  it("is off at exactly 25 days (25 x 24 hours)", () => {
    expect(isPriceLockActive(new Date(now.getTime() - 25 * DAY), now)).toBe(false);
  });
  it("is off 25 days and 1 hour after dispatch", () => {
    const dispatched = new Date(now.getTime() - 25 * DAY - 60 * 60 * 1000);
    expect(isPriceLockActive(dispatched, now)).toBe(false);
  });
  it("uses exact 25 x 24h elapsed time across UK DST transitions", () => {
    // Clocks spring forward on 2027-03-28 (23-hour UK calendar day)
    const beforeSpring = new Date("2027-03-20T10:00:00Z");
    const exact25x24hLater = new Date(beforeSpring.getTime() + 25 * DAY);
    expect(isPriceLockActive(beforeSpring, new Date(exact25x24hLater.getTime() - 1))).toBe(true);
    expect(isPriceLockActive(beforeSpring, exact25x24hLater)).toBe(false);
  });
});

describe("unitPriceFor", () => {
  resetDb();

  it("uses lockPrice only for single pens when lock is active", () => {
    const pen = db.products.find((p) => p.id === 1)!;
    const vitD = db.products.find((p) => p.id === 3)!;
    expect(unitPriceFor(pen, true)).toBe("109.00");
    expect(unitPriceFor(pen, false)).toBe("149.00");
    expect(unitPriceFor(vitD, true)).toBe("12.00");
  });
});

describe("computeTotals", () => {
  resetDb();

  it("adds delivery to a zero-VAT order", () => {
    const t = computeTotals(
      [{ productId: 1, quantity: 1, unitPrice: "109.00" }],
      db.products,
      "4.99",
    );
    expect(t).toEqual({
      subtotal: "109.00",
      vat: "0.00",
      delivery: "4.99",
      total: "113.99",
    });
  });

  it("works out the VAT included in a 20% item", () => {
    const t = computeTotals(
      [{ productId: 3, quantity: 1, unitPrice: "12.00" }],
      db.products,
      "4.99",
    );
    expect(t.vat).toBe("2.00");
    expect(t.total).toBe("16.99");
  });

  it("formats totals with exactly 2 decimal places and avoids float drift", () => {
    const t = computeTotals(
      [
        { productId: 1, quantity: 1, unitPrice: "109.01" },
        { productId: 4, quantity: 1, unitPrice: "3.50" },
      ],
      db.products,
      "4.99",
    );
    expect(t).toEqual({
      subtotal: "112.51",
      vat: "0.58",
      delivery: "4.99",
      total: "117.50",
    });
  });

  it("aggregates VAT per rate bucket for mixed baskets and split lines", () => {
    const singleLine = computeTotals(
      [{ productId: 4, quantity: 3, unitPrice: "3.50" }],
      db.products,
      "4.99",
    );
    const splitLines = computeTotals(
      [
        { productId: 4, quantity: 1, unitPrice: "3.50" },
        { productId: 4, quantity: 1, unitPrice: "3.50" },
        { productId: 4, quantity: 1, unitPrice: "3.50" },
      ],
      db.products,
      "4.99",
    );
    expect(singleLine).toEqual({
      subtotal: "10.50",
      vat: "1.75",
      delivery: "4.99",
      total: "15.49",
    });
    expect(splitLines).toEqual(singleLine);
  });

  it("normalizes delivery fee formatting", () => {
    const t = computeTotals(
      [{ productId: 1, quantity: 1, unitPrice: "109.00" }],
      db.products,
      "5",
    );
    expect(t.delivery).toBe("5.00");
    expect(t.total).toBe("114.00");
  });

  it("rejects invalid quantities, negative prices, and unknown products", () => {
    expect(() =>
      computeTotals([{ productId: 1, quantity: 0, unitPrice: "109.00" }], db.products, "4.99"),
    ).toThrow();
    expect(() =>
      computeTotals([{ productId: 1, quantity: -1, unitPrice: "109.00" }], db.products, "4.99"),
    ).toThrow();
    expect(() =>
      computeTotals([{ productId: 1, quantity: 1.5, unitPrice: "109.00" }], db.products, "4.99"),
    ).toThrow();
    expect(() =>
      computeTotals([{ productId: 1, quantity: 1, unitPrice: "-10.00" }], db.products, "4.99"),
    ).toThrow();
    expect(() =>
      computeTotals([{ productId: 999, quantity: 1, unitPrice: "10.00" }], db.products, "4.99"),
    ).toThrow();
    expect(() =>
      computeTotals([{ productId: 2, quantity: 1e14, unitPrice: "199.00" }], db.products, "4.99"),
    ).toThrow(RangeError);
  });

  it("rounds exact half-penny VAT half-up across a multi-line basket", () => {
    // 429.15 at 20/120 = 71.525 -> 71.53 (per-line rounding would lose a penny)
    const t = computeTotals(
      [
        { productId: 3, quantity: 1, unitPrice: "88.16" },
        { productId: 3, quantity: 2, unitPrice: "158.59" },
        { productId: 3, quantity: 1, unitPrice: "23.81" },
      ],
      db.products,
      "4.99",
    );
    expect(t).toEqual({
      subtotal: "429.15",
      vat: "71.53",
      delivery: "4.99",
      total: "434.14",
    });
  });

  it("extracts VAT only from 20%-rated lines in a mixed basket", () => {
    const t = computeTotals(
      [
        { productId: 1, quantity: 1, unitPrice: "149.00" },
        { productId: 3, quantity: 1, unitPrice: "12.00" },
        { productId: 4, quantity: 2, unitPrice: "3.50" },
      ],
      db.products,
      "4.99",
    );
    expect(t).toEqual({
      subtotal: "168.00",
      vat: "3.17",
      delivery: "4.99",
      total: "172.99",
    });
  });
});
