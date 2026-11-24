import { Router } from "express";
import type { Lease, Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { isoDateField, toDateOnly } from "../../lib/validation.js";
import { currentUser, isStaff, requireAuth, type AuthUser } from "../../middleware/auth.js";
import { buildLeasePdf } from "../../services/leasePdf.js";
import { notifyUser } from "../../services/notifications.js";

// Mounted at /api. A lease agreement belongs to a tenancy: the owner or the team prepares it, both sides sign it online.
const leasesRouter = Router();
leasesRouter.use(requireAuth);

const leaseInclude = {
  tenancy: { include: { unit: { include: { property: { select: { id: true, name: true, ownerId: true } } } } } },
} satisfies Prisma.LeaseInclude;
type LeaseRecord = Prisma.LeaseGetPayload<{ include: typeof leaseInclude }>;

const editSchema = z
  .object({
    monthlyRent: z.coerce.number().positive().max(999_999_999),
    securityDeposit: z.coerce.number().min(0).max(999_999_999).nullable(),
    advanceMonths: z.coerce.number().int().min(0).max(12),
    startDate: isoDateField,
    endDate: isoDateField.nullable(),
    dueDay: z.coerce.number().int().min(1).max(28),
    noticePeriodMonths: z.coerce.number().int().min(0).max(12),
    utilities: z.enum(["NotIncluded", "Partly", "AllIncluded"]),
    petsAllowed: z.boolean(),
    smokingAllowed: z.boolean(),
    houseRules: z.string().trim().max(3000).nullable(),
    additionalTerms: z.string().trim().max(5000).nullable(),
  })
  .partial()
  .strict();
const signSchema = z.object({ fullName: z.string().trim().min(2).max(120), agree: z.literal(true, { error: "Tick the box to confirm you agree" }) });
const listSchema = paginationSchema.extend({ status: z.enum(["Draft", "Sent", "Signed", "Cancelled"]).optional() });

const normalize = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();
const day = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);
const addMonths = (date: Date, months: number) => {
  const copy = new Date(date.getTime());
  copy.setUTCMonth(copy.getUTCMonth() + months);
  return copy;
};

type Side = "owner" | "tenant" | "staff";
function sidesOf(user: AuthUser, lease: LeaseRecord): Side[] {
  const sides: Side[] = [];
  if (lease.landlordId === user.id || lease.tenancy.unit.property.ownerId === user.id) sides.push("owner");
  if (lease.tenancy.tenantId === user.id) sides.push("tenant");
  if (isStaff(user)) sides.push("staff");
  return sides;
}
const canPrepare = (sides: Side[]) => sides.includes("owner") || sides.includes("staff");

function actionsFor(user: AuthUser, lease: LeaseRecord): string[] {
  const sides = sidesOf(user, lease);
  const actions: string[] = ["download"];
  if (canPrepare(sides)) {
    if (lease.status === "Draft") actions.push("edit", "send", "cancel");
    if (lease.status === "Sent" && !lease.landlordSignedAt && !lease.tenantSignedAt) actions.push("withdraw");
    if (lease.status === "Sent") actions.push("cancel");
  }
  if (lease.status === "Sent") {
    // Only the owner named on the lease signs for the owner; staff prepare it but never sign for anyone.
    if (user.id === lease.landlordId && !lease.landlordSignedAt) actions.push("sign");
    if (lease.tenancy.tenantId === user.id && !lease.tenantSignedAt) actions.push("sign");
  }
  return actions;
}

