import { beforeEach, describe, expect, it, vi } from "vitest";
import { WEBHOOK_SECRET, app } from "../src/app";
import { db, resetDb } from "../src/db";

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => resetDb());

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const webhook = (body: unknown, secret: string | null = WEBHOOK_SECRET) =>
  post("/webhooks/payment", body, secret === null ? {} : { "x-webhook-secret": secret });

async function placeOrder(userId: string, lines: { productId: number; quantity: number }[]) {
  const res = await post("/orders", { lines }, { "x-user-id": userId });
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: number; status: string; total: string; vat: string; subtotal: string; delivery: string } }).data;
}

describe("API", () => {
  it("lists products", async () => {
    const res = await app.request("/products");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: unknown[] };
    expect(json.data.length).toBe(4);
  });

  it("refuses to place an order without a user", async () => {
    const res = await post("/orders", { lines: [{ productId: 1, quantity: 1 }] });
    expect(res.status).toBe(401);
  });

  it("places an order at the standard price for a first-time customer", async () => {
    const order = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    expect(order.status).toBe("pending");
    expect(order.total).toBe("153.99");
  });

  it("computes VAT-inclusive totals for supplements", async () => {
    const order = await placeOrder("u_alice", [{ productId: 3, quantity: 1 }]);
    expect(order.subtotal).toBe("12.00");
    expect(order.vat).toBe("2.00");
    expect(order.delivery).toBe("4.99");
    expect(order.total).toBe("16.99");
  });

  it("applies the price lock based on the most recent single-pen dispatch", async () => {
    const now = Date.now();
    db.orders.push(
      {
        id: db.nextOrderId++,
        userId: "u_alice",
        status: "dispatched",
        lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }],
        subtotal: "149.00",
        vat: "0.00",
        delivery: "4.99",
        total: "153.99",
        createdAt: new Date(now - 45 * DAY),
        dispatchedAt: new Date(now - 40 * DAY),
        paymentId: "pay_old",
      },
      {
        id: db.nextOrderId++,
        userId: "u_alice",
        status: "dispatched",
        lines: [{ productId: 1, quantity: 1, unitPrice: "109.00" }],
        subtotal: "109.00",
        vat: "0.00",
        delivery: "4.99",
        total: "113.99",
        createdAt: new Date(now - 10 * DAY),
        dispatchedAt: new Date(now - 5 * DAY),
        paymentId: "pay_recent",
      },
    );

    const reorder = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    expect(reorder.subtotal).toBe("109.00");
    expect(reorder.total).toBe("113.99");
  });

  it("charges standard price when the last single-pen dispatch is 25+ days ago", async () => {
    const now = Date.now();
    db.orders.push({
      id: db.nextOrderId++,
      userId: "u_alice",
      status: "dispatched",
      lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }],
      subtotal: "149.00",
      vat: "0.00",
      delivery: "4.99",
      total: "153.99",
      createdAt: new Date(now - 26 * DAY),
      dispatchedAt: new Date(now - 25 * DAY),
      paymentId: "pay_expired",
    });

    const reorder = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    expect(reorder.subtotal).toBe("149.00");
    expect(reorder.total).toBe("153.99");
  });

  it("rejects an unknown product", async () => {
    const res = await post(
      "/orders",
      { lines: [{ productId: 999, quantity: 1 }] },
      { "x-user-id": "u_alice" },
    );
    expect(res.status).toBe(400);
  });

  it("never applies another customer's price lock", async () => {
    db.orders.push({
      id: db.nextOrderId++,
      userId: "u_alice",
      status: "dispatched",
      lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }],
      subtotal: "149.00",
      vat: "0.00",
      delivery: "4.99",
      total: "153.99",
      createdAt: new Date(Date.now() - 6 * DAY),
      dispatchedAt: new Date(Date.now() - 5 * DAY),
      paymentId: "pay_alice",
    });

    const bobOrder = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    expect(bobOrder.subtotal).toBe("149.00");
    expect(bobOrder.total).toBe("153.99");
  });

  it("rejects invalid order quantities and product IDs", async () => {
    const badBodies = [
      { lines: [] },
      { lines: [{ productId: 1, quantity: 0 }] },
      { lines: [{ productId: 1, quantity: -2 }] },
      { lines: [{ productId: 1, quantity: 1.5 }] },
      { lines: [{ productId: 2, quantity: 1 }, { productId: 1, quantity: -1 }] },
      { lines: [{ productId: 1, quantity: 1e14 }] },
      { lines: [{ productId: 1.5, quantity: 1 }] },
      { lines: [{ productId: -1, quantity: 1 }] },
    ];
    for (const body of badBodies) {
      const res = await post("/orders", body, { "x-user-id": "u_alice" });
      expect(res.status).toBe(400);
    }
  });

  it("does not enforce an arbitrary 1,000-item limit when arithmetic stays safe", async () => {
    const order = await placeOrder("u_alice", [{ productId: 4, quantity: 1001 }]);
    expect(order.subtotal).toBe("3503.50");
    expect(order.total).toBe("3508.49");
  });
});

