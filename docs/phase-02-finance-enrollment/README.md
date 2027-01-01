# Phase 2 · Finance and enrollment

[Build plan](../../README.md) · [Previous phase](../phase-01-foundation-admissions/README.md) · [Next phase](../phase-03-workload-timetable/README.md)

**January 1, 2027.** Close the first vertical slice with an accounts-approved payment, receipt and one enrolled student in Section B. Build the commercial finance workflows, accounting exchange, migration and late-fee forecast. PRD sources are §§3, 5, 6.1, 6.4, 7, 9.3, 11–12 and 15–17 (pp. 9–15, 20–22, 32–33, 39, 47–57, 62–65).

## 1. Fee plan and ledger

- Start from the approved DCA fee structure tied to the offer. Create one plan per application, carry it forward to the student and make it collectible on acceptance. Snapshot the approved structure and scholarship so later changes cannot rewrite an existing plan.
- Tuition ₹48,000 + lab ₹9,000 + exam ₹3,000 + refundable library deposit ₹2,000 = ₹62,000. The 10% tuition scholarship deducts ₹4,800, leaving **₹57,200**. The **50% / 25% / 25%** instalments are **₹28,600**, **₹14,300**, **₹14,300**, due December 12, 2026, April 1, 2027 and July 1, 2027 in the PRD fixture. Round the first instalments to whole rupees and put any remainder in the final one. Track the deposit separately from income.
- Represent finance amounts in integer paise. Keep fee demand, payment, allocation, receipt, credit and reversal distinct. Calculate balance from allocations and reversals. The demo balance after the first instalment is **₹28,600**.

### Fee ledger walkthrough

Run `npm run migrate` before starting the app. In **Fee ledger**, find the application by number or name. The offer's terms and instalments are visible before acceptance. Once the applicant accepts, an Accounts officer can record a verified payment, review its proposed allocation and excess credit, and issue the receipt. The Accounts grant must cover the application campus and department. A campus-wide Accounts grant covers every department on that campus.

For the DCA fixture, apply ₹28,600 to the first instalment. Confirm that the ledger shows **₹28,600 outstanding**, **₹27,600 in fee income collected** and **₹1,000 of the ₹2,000 refundable deposit collected**. The deposit is spread across the three demands. Partial payments within each demand cover fee income first. The ledger stays linked to the same application and student once the Section B hold is used. The applicant can open the same ledger from the accepted offer. Choose **View receipt** to print it or **Download PDF** to download the authenticated copy.

An Accounts officer requests a reversal from the receipt or bank payment and names a finance approver for the affected ledgers. The approver decides in **Approvals**. Approval reopens the affected balances, preserves the receipt history and puts any student communication into staff review. Plans with older, unallocated receipts show provisional balances and require reconciliation before new payments can be posted. A finance head can verify and reconcile them from **Earlier receipts**. The original receipt number and amount remain in history.

## 2. Bank import and explainable matching

1. Accounts uploads an invented CSV against a bank account. Content-check and scan the file, apply the 10 MB limit, require a bank reference, reject future value dates, require positive credit amounts and allow optional narration up to 200 characters. Verify opening balance + credits − debits = closing balance before committing. Return `422 BAD_ROW` with row numbers or `422 TOTAL_MISMATCH` with the difference and leave the whole file unapplied. Store bank references with field-level protection and mask the reference and narration in logs. Use manual CSV downloads without bank sign-in integration.
2. Record each new incoming credit once, with a unique bank-account/reference pair. Keep import totals and duplicates in the import report so a retry yields the same financial state. Store each duplicate line's import ID, row number, timestamp and canonical payment pointer. In permitted audit history, open the duplicate line from its import or the original payment and follow the link to the other record. Mask bank references and narration under the audit permissions. Show last import time, new, already known, automatically matched and queued counts. Daily bulk imports run through a job with progress and failure feedback.
3. Score candidate open instalments with a pure, versioned rule. Give 40 points for the exact open instalment amount or 15 if the amount equals total due instead, 30 for an application/student identifier in narration, up to 20 for payer similarity to student or guardian and 10 inside a seven-day due-date window. Recognize an exact gateway reference from the Phase 2 sandbox. Normalization should handle initials and common narration noise consistently.
4. Auto-allocate only at **90 or above with no second candidate within 15 points**. Save the score, reason breakdown and formula version. For Riya, Rahul and Kavita the ambiguous ₹28,600 line yields **68, 59, 50**. Riya's 68 is 40 amount + 0 reference + 18 name + 10 date. The import leaves it in the queue. A separate line with application reference and sufficient evidence exercises the automatic path.
5. Accounts can confirm a candidate, search and pick a different student, split, ask a guardian or mark a line as non-fee income. Store the verification note with the decision.

