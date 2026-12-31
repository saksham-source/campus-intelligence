# Shared foundation

The runnable workspace includes scoped campus masters and reporting, enquiries, applicant drafts, document review, final rejection and retention requests. It also includes the shared staff accounts, office records, approvals, audit and private-file worker. Offer, seat-hold and enrollment workflows are tracked in the remaining phase sections.

## Run locally

Use Node.js 24 and PostgreSQL 16 or newer. Create a dedicated database. For a disposable database, run `psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/test-role.sql` as an administrator. The schema owner and `campus_app` must be separate logins. Provision passwords and TLS for any networked database.

Copy [.env.example](../../.env.example) to `.env`. Set both database URLs and generate two independent base64 32-byte keys with `openssl rand -base64 32`. Save the first under `SECURITY_KEY` and the second in the `FIELD_KEYS` JSON object under the ID named by `FIELD_ACTIVE_KEY`. Set a private `DEMO_PASSWORD` of at least 12 characters. Set the private S3 bucket and its region. For S3-compatible local storage, set `S3_ENDPOINT` and, if the browser uses a different hostname, `S3_SIGNING_ENDPOINT`. Set `CLAMD_HOST` for real file scanning.

```sh
npm ci
node --env-file=.env scripts/migrate.js
node --env-file=.env scripts/seed.js
node --env-file=.env src/worker.js
```