describe("Order access control (IDOR prevention)", () => {
  it("allows a customer to view their own order", async () => {
    const order = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    const res = await app.request(`/orders/${order.id}`, {
      headers: { "x-user-id": "u_alice" },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { id: number; userId: string } };
    expect(json.data.id).toBe(order.id);
    expect(json.data.userId).toBe("u_alice");
  });

  it("prevents a customer from viewing another customer's order with the same 404 body as a missing order", async () => {
    const aliceOrder = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    const other = await app.request(`/orders/${aliceOrder.id}`, {
      headers: { "x-user-id": "u_bob" },
    });
    const missing = await app.request("/orders/9999", {
      headers: { "x-user-id": "u_bob" },
    });
    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await other.json()).toEqual(await missing.json());
  });

  it("rejects unauthenticated or unknown-user order reads and malformed IDs", async () => {
    const order = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);
    expect((await app.request(`/orders/${order.id}`)).status).toBe(401);
    expect(
      (await app.request(`/orders/${order.id}`, { headers: { "x-user-id": "u_unknown" } })).status,
    ).toBe(401);
    for (const badId of ["abc", "1e0", "0x1", "-1", "0", "1.5"]) {
      expect(
        (await app.request(`/orders/${badId}`, { headers: { "x-user-id": "u_alice" } })).status,
      ).toBe(404);
    }
  });
});