### Run the bank demo

Run `npm run migrate` and `npm run seed`. Start the web process and worker with the same field keys. Configure the app's private ClamAV endpoint for statement uploads. The seed provisions a synthetic collection account per campus. For an existing installation, provision accounts with the correct campus and department scope and verify the Accounts role grants before importing.

1. Open **Bank reconciliation**, select the Main Campus demo account and download the invented example. Enter `0` as the opening balance and `59600` as the closing balance. CSV columns are `value_date,reference,payer,narration,credit,debit`. Use UTF-8, dates in `YYYY-MM-DD`, plain decimal rupees, and one credit or debit per row. Row numbers include the header. A total mismatch reports calculated closing minus declared closing in paise.
2. The report shows two new credits, one automatic match and one queued credit. Review the ₹28,600 payment to see the three candidates and their score breakdown. The ₹31,000 payment includes Arjun's application identifier and pays the first open instalment. On a fresh seed, the exact synthetic gateway reference `DEMO-GATEWAY-3100` can supply the reference evidence instead. Automatic matches record the rule decision and issue the receipt in the same transaction.
3. Upload the same file with **Run in background** selected. Both rows should link to their original payments. Open an appearance from the import report or payment history to follow the cross-link. Files of 250 rows or more always go to the worker. See the validated row count, job status and final counts on the report.
4. For the scripted guardian call, sign in as synthetic applicant `9000000191`, open the accepted Riya bank fixture and authorize a synthetic contact in the ledger. As Accounts, use **Ask guardian** and open the assigned follow-up to check current authorization. Use the sample payment's last four digits `4101` when recording a verified outcome. The payment returns to the queue for a separate allocation decision.

### Payment state transitions

Each payment has one current state. Preserve transitions and actor/decision evidence in history.

| From | Trigger | To |
| --- | --- | --- |
| `imported` | Bank reference already known | `duplicate` on the import line. The original payment retains its state. |
| `imported` | Score passes threshold and margin | `matched` with scoring evidence and a system-rule actor. |
| `imported` | Score or margin fails, or no eligible instalment | `in_queue` for a human decision. |
| `in_queue` | Accounts records a payer follow-up | `waiting_for_guardian`, then back to `in_queue` after Accounts records the outcome. |
| `in_queue` | Accounts confirms match or identifies other income | `matched` or `not_a_fee` with a reason. |
| `matched` | Receipt issued | `receipted`. |
| `receipted` | Authorized correction or returned cheque | `reversed`, then `in_queue` if the payment can be matched again. |

### Guardian follow-up in P0

- **Ask guardian** assigns the line to an Accounts officer, records a follow-up due time and moves it to **Waiting for guardian**. Accounts follows up by phone using the contact recorded for the application or student, after checking that the applicant or student has authorized the contact. Verify the contact before sharing any student information. Use a scripted call with synthetic data in the demo.
- Record the outcome and return the line to the queue for an Accounts decision. The officer can confirm a match after checking the last four digits of the payment reference. An unavailable or unauthorized contact stays in staff review. Phase 4 owns delivery of consent-checked notices, including the case-study receipt, and the portal inbox for replies.

## 3. Allocation, corrections and enrollment

