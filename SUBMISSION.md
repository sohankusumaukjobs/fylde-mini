# Fylde Mini — Submission Form Draft

> Fill in your personal details and final public GitHub repository URL before submitting.

- **Full name:** [YOUR FULL NAME]
- **Email:** [YOUR EMAIL]
- **Phone (optional):** [YOUR PHONE]
- **Public GitHub repository:** [YOUR PUBLIC GITHUB URL]

---

## Part 1: The bugs you found

One per line (file — what was wrong — why it matters to the business or the patient):

1. `src/lib/pricing.ts` (`computeTotals`) — `subtotal + delivery` concatenated a number and a string (`"1094.99"` instead of `"113.99"`) and `String(total)` dropped 2dp formatting while arithmetic used IEEE-754 floats instead of integer pence — patients would be charged ~10× the real amount (failing checkout or grossly overcharging them) and invoices/DB numeric fields could break on malformed precision.
2. `src/lib/pricing.ts` (`computeTotals`) — VAT on UK VAT-inclusive prices was computed as `lineTotal * vatRate / 100` (VAT-exclusive) instead of `gross * vatRate / (100 + vatRate)` (returning £2.40 instead of £2.00 on a £12.00 20%-VAT supplement), and wasn't aggregated per VAT-rate bucket — overstates VAT on every supplement/accessory order by 20%, causing incorrect HMRC VAT returns, misstated net revenue, and non-compliant customer VAT invoices. Fixed with exact half-up nearest-penny rounding (consistent with HMRC VAT Notice 700, paragraph 17.6 for retailers; paragraph 17.5's round-down concession is for invoice traders, not retailers).
3. `src/lib/pricing.ts` (`isPriceLockActive`) — `Math.floor((now - lastDispatch) / DAY_MS) <= 25` allowed the lock price for up to 25 days 23h 59m 59.999s (almost 26 days) instead of strictly `< 25 × 24 hours`, and did not guard against future dispatch timestamps (`elapsed < 0`) — leaks £40 margin per single-pen order placed on day 26 after expiry.
4. `src/lib/pricing.ts` (`lastSinglePenDispatch`) — used `orders.find(...)`, returning the *first* matching order in array order rather than the most recent `dispatchedAt` (and did not ignore `cancelled` orders) — returning patients with an older expired pen order and a newer active pen order are wrongly denied their £40 price lock and overcharged (£149 instead of £109).
5. `src/app.ts` (`GET /orders/:id`) — missing ownership check (`order.userId === userId`) after authentication middleware (classic IDOR / BOLA) — any authenticated customer could read another patient's prescription order, exposing special-category health data (medication, dosage, payment/dispatch details), a reportable UK GDPR Article 9 breach. Fixed to return `404` for unowned orders to avoid ID enumeration.
6. `src/app.ts` & `src/db.ts` (`POST /webhooks/payment`) — non-idempotent webhook handling with no order state-transition guards or anomaly logging: replayed `"paid"` webhooks re-credited the referrer repeatedly, overwrote `paymentId`, could downgrade `dispatched` orders back to `paid`, resurrect `cancelled` orders, or reuse one `paymentId` across two orders — inflates referral credit liability, corrupts fulfillment tracking/price-lock state, and hides duplicate-charge anomalies. Fixed with a `pending -> paid` gate; unexpected `"paid"` webhooks (reused `paymentId`, mismatched `paymentId`, or `cancelled` order) return `200 { ok: true, ignored: true }` (so providers stop retrying) while being logged with `console.warn` and stored in `db.paymentAnomalies` for ops/refund review.
7. `src/app.ts` (`POST /webhooks/payment`) — referral reward (£5) was awarded on *every* paid order of a referred customer instead of only their *first* paid order (with no tracking if the first paid order was later cancelled, no self-referral guard, and float arithmetic instead of integer pence) — enables unlimited £5 payout leakage on repeat orders and self-referral abuse.
8. `src/app.ts` (`POST /orders`, `GET /orders/:id`, `POST /webhooks/payment`) — missing strict input validation and constant-time secret comparison: `quantity: z.number()` accepted negative, zero, fractional, or huge values (enabling negative order totals, fractional pens, or safe-integer overflow), `productId`/`orderId` accepted non-integers/negatives, `paymentId` accepted whitespace-only strings, `/orders/:id` accepted non-canonical strings like `"1e0"` or `"0x1"`, and `!==` compared the webhook secret non-constant-time — allows billing manipulation, invalid pharmacy orders, and minor timing side-channels.

*(Note: baseline tests caught bugs 1, 2, and 3; bugs 4–8 were silent in the starter suite and now have dedicated regression tests. In `unitPriceFor`, also changed truthy `product.lockPrice` to `product.lockPrice !== null`.)*

Questions I would ask the clinic rather than guess:
- **Multiple pens / orders inside the 25-day lock:** does `lockPrice` apply to every single pen ordered inside the 25-day window, or only the first one? (Left matching the existing `unitPriceFor` / `OrderLine` contract.)
- **Maximum clinical quantity per order:** should there be a clinical cap on how many pens can be ordered at once? (Removed an arbitrary 1,000-item cap and guarded safe-integer overflow instead, since no max is stated in the rules.)
- **Delivery fee VAT on mixed/supplement-only baskets:** confirm HMRC delivery VAT treatment with the clinic's accountant (spec calculates `vat` on `subtotal` only).

---

## Part 2: Notes on `nextDispatchDate`

