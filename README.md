# RentEasy API

Express, TypeScript, Prisma and MySQL (also works on MariaDB). Implements release 1 of the Business Requirements Document: accounts and roles, properties and units with photos, the approval workflow, public listings, tenancies, notifications and SMTP email.

## Run it

```
cp .env.example .env          # then fill in DATABASE_URL and JWT_SECRET
npm install
npm run db:deploy             # creates the tables
npm run seed                  # creates the first super admin from SEED_SUPER_ADMIN_* in .env
npm run dev                   # http://localhost:4000
npm run smoke                 # end-to-end test (needs the API running); creates and removes its own data
                              # run the API with AUTH_RATE_LIMIT=5000 first, or the lockout checks hit the rate limit
```

| Script | What it does |
| --- | --- |
| `npm run dev` | API with automatic restart |
| `npm run build` then `npm start` | Compiled production build |
| `npm run db:migrate` | New migration after you edit `prisma/schema.prisma` (interactive) |
| `npm run db:deploy` | Apply migrations without prompts (servers) |
| `npm run seed` | Create or repair the first super admin and default settings |
| `npm run smoke` | 150+ end-to-end checks of every flow below |

After a migration, restart the dev server so it loads the new Prisma client.

## Roles

Only the staff roles are managed by hand: `admin`, `accountant` and `super_admin`. Everyone is a `user`. **Owner and tenant are automatic labels**: a person is an owner while they own an approved property and a tenant while they have an active tenancy, so nobody sets them manually (the API answers 400 if you try). Roles add together, so one person can be user, owner and tenant at once.

| Role | How it is obtained |
| --- | --- |
| user | Automatically at registration |
| owner | Automatically when an admin approves their first property, or when an ownership transfer to them completes; removed when they own nothing |
| tenant | Automatically when a rent request is approved or an admin links them to a unit (also by **Add a tenant**); removed when their last tenancy ends |
| admin, accountant, super_admin | Only a super admin creates these (`POST /api/users/staff`). The **accountant** keeps the books (bills, payments, refunds, reconciliation) and can read every case, but cannot run deals, review properties or manage people; a super admin can do everything an accountant can |

Roles and account status are read from the database on every request, so a role change or suspension applies immediately.

## API

All routes are under `/api`. Errors look like `{ "error": "message", "details": ... }`. Lists return `{ items, page, pageSize, total, totalPages }`. Money is in the platform currency (PHP by default, changed in Settings > General) with two decimals.

### Auth
| Method | Path | Notes |
| --- | --- | --- |
| POST | `/auth/register` | `email, password, fullName, phone?`. Sends a verification email |
| POST | `/auth/login` | 5 wrong passwords in 15 minutes lock the account for 15 minutes |
| POST | `/auth/logout` | |
| GET | `/auth/me` | Roles, profile, unread notification count |
| POST | `/auth/verify-email` | `{ token }`, single use, valid 24 hours |
| POST | `/auth/resend-verification` | Max 3 per hour |
| POST | `/auth/forgot-password` | Always answers the same; max 3 per hour |
| POST | `/auth/reset-password` | `{ token, password }`, single use, valid 1 hour; signs out all devices |
| POST | `/auth/change-password` | Signs out other devices |

### My profile
| Method | Path | Notes |
| --- | --- | --- |
| PATCH | `/users/me` | Name, phone, birth date, address, ID type and number, notification preferences |
| POST | `/users/me/avatar` | multipart field `avatar`, image up to 2 MB |
| POST | `/users/me/id-document` | multipart field `document`, PDF/JPG/PNG up to 10 MB, private |