- Lock affected payment and instalment rows while validating allocations. The total must fit the payment, each amount must fit the outstanding instalment, and concurrent changes return a conflict. Allocate earliest due first unless the payer specified another target. Support valid split payments. A ₹28,600 payment split into ₹28,600 and ₹100 returns `422 OVER_ALLOCATED`.
- When a confirmed payment exceeds the amount allocated, post the excess as unapplied credit on the identified student's ledger, linked to the source payment and visible as a separate balance. For an accepted applicant, use the linked fee plan and carry its credit to the same student ledger at enrollment. For a split with an ambiguous excess owner, keep the remainder unapplied on the payment until Accounts records the verified beneficiary. Lock the credit and instalment when applying it and prevent allocating the same amount twice. Record credit applications and reversals in the ledger. Only applying credit to the first instalment can contribute to the enrollment trigger.
- Commit every successful allocation with its receipt and audit entry, including partial instalments, later instalments, splits and automatic matches. Issue one receipt number per allocation transaction, unique per organization/year. Retries return the original receipt. Provide both the browser receipt and an authenticated PDF download with the original receipt number, issue date, applicable allocations and amounts. Filter split receipts to the authorized allocations in student and guardian downloads. Accounts can access the full receipt under its office permissions.
- Write `first_instalment_paid` in the same transaction only when the first instalment balance moves from positive to zero. Partial payments and later instalments use the same receipt path. The enrollment consumer deduplicates the handoff and rechecks the current ledger.
- The admissions consumer rechecks acceptance, first-instalment status and seat entitlement. Lock the relevant application/section, convert the hold to used, create one student, assign Section B and write `student_enrolled` with the section reference. Retries must preserve the single enrollment. Show a pending state while the worker runs. An unmatched payment or a paid application with an expired entitlement stays in staff review instead of being enrolled without a seat.
- Record the original entry and correction in append-only history. A reversal reopens the instalment, alerts the officer and leaves any student communication for review. Exercise a two-person approval through the shared workflow, with an accounts requester, distinct authorized finance approver, database-backed separation and a denied-action audit. A requester attempting self-approval receives 403. Demonstrate the workflow with synthetic approvals and provider test-mode transactions.

## 4. Screens, API and fixtures

