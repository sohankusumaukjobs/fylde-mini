import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { DELIVERY_FEE, db } from "./db";
import {
  computeTotals,
  formatPence,
  isPriceLockActive,
  lastSinglePenDispatch,
  moneyToPence,
  unitPriceFor,
} from "./lib/pricing";
import type { Order, OrderLine, PaymentAnomaly } from "./types";

type Env = { Variables: { userId: string } };

export const app = new Hono<Env>();

/** Referrer reward: GBP 5.00 credit (in integer pence) when the friend's FIRST order is paid. */
const REFERRAL_REWARD_PENCE = 500;
/** Shared secret the payment provider sends with every webhook (mock). */
export const WEBHOOK_SECRET = "test-secret";

function isValidWebhookSecret(provided: string | undefined): boolean {
  if (provided === undefined) return false;
  // Hash both sides so timingSafeEqual compares fixed 32-byte buffers without leaking secret length.
  const expectedDigest = createHash("sha256").update(WEBHOOK_SECRET, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

// Auth (mock): the logged-in user's id arrives in the x-user-id header
const requireAuth: MiddlewareHandler<Env> = async (c, next) => {
  const userId = c.req.header("x-user-id");
  if (!userId || !db.users.some((u) => u.id === userId)) {
    return c.json({ error: "Unauthorised" }, 401);
  }
  c.set("userId", userId);
  await next();
};

app.use("/orders/*", requireAuth);
app.use("/orders", requireAuth);

// Products
app.get("/products", (c) => c.json({ data: db.products }));

// Place an order
const createOrderSchema = z.object({
  lines: z
    .array(
      z.object({
        productId: z.number().int().positive(),
        quantity: z.number().int().positive(),
      }),
    )
    .min(1),
});

app.post("/orders", async (c) => {
  const userId = c.get("userId");
  const parsed = createOrderSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid body" }, 400);

  const history = db.orders.filter((o) => o.userId === userId);
  const lockActive = isPriceLockActive(
    lastSinglePenDispatch(history, db.products),
    new Date(),
  );

  const lines: OrderLine[] = [];
  for (const l of parsed.data.lines) {
    const product = db.products.find((p) => p.id === l.productId);
    if (!product) return c.json({ error: `Unknown product ${l.productId}` }, 400);
    lines.push({
      productId: product.id,
      quantity: l.quantity,
      unitPrice: unitPriceFor(product, lockActive),
    });
  }

  let totals;
  try {
    totals = computeTotals(lines, db.products, DELIVERY_FEE);
  } catch (err) {
    if (err instanceof RangeError) {
      return c.json({ error: "Invalid quantity or order total too large" }, 400);
    }
    throw err;
  }
  const order: Order = {
    id: db.nextOrderId++,
    userId,
    status: "pending",
    lines,
    ...totals,
    createdAt: new Date(),
    dispatchedAt: null,
    paymentId: null,
  };
  db.orders.push(order);
  return c.json({ data: order }, 201);
});

// View one order (strictly scoped to its owner; returns 404 to prevent ID enumeration)
app.get("/orders/:id", (c) => {
  const userId = c.get("userId");
  const rawId = c.req.param("id");
  if (!/^\d+$/.test(rawId)) return c.json({ error: "Not found" }, 404);
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return c.json({ error: "Not found" }, 404);
  }
  const order = db.orders.find((o) => o.id === id);
  if (!order || order.userId !== userId) {
    return c.json({ error: "Not found" }, 404);
  }
  return c.json({ data: order });
});

// Payment provider webhook
// Providers retry webhooks (timeouts, network errors), so the same event can
// arrive more than once.
const webhookSchema = z.object({
  orderId: z.number().int().positive(),
  paymentId: z.string().trim().min(1),
  status: z.enum(["paid", "failed"]),
});

function recordPaymentAnomaly(entry: Omit<PaymentAnomaly, "receivedAt">): void {
  const anomaly: PaymentAnomaly = { ...entry, receivedAt: new Date() };
  db.paymentAnomalies.push(anomaly);
  console.warn(
    JSON.stringify({
      level: "warn",
      event: "payment_anomaly",
      orderId: anomaly.orderId,
      paymentId: anomaly.paymentId,
      reason: anomaly.reason,
      orderStatus: anomaly.orderStatus,
      existingPaymentId: anomaly.existingPaymentId,
      existingOrderId: anomaly.existingOrderId,
      receivedAt: anomaly.receivedAt.toISOString(),
    }),
  );
}

app.post("/webhooks/payment", async (c) => {
  if (!isValidWebhookSecret(c.req.header("x-webhook-secret"))) {
    return c.json({ error: "Unauthorised" }, 401);
  }
  const parsed = webhookSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "Invalid body" }, 400);

  const order = db.orders.find((o) => o.id === parsed.data.orderId);
  if (!order) return c.json({ error: "Not found" }, 404);

  if (parsed.data.status === "failed") {
    // Keep pending orders retryable and never downgrade paid/dispatched orders.
    return c.json({ ok: true });
  }

  // Acknowledge with 200 (to prevent endless provider retries) while logging & storing
  // unexpected payments for ops investigation / refund reconciliation.
  const existingOrderForPayment = db.orders.find(
    (o) => o.id !== order.id && o.paymentId === parsed.data.paymentId,
  );
  if (existingOrderForPayment) {
    recordPaymentAnomaly({
      orderId: order.id,
      paymentId: parsed.data.paymentId,
      reason: "payment_id_reused",
      orderStatus: order.status,
      existingPaymentId: order.paymentId,
      existingOrderId: existingOrderForPayment.id,
    });
    return c.json({ ok: true, ignored: true });
  }

  // Only transition pending -> paid once. Replays never overwrite status/paymentId
  // or trigger referral rewards again; cancelled orders are never resurrected.
  if (order.status !== "pending") {
    if (order.paymentId === parsed.data.paymentId && (order.status === "paid" || order.status === "dispatched")) {
      return c.json({ ok: true, duplicate: true });
    }
    recordPaymentAnomaly({
      orderId: order.id,
      paymentId: parsed.data.paymentId,
      reason: order.status === "cancelled" ? "order_cancelled" : "mismatched_payment_id",
      orderStatus: order.status,
      existingPaymentId: order.paymentId,
      existingOrderId: null,
    });
    return c.json({ ok: true, ignored: true });
  }

  order.status = "paid";
  order.paymentId = parsed.data.paymentId;

  const customer = db.users.find((u) => u.id === order.userId);
  const hasPriorPaidOrder = db.orders.some(
    (o) =>
      o.id !== order.id &&
      o.userId === order.userId &&
      (o.paymentId !== null || o.status === "paid" || o.status === "dispatched"),
  );
  if (
    customer?.referredBy &&
    customer.referredBy !== customer.id &&
    !db.referralRewards.has(customer.id) &&
    !hasPriorPaidOrder
  ) {
    const referrer = db.users.find((u) => u.id === customer.referredBy);
    if (referrer) {
      referrer.credit = formatPence(
        moneyToPence(referrer.credit) + REFERRAL_REWARD_PENCE,
      );
      db.referralRewards.add(customer.id);
    }
  }
  return c.json({ ok: true });
});
