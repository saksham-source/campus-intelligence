# AI Mill Campus Intelligence

Four-day build plan for the full 70-page AI Mill PRD v1.0, including the student demonstration. Campus Intelligence is a responsive, browser-only administration application for schools, colleges, vocational institutes and training centres with roughly 300–10,000 students. It connects admissions, finance, timetable, faculty, guardians, campus operations, policies and placement through one student record. The institution's accounting package remains the statutory book of record.

**Deadline assumed: January 3, 2027 at 11:59 p.m. IST.** The four implementation days are December 31 through January 3. December 30 is for planning. Target a feature freeze by 3 p.m. and a verified handoff by 9 p.m. on January 3.

## Run the foundation and admissions workspace

[Local setup, test accounts, and deployment](docs/phase-01-foundation-admissions/foundation-setup.md)

## Build sequence

| Day | Readme | End-of-day proof |
| --- | --- | --- |
| Dec 31 | [Phase 1 · Foundation and admissions](docs/phase-01-foundation-admissions/README.md) | An applicant gets a registrar-approved offer with an expiring hold. Verify tenant and campus boundaries, document review, and records lifecycle controls. |
| Jan 1 | [Phase 2 · Finance and enrollment](docs/phase-02-finance-enrollment/README.md) | Accounts reconciles ₹28,600 and enrolls Riya in Section B. Exercise sandbox payments, refunds and waivers, legacy and accounting exchange, and the planning forecast. |
| Jan 2 | [Phase 3 · Workload, timetable and campus operations](docs/phase-03-workload-timetable/README.md) | The registrar publishes the conflict-free repair. Exercise the preference solver, room bookings, service requests and department dashboards. |
| Jan 3 | [Phase 4 · Guardian, knowledge, placement and release](docs/phase-04-guardian-demo/README.md) | Prove bilingual notices, cited policy answers, consent-based placement and alumni mentoring. Run the complete release checklist and record evidence by readiness gate. |

[Page-by-page PRD cross-check](docs/prd-coverage.md#page-by-page-review) links all 70 pages to their implementation phase or reference section. The [technical reference](docs/prd-coverage.md#shared-api-contract) captures the detailed contracts without adding them to every phase README.

## Scope for January 3

Schedule the full PRD, including all eight functional modules, [P1 commercial expansion](docs/prd-coverage.md#p1-commercial-expansion), [P2 advanced innovation and readiness](docs/prd-coverage.md#p2-pilot-and-production), and the PRD's [suggested enhancements](docs/prd-coverage.md#optional-ideas-in-the-prd). P0, P1 and P2 describe build order and PRD priority. Each phase includes implementation and verification for the requirements it owns.

Build the §5.5 two-document integration fixture across applicant, Admissions, Registrar and Accounts, then run Riya's four-document case from enquiry through enrollment, timetable repair and consent-checked notice. Use the one-intake DCA case to verify the shared workflow, plus separate fixtures for the full features. The first slice of refund approvals satisfies T-07 and grows into the complete finance workflow. Approved policy search is the first slice of the full Campus Knowledge workflow and serves as its fallback.

Four days from an empty workspace is a high-risk target for the full PRD. At handoff, record feature and test evidence as complete, pending, failed or blocked, with the owner and exact dependency for every open item. Apply the PRD's student demo, customer pilot and production gates separately. Customer approvals, lawful official-source access, independent reviews and live reconciliation require their own evidence.

## Daily work blocks

| Day | First block | Second block | Last block |
| --- | --- | --- | --- |
| Dec 31 | Boot, identity, campus hierarchy and thin deploy | Enquiry, files, document gateway and review | Offer, seat race, expiry, access and deletion checks |
| Jan 1 | Fee plan, statement generator and matching | Receipt, enrollment, gateway and approval workflows | Legacy import, journal exchange, forecast and finance checks |
| Jan 2 | Workload, dashboard, timetable checker and solver | Repair, publish and compare | Room booking, service requests and integration checks |
| Jan 3 | Guardian notices and policy publishing/answers | Placement, mentoring, screen states and feature freeze | Full regression, deployment, evidence and submission |

## Shared implementation decisions

- Suggested default stack for this empty workspace is Django with server-rendered HTML, limited JavaScript, PostgreSQL, a private file store and one worker process from the same codebase. Use a framework you already know if it can preserve the PRD contracts and ship on time.
- Use one modular application with all eight PRD modules and shared identity, rules, AI gateway, approvals and audit. Serve it over HTTPS for the demo. Use one PostgreSQL database for records, search, transactional outbox and jobs.
- The API resolves organization, roles, department and ownership from the authenticated session or verified applicant flow. PostgreSQL row-level security backs up tenant isolation. UI visibility follows server permissions.
- Compute currency in integer paise. Persist timestamps in UTC and render local dates in Asia/Kolkata. Keep approvals, audit events, allocation corrections and consent history traceable.
- Keep applicant, offer, fee plan and enrolled student linked. Create the student once after acceptance and the first instalment, then let downstream modules react through durable events.
- Use synthetic documents, contacts and bank CSVs. Keep case-study dates reproducible with a demo clock or date-relative fixtures. Use controlled email capture for recorded demo deliveries.
- Keep the PRD's [business measures and case-study baseline](docs/prd-coverage.md#business-context-and-case-study) on hand when reviewing the demo. Use actual seeded records for the on-screen totals.

## Work with a small context

Open the current phase README and the files for the current task. Keep each coding request to one runnable feature or failing acceptance check. Reuse the phase exit checks for handoffs and record remaining failures in a few lines. Open [PRD coverage](docs/prd-coverage.md) when a source detail or scope decision is unclear.

At handoff, extend this README with verified setup, migration, one-command seed, web and worker startup, tests, demo credentials, the HTTPS URL and known limitations. For the internship submission, use the verified workflows, results for all 22 named tests, module acceptance evidence and readiness status. Phase 4 defines the release checklist and demo runbook.