### People (admins)
| Method | Path | Who |
| --- | --- | --- |
| GET | `/users?q=&role=&status=&page=` | admin, super admin |
| GET | `/users/:id` | admin, super admin (includes ID details) |
| PATCH | `/users/:id/status` | `Active`, `Suspended`, `Deactivated`. Admins cannot touch admins |
| POST | `/users/tenants` | Admin or super admin creates a tenant account; they get an email to set their password |
| POST | `/users/:id/id-document` | Staff upload a person's ID copy (private) |
| POST / DELETE | `/users/:id/roles[/:role]` | Super admin only, and only `admin` and `super_admin` (owner and tenant are automatic) |
| POST | `/users/staff` | Super admin creates an admin or super admin; they get a set-password email |

### Properties and units
| Method | Path | Notes |
| --- | --- | --- |
| POST | `/properties` | Verified email required. Created as a draft. `kind` is `house`, `flat` or `building`; houses and flats have a `rentMode` of `whole` or `by_room`; a flat needs `buildingName`. Can include a `unit` (the first home) for houses and flats rented whole |
| GET | `/properties` | Owners see their own; staff see all. `?queue=pending` is the review queue |
| GET / PATCH | `/properties/:id` | Owner or staff |
| POST | `/properties/:id/photos` | field `photos`, 3 to 20 images, 5 MB each, resized to large and thumbnail WebP |
| POST | `/properties/:id/documents` | field `documents`, ownership papers, private |
| POST | `/properties/:id/submit` | Needs 3 photos, 1 document, owner identity on file. Notifies admins |
| POST | `/properties/:id/review` | Staff. `{ action: "approve" }` or `{ action: "reject", reason }` |
| PATCH | `/properties/:id/listing` | `Listed` or `Hidden` |
| DELETE | `/properties/:id` | Staff. Archives (soft delete) |
| POST / GET | `/properties/:id/units` | What a unit may be depends on the property: a house or flat rented whole has exactly one unit, rented `by_room` it has rooms or bedspaces only, a building can hold anything. Types: studio, one/two/three bedroom, house, room, bedspace, commercial (a commercial unit needs `commercialUse`) |
| POST | `/properties/:id/units/bulk` | Whole buildings only. `fromFloor`, `toFloor`, `perFloor`, optional `prefix` and one `template`; numbers are floor then position (301, 302 ..., ground floor G01, basement B101). Up to 300 at once |
| GET / PATCH / DELETE | `/units/:id` | Delete only if the unit never had a tenant |
| PATCH | `/units/:id/status` | `Vacant` or `UnderMaintenance` (Occupied comes only from a tenancy) |
| POST | `/units/:id/photos` | field `photos`, up to 15 |
| PATCH / DELETE | `/files/:id[/cover]` | Set cover, delete a photo |
| GET | `/files/:id/download` | Private files, owner or staff only |

### Public site (no login)
`GET /public/config`, `GET /public/filters` (cities with home counts, rent range),  `GET /public/listings` (filters: `q, city, minRent, maxRent, bedrooms, bathrooms, propertyType, rentalType=whole_home|flat|room|bedspace|commercial (several allowed), furnishing, amenities=gym,security, sort=newest|price_asc|price_desc, page, pageSize`), `GET /public/listings/:unitId`. Only vacant units of approved, listed properties appear. Images are served from `/uploads/...`.

### Renting
| Method | Path | Notes |
| --- | --- | --- |
| POST | `/units/:unitId/rent-requests` | Verified user with identity on file |
| GET | `/rent-requests` | Admins see all; others see their own |
| POST | `/rent-requests/:id/cancel` | Requester, while pending |
| POST | `/rent-requests/:id/decision` | Staff. Approve creates the tenancy and adds the tenant role |
| POST | `/tenancies` | Staff links a tenant directly |
| GET | `/tenancies` | Tenant: own. Owner: own properties. Staff: all |
| POST | `/tenancies/:id/end` | Staff. Unit becomes Vacant again |