describe("Payment webhooks and referrals", () => {
  it("rejects webhooks with missing or wrong secret and malformed bodies", async () => {
    const order = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    expect((await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" }, null)).status).toBe(401);
    expect((await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" }, "wrong")).status).toBe(401);
    expect((await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" }, "test-secre")).status).toBe(401);
    expect((await webhook({ orderId: 1.5, paymentId: "pay_1", status: "paid" })).status).toBe(400);
    expect((await webhook({ orderId: order.id, paymentId: "   ", status: "paid" })).status).toBe(400);
    expect((await webhook({ orderId: 999, paymentId: "pay_1", status: "paid" })).status).toBe(404);
  });

  it("is idempotent when the same paid webhook arrives multiple times", async () => {
    const order = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);

    const first = await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" });
    const second = await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" });
    const third = await webhook({ orderId: order.id, paymentId: "pay_1", status: "paid" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(third.status).toBe(200);
    expect(db.orders.find((o) => o.id === order.id)?.status).toBe("paid");
    expect(db.orders.find((o) => o.id === order.id)?.paymentId).toBe("pay_1");
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");
  });

  it("awards referral credit only on the referred customer's first paid order", async () => {
    const firstOrder = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    const secondOrder = await placeOrder("u_bob", [{ productId: 3, quantity: 1 }]);

    await webhook({ orderId: firstOrder.id, paymentId: "pay_bob_1", status: "paid" });
    await webhook({ orderId: secondOrder.id, paymentId: "pay_bob_2", status: "paid" });

    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");
  });

  it("awards referral credit for the first order paid, even if an older order was abandoned", async () => {
    const abandoned = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    const second = await placeOrder("u_bob", [{ productId: 3, quantity: 1 }]);

    await webhook({ orderId: second.id, paymentId: "pay_bob_2", status: "paid" });
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");

    await webhook({ orderId: abandoned.id, paymentId: "pay_bob_1_late", status: "paid" });
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");
  });

  it("does not award a second referral reward if the first paid order is later cancelled", async () => {
    const firstOrder = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    await webhook({ orderId: firstOrder.id, paymentId: "pay_bob_1", status: "paid" });
    db.orders.find((o) => o.id === firstOrder.id)!.status = "cancelled";

    const secondOrder = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    await webhook({ orderId: secondOrder.id, paymentId: "pay_bob_2", status: "paid" });

    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");
  });

  it("does not award referral credit when a pre-existing paid order exists", async () => {
    db.orders.push({
      id: db.nextOrderId++,
      userId: "u_bob",
      status: "paid",
      lines: [{ productId: 1, quantity: 1, unitPrice: "149.00" }],
      subtotal: "149.00",
      vat: "0.00",
      delivery: "4.99",
      total: "153.99",
      createdAt: new Date("2027-01-01T10:00:00Z"),
      dispatchedAt: null,
      paymentId: "pay_existing",
    });

    const newOrder = await placeOrder("u_bob", [{ productId: 3, quantity: 1 }]);
    await webhook({ orderId: newOrder.id, paymentId: "pay_new", status: "paid" });
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("0.00");
  });

  it("accumulates rewards accurately across different referred customers", async () => {
    db.users.push({ id: "u_carol", name: "Carol", credit: "0.00", referredBy: "u_alice" });
    const bobOrder = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    const carolOrder = await placeOrder("u_carol", [{ productId: 1, quantity: 1 }]);

    await webhook({ orderId: bobOrder.id, paymentId: "pay_bob", status: "paid" });
    await webhook({ orderId: carolOrder.id, paymentId: "pay_carol", status: "paid" });

    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("10.00");
  });

  it("ignores self-referrals", async () => {
    db.users.push({ id: "u_self", name: "Self", credit: "0.00", referredBy: "u_self" });
    const order = await placeOrder("u_self", [{ productId: 1, quantity: 1 }]);
    await webhook({ orderId: order.id, paymentId: "pay_self", status: "paid" });
    expect(db.users.find((u) => u.id === "u_self")?.credit).toBe("0.00");
  });

  it("does not overwrite paymentId, regress dispatched orders, or resurrect cancelled orders", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const dispatched = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
      await webhook({ orderId: dispatched.id, paymentId: "pay_orig", status: "paid" });
      const record = db.orders.find((o) => o.id === dispatched.id)!;
      record.status = "dispatched";
      record.dispatchedAt = new Date("2027-01-10T10:00:00Z");

      const replay = await webhook({ orderId: dispatched.id, paymentId: "pay_orig", status: "paid" });
      expect(replay.status).toBe(200);
      expect(await replay.json()).toEqual({ ok: true, duplicate: true });

      const mismatched = await webhook({ orderId: dispatched.id, paymentId: "pay_other", status: "paid" });
      expect(mismatched.status).toBe(200);
      expect(await mismatched.json()).toEqual({ ok: true, ignored: true });

      await webhook({ orderId: dispatched.id, paymentId: "pay_orig", status: "failed" });

      expect(record.status).toBe("dispatched");
      expect(record.paymentId).toBe("pay_orig");
      expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");

      const cancelled = await placeOrder("u_alice", [{ productId: 3, quantity: 1 }]);
      db.orders.find((o) => o.id === cancelled.id)!.status = "cancelled";
      const lateCancelled = await webhook({ orderId: cancelled.id, paymentId: "pay_late", status: "paid" });
      expect(lateCancelled.status).toBe(200);
      expect(await lateCancelled.json()).toEqual({ ok: true, ignored: true });
      expect(db.orders.find((o) => o.id === cancelled.id)?.status).toBe("cancelled");
      expect(db.orders.find((o) => o.id === cancelled.id)?.paymentId).toBeNull();

      // Exact replay must not create an anomaly; both unexpected payments must be stored and logged.
      expect(db.paymentAnomalies).toHaveLength(2);
      expect(db.paymentAnomalies[0]).toMatchObject({
        orderId: dispatched.id,
        paymentId: "pay_other",
        reason: "mismatched_payment_id",
        orderStatus: "dispatched",
        existingPaymentId: "pay_orig",
        existingOrderId: null,
      });
      expect(db.paymentAnomalies[1]).toMatchObject({
        orderId: cancelled.id,
        paymentId: "pay_late",
        reason: "order_cancelled",
        orderStatus: "cancelled",
        existingPaymentId: null,
        existingOrderId: null,
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("acknowledges and records a reused paymentId without applying it to a second order", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
      const second = await placeOrder("u_alice", [{ productId: 1, quantity: 1 }]);

      expect((await webhook({ orderId: first.id, paymentId: "pay_shared", status: "paid" })).status).toBe(200);
      const reused = await webhook({ orderId: second.id, paymentId: "pay_shared", status: "paid" });
      expect(reused.status).toBe(200);
      expect(await reused.json()).toEqual({ ok: true, ignored: true });
      expect(db.orders.find((o) => o.id === second.id)?.status).toBe("pending");
      expect(db.orders.find((o) => o.id === second.id)?.paymentId).toBeNull();

      expect(db.paymentAnomalies).toHaveLength(1);
      expect(db.paymentAnomalies[0]).toMatchObject({
        orderId: second.id,
        paymentId: "pay_shared",
        reason: "payment_id_reused",
        orderStatus: "pending",
        existingPaymentId: null,
        existingOrderId: first.id,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("keeps pending orders retryable after a failed webhook", async () => {
    const order = await placeOrder("u_bob", [{ productId: 1, quantity: 1 }]);
    expect((await webhook({ orderId: order.id, paymentId: "pay_fail", status: "failed" })).status).toBe(200);
    expect(db.orders.find((o) => o.id === order.id)?.status).toBe("pending");
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("0.00");

    expect((await webhook({ orderId: order.id, paymentId: "pay_retry_ok", status: "paid" })).status).toBe(200);
    expect(db.orders.find((o) => o.id === order.id)?.status).toBe("paid");
    expect(db.users.find((u) => u.id === "u_alice")?.credit).toBe("5.00");
  });
});