In another terminal run `node --env-file=.env src/server.js`. The local default is [http://localhost:3000](http://localhost:3000). Use the localhost origin exactly as configured. Browsers treat localhost as a secure context for the local-only demo. A deployment requires HTTPS.

Sign in to organization `malwa` with your seed password and one of these accounts.

| Account | What to check |
| --- | --- |
| `admissions@malwa.example` | Create or edit a Main Campus draft, add a file and send it for approval. |
| `registrar@malwa.example` | See both Malwa campuses, decide a request that names you and export with a purpose. |
| `registrar-alt@malwa.example` | Confirm that a different Registrar cannot decide a request assigned to the first one. |
| `admissions-east@malwa.example` | See and edit only East Campus Computer Applications records. |
| `accounts@malwa.example` and `finance@malwa.example` | Create and decide an Accounts record as two separate users. |
| `admin@malwa.example` | Invite a user, set scope and an access end date, disable access and inspect masked audit history. |

Use organization `riverdale` with `admissions@riverdale.example` to verify the second tenant. The seed command inserts invented data and is safe to run twice. Use it only in demo and test environments.

Run `npm run check` and `npm run audit`. Run `node --env-file=.env.test --test --test-concurrency=1` against a **disposable** database with `NODE_ENV=test`, migrated and seeded first. The test suite uses real PostgreSQL and a file-store fixture. It changes test data and login counters.

## Try the admissions and retention workflows

- Open **Enquire or apply** and enter `malwa`. To sign in as an applicant, enable `DEMO_MOBILE_CODES=true` locally and use `9000000187` or `9000000188`. A one-time code is shown only for pre-seeded synthetic accounts in the local adapter. The January 2027 demo intake follows its configured opening and closing dates.
- Admissions officers can compare enquiries, join matching records for the same intake, and open the linked draft. The applicant can recover a staff-created draft using the verified mobile, certificate name and birth date. The browser stores only an application reference. Saved personal information is recovered from the server after sign-in.
- In **Applications**, preview uploaded images alongside the review fields. PDFs can be downloaded from the same checklist. A returned upload includes an explanation and a sample image. When a stored object is confirmed missing or corrupted after retry, an applicant can replace it and staff verifies the replacement independently.
- Use **Campus masters** as the system administrator to enter programmes, intakes, sections, rooms, departments and courses. Assign teachers to campuses in **Staff accounts**. In **Approved settings**, the administrator records the policy source and effective date, then a registrar records approval separately. Submitted applications keep the approved version IDs and values in their snapshot.
- As registrar, open **Campus reports** to see both Malwa campuses. The report counts the same student once across campuses. In **Records retention**, record a request and explain what must be preserved. The application keeps the rejection date, audit trail and required financial records. Private file removal is complete when the worker confirms deletion for every file.
- The 12-month rejected-application period and the 60-month student and 84-month fee periods are synthetic settings. For live use, Phase 4 must verify institution-approved periods, dates, approval evidence, archival and backup policy, and an approved mobile delivery provider. The current delete adapter uses unversioned private storage and treats an S3 delete marker as incomplete removal. [Amazon S3 object version deletion](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DeletingObjectVersions.html)

## Role enforcement

The staff workspace checks the shared role policy on each request. A single active grant must cover the action, campus and department. Accounts can see a guardian phone on its own office records. Finance Heads can see payment references and decide assigned approvals. The Registrar can read scoped Admissions record history. The system audit and record history show event metadata with change values redacted.

The policy also defines access for the planned applicant, student, timetable, guardian, campus desk and placement modules. Those modules supply the resource and its current relationship facts from their own services. Applicant access requires a verified mobile identity from the session. Owner, publication, enrollment, guardian verification, topic access and placement consent facts come from the database. Evaluate those facts before returning rows or counts and recheck them within the transaction that writes or shares protected data.

`requirePermission` checks the requested action against the supplied tenant and scope. `requirePermissionScopes` supplies campus and department filters for staff lists with scope-only permissions. Relationship-based permissions need a resource check and have no scope-only list access. Report endpoints must select aggregates for collection reports and shared teacher totals. [OWASP authorization guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html), [NIST role-based access control](https://tsapps.nist.gov/publication/get_pdf.cfm?pub_id=916402), [PeopleSoft delegated access](https://docs.oracle.com/en/applications/peoplesoft/campus-solutions/9.2.038/campus-community-fundamentals/understanding-delegated-access.html)

## Deploy the thin demo

The [Render blueprint](../../render.yaml) defines the HTTPS app and background worker. The [Dockerfile](../../Dockerfile) supports container hosting as well.

1. Provision a PostgreSQL instance with encrypted storage, TLS with certificate validation and private network access. In the database provision `campus_runtime` as `NOLOGIN NOBYPASSRLS`, a login with only membership in that group, and a separate schema owner for release migrations. Run migration and seed once from a private release job with the schema-owner credential. Keep that credential and the demo password out of both long-running services.
2. Provision a private S3 bucket with Block Public Access, bucket-owner enforced ownership and SSE-S3 or an approved equivalent. Deny insecure transport. Retain only the bucket permissions used by the app and worker. The service needs bucket-level health access and object-level upload, read and delete. A signed link is a five-minute bearer URL and the file origin should serve it as a download. Avoid recording query strings in access logs. Use an unversioned synthetic demo bucket or document lifecycle rules for prior object versions.
3. Deploy ClamAV on a private network with updated definitions and a stream limit of at least 10 MB. Set up the platform secret group `campus-foundation-secrets` with the restricted database URL, its CA when needed, separate security and encryption keys, private storage credentials or workload identity, the scanner endpoint and the Sentry DSN. Set `APP_ORIGIN` on both services and limit trusted proxies to the hosting ingress. Keep database, file store and scanner endpoints off the public app origin.
4. Check `/healthz` over HTTPS, then upload, scan and download an invented PDF. Confirm the bare object URL is private and that the worker resumes after a restart. Set the GitHub Actions repository variable `DEMO_HEALTH_URL` to the HTTPS health URL so a separate scheduler checks all three dependencies. Confirm a successful run and that failure notifications reach the operator.
5. Use GitHub Actions to scan commit history, run integration tests, check the locked npm graph and scan the built image. Resolve high and critical findings before the demo. Rotate shared credentials when a team member leaves. Start by revoking their access and provider credentials, then rotate database and storage credentials and the security key through the platform secret store. For field keys, activate a new key and retain old keys for decryption until data and recoverable backups have been re-encrypted or expired. Revoke sessions if departure could expose sessions or signing material.

## Design references

- Campus admissions systems separate application intake, document review, evaluation and admissions decisions. The shared slice models those staff responsibilities and keeps a named decision record. [Oracle PeopleSoft Campus Solutions overview](https://docs.oracle.com/en/applications/peoplesoft/campus-solutions/9.2.038/campus-solutions-application-fundamentals/campus-solutions-overview.html), [Application evaluations](https://docs.oracle.com/en/applications/peoplesoft/campus-solutions/9.2.039/recruiting-and-admissions/creating-application-evaluations.html), [Salesforce Education Cloud review workflow](https://help.salesforce.com/s/articleView?id=sfdo.ec_verify_review_and_decide_on_applications.htm&language=en_US&type=5), [Ellucian application management](https://www.ellucian.com/products/student/recruiting-admissions/application-management)
- PostgreSQL enforces tenant boundaries with forced row security, composite foreign keys and transaction-local organization context. The service also checks grants and object relationships for every operation. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html), [OWASP multi-tenant security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)
- Sign-in uses Argon2id and stored hashes of random session tokens. Mutations use strict origin checks and a session-bound CSRF token. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), [OWASP CSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)
- Files stay encrypted in staging, then pass through the scanner before upload. The service records access before returning a short-lived download URL. [ClamAV stream protocol](https://docs.clamav.net/manual/Usage/ClamdProtocol.html), [S3 signed download URLs](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-presigned-url.html)