### Ownership transfer
A **handover** (the owner gives a property to a registered, ID-verified person) or a **claim** (someone applies to take it over; the owner has `TRANSFER_RESPONSE_DAYS`, default 14, to answer, after which an admin may decide). Steps: the other side answers, an admin reviews the proof (deed of sale, title), the approved transfer waits `TRANSFER_HOLD_DAYS` (default 7, the current owner can object) and then completes by itself. Whole buildings must be approved by a super admin; nobody reviews a transfer they are part of. Only one transfer can be open per property.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/properties/:id/transfers` | Owner starts a handover: `toEmail`, `message?` |
| POST | `/properties/:id/claims` | Someone claims: `message` (10+ characters), `acceptsTenancies: true` |
| GET | `/transfers`, `/transfers/:id` | Own transfers; staff see all (`?queue=review`). Each carries the `actions` the viewer may take now |
| POST | `/transfers/:id/documents` | Proof, field `documents`, PDF/JPG/PNG, up to 5. By the person who started it or staff. Private |
| POST | `/transfers/:id/respond` | `accept` (confirm the tenancies; proof must exist) or `decline` |
| POST | `/transfers/:id/review` | Staff: `approve` or `reject` (with a reason) |
| POST | `/transfers/:id/object` | The current owner objects during the hold; it goes back to review |
| POST | `/transfers/:id/cancel` | The person who started it, or staff |
| POST | `/transfers/:id/complete` | Super admin: finish an approved transfer now |
| GET | `/properties/:id/ownership-history` | Who owned it before (current owner and staff) |

### Finance (accountant and super admin)
The accountant keeps the books. A new rent request is also announced to the accountant, who then expects the advance and the service fee. Everything under `/finance` needs the `accountant` or `super_admin` role.

- **Bills.** Every active tenancy gets one bill a month (`Invoice`, unique per tenancy and `period`), made ahead of time by a background job and on demand. Lines are rent (prorated for the first and last month), association dues, services, utilities, deposit, late fee and adjustments (a discount is a negative adjustment). A change is always a visible line; a bill with payments cannot be cancelled; a bill cannot go below what is paid. The tenant is told of new bills, payments and late fees.
- **Payments and reconciliation.** Each payment (rent, advances, paid-out refunds) is `Unchecked`, `Confirmed` or `Disputed` against the bank, GCash or Maya statement. A disputed payment does not count as paid.
- **Refund approval.** An admin asking for a refund creates a `Pending` refund (counted as leaving, so it cannot be asked for twice); the accountant approves it after paying out, or rejects it with a reason. The person who asked cannot approve it. With a limit set in Finance settings, large refunds need a super admin. An accountant or super admin recording a refund directly is approved at once.
- **Finishing a deal** makes the first month's bill and pays it with what is left of the advance after the service fee.
- **Late fees** are added once, by the accountant, to monthly bills past their grace days.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/finance/overview`, `/finance/summary` | Billed, collected, owed, overdue; menu numbers |
| GET/POST | `/finance/invoices` | List (`status=open|overdue|paid|void|all`, `period`, `q`); create a one-off bill |
| POST | `/finance/invoices/generate` | `{ period: "2027-02" }`: monthly bills for everyone without one (idempotent) |
| POST | `/finance/invoices/late-fees` | Add the late fee once to every bill past its grace days |
| GET | `/finance/invoices/:id`, `/finance/tenancies?q=` | One bill; homes with a tenant |
| POST | `/finance/invoices/:id/payments`, `/items`, `/void`, `/remind` | Record a payment; add a line; cancel with a reason; remind the tenant |
| DELETE | `/finance/invoices/:id/items/:itemId` | Remove a line (not the rent line) |
| GET | `/finance/reconciliation` | `state=unchecked|disputed|confirmed|all`, `source=all|rent|deal`, `from`, `to` |
| POST | `/finance/reconciliation/:rent|deal/:id` | `{ result: Confirmed|Disputed|Unchecked, statementRef }` |
| POST | `/finance/reconciliation/bulk` | Confirm many against one statement |
| GET/POST | `/finance/approvals`, `/finance/approvals/:id` | Refunds to decide: `{ decision: approve|reject, note, method?, reference? }` |
| GET/PUT | `/finance/settings` | Late fee percent, grace days, lead days, proration, dues, refund limit |
| GET | `/finance/export` | CSV of payments (same filters as reconciliation) |
| GET | `/bills`, `/bills/:id` | A tenant's own bills only |