- **CI-S3:** Bank rows on the left, points and reasons in the middle, instalments on the right. Use native keyboard navigation and stack panes on small screens. Include date, amount, age and score filters, queue amount/count, allocation amount and verification note. Show scoring progress, empty queue with last import time, rejected file difference and receipt/enrollment links. After a match advance to the next queued payment. Enrollment opens the student record for admissions and surfaces any timetable finding to the coordinator.
- Support queue shortcuts when focus is on the bank-line list. Up and Down move through rows, and Enter opens the selected line. Show the shortcuts near the list and route financial actions through the usual confirmation controls. Keep normal keyboard behavior in inputs and dialogs.
- Add a student ledger, printable receipt, collection totals (due, received and unmatched) and **CI-S13** with request and decision flows for refunds, waivers and reversals. Accounts can match and request a correction. The finance head can decide. The registrar sees collection aggregates and permitted audit history.
- Export the accounting journal as a CSV of daily totals by fee head. Show the date of the last successful export and the journal number. Store the numbered export so re-downloading it returns the same CSV and journal number. Use it for the manual accounting handoff.
- Wire `POST /api/v1/bank-statements`, `GET /api/v1/payments/{payment_id}/candidates`, `POST /api/v1/payments/{payment_id}/allocations`, `GET /api/v1/reports/collection`, and the shared approval and job endpoints. Use a stable allocation idempotency key so retries return the original receipt.
- Build the §16.1 bank statement generator with the documented controls for line count, reference rate, name variation, repeat lines and wrong totals. Give the matcher the statement and ordinary ledger inputs only. Keep `truth.csv` in the evaluation process, outside matcher imports, jobs and model inputs. After scoring, compare the match results with the truth file to count correct, incorrect and unresolved lines. Include valid and wrong-total statements, duplicate references, weak and strong references, splits and excess credit. Replay the case-study line `UPI-SANJAY K VERMA-COLLEGE FEE`, reference `634412098871`, on December 10, 2026, and receipt `RCT-2026-1129`. Use the [generator settings](../prd-coverage.md#integration-contracts).

### Finance workspace walkthrough

- Open **Bank reconciliation** as Accounts. Filter by value date, amount, age or the saved import score. The amount and count cover every payment matching the filters. Focus a bank row and use ↑ or ↓ to move and Enter to open it. Review the evidence, choose the instalments and confirm the verification note. The workspace opens the next queued payment and keeps a link to the receipt.
- Open **Finance approvals** to track refunds, waivers and reversals. An Accounts officer chooses an independent finance head when sending a request. The finance head records a decision in the same workspace or the shared Approvals inbox. An approved waiver reduces the selected demand. An approved reversal restores balances while preserving the original receipt. For refunds, Finance returns the money through the original route when available and records the cleared settlement reference. The ledger applies the refund to unused credit first and then the latest allocated instalments.
- **Collections** shows outstanding collectible balances, net receipts and unmatched bank credits for the selected location. The registrar can read these aggregates and the permitted, redacted finance history. Admissions can open the student record after enrollment. A timetable coordinator can track the section handoff and record a scheduling finding, which appears on the admissions student record.
- **Accounting journals** exports daily net receipts by fee head in INR. The journal uses local issue dates and local execution dates for reversals and refunds. Amounts apply to tuition net of scholarship, lab, exam and other fees in that order, with each instalment’s refundable deposit tracked separately. Credit stays in the unapplied-credit head until it is used or returned. Use the numbered CSV filename as the manual handoff reference. Record that number in the accounting system and use the saved download when the same journal is needed again.

### Generate and evaluate statements

Generate the §16.1 example and its wrong-total upload envelope.

```sh
node scripts/bank-fixtures/generate.js --output /tmp/campus-bank-case \
  --lines 214 --with_reference_percent 45 --name_variation high --repeat_lines 20 --wrong_total
```

The line count includes repeats. The reference percentage applies to invented lines after the fixed case-study line. Each repeat keeps its original bank reference. High name variation includes initials, missing surnames and shop names. `totals.json` provides the opening and closing values for each CSV. Its wrong closing value differs by ₹1,200.

Move `truth.csv` to the evaluation location before giving the scoring process the statement and open ledger. Read the closing value from `totals.json`.

```sh
mv /tmp/campus-bank-case/truth.csv /tmp/campus-bank-truth.csv
node scripts/bank-fixtures/score.js --statement /tmp/campus-bank-case/statement.csv \
  --ledger /tmp/campus-bank-case/ledger.json --closing "$(node -p 'require("/tmp/campus-bank-case/totals.json").closing')" > /tmp/campus-bank-case/scored.json
node scripts/bank-fixtures/evaluate.js --truth /tmp/campus-bank-truth.csv \
  --results /tmp/campus-bank-case/scored.json
```

The default run produces 46 correct, 0 incorrect and 168 unresolved physical lines, including the 20 repeat appearances. The automatic scoring result leaves the weak case-study line, split and excess-credit examples for Accounts. The integration suite replays reference `634412098871` with the historical receipt date, checks `RCT-2026-1129` and exercises the Section B handoff.

## 5. Gateway, money approvals and finance planning

- **Payment gateway.** Build the PRD sandbox initiation and recovery path with scoped Pay instalment actions and provider orders. At `POST /api/v1/integrations/payment-events`, verify the signature, timestamp and amount against provider data. Reject events older than five minutes and ignore event IDs already processed. If provider status is uncertain, query it and retry up to five times over one hour. Accepted events enter the ledger through the same validated allocation and receipt rules. Exercise the [integration contract](../prd-coverage.md#integration-contracts) in test mode or with a disclosed mock.
- **Refunds and waivers.** Accounts proposes the amount and reason. A distinct finance head approves or rejects it. Record the request, decision, ledger entry and execution outcome for audit. Refund to the original route where possible and route alternate or failed refunds for finance review. Test pending, denied, approved, replayed and failed cases with synthetic money.
- **Accounting and legacy exchange.** Verify a repeatable journal import with an accounting sandbox or sample import, using the journal number and fee heads. Provide authorized CSV/Excel import for legacy students, sections and balances with validation, row errors, progress, import date and safe retry. Compare imported balances and rosters with the source totals.
- **Late-fee forecasting.** Use historical, synthetic or authorized aggregate payment data to estimate late collection by period for finance planning. Label the input period, forecast period and observed forecast error. Compare the forecast against a simple baseline on held-out data. Keep assessment of fees and individual student decisions under the approved rules and staff approvals.
- **Suggested finance enhancements.** Learn candidate weights for amount, reference, name and date from past approved matches and their alternative candidates. Split training and evaluation by statement. Fit nonnegative weights to rank the approved candidate ahead of the alternatives in each training example, and rescale the maximum score to 100. Compare the learned formula with the PRD weights on held-out statements using correct, wrong and unresolved counts, and record the dataset, weights and formula version. Keep the PRD formula active for its named acceptance fixtures. A finance head must approve any production weight change, with the 90-point threshold and 15-point margin checked separately. Include the payment reference in sandbox payment links, chart unmatched money by age and allow an optional model-assisted narration note for human review.

[Finance integration evidence and repeatable checks](finance-verification.md)

## Exit checks

- [x] **T-02:** Fee plan totals ₹57,200 and matches all three due amounts.
- [x] **T-05, T-06:** Candidates score 68/59/50 without auto-matching. A repeated statement creates no new payment.
- [x] **T-07:** A real request through the approval service returns 403 and writes audit when the requester self-approves.
- [x] **T-20, T-21:** Wrong balance imports zero rows and reports ₹1,200 difference. Over-allocation returns 422 and writes no allocation.
- [x] Run the §5.5 two-document integration fixture and the full case-study fixture. From Phase 1's offer, accept and match the full first instalment. Verify receipt, Section B membership and durable `student_enrolled`. Retrying creates no extra receipt, student or consumed seat.
- [x] Verify two partial payments can settle one instalment, a valid split can pay two children, the strong reference auto-matches with its recorded reason, and a competing candidate inside the 15-point margin keeps the payment in review. Verify a reversal reopens the instalment and can return a correctable payment to the queue.
- [x] Record a simulated guardian follow-up. Verify the line leaves the active queue, shows its owner and due time, and returns with the outcome before Accounts confirms the match.
- [x] Verify the first partial payment, the payment that completes it, and a later instalment each get a receipt. Only the completion emits `first_instalment_paid` in this sequence. Re-download an accounting export and check the original CSV, journal number and displayed last-export date. Exercise the queue shortcuts with the keyboard.
- [x] **T-15:** A gateway event with an invalid signature returns 401 and produces no ledger change. Verify signed, stale, duplicate, wrong-amount and delayed-provider scenarios.
- [x] Complete sandbox refund and waiver flows with two distinct users, verify the ledger and retry history, import legacy rosters and balances, validate the accounting journal handoff, and record the forecast and matching evaluation results.
- [x] Open the PDF for `RCT-2026-1129`, verify the original number and amounts, and check a split PDF as each student and guardian. Overpay a verified student's instalment and confirm the excess appears once on that student's ledger. Apply it to a later instalment, replay the request and verify the credit and reversal history stay consistent. Keep an ambiguous split remainder in staff review until its owner is recorded.
- [x] Import a duplicate line, open its audit record and link it to the original payment under the correct role permissions. Run matching with the truth file inaccessible to the matcher, then join results to it in the evaluator. Record the held-out comparison of the learned and starter weights.

## Offer and payment handoff

The admissions offer creates one fee plan keyed by application. The plan stores the approved fee structure ID, line items, scholarship, deposit and instalment amounts in paise. Its terms are immutable. Applicant acceptance sets `collectible_at` on that same plan. Withdrawal and expiry close it while preserving receipts.

Posting locks the application, the payment and the affected instalment rows. The transaction issues the receipt and writes `first_instalment_paid` when the first balance reaches zero. The ledger shows **Enrollment pending** until the worker rechecks the current balance, acceptance and live hold. The worker converts the hold to used and records `student_enrolled` with the student and section IDs. A paid application with a closed entitlement appears under **Accounts → Admissions payments to review**.

A bank split has one receipt number. Each student or authorized guardian sees that plan's allocations and amounts. The student can grant or revoke access from the ledger using the guardian's account ID. Accounts can see the full receipt when its grant covers the bank account and all affected plans. A verified remainder is linked to its source payment and can be applied from **Credit history**. For a split with an unresolved remainder, use **Verify the remaining credit** on the bank payment to record the beneficiary.

Run the integration suite against a disposable seeded database to replay the split, the ₹28,600 plus ₹100 over-allocation case, credit applications, Section B enrollment and independent approval. The bank fixture uses the local test gateway reference `DEMO-GATEWAY-3100` to exercise automatic matching. Earlier receipts without a stored issue date use their original record date.
