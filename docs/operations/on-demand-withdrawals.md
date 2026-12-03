# On-demand withdrawals (vendors and riders)

Vendors and riders withdraw their own earnings from the app. The money goes out at once by
Paystack Transfer from the Meal Direct Paystack balance to their admin-approved payout account.

## Paystack setup (one-time, required)

1. **Settle to your Paystack balance, not your bank.** Customer payments must stay inside
   Paystack so transfers can pay vendors and riders. Paystack calls this _Manual payouts_
   (dashboard settlements); request it from support@paystack.com. Registered (not Starter)
   businesses only.
2. **Turn off the transfer OTP** (Dashboard → Settings → Preferences, transfer confirmation). With OTP on,
   every API transfer waits for a code nobody types, and withdrawals stay "pending".
3. **Keep a float.** Card and transfer payments still reach the balance on Paystack's own
   settlement schedule (usually next business day). Withdrawals can only spend the
   _available_ balance, so top it up from the company bank account to cover same-day payouts.
   If the balance is short, Paystack rejects the transfer, the earnings return to the
   vendor's/rider's balance and the app shows "try again shortly".
4. Transfer webhooks (`transfer.success|failed|reversed`) must reach
   `POST /v1/payments/webhooks/paystack`; `PAYOUTS_ENABLED=true` on the API.

## Rules

| Setting (`platform_settings`)   | Default     | Meaning                                                                                                                                                           |
| ------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on_demand_payouts_start_date`  | JSON `null` | Daily settlements continue until operations sets a cutover date in YYYY-MM-DD format.                                                                             |
| `withdrawal_hold_minutes`       | `120`       | Wait after delivery before earnings can be withdrawn.                                                                                                             |
| `withdrawal_min_kobo`           | `100000`    | Minimum withdrawal (₦1,000). Meal Direct absorbs the fee.                                                                                                         |
| `withdrawal_first_hold_minutes` | `1440`      | Hold for a vendor/rider with no paid settlement yet (first withdrawal), then the normal hold applies.                                                             |
| `withdrawal_daily_max_kobo`     | `100000000` | Most one vendor/rider may withdraw per Lagos day (₦1,000,000). `0` = no cap. A request above the remaining cap is refused (`400`); raise the setting to allow it. |

- A withdrawal takes the whole available balance: food, delivery share and takeaway fee per
  delivered order, minus refunds. A refund on an order already withdrawn comes off the next one.
- Daily settlements are blocked from the cutover date. Settle any earlier days the old way
  (generate → approve; the 03:30 pay-run pays them).
- **Withdrawal fee.** Paystack bills Meal Direct for every transfer, so the vendor/rider pays it:
  `withdrawal_fee_small_kobo` (₦10, up to ₦5,000), `withdrawal_fee_medium_kobo` (₦25, up to
  ₦50,000) and `withdrawal_fee_large_kobo` (₦50, above). It is deducted from the amount sent and
  recorded as a negative adjustment plus a `withdrawal_fee` settlement line, so `payable` is exactly
  what reaches the bank. A failed or reversed transfer cancels the withdrawal, so no fee is kept.
  Set a tier to `0` to absorb that tier. The balance shows `withdrawalFeeKobo` and `receiveKobo`;
  `amountKobo` in the withdrawal result is what was sent.
- Payout accounts are verified with the bank (Paystack account resolve) when saved; the bank's
  account name is stored and shown to the reviewing admin. Only an admin-approved account is ever
  paid, and vendors cannot supply their own Paystack recipient code.
- Withdrawals (3 per minute) and payout-account edits (5 per 10 minutes) are rate limited per user.
- If Paystack's answer to a transfer is unknown (timeout, 5xx, rate limit), the withdrawal stays
  "processing" and is never released until Paystack answers 404 for its reference, so the same
  money cannot be paid twice.
- Riders keep their delivery share once a delivery is completed; a customer refund is deducted
  from the vendor's earnings only. Change this in `rider_withdrawable_lines` if policy changes.
- A failed or reversed transfer cancels the withdrawal and returns the earnings to the balance.

## Schema rollout

- On a database adopting withdrawals, verify the migration plan lists
  `20261022000000_stage_on_demand_withdrawals.sql` before
  `20261022000100_on_demand_withdrawals.sql`. Existing cutover settings are preserved.
- If the remote migration ledger is missing or diverges from the actual schema, reconcile that
  history before pushing. Follow the staging and production linking workflow in the
  [backend README](../../README.md).
- Verify that the withdrawal balance reports disabled and a daily settlement still generates
  before setting a cutover date. Apply the signup-profile migration
  `20261126000100_rider_signup_profile_fields.sql` through the same reviewed migration plan.
- Verify Paystack setup and historical settlements before setting a future Lagos service date
  in a reviewed configuration migration. Check that both vendor and rider payout flows are
  ready before switching settlement generation to withdrawals.

## API

| Method | Path                             | Role   |
| ------ | -------------------------------- | ------ |
| GET    | `/v1/vendor/withdrawals/balance` | vendor |
| POST   | `/v1/vendor/withdrawals`         | vendor |
| GET    | `/v1/rider/withdrawals/balance`  | rider  |
| POST   | `/v1/rider/withdrawals`          | rider  |

Balance: `availableKobo`, `pendingKobo` (in hold), `processingKobo` (sent, not yet confirmed),
`minimumKobo`, `holdMinutes`, `dailyLimitKobo`, `dailyRemainingKobo` (null = no cap), `withdrawalFeeKobo`, `receiveKobo`, `payoutAccountReady`, `enabled`, `canWithdraw`. Show the Withdraw
button when `canWithdraw` is true.

Withdraw (no body) returns `{ settlementId, amountKobo, status, reference }` where `status` is
`pending` (sent), `success` (paid) or `processing` (being confirmed; completes on its own).
Errors: `400` nothing to withdraw / below minimum / no approved bank account, `403` withdrawals
off, `503 PAYOUT_UNAVAILABLE` Paystack refused (balance unchanged, retry later).

Withdrawals appear in the existing settlement history (`/v1/vendor/settlements`,
`/v1/rider/settlements`) with `kind: "on_demand"`; status `approved` = on the way, `paid` =
in the bank, `cancelled` = failed and returned to balance.