function serializeLease(lease: LeaseRecord, user: AuthUser) {
  const sides = sidesOf(user, lease);
  return {
    id: lease.id,
    tenancyId: lease.tenancyId,
    status: lease.status,
    landlordName: lease.landlordName,
    tenantName: lease.tenantName,
    premises: lease.premises,
    property: { id: lease.tenancy.unit.property.id, name: lease.tenancy.unit.property.name },
    unit: { id: lease.tenancy.unit.id, unitNumber: lease.tenancy.unit.unitNumber },
    monthlyRent: Number(lease.monthlyRent),
    securityDeposit: lease.securityDeposit === null ? null : Number(lease.securityDeposit),
    advanceMonths: lease.advanceMonths,
    startDate: day(lease.startDate),
    endDate: day(lease.endDate),
    dueDay: lease.dueDay,
    noticePeriodMonths: lease.noticePeriodMonths,
    utilities: lease.utilities,
    petsAllowed: lease.petsAllowed,
    smokingAllowed: lease.smokingAllowed,
    houseRules: lease.houseRules,
    additionalTerms: lease.additionalTerms,
    sentAt: lease.sentAt,
    landlordSignedAt: lease.landlordSignedAt,
    landlordSignedName: lease.landlordSignedName,
    tenantSignedAt: lease.tenantSignedAt,
    tenantSignedName: lease.tenantSignedName,
    yourSide: sides.includes("tenant") ? "tenant" : sides.includes("owner") ? "owner" : "staff",
    actions: actionsFor(user, lease),
    createdAt: lease.createdAt,
    updatedAt: lease.updatedAt,
  };
}

async function loadLeaseFor(user: AuthUser, id: string): Promise<LeaseRecord> {
  const lease = await prisma.lease.findUnique({ where: { id }, include: leaseInclude });
  if (!lease || sidesOf(user, lease).length === 0) throw notFound("Lease agreement not found");
  return lease;
}

async function tell(lease: LeaseRecord, userIds: string[], title: string, message: string) {
  await Promise.all(
    [...new Set(userIds)].map((userId) => notifyUser({ userId, type: "lease.update", title, message, link: `/leases/${lease.id}`, email: { template: "lease_update", variables: { headline: title, details: message } } }))
  );
}

// ───────────── Make one for a tenancy ─────────────

leasesRouter.get("/tenancies/:tenancyId/lease", async (request, response) => {
  const user = currentUser(request);
  const tenancy = await prisma.tenancy.findUnique({ where: { id: routeParam(request, "tenancyId") }, include: { unit: { include: { property: { select: { ownerId: true } } } } } });
  if (!tenancy) throw notFound("Tenancy not found");
  const owner = tenancy.unit.property.ownerId === user.id, tenant = tenancy.tenantId === user.id;
  if (!owner && !tenant && !isStaff(user)) throw notFound("Tenancy not found");

  const found = await prisma.lease.findUnique({ where: { tenancyId: tenancy.id }, include: leaseInclude });
  // The tenant sees a lease only after it is sent, and a cancelled one counts as none.
  const lease = found && found.status !== "Cancelled" && (found.status !== "Draft" || owner || isStaff(user)) ? found : null;
  response.json({ lease: lease ? serializeLease(lease, user) : null, canCreate: !lease && tenancy.status === "Active" && (owner || isStaff(user)) });
});

leasesRouter.post("/tenancies/:tenancyId/lease", async (request, response) => {
  const user = currentUser(request);
  const tenancy = await prisma.tenancy.findUnique({
    where: { id: routeParam(request, "tenancyId") },
    include: { tenant: { select: { fullName: true } }, unit: { include: { property: { include: { owner: { select: { id: true, fullName: true } } } } } } },
  });
  if (!tenancy || (tenancy.unit.property.ownerId !== user.id && !isStaff(user))) throw notFound("Tenancy not found");
  if (tenancy.status !== "Active") throw conflict("A lease agreement is made for a tenancy that is active");
  const existing = await prisma.lease.findUnique({ where: { tenancyId: tenancy.id } });
  if (existing && existing.status !== "Cancelled") throw conflict("This tenancy already has a lease agreement");
  // A cancelled lease makes room for a new one; the audit log keeps the record of it.
  if (existing) await prisma.lease.delete({ where: { id: existing.id } });

  const { unit } = tenancy, { property } = unit;
  const premises = [`Unit ${unit.unitNumber}`, property.name, property.streetAddress, property.city, property.province].filter(Boolean).join(", ");
  const created = await prisma.lease.create({
    data: {
      tenancyId: tenancy.id,
      landlordId: property.owner.id,
      landlordName: property.owner.fullName,
      tenantName: tenancy.tenant.fullName,
      premises,
      monthlyRent: unit.monthlyRent,
      securityDeposit: unit.securityDeposit,
      advanceMonths: 1,
      startDate: tenancy.startDate,
      endDate: unit.minLeaseMonths ? addMonths(tenancy.startDate, unit.minLeaseMonths) : null,
      dueDay: Math.min(28, tenancy.startDate.getUTCDate()),
      noticePeriodMonths: unit.noticePeriodMonths ?? 1,
      utilities: unit.utilities,
      petsAllowed: unit.petsAllowed,
      smokingAllowed: unit.smokingAllowed,
      createdById: user.id,
    },
    include: leaseInclude,
  });
  await writeAudit({ request, actorId: user.id, action: "lease.create", entity: "Lease", entityId: created.id, after: { tenancyId: tenancy.id } });
  response.status(201).json(serializeLease(created, user));
});

