# Admissions verification

Run on January 1, 2027 against disposable PostgreSQL 16 databases with synthetic records. The release suite used Node.js 24.24.0.

## Live Codex browser

The admissions board passed **384 cases**. Each case submitted the visible filter form and checked the exact application cards returned, including empty results. The test crossed six stages, four owner choices and four age thresholds for each staff role.

| Staff role | Expected campus scope | Passed |
| --- | --- | ---: |
| Admissions head | Main and East | 96 |
| Main Campus admissions officer | Main | 96 |
| East Campus admissions officer | East | 96 |
| Registrar | Main and East | 96 |

The matrix used New, Documents, Review, Offered, Enrolled and Closed. Owner choices were All owners, Assigned to me, Unassigned and Admissions Head. Age choices were blank, more than 0, more than 3 and more than 10 days. Each campus and stage had nine synthetic records, with varied ages and staff assignments.

| Workflow | Observed result |
| --- | --- |
| Public enquiry and recovery | Submitted two Hindi enquiries, updated follow-up, joined both histories and reopened their single linked draft. A wrong mobile code failed. The correct code opened the applicant workspace. |
| Applicant form | Recovered the linked draft, filled in Hindi, hit required-guardian validation, saved, reloaded and submitted. The browser reported that the local Hindi speech language was unavailable. Typed entry worked. |
| Admissions review | Opened the preview, edited date and marks, tried all three reader fixtures and acknowledged or reviewed all four issuer outcomes. Verified the photo and identification, displayed only the last four ID digits, and returned the transfer certificate with a reason that the applicant saw. |
| Replacement | The browser file-picker approval timed out. The test uploaded the synthetic replacement through the normal application API, then verified the current upload and its replaced predecessor in Codex. The local runtime smoke also tested the upload and worker end to end. |
| Recommendation and offer | The officer sent the recommendation to Review. The registrar opened it from pending approvals, approved Section B and confirmed the approval left the queue. Riya saw the ₹57,200 fee plan, accepted and withdrew with a reason shown in the portal. |
| Staff tools | Checked a board assignment, reminder and 24-hour duplicate reminder guard, application CSV download, oldest-first stalled work, intake drill-down and reset, funnel drop-off, and the department head's scoped overview. |
| Administration | Opened Users, Programmes, Fee structures, Rules and History. Checked invitation creation with a timed grant and the audit filter, clear and empty states. The Codex browser blocked navigation to the invitation URL. The existing API integration suite covers invitation claim and sign-in. |

## Integration and runtime

The admissions release passed **26 tests** in a fresh PostgreSQL database. The suite covers an atomic last-seat race, waitlist and expiry, returned-document eligibility, cross-campus and cross-organization boundaries, document ownership, Accounts denial, self-role denial with audit, timed grants, bounded worker retries, reupload, retention and fee-plan reuse. The logout regression checks that the API still enforces CSRF and revokes the session after the normal request quota is exhausted. The wait regression verifies that rejected decisions contribute to historical timing and applicant action suppresses the estimate.

The real web and worker commands passed a local smoke test with an S3-compatible file service, scanner protocol fixture and locally trusted HTTPS reader and issuer. The check exercised upload, scan, private read, provider provenance, the reader budget cap and separate staff review. After restarting the web and worker, the application, stored image and official-check evidence remained readable. The npm audit reported zero vulnerabilities.

Institution-approved OCR, issuer and mobile-delivery credentials are needed for service verification outside the synthetic environment. The hosted deployment, local speech with an installed Hindi language pack, and Phase 4 notice delivery still need their own verification.

## T-22 fixture

With a migrated and seeded disposable loopback database, `NODE_ENV=test` and `DEMO_MOBILE_CODES=true`, run `node --env-file=.env.test scripts/seed-admissions-season.js`. It prints the intake ID and creates 400 synthetic mobile identities for the Last application day intake. Two runs on the same day returned the same intake and identity count. The Phase 4 load run will measure the 400-user and 50-uploads-per-minute target.

## Workflow references

- Use a checklist to separate missing material, staff review and a final decision. Publish the decision and reply actions in the applicant portal. [Slate application management](https://knowledge.technolutions.net/docs/application-management) · [Slate application processing and decision release](https://knowledge.technolutions.net/docs/roadmap-step-4-application-and-reader-processes)
- Track applicants across intake and enrollment stages, with the fee plan linked to the application for the Accounts handoff. [Ellucian Recruiting & Admissions](https://www.ellucian.com/products/student/recruiting-admissions)