### Paying owners and tenant payments

RentEasy collects the rent and pays owners. Only rent the accountant has matched to the bank, GCash or Maya statement is the owner's money.

- Tenants: `GET /api/bills` and `GET /api/bills/:id` include `payInstructions`. `POST /api/bills/:id/paid` ("I paid": amount, method, reference) adds a payment in state `Claimed`. It does not count until the accountant matches it (then it is `Confirmed`), and a rejected one is `Disputed`.
- Accountant: `GET /api/finance/payouts`, `POST /api/finance/payouts/generate {period}` (one draft per owner, from matched rent up to the end of that month, less RentEasy's fee), `POST /api/finance/payouts/:id/lines` (take off a cost such as a repair) and `DELETE .../lines/:lineId`, `POST /api/finance/payouts/:id/pay {method, reference}`, `DELETE /api/finance/payouts/:id` (drafts only).
- The fee is set in Finance settings: `mgmtFeeMode` (`percent` or `fixed` per rented home per month) and `mgmtFeeValue`. Nothing is paid out until it is above 0. `payoutDay` (default 5) and `payoutSuperAdminLimit` are there too, and a background job prepares last month's drafts from the payout day.
- A tenant payment can be paid out once only, and a paid-out payment cannot be un-matched.
- Owners: `GET /api/owner/money` (on its way, being checked, paid so far, payouts) and `GET /api/owner/money/:id` (a paid statement).

### Repairs through RentEasy

RentEasy stays in the middle of a repair. The tenant reports (with photos); only the team moves it forward.

- `POST /api/maintenance/:id/estimate` (team): price the job and say who pays. At or under `repairAutoLimit` (default PHP 2,000, in Finance settings) it goes ahead and the owner is told; above it the owner is asked.
- `POST /api/maintenance/:id/decision` (owner of the home): `approve`, or `decline` with a reason.
- `POST /api/maintenance/:id/cost` (team): record what it cost. Charged to the owner it becomes a "repair" line on their next payout (once only). Charged to the tenant (damage, with a reason) it makes a bill for the tenant. A cost above the limit needs the owner's agreement first, and cannot be more than 10% above it.
- The tenant never sees an owner's repair prices. Contact details typed by tenants are hidden from the owner.

### Moving out, renewing and the deposit

- Tenant: `POST /api/tenancies/:id/notice {moveOutDate, reason}` (at least `noticeDays` ahead, default 30, in Finance settings). The move-out date becomes the end of the tenancy, so the last month is billed by the days lived. `DELETE .../notice` takes it back, and `POST .../renewal-request` asks to stay.
- Team: `POST /api/tenancies/:id/extend {endDate|null}` renews (the lease end date follows), `POST /api/tenancies/:id/end` ends it on the day, and `GET /api/tenancies/summary` counts leaving, to-settle and renewal requests.
- The deposit is billed as a bill line of kind `deposit`. What RentEasy holds is the deposit share of payments the accountant has matched to the statement. It is never part of owner payouts.
- After the tenant has moved out: `POST /api/tenancies/:id/deposit-return {items:[{label,amount}], note}` records what is kept and returns the rest, due 14 days after the end date. It can be changed until paid. The accountant sees `GET /api/finance/deposits` and records the transfer with `POST /api/finance/deposits/:id/pay`. The refund limit for super admins applies. The tenant sees the breakdown, the owner does not.

### Listing numbers (owners)
Only counts are kept, never who looked: `UnitStatDaily` holds impressions (a home shown in a public list) and views (its page opened) per day. Enquiries are the rent requests for the home. A visitor refreshing within 5 minutes (lists) or 30 minutes (page) is not counted again, robots are skipped, and an owner's own visits are not counted. `GET /owner/stats?days=30` returns `total`, `byProperty` and `byUnit`, each with `recent` (the last `days` days) and `allTime`.

### Notifications and announcements
`GET /notifications`, `GET /notifications/unread-count` (poll every 30 s), `PATCH /notifications/:id/read`, `POST /notifications/read-all`, `DELETE /notifications/:id`. Staff send `POST /announcements` to `all`, `owners` or `tenants`.

### Super admin settings
`GET/PUT /settings/general` (currency), `GET/PUT /settings/email` (SMTP; password saved encrypted and never returned), `POST /settings/email/test`, `GET/PUT/DELETE /settings/email-templates/:key` (edit email wording), `GET /settings/mail-log`, `POST /settings/mail-log/:id/retry`. Staff read `GET /audit-logs`.

## Email

- Emails are written to an outbox table and sent by a background worker, so no request waits for the mail server.
- A failed send is retried after 1 minute, 10 minutes and 1 hour. After that it is marked Failed and `ADMIN_ALERT_EMAIL` is told.
- Security and account emails (verification, reset, password and role changes, suspensions, new-device sign-in) are always sent. Update emails respect the person's preference.
- `MAIL_MODE=console` prints emails in the terminal (development). Set `MAIL_MODE=smtp` in production and save the SMTP settings as super admin, or put them in `.env`.
- Add SPF, DKIM and DMARC records for the sending domain, or messages land in spam. Some hosts block outgoing SMTP on certain ports; confirm the port with the host.
- `MAIL_REDIRECT_TO` sends every email to one test inbox.

## Deploying on a Hostinger VPS

1. Install Node, MySQL or MariaDB and Nginx. Create the database and a database user.
2. Copy the project, then `npm ci`, set `.env` (`NODE_ENV=production`, `MAIL_MODE=smtp`, a long random `JWT_SECRET`, `CLIENT_ORIGIN` and `APP_URL` set to your domain).
3. `npm run db:deploy && npm run seed && npm run build`.
4. Run with PM2: `pm2 start dist/server.js --name propy-lease-hub-api`, then `pm2 save` and `pm2 startup`.
5. Nginx serves the built React app and proxies `/api` to port 4000 and serves `/uploads` directly, all under one domain with HTTPS from Let's Encrypt. Photos are uploaded up to 20 at a time, so allow large bodies (`client_max_body_size 100m;`).

The `deploy/` folder at the project root has all of this ready to use: an Nginx config, a PM2 file, a server setup script, a one-command deploy script and a step-by-step guide (`deploy/README.md`).
6. Daily backup (database and uploads, kept 30 days): add a cron line `30 2 * * * /path/to/server/scripts/backup.sh`. Test a restore with `pg_restore` before launch.

Use one API instance, or several: the mail worker claims jobs before sending, so nothing is sent twice.

## Project layout

```
prisma/            schema, migrations, seed
scripts/           smoke-test.ts, backup.sh
src/config         validated environment
src/lib            errors, audit, tokens, serializers, validation helpers
src/middleware     auth (checks the database), roles, uploads, rate limits, error handler
src/services       mailer and queue, templates, notifications, files and images, tenancy rules
src/modules        auth, users, properties, units, files, public, tenancies,
                   notifications, announcements, settings, audit
src/jobs           background worker (mail queue, cleanup)
```

## Tickets: one list of jobs

`GET /api/tickets` returns every job that needs a person, for whoever asks. A ticket is not a new record. It is a rent request, a repair, a payment waiting to be matched, a move-out, or a deposit to return, each with its steps, who it is waiting for (`waiting`), and whether that is the person asking (`mine`). Each person only gets the tickets they may see: the team sees all, the accountant sees payments, deposits and rent-request money, an owner sees their own homes, and a renter sees their own. Moving-out and deposit tickets carry their facts (`facts`); rent requests, repairs and payments open the existing pages (`ref.type` and `ref.id`).

