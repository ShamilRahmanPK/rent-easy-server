import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { PrismaClient, type Role } from "@prisma/client";

// Creates one ready-to-use account for each kind of person, so a client can try the live site:
//   renter, owner, tenant, admin, accountant and super admin.
// The owner gets a small listed property, the tenant rents one of its units, and the renter has one request waiting.
// The renter also has a saved home and search, a request being handled by the team (the owner has an offer to answer),
// the tenant has a problem report being handled and a lease to sign,
// so every account has something real to look at.
//
//   DATABASE_URL=... SEED_SUPER_ADMIN_EMAIL=... SEED_SUPER_ADMIN_PASSWORD=... DEMO_SITE_URL=https://renteasy.ph \
//   npm run client:accounts
//
// Passwords are random and are printed once at the end. They are not saved anywhere. An account that already exists
// is left as it is (its password is not changed) unless you add "-- --reset-passwords".
// To give every account the SAME password instead, set CLIENT_PASSWORD (8 to 72 characters) when you run it. It then applies to
// all six accounts, new or existing, and is not printed or saved. Choose it carefully: the admin accounts are on the live site.
// Photos and ID copies are stored on the website's disk, so they are uploaded through the running website (DEMO_SITE_URL).

const prisma = new PrismaClient();
const DOMAIN = (process.env.CLIENT_EMAIL_DOMAIN ?? "guest.renteasy.ph").replace(/^@/, "");
const RESET = process.argv.includes("--reset-passwords");
const SHARED = process.env.CLIENT_PASSWORD ?? null;
const DAY = 24 * 60 * 60 * 1000;
const dateOnly = (date: Date) => new Date(date.toISOString().slice(0, 10) + "T00:00:00.000Z");

type Kind = "renter" | "owner" | "tenant" | "admin" | "accountant" | "super_admin";
const PEOPLE: Array<{ kind: Kind; name: string; label: string; phone: string; needsId: boolean }> = [
  { kind: "renter", name: "Guest Renter", label: "Renter", phone: "+63 917 000 0001", needsId: true },
  { kind: "owner", name: "Guest Owner", label: "Owner", phone: "+63 917 000 0002", needsId: true },
  { kind: "tenant", name: "Guest Tenant", label: "Tenant", phone: "+63 917 000 0003", needsId: true },
  { kind: "admin", name: "Guest Admin", label: "Admin", phone: "+63 917 000 0004", needsId: false },
  { kind: "accountant", name: "Guest Accountant", label: "Accountant", phone: "+63 917 000 0006", needsId: false },
  { kind: "super_admin", name: "Guest Super Admin", label: "Super admin", phone: "+63 917 000 0005", needsId: false },
];
const emailFor = (kind: Kind) => `${kind.replace("_", "")}@${DOMAIN}`;

// Easy to read out loud and type: three groups of four, always with a capital, a small letter and a digit.
function makePassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  for (;;) {
    const raw = Array.from(crypto.randomBytes(12), (byte) => alphabet[byte % alphabet.length]).join("");
    if (/[a-z]/.test(raw) && /[A-Z]/.test(raw) && /[2-9]/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  }
}

async function placeholderPhoto(label: string, hue: number, variant: number): Promise<Buffer> {
  const light = `hsl(${hue},35%,${86 - variant * 4}%)`, mid = `hsl(${hue},30%,${70 - variant * 4}%)`, dark = `hsl(${hue},35%,${28 + variant * 3}%)`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1067" viewBox="0 0 1600 1067">
    <defs><linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${mid}"/></linearGradient></defs>
    <rect width="1600" height="1067" fill="url(#w)"/><rect y="760" width="1600" height="307" fill="${dark}" opacity="0.85"/>
    <rect x="${180 + variant * 80}" y="170" width="360" height="420" rx="6" fill="#fff" opacity="0.8"/>
    <rect x="${820 - variant * 60}" y="${520 + variant * 20}" width="560" height="240" rx="26" fill="${dark}"/>
    <text x="1540" y="960" text-anchor="end" font-family="Georgia, serif" font-size="56" fill="#fff">${label.replace(/&/g, "&amp;")}</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 86 }).toBuffer();
}

async function sendWithRetry(label: string, send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await send();
    if (response.status !== 429) return response;
    const waitSeconds = Math.min(Math.max(Number(response.headers.get("retry-after")) || 60, 10), 900);
    console.log(`  The site's upload limit is reached (${label}). Waiting ${waitSeconds} seconds, then continuing...`);
    await new Promise((resolve) => setTimeout(resolve, (waitSeconds + 2) * 1000));
  }
  throw new Error(`Still limited by the site after many tries: ${label}`);
}

