# Finance integration evidence

Use a disposable PostgreSQL database with the restricted application role. Run the migrations and synthetic seed before running `npm test`. The suite exercises offer acceptance, signed payment events, refund and waiver decisions, roster imports, journal re-import, receipt access, and the Section B handoff.

Verification used Node 24 and PostgreSQL 16 on a fresh seed. Chromium exercised the Accounts queue shortcuts, the journal download and roster import, Collections, and the applicant’s sandbox checkout at desktop and phone widths. PDF text extraction confirmed `RCT-2026-1129`, its December 10, 2026 issue date and ₹28,600 total. The same split receipt number showed the authorized ₹28,600 share to each student and linked guardian.

## Sandbox gateway

Start the web process and worker with `PAYMENT_SANDBOX_ORGANIZATION=malwa` and a separate 32-byte base64 `PAYMENT_SANDBOX_SIGNING_KEY`. This adapter moves synthetic funds in a non-production instance. Applicants pay from the accepted offer’s fee ledger. Enrolled students and authorized guardians can pay from the same ledger. Checkout links retain the order reference and require the initiating account.

The sandbox webhook sends JSON to `POST /api/v1/integrations/payment-events` with `event_id`, `order_id`, `amount_paise` and `currency`. The sender sets `X-Payment-Timestamp` to Unix seconds and `X-Payment-Signature` to the lowercase hex HMAC-SHA256 of those seconds, a dot, and the exact request bytes. Accepted events return 202, with 200 on replay. The worker checks the provider’s order record and issues the receipt once. Accounts can see failed verification under **Finance approvals → Gateway recovery** and follow the job history. Synthetic gateway refunds use the original order when available. Finance records a reason when it verifies a failed refund or uses an alternate route. [Webhook verification and duplicate handling](https://docs.stripe.com/webhooks)

## Roster and journal exchange

Open **Legacy imports** as Accounts. Choose the intake and upload a UTF-8 CSV or a single-sheet XLSX with the roster template columns. Enter the as-of date, student count and opening balance from the source register. A file can contain up to 2,000 students. Import history shows the source totals, validation messages, import time and roster by section. Review the imported student numbers and paise against the source. Opening balances are as-of records associated with the enrolled roster. They do not create receipts or change an admissions fee plan.

Download the original journal CSV from **Accounting journals**. Run the receiving-system sample twice against a disposable SQLite file.

```sh
node scripts/accounting/import-journal.js \
  --journal /tmp/JRN-000001.csv --sandbox /tmp/campus-accounting-sample.sqlite
```

The first run records the numbered journal and maps its signed paise totals to the receiving fee heads. The second run returns the same totals with status `duplicate`. Changes to a previously received journal number are rejected. The institution’s accounting system still owns the statutory ledger.

## Planning forecast

The sample uses January–December 2026 synthetic monthly late collections and forecasts ₹3,000 for January 2027. The rolling three-month mean has a mean absolute error of ₹113.33 on September–December 2026. The prior-month baseline has an error of ₹115.00. Collections shows the training and forecast periods, individual held-out observations, and the baseline. The live workspace uses scoped gross allocations received after each instalment due date when enough months have payment activity. It excludes reversed payments and internal credit applications. The forecast serves aggregate planning.

## Candidate weight evaluation

Generate four 214-line synthetic statements using `--statement_variant` 1–4 and reference percentages 40, 45, 50 and 55 respectively. Use the high name variation and default 20 repeated lines. Fit variants 1 and 2, then score variants 3 and 4 with the approval labels inaccessible to the scorer. The evaluator joins output to each statement’s truth after scoring. Training uses 384 synthetic approved single-instalment matches and 3,840 candidate comparisons.

```sh
node scripts/bank-fixtures/fit.js --statement /tmp/statement-1 \
  --statement /tmp/statement-2 > /tmp/campus-matching-formula.json
```

For each held-out statement, call `score.js` with its CSV, open ledger and closing total. Run the starter with `--all-candidates` and the learned model with `--formula /tmp/campus-matching-formula.json`. Pass each result and the recovered truth file to `evaluate.js`.

| Statement | Formula | Correct | Wrong | Unresolved |
| --- | --- | ---: | ---: | ---: |
| 3 | PRD | 54 | 0 | 160 |
| 3 | Learned | 54 | 0 | 160 |
| 4 | PRD | 59 | 0 | 155 |
| 4 | Learned | 59 | 0 | 155 |

Version `bank-pairwise-v1` learned weights of **43.79 amount, 28.93 reference, 18.67 name and 8.61 date**. The artifact records the training statement digests. The matcher rejects a training statement as held-out input. The application uses `bank-rules-v1` with its separate 90-point minimum and greater-than-15-point lead. Any future production change requires finance-head approval and validation on authorized statements. Accounts can draft an editable note from the scoring evidence before recording its own verification.

## GitHub uptime

The scheduled uptime job requires the repository variable `DEMO_HEALTH_URL`. A manual run accepts an HTTPS `health_url` and reports a configuration error when neither input is set. The endpoint must report healthy database, worker and storage checks. [GitHub Actions manual workflow runs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)