- Uses Node's built-in `Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })` cached at module scope — zero new dependencies and avoids the `hour12: false` midnight `"24"` quirk.
- Converts the instant to the UK calendar date and hour (`0–23`), then steps forward using a pure UTC calendar cursor (`Date.UTC`, `setUTCDate`, `getUTCDay`) so results are completely immune to host server `TZ` and DST 23h/25h day lengths.
- Same-day dispatch applies only when the UK approval date is an open Mon–Fri day AND `hour < 12` (so `11:59:59.999` is same day, `12:00:00.000` is next dispatch day; morning approvals on weekends or closure dates move to the next open weekday).
- Stores closures in a `Set` for O(1) lookup, ignoring duplicate/unsorted ordering without mutating input; validates `approvedAt` and throws `RangeError` for invalid `Date` instances.
- Verified with 16 tests covering winter GMT cutoffs and midnight, BST (`11:00 UTC` cutoff), late-night UTC crossing UK midnight in BST (`Thu 23:30 UTC → Fri 00:30 BST`), spring-forward (`2027-03-28`) and fall-back (`2027-10-31`) weekends, Christmas/New Year/Easter closures, morning approvals on closed bank holidays, leap day (`2028-02-29`), and ran the full 59-test suite across `TZ=UTC`, `Europe/London`, `America/New_York`, and `Asia/Tokyo`.
- Contrast worth noting: price lock uses exact elapsed `25 × 24h` UTC ms (DST-immune), whereas `nextDispatchDate` uses `Europe/London` wall-clock calendar rules (DST-aware).

---

## Part 3: Short answers

### Q1. Adding a required column to a 50,000-row Postgres table without downtime
I would use an expand-and-contract rollout in five small steps so old and new code stay compatible throughout. First, deploy a migration adding the column as **nullable** (metadata-only, wrapped with a short `lock_timeout` like `2s`). Second, deploy app code that writes the new column on all inserts/updates while handling `NULL` on reads. Third, backfill the 50k existing rows in small primary-key batches (e.g. 1,000–5,000 rows per transaction) to avoid long locks and WAL spikes. Fourth, add `CHECK (col IS NOT NULL) NOT VALID`, run `VALIDATE CONSTRAINT` (which allows concurrent reads/writes), then on Postgres 12+ run `ALTER COLUMN col SET NOT NULL` (instant using the validated check) and drop the check constraint. Fifth, deploy code that drops the `NULL` fallback and tightens the TypeScript type.

### Q2. Making sure a "paid" payment webhook is genuine
In production I would verify the provider's cryptographic signature (e.g. HMAC-SHA256) computed over the **exact raw request body** and timestamp header using the provider's official SDK (or `crypto.createHmac` + `crypto.timingSafeEqual`), never trusting a static shared-secret header or re-serialized JSON. I would enforce a tight timestamp tolerance (e.g. ±5 minutes) to block replay attacks, load secrets from a secrets manager with dual-secret rotation support, and reject non-HTTPS traffic. On top of auth, I would deduplicate by `UNIQUE(provider, event_id)` in a `payment_events` table, verify the event's `currency`, `amount`, and `order_id` match the order before transitioning it atomically, log/alert on signature failures, and optionally confirm high-value or anomalous payments directly against the provider API.

### Q3. "I was charged but my order still says pending"
First, verify the customer's identity and look up the order (`status`, `total`, `payment_id`, timestamps) plus any `payment_events` or audit log entries in our DB. Second, check the payment provider dashboard/API (the source of truth for money) by `orderId` metadata, email, and amount to confirm whether it is a temporary bank auth hold vs a captured payment, whether the amount/currency matches, and whether there are duplicate charges. Third, inspect the provider's webhook delivery log for that event and trace it through our gateway/API logs by `event_id` and `payment_id`: `401` usually means a rotated secret or middleware parsing the body before HMAC verification; `400` a payload schema change; `404` a wrong environment or race before order commit; `500`/timeout a DB lock, slow synchronous side effect, or exception rolling back the transaction (also check dead-letter queues and stale UI caching). Fourth, if there is a single valid captured charge, reconcile it by replaying the webhook through the exact same idempotent handler (never a raw ad-hoc `UPDATE`), refund any duplicate charge immediately, and update the patient clearly. Finally, fix the root cause and ensure a periodic reconciliation job catches captured payments stuck as `pending`.

### Q4. One thing you would change in this codebase
I would replace the raw `export type Money = string` alias with a branded integer-pence type (e.g. `type Pence = number & { readonly __brand: "Pence" }`), parsing Postgres `numeric`/API strings at the boundary and formatting back to `"109.00"` only on output. The single scariest detail of the starter code was that `subtotal + delivery` silently turned `109 + "4.99"` into `"1094.99"` and passed `tsc --noEmit` cleanly because JavaScript widened `number + string` to `string`. Making pence the sole internal representation catches unit mismatches at compile time, eliminates IEEE-754 float drift in totals/VAT/credits, and removes repetitive `Number(...)`/`toFixed(2)` conversions across the codebase. (After that, moving off the in-memory arrays to Postgres transactions with unique constraints on `payment_events` and `referral_rewards` would be the next highest-value production step.)

---

## Did you use any AI tools? Which, and for what?

> Edit this before submitting so it accurately describes what you personally reviewed and understand — only claim you reviewed and understand every line if that is actually true.

I used **Antigravity (Gemini)** as an AI coding assistant to audit the starter code against the business rules, implement the pricing/API fixes, `nextDispatchDate`, and regression tests, run the test suite across multiple timezones, and draft documentation and written answers. [Describe here which parts you personally reviewed, tested, or changed before submitting.]
