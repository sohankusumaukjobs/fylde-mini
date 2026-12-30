import type { Money, Order, OrderLine, Product } from "../types";

/** A single pen keeps the lower price if it's reordered within this many days. */
export const PRICE_LOCK_DAYS = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONEY_RE = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a decimal Money string (e.g. "109.00", "4.99", "5") into exact integer
 * pence to avoid IEEE-754 floating-point errors and accidental string concatenation.
 */
export function moneyToPence(value: Money): number {
  const match = MONEY_RE.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid money value: "${value}"`);
  }
  const sign = match[1] ? -1 : 1;
  const pounds = Number(match[2]);
  const pencePart = (match[3] ?? "").padEnd(2, "0");
  const pence = sign * (pounds * 100 + Number(pencePart));
  if (!Number.isSafeInteger(pence)) {
    throw new Error(`Money value out of safe integer range: "${value}"`);
  }
  return pence;
}

/** Format an integer number of pence as a 2-decimal-place Money string. */
export function formatPence(pence: number): Money {
  if (!Number.isSafeInteger(pence)) {
    throw new Error(`Pence value must be a safe integer: ${pence}`);
  }
  const sign = pence < 0 ? "-" : "";
  const abs = Math.abs(pence);
  const pounds = Math.floor(abs / 100);
  const remainder = abs % 100;
  return `${sign}${pounds}.${String(remainder).padStart(2, "0")}`;
}

/**
 * Extract the VAT contained in a VAT-inclusive gross amount (in integer pence),
 * using exact half-up integer division: gross * rate / (100 + rate).
 */
function extractVatPence(grossPence: number, vatRate: number): number {
  if (vatRate === 0 || grossPence === 0) return 0;
  const denominator = 100 + vatRate;
  const numerator = grossPence * vatRate;
  const scaled = numerator * 2 + denominator;
  if (!Number.isSafeInteger(scaled)) {
    throw new RangeError("VAT calculation exceeded safe integer range");
  }
  return Math.floor(scaled / (denominator * 2));
}

/**
 * When the customer's most recent non-cancelled single-pen order was dispatched,
 * or null if they have never had one dispatched.
 */
export function lastSinglePenDispatch(
  orders: Order[],
  products: Product[],
): Date | null {
  const singlePenIds = new Set(
    products.filter((p) => p.singlePen).map((p) => p.id),
  );
  let latest: Date | null = null;
  for (const order of orders) {
    if (order.status === "cancelled" || order.dispatchedAt === null) continue;
    if (!order.lines.some((l) => singlePenIds.has(l.productId))) continue;
    if (latest === null || order.dispatchedAt.getTime() > latest.getTime()) {
      latest = order.dispatchedAt;
    }
  }
  return latest;
}

/**
 * Price-lock rule: the lock lasts exactly 25 days (25 x 24 hours) from the
 * moment the last single pen was dispatched. Ordering at any point before
 * that moment gets the lock price; at or after it, the standard price.
 */
export function isPriceLockActive(
  lastDispatch: Date | null,
  now: Date,
): boolean {
  if (!lastDispatch) return false;
  const elapsedMs = now.getTime() - lastDispatch.getTime();
  return elapsedMs >= 0 && elapsedMs < PRICE_LOCK_DAYS * DAY_MS;
}

/** The price a customer pays for one unit of `product` right now. */
export function unitPriceFor(product: Product, lockActive: boolean): Money {
  if (product.singlePen && lockActive && product.lockPrice !== null) {
    return product.lockPrice;
  }
  return product.standardPrice;
}

export type Totals = {
  subtotal: Money;
  vat: Money;
  delivery: Money;
  total: Money;
};

/**
 * Order totals. All prices INCLUDE VAT (UK retail), so `vat` is the VAT
 * contained in the subtotal, for the invoice - it is not added on top.
 * total = subtotal + delivery. Every value is a string with 2 decimals.
 *
 * VAT is aggregated per VAT-rate bucket and rounded half-up to the nearest penny
 * in exact integer pence (avoids split-line drift and avoids rounding VAT down,
 * consistent with HMRC VAT Notice 700, paragraph 17.6 for retailers; paragraph
 * 17.5's round-down concession applies to invoice traders, not retailers).
 */
export function computeTotals(
  lines: OrderLine[],
  products: Product[],
  delivery: Money,
): Totals {
  const deliveryPence = moneyToPence(delivery);
  if (deliveryPence < 0) {
    throw new Error(`Delivery fee cannot be negative: "${delivery}"`);
  }

  let subtotalPence = 0;
  const grossByRate = new Map<number, number>();

  for (const line of lines) {
    const product = products.find((p) => p.id === line.productId);
    if (!product) throw new Error(`Unknown product ${line.productId}`);
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new Error(`Invalid quantity ${line.quantity} for product ${line.productId}`);
    }
    const unitPence = moneyToPence(line.unitPrice);
    if (unitPence < 0) {
      throw new Error(`Negative unit price "${line.unitPrice}" for product ${line.productId}`);
    }
    const linePence = unitPence * line.quantity;
    const nextSubtotal = subtotalPence + linePence;
    const nextBucket = (grossByRate.get(product.vatRate) ?? 0) + linePence;
    if (
      !Number.isSafeInteger(linePence) ||
      !Number.isSafeInteger(nextSubtotal) ||
      !Number.isSafeInteger(nextBucket)
    ) {
      throw new RangeError(`Order total exceeded safe integer range for product ${line.productId}`);
    }
    subtotalPence = nextSubtotal;
    grossByRate.set(product.vatRate, nextBucket);
  }

  let vatPence = 0;
  for (const [vatRate, grossPence] of grossByRate) {
    vatPence += extractVatPence(grossPence, vatRate);
  }

  const totalPence = subtotalPence + deliveryPence;
  if (!Number.isSafeInteger(totalPence)) {
    throw new RangeError("Order total exceeded safe integer range");
  }
  return {
    subtotal: formatPence(subtotalPence),
    vat: formatPence(vatPence),
    delivery: formatPence(deliveryPence),
    total: formatPence(totalPence),
  };
}