// ───────────── Read, edit, send ─────────────

leasesRouter.get("/leases", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, status } = listSchema.parse(request.query);
  const where: Prisma.LeaseWhereInput = {
    ...(isStaff(user) ? {} : { OR: [{ landlordId: user.id }, { tenancy: { tenantId: user.id } }, { tenancy: { unit: { property: { ownerId: user.id } } } }] }),
    // A tenant does not see a lease the owner is still writing.
    ...(isStaff(user) ? {} : { NOT: { AND: [{ status: "Draft" as const }, { tenancy: { tenantId: user.id } }, { landlordId: { not: user.id } }] } }),
    ...(status ? { status } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.lease.count({ where }),
    prisma.lease.findMany({ where, include: leaseInclude, orderBy: { updatedAt: "desc" }, ...pageWindow(page, pageSize) }),
  ]);
  response.json(pageResult(rows.map((row) => serializeLease(row, user)), total, page, pageSize));
});

leasesRouter.get("/leases/:id", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  // The tenant sees it once it is sent, not while the owner is still writing it.
  if (lease.status === "Draft" && !canPrepare(sidesOf(user, lease))) throw notFound("Lease agreement not found");
  response.json(serializeLease(lease, user));
});

leasesRouter.patch("/leases/:id", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (!canPrepare(sidesOf(user, lease))) throw forbidden("Only the owner or the RentEasy team can change the lease");
  if (lease.status !== "Draft") throw conflict("A lease can only be changed while it is a draft");
  const changes = editSchema.parse(request.body);

  const startDate = changes.startDate ? toDateOnly(changes.startDate) : lease.startDate;
  const endDate = changes.endDate !== undefined ? (changes.endDate ? toDateOnly(changes.endDate) : null) : lease.endDate;
  if (endDate && endDate <= startDate) throw unprocessable("The end date must be after the start date");

  const { startDate: _start, endDate: _end, ...rest } = changes;
  const updated = await prisma.lease.update({ where: { id: lease.id }, data: { ...rest, startDate, endDate }, include: leaseInclude });
  await writeAudit({ request, actorId: user.id, action: "lease.update", entity: "Lease", entityId: lease.id });
  response.json(serializeLease(updated, user));
});

leasesRouter.post("/leases/:id/send", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (!canPrepare(sidesOf(user, lease))) throw forbidden("Only the owner or the RentEasy team can send the lease");
  if (lease.status !== "Draft") throw conflict("This lease was already sent");

  const updated = await prisma.lease.update({ where: { id: lease.id }, data: { status: "Sent", sentAt: new Date() }, include: leaseInclude });
  await writeAudit({ request, actorId: user.id, action: "lease.send", entity: "Lease", entityId: lease.id });
  await tell(updated, [updated.tenancy.tenantId], "Your lease agreement is ready to read", `The lease for ${updated.premises} is ready. Read it and sign it online if you agree.`);
  await tell(updated, [updated.landlordId], "Your lease agreement is ready to sign", `The lease for ${updated.premises} was sent to ${updated.tenantName}. Read it and sign it online.`);
  response.json(serializeLease(updated, user));
});