async function main() {
  if (SHARED !== null && (SHARED.length < 8 || SHARED.length > 72)) throw new Error("CLIENT_PASSWORD must be between 8 and 72 characters");
  const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.SEED_SUPER_ADMIN_PASSWORD;
  const site = process.env.DEMO_SITE_URL?.replace(/\/+$/, "");
  if (!adminEmail || !adminPassword) throw new Error("Set SEED_SUPER_ADMIN_EMAIL and SEED_SUPER_ADMIN_PASSWORD (the real super admin)");
  if (!site) throw new Error("Set DEMO_SITE_URL (for example https://renteasy.ph) so photos and ID copies can be uploaded");
  const realAdmin = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (!realAdmin) throw new Error(`No account for ${adminEmail}. Run "npm run seed" first.`);

  // ── The six accounts
  const accounts = new Map<Kind, { id: string; email: string; password: string | null }>();
  for (const person of PEOPLE) {
    const email = emailFor(person.kind);
    const existing = await prisma.user.findUnique({ where: { email } });
    const password = SHARED ?? (!existing || RESET ? makePassword() : null);
    const passwordHash = password ? await bcrypt.hash(password, 12) : undefined;
    const staffRole = person.kind === "admin" || person.kind === "accountant" || person.kind === "super_admin" ? person.kind : null;
    const roles: Role[] = ["user", ...(staffRole ? [staffRole] : [])];

    const user = existing
      ? await prisma.user.update({ where: { id: existing.id }, data: { ...(passwordHash ? { passwordHash, tokenVersion: { increment: 1 } } : {}), status: "Active", emailVerified: true } })
      : await prisma.user.create({
          data: {
            email,
            fullName: person.name,
            phone: person.phone,
            passwordHash: passwordHash!,
            emailVerified: true,
            ...(person.needsId ? { idType: "philsys" as const, idNumber: "1111-2222-3333-4444", city: "Cebu City", country: "Philippines" } : {}),
            roles: { create: roles.map((role) => ({ role })) },
          },
        });
    for (const role of roles) await prisma.userRole.upsert({ where: { userId_role: { userId: user.id, role } }, create: { userId: user.id, role }, update: {} });
    accounts.set(person.kind, { id: user.id, email, password });
  }
  const ownerId = accounts.get("owner")!.id, tenantId = accounts.get("tenant")!.id, renterId = accounts.get("renter")!.id;

  // ── The owner's sample property, with a tenant in one unit and a request waiting on another
  let property = await prisma.property.findFirst({ where: { ownerId, name: "Sample Residences" }, include: { units: true } });
  if (!property) {
    property = await prisma.property.create({
      data: {
        name: "Sample Residences", propertyType: "apartment_building", kind: "building", rentMode: "whole",
        description: "A small, well-kept apartment building close to shops and public transport. This is a sample listing for trying out RentEasy.",
        streetAddress: "Gorordo Avenue, Lahug", city: "Cebu City", province: "Cebu", postalCode: "6000", landmark: "Cebu IT Park", country: "Philippines",
        latitude: 10.3279, longitude: 123.9055, yearBuilt: 2019, totalFloors: 4, parkingSlots: 6, amenities: ",security,elevator,cctv,parking,",
        ownerId, approvalStatus: "Approved", listingStatus: "Listed", submittedAt: new Date(Date.now() - 5 * DAY), reviewedById: realAdmin.id, reviewedAt: new Date(Date.now() - 4 * DAY),
        units: {
          create: [
            { unitNumber: "101", floor: 1, unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 26, furnishing: "FullyFurnished", monthlyRent: 15000, securityDeposit: 30000, minLeaseMonths: 6, noticePeriodMonths: 1, utilities: "Partly", availableFrom: dateOnly(new Date()), features: ",air_conditioning,internet_ready,", description: "A bright studio, ready to move in." },
            { unitNumber: "102", floor: 1, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 38, furnishing: "SemiFurnished", monthlyRent: 22000, securityDeposit: 44000, minLeaseMonths: 6, noticePeriodMonths: 1, utilities: "NotIncluded", availableFrom: dateOnly(new Date()), features: ",air_conditioning,balcony,", description: "One bedroom with a small balcony." },
            { unitNumber: "201", floor: 2, unitType: "two_bedroom", bedrooms: 2, bathrooms: 2, floorArea: 62, furnishing: "SemiFurnished", monthlyRent: 32000, securityDeposit: 64000, minLeaseMonths: 12, noticePeriodMonths: 2, utilities: "NotIncluded", availableFrom: dateOnly(new Date()), petsAllowed: true, features: ",air_conditioning,balcony,washing_machine,", description: "Two bedrooms, pet friendly." },
          ],
        },
      },
      include: { units: true },
    });
    await prisma.ownershipHistory.create({ data: { propertyId: property.id, toUserId: ownerId, effectiveAt: new Date(Date.now() - 4 * DAY) } });
  }
  const byNumber = (number: string) => property!.units.find((unit) => unit.unitNumber === number)!;
  const rented = byNumber("101"), asked = byNumber("201");

  if (!(await prisma.tenancy.findFirst({ where: { unitId: rented.id, tenantId } }))) {
    await prisma.$transaction([
      prisma.tenancy.create({ data: { unitId: rented.id, tenantId, startDate: dateOnly(new Date(Date.now() - 30 * DAY)), status: "Active", createdById: realAdmin.id } }),
      prisma.unit.update({ where: { id: rented.id }, data: { status: "Occupied" } }),
    ]);
  }
  if (!(await prisma.rentRequest.findFirst({ where: { unitId: asked.id, userId: renterId } }))) {
    await prisma.rentRequest.create({ data: { unitId: asked.id, userId: renterId, message: "Hello, I would like to rent this unit from next month. Is it still available?", status: "Pending" } });
  }
  // The renter's request is a case already in progress: the team looked after it, the renter confirmed, and the owner has an offer to answer.
  const demoCase = await prisma.rentRequest.findFirstOrThrow({ where: { unitId: asked.id, userId: renterId } });
  if (demoCase.status === "Pending" && (await prisma.caseMessage.count({ where: { caseId: demoCase.id } })) === 0) {
    const guestAdminId = accounts.get("admin")!.id;
    const now = new Date();
    const moveIn = dateOnly(new Date(now.getTime() + 30 * DAY));
    await prisma.rentRequest.update({
      where: { id: demoCase.id },
      data: {
        stage: "OfferedToOwner", assignedAdminId: guestAdminId, moveInDate: moveIn, occupants: 2, hasPets: false, occupation: "Nurse", leaseMonths: 12,
        renterConfirmedAt: now, offeredAt: now, offerRent: asked.monthlyRent, offerMoveIn: moveIn, offerLeaseMonths: 12, offerNote: "Nurse, steady income, no pets.", lastActivityAt: now,
      },
    });
    const say = (thread: "renter" | "owner" | "internal", kind: "renter" | "owner" | "team" | "system", authorId: string | null, body: string, minutesAgo: number) =>
      ({ caseId: demoCase.id, thread, authorKind: kind, authorId, body, createdAt: new Date(now.getTime() - minutesAgo * 60_000) });
    await prisma.caseMessage.createMany({
      data: [
        say("renter", "renter", renterId, demoCase.message ?? "Hello, I would like to rent this unit from next month. Is it still available?", 300),
        say("renter", "system", null, "Thank you. We received your request. A member of the RentEasy team will take it, and may ask you a few questions here. You do not need to contact the owner.", 299),
        say("renter", "system", null, "Guest is looking after your request. We may ask you a few questions here, and we will tell you every step.", 240),
        say("renter", "team", guestAdminId, "Hello! Thank you for your interest. Can you tell me your move-in date and how many people will live there?", 235),
        say("renter", "renter", renterId, "Hi! I would like to move in next month. It will be two of us, and I work as a nurse.", 200),
        say("renter", "system", null, "Thank you. You confirmed that you want this home. The RentEasy team will now speak to the owner and keep you updated here.", 150),
        say("renter", "system", null, "We have told the owner and are waiting for their answer. We will update you here.", 120),
        say("owner", "system", null, "RentEasy has a verified renter for your unit 201: moving in next month, 12-month lease, at PHP 32,000 a month. Nurse, steady income, no pets. Please accept or decline, and write here if you have a question.", 120),
        say("internal", "team", guestAdminId, "ID checked. Employer confirmed by phone. Looks genuine.", 140),
      ],
    });
  }
  for (const [kind, role] of [["owner", "owner"], ["tenant", "tenant"]] as const) {
    await prisma.userRole.upsert({ where: { userId_role: { userId: accounts.get(kind)!.id, role } }, create: { userId: accounts.get(kind)!.id, role }, update: {} });
  }

  // ── Things to try: a saved home and search, a problem report being handled, and a lease waiting to be signed
  const tenancy = await prisma.tenancy.findFirstOrThrow({ where: { unitId: rented.id, tenantId } });
  await prisma.savedHome.upsert({ where: { userId_unitId: { userId: renterId, unitId: byNumber("102").id } }, create: { userId: renterId, unitId: byNumber("102").id }, update: {} });
  if (!(await prisma.savedSearch.findFirst({ where: { userId: renterId } }))) {
    await prisma.savedSearch.create({ data: { userId: renterId, name: "Flats in Cebu City", query: "city=Cebu+City&rentalType=flat", alerts: true } });
  }
  if (!(await prisma.maintenanceRequest.findFirst({ where: { tenancyId: tenancy.id } }))) {
    const report = await prisma.maintenanceRequest.create({
      data: { tenancyId: tenancy.id, unitId: rented.id, reportedById: tenantId, category: "electrical", priority: "normal", title: "The bathroom light does not work", description: "The light in the bathroom stopped working two days ago. The bulb was changed but it did not help.", status: "Acknowledged" },
    });
    await prisma.maintenanceComment.createMany({
      data: [
        { requestId: report.id, authorId: accounts.get("admin")!.id, statusChange: "Acknowledged", message: "RentEasy has your report. An electrician will visit on Friday afternoon." },
        { requestId: report.id, authorId: tenantId, message: "Thank you. I will be home after 3 pm." },
      ],
    });
  }
  if (!(await prisma.lease.findUnique({ where: { tenancyId: tenancy.id } }))) {
    await prisma.lease.create({
      data: {
        tenancyId: tenancy.id, status: "Sent", sentAt: new Date(), landlordId: ownerId, landlordName: "Guest Owner", tenantName: "Guest Tenant",
        premises: "Unit 101, Sample Residences, Gorordo Avenue, Lahug, Cebu City, Cebu", monthlyRent: 15000, securityDeposit: 30000, advanceMonths: 1,
        startDate: tenancy.startDate, endDate: new Date(tenancy.startDate.getTime() + 365 * DAY), dueDay: 1, noticePeriodMonths: 1, utilities: "Partly",
        petsAllowed: false, smokingAllowed: false, houseRules: "Quiet hours after 10 pm.", createdById: ownerId,
      },
    });
  }

  // ── Money for the accountant: the advance on the demo case, and the tenant's rent bills (one paid and matched, one part paid, one extra charge)
  const accountantId = accounts.get("accountant")!.id;
  const demoMoneyCase = await prisma.rentRequest.findFirst({ where: { unitId: asked.id, userId: renterId, status: "Pending" } });
  if (demoMoneyCase && (await prisma.casePayment.count({ where: { caseId: demoMoneyCase.id } })) === 0) {
    const until = new Date(Date.now() + 3 * DAY);
    await prisma.$transaction([
      prisma.casePayment.create({ data: { caseId: demoMoneyCase.id, kind: "advance", amount: 32000, method: "bank", reference: "BDO-DEMO-2201", note: "Advance to hold unit 201", receivedAt: dateOnly(new Date()), recordedById: accounts.get("admin")!.id } }),
      prisma.rentRequest.update({ where: { id: demoMoneyCase.id }, data: { reservedUntil: until } }),
      prisma.unit.update({ where: { id: asked.id }, data: { status: "Reserved" } }),
    ]);
  }
  if ((await prisma.invoice.count({ where: { tenancyId: tenancy.id } })) === 0) {
    const today = dateOnly(new Date());
    const monthKey = (offset: number) => { const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
    const firstOf = (offset: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + offset, 1));
    const bill = (period: string | null, title: string, dueDate: Date, items: Array<{ kind: "rent" | "service"; label: string; amount: number }>, payments: Array<{ amount: number; method: "gcash" | "bank" | "cash"; reference: string | null; confirmed: boolean }>) =>
      prisma.invoice.create({
        data: {
          tenancyId: tenancy.id, tenantId, period, title, issueDate: new Date(dueDate.getTime() - 10 * DAY), dueDate, createdById: accountantId,
          total: items.reduce((sum, item) => sum + item.amount, 0), paidTotal: payments.reduce((sum, item) => sum + item.amount, 0),
          status: payments.reduce((sum, item) => sum + item.amount, 0) >= items.reduce((sum, item) => sum + item.amount, 0) ? "Paid" : payments.length > 0 ? "PartiallyPaid" : "Open",
          items: { create: items },
          payments: { create: payments.map((payment) => ({ amount: payment.amount, method: payment.method, reference: payment.reference, receivedAt: dateOnly(new Date(Math.min(Date.now(), dueDate.getTime() + 2 * DAY))), recordedById: accountantId, ...(payment.confirmed ? { check: "Confirmed" as const, checkedById: accountantId, checkedAt: new Date(), statementRef: "Statement (sample)" } : {}) })) },
        },
      });
    await bill(monthKey(-1), "Rent for last month", firstOf(-1), [{ kind: "rent", label: "Monthly rent", amount: 15000 }], [{ amount: 15000, method: "gcash", reference: "GC-DEMO-0981", confirmed: true }]);
    await bill(monthKey(0), "Rent for this month", firstOf(0), [{ kind: "rent", label: "Monthly rent", amount: 15000 }], [{ amount: 8000, method: "gcash", reference: "GC-DEMO-1042", confirmed: false }]);
    await bill(null, "Replacement of the room key", new Date(today.getTime() + 7 * DAY), [{ kind: "service", label: "Key replacement", amount: 500 }], []);
  }

  // ── Files that live on the website's disk, uploaded through the website
  const login = await fetch(`${site}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: adminEmail, password: adminPassword }) });
  if (!login.ok) throw new Error(`Could not sign in to ${site} (${login.status}). Check the super admin email and password.`);
  const cookie = (login.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
  const pdf = () => new Blob([new Uint8Array(Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF"))], { type: "application/pdf" });

  for (const person of PEOPLE.filter((item) => item.needsId)) {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: accounts.get(person.kind)!.id } });
    if (user.idDocumentFileId) continue;
    const response = await sendWithRetry(`ID for ${person.label}`, () => {
      const form = new FormData();
      form.append("document", pdf(), "guest-id.pdf");
      return fetch(`${site}/api/users/${user.id}/id-document`, { method: "POST", headers: { Cookie: cookie }, body: form });
    });
    if (!response.ok) throw new Error(`ID upload failed for ${person.label} (${response.status})`);
  }

  const upload = async (path: string, label: string, hue: number) => {
    const response = await sendWithRetry(label, async () => {
      const form = new FormData();
      for (const [index, name] of [`${label} - living area`, `${label} - bedroom`, `${label} - kitchen`].entries()) {
        form.append("photos", new Blob([new Uint8Array(await placeholderPhoto(name, hue, index))], { type: "image/jpeg" }), `${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.jpg`);
      }
      return fetch(`${site}/api${path}`, { method: "POST", headers: { Cookie: cookie }, body: form });
    });
    if (!response.ok) throw new Error(`Photo upload failed for ${path} (${response.status}): ${(await response.text()).slice(0, 200)}`);
  };
  const fresh = await prisma.property.findUniqueOrThrow({ where: { id: property.id }, include: { units: { include: { _count: { select: { files: true } } } }, _count: { select: { files: true } } } });
  if (fresh._count.files === 0) await upload(`/properties/${fresh.id}/photos`, "Sample Residences", 160);
  for (const unit of fresh.units) if (unit._count.files === 0) await upload(`/units/${unit.id}/photos`, `Sample Residences, ${unit.unitNumber}`, 160);

  // Keep the activity feed tidy: the uploads above are not interesting to the team.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const entityIds = [...accounts.values()].map((item) => item.id).concat([fresh.id, ...fresh.units.map((unit) => unit.id)]);
  await prisma.auditLog.deleteMany({ where: { entityId: { in: entityIds }, OR: [{ action: { contains: "photo" } }, { action: { contains: "document" } }] } });

  // ── The hand-over sheet. Printed once, saved nowhere.
  console.log(`\nWebsite: ${site}\n`);
  console.log("Account".padEnd(14) + "Email".padEnd(36) + "Password");
  console.log("-".repeat(14 + 36 + 16));
  for (const person of PEOPLE) {
    const account = accounts.get(person.kind)!;
    console.log(person.label.padEnd(14) + account.email.padEnd(36) + (SHARED !== null ? "(the shared password you set)" : account.password ?? "(unchanged, already existed)"));
  }
  console.log(SHARED !== null ? "\nEvery account uses the password you gave in CLIENT_PASSWORD." : "\nCopy the passwords now. They are not shown again. Add \"-- --reset-passwords\" to make new ones.");
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
