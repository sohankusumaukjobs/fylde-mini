# fylde-mini

Completed solution for the `fylde-mini` backend engineering assessment: pricing & API bug fixes (Part 1), UK timezone-aware `nextDispatchDate` implementation (Part 2), and written engineering answers (Part 3).

## Quick start

Requires Node.js 18+ and `pnpm` (or `npm`).

```bash
npm install
npm test            # 64 tests across pricing, API, and dispatch
npm run check-types # strict TypeScript check (no errors)
npm run dev         # API on http://localhost:3002
```

Verify timezone independence across host timezones:

```bash
# bash / zsh
for tz in UTC Europe/London America/New_York Asia/Tokyo; do TZ=$tz npm test; done
```

```powershell
# PowerShell
foreach ($tz in @("UTC", "Europe/London", "America/New_York", "Asia/Tokyo")) {
  $env:TZ = $tz; npm test
}
Remove-Item Env:TZ -ErrorAction SilentlyContinue
```

## What changed

### Part 1 — Bug fixes & regression tests
- **`src/lib/pricing.ts`**
  - Fixed `computeTotals` string concatenation (`subtotal + delivery` produced `"1094.99"` instead of `"113.99"`) and missing 2-decimal formatting by switching to exact integer-pence helpers (`moneyToPence`, `formatPence`), also normalizing `delivery` and rejecting negative/invalid amounts.
  - Fixed `computeTotals` VAT extraction to use UK VAT-inclusive math (`gross * rate / (100 + rate)` instead of `gross * rate / 100`, e.g. `"2.00"` rather than `"2.40"` on a £12.00 20%-VAT item), aggregated per VAT-rate bucket with exact half-up integer division (nearest-penny rounding rather than rounding down, consistent with HMRC VAT Notice 700, paragraph 17.6 for retailers; paragraph 17.5's round-down concession applies to invoice traders).
  - Fixed `isPriceLockActive` off-by-one boundary (`Math.floor(...) <= 25` allowed almost 26 days) to strict elapsed milliseconds `elapsedMs >= 0 && elapsedMs < 25 * 24 * 60 * 60 * 1000` (exact 25 × 24h UTC, DST-immune, rejects future timestamps).
  - Fixed `lastSinglePenDispatch` using `orders.find(...)` (first matching order) instead of scanning for the most recent `dispatchedAt`, and ignored `cancelled` orders.
  - Tightened `unitPriceFor` to check `product.lockPrice !== null` instead of truthiness.
- **`src/app.ts` & `src/db.ts`**
  - Fixed IDOR / broken object-level authorization in `GET /orders/:id` by checking `order.userId === userId` and returning `404` when unowned or missing (preventing cross-patient health data exposure and ID enumeration).
  - Made `POST /webhooks/payment` idempotent with state-transition guards: only `pending -> paid` transitions occur once; replays do not re-credit the referrer, overwrite `paymentId`, downgrade `dispatched` back to `paid`, or resurrect `cancelled` orders. Unexpected `"paid"` webhooks (reused `paymentId` across another order, mismatched `paymentId` on an already-paid/dispatched order, or late `"paid"` on a `cancelled` order) return `200 { ok: true, ignored: true }` to avoid provider retry loops while being stored in `db.paymentAnomalies` and logged as structured warnings for ops/refund review. `failed` webhooks leave `pending` orders retryable without downgrading paid/dispatched orders.
  - Enforced once-only referral rewards on the referred customer's **first** paid order (tracked via `db.referralRewards` plus prior-order check so cancelled first orders or pre-seeded paid orders do not re-trigger credit), guarded self-referrals, and added rewards in integer pence.
  - Tightened Zod & route validation (`productId` positive int, `quantity` positive int with safe-integer overflow checks returning `400` instead of an arbitrary 1,000-item cap, `orderId` positive int, trimmed non-empty `paymentId`, strict decimal regex on `/orders/:id`), deduplicated auth middleware into `requireAuth`, and used SHA-256 + `crypto.timingSafeEqual` for webhook secret comparison.

### Part 2 — `nextDispatchDate`
- Implemented `nextDispatchDate(approvedAt, closures)` in `src/lib/dispatch.ts` with zero extra dependencies.
- Uses a cached `Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", ..., hourCycle: "h23" })` formatter to convert any UTC instant to UK local calendar date + hour (`00–23`, avoiding the `hour12: false` midnight `"24"` quirk).
- Steps forward using a pure UTC date cursor (`Date.UTC` / `setUTCDate` / `getUTCDay`) so results never depend on host `TZ` or DST day lengths.
- Validates `approvedAt` (throws `RangeError` for invalid `Date`).
- Expanded `test/dispatch.test.ts` to 16 tests covering GMT/BST midday cutoffs (`11:59:59.999` vs `12:00:00.000`), late-night UTC crossing UK midnight during BST, spring-forward (`2027-03-28`) and fall-back (`2027-10-31`) transitions, Christmas/New Year/Easter closures, morning approvals on closed weekdays, unsorted/duplicate closures, leap day (`2028-02-29`), and invalid dates.

### Part 3 — Written answers
See [`SUBMISSION.md`](./SUBMISSION.md) for the form-ready answers to Q1–Q4 and the Part 1/Part 2 summary notes.

## Git history

The initial starter code was committed untouched first (`ac11f1e`), followed by focused commits per area:
1. `chore: add initial fylde-mini starter code`
2. `chore: add .gitignore and lockfile`
3. `fix(pricing): exact integer pence, inclusive VAT, 25x24h lock, and latest dispatch`
4. `fix(api): enforce order ownership, idempotent webhooks, referrals, and validation`
5. `feat(dispatch): implement Europe/London nextDispatchDate with edge-case tests`
6. `docs: add README and submission answers`
7. `fix: log/store payment anomalies, return 200 on reused paymentId, correct HMRC 17.6 citation, soften AI disclosure`
8. `fix: guard computeTotals against safe-integer overflow, drop arbitrary 1,000-item cap, and add cross-audit tests`