// Taking it back to a draft (nobody has signed yet), to correct something.
leasesRouter.post("/leases/:id/withdraw", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (!canPrepare(sidesOf(user, lease))) throw forbidden("Only the owner or the RentEasy team can do this");
  if (lease.status !== "Sent" || lease.landlordSignedAt || lease.tenantSignedAt) throw conflict("A lease can be taken back only before anyone has signed it");
  const updated = await prisma.lease.update({ where: { id: lease.id }, data: { status: "Draft", sentAt: null }, include: leaseInclude });
  await writeAudit({ request, actorId: user.id, action: "lease.withdraw", entity: "Lease", entityId: lease.id });
  response.json(serializeLease(updated, user));
});

leasesRouter.post("/leases/:id/cancel", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (!canPrepare(sidesOf(user, lease))) throw forbidden("Only the owner or the RentEasy team can cancel the lease");
  if (lease.status === "Signed" || lease.status === "Cancelled") throw conflict(lease.status === "Signed" ? "A signed lease cannot be cancelled here. End the tenancy instead" : "This lease is already cancelled");
  const updated = await prisma.lease.update({ where: { id: lease.id }, data: { status: "Cancelled" }, include: leaseInclude });
  await writeAudit({ request, actorId: user.id, action: "lease.cancel", entity: "Lease", entityId: lease.id });
  if (lease.status === "Sent") await tell(updated, [updated.tenancy.tenantId, updated.landlordId].filter((id) => id !== user.id), "Lease agreement cancelled", `The lease for ${updated.premises} was cancelled before it was signed.`);
  response.json(serializeLease(updated, user));
});

// ───────────── Sign ─────────────

leasesRouter.post("/leases/:id/sign", async (request, response) => {
  const user = currentUser(request);
  const input = signSchema.parse(request.body);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (lease.status !== "Sent") throw conflict(lease.status === "Signed" ? "This lease is already signed by both sides" : "This lease is not ready to sign");

  const asOwner = user.id === lease.landlordId;
  const asTenant = lease.tenancy.tenantId === user.id;
  if (!asOwner && !asTenant) throw forbidden("Only the owner and the tenant named on the lease can sign it");
  const expected = asOwner ? lease.landlordName : lease.tenantName;
  if (normalize(input.fullName) !== normalize(expected)) throw unprocessable(`Type your full name exactly as it is written on the lease: ${expected}`);
  if (asOwner ? lease.landlordSignedAt : lease.tenantSignedAt) throw conflict("You already signed this lease");

  const now = new Date();
  const data: Prisma.LeaseUpdateInput = asOwner ? { landlordSignedAt: now, landlordSignedName: input.fullName } : { tenantSignedAt: now, tenantSignedName: input.fullName };
  const bothSigned = asOwner ? Boolean(lease.tenantSignedAt) : Boolean(lease.landlordSignedAt);
  const updated = await prisma.lease.update({ where: { id: lease.id }, data: { ...data, ...(bothSigned ? { status: "Signed" } : {}) }, include: leaseInclude });
  await writeAudit({ request, actorId: user.id, action: "lease.sign", entity: "Lease", entityId: lease.id, after: { as: asOwner ? "owner" : "tenant", complete: bothSigned } });

  if (bothSigned) {
    await tell(updated, [updated.landlordId, updated.tenancy.tenantId], "The lease agreement is signed", `Both sides have signed the lease for ${updated.premises}. You can download the signed copy.`);
  } else {
    await tell(updated, [asOwner ? updated.tenancy.tenantId : updated.landlordId], "The lease agreement was signed by the other side", `${input.fullName} signed the lease for ${updated.premises}. It is now waiting for your signature.`);
  }
  response.json(serializeLease(updated, user));
});

// ───────────── The document ─────────────

leasesRouter.get("/leases/:id/pdf", async (request, response) => {
  const user = currentUser(request);
  const lease = await loadLeaseFor(user, routeParam(request, "id"));
  if (lease.status === "Draft" && !canPrepare(sidesOf(user, lease))) throw notFound("Lease agreement not found");
  const pdf = await buildLeasePdf(lease as Lease);
  response.setHeader("Content-Type", "application/pdf");
  response.setHeader("Content-Disposition", `attachment; filename="lease-agreement-${lease.id.slice(-8)}.pdf"`);
  response.setHeader("Cache-Control", "private, no-store");
  response.send(pdf);
});

export default leasesRouter;
