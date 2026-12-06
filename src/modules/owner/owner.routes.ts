import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { formatPropertyCode, formatUnitCode } from "../../lib/formatCode.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { notFound } from "../../lib/errors.js";
import { routeParam } from "../../lib/http.js";
import { statsForOwner } from "../../services/listingStats.js";
import { ownerMoney, payoutInclude, serializePayout } from "../../services/payouts.js";

// Mounted at /api/owner. What an owner needs to know about their own properties.
const ownerRouter = Router();
ownerRouter.use(requireAuth);

const listSchema = paginationSchema.extend({
  status: z.enum(["Pending", "Approved", "Rejected", "Cancelled"]).optional(),
  propertyId: z.string().max(50).optional(),
});

// Offers from RentEasy: renters the team has checked and wants to introduce. The owner sees a short name and a summary, never contact details.
ownerRouter.get("/requests", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, status, propertyId } = listSchema.parse(request.query);
  const where: Prisma.RentRequestWhereInput = {
    // Only requests RentEasy has passed on to the owner. Until then the team is talking to the renter.
    offeredAt: { not: null },
    unit: { property: { ownerId: user.id, ...(propertyId ? { id: propertyId } : {}) } },
    ...(status ? { status } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.rentRequest.count({ where }),
    prisma.rentRequest.findMany({
      where,
      include: { unit: { include: { property: true } }, user: { select: { fullName: true, createdAt: true, idType: true, idNumber: true, idDocumentFileId: true, emailVerified: true } } },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      ...pageWindow(page, pageSize),
    }),
  ]);
  response.json(
    pageResult(
      rows.map((row) => ({
        id: row.id,
        status: row.status,
        stage: row.stage,
        decision: row.ownerDecision,
        awaitingYou: row.status === "Pending" && row.stage === "OfferedToOwner",
        offeredAt: row.offeredAt,
        moveInDate: (row.offerMoveIn ?? row.moveInDate)?.toISOString().slice(0, 10) ?? null,
        message: null,
        createdAt: row.createdAt,
        decidedAt: row.decidedAt,
        unit: { id: row.unit.id, code: formatUnitCode(row.unit.unitSerial), unitNumber: row.unit.unitNumber, monthlyRent: Number(row.unit.monthlyRent) },
        property: { id: row.unit.property.id, code: formatPropertyCode(row.unit.property.propertyNumber), name: row.unit.property.name },
        requester: {
          fullName: ((parts) => (parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0]))(row.user.fullName.trim().split(/\s+/)),
          memberSince: row.user.createdAt,
          verified: Boolean(row.user.emailVerified && row.user.idType && row.user.idNumber && row.user.idDocumentFileId),
        },
      })),
      total,
      page,
      pageSize
    )
  );
});

// Small numbers for the owner's menu and property list: how many requests are waiting, and per property.
ownerRouter.get("/summary", async (request, response) => {
  const user = currentUser(request);
  const units = await prisma.unit.findMany({ where: { property: { ownerId: user.id } }, select: { id: true, propertyId: true, status: true } });
  const propertyOf = new Map(units.map((unit) => [unit.id, unit.propertyId]));
  const unitIds = units.map((unit) => unit.id);

  const [requests, openMaintenance, tenancies] = await Promise.all([
    unitIds.length > 0 ? prisma.rentRequest.groupBy({ by: ["unitId", "status", "stage"], where: { unitId: { in: unitIds }, offeredAt: { not: null } }, _count: { _all: true } }) : [],
    unitIds.length > 0 ? prisma.maintenanceRequest.groupBy({ by: ["unitId"], where: { unitId: { in: unitIds }, status: { in: ["Open", "Acknowledged", "InProgress"] } }, _count: { _all: true } }) : [],
    prisma.tenancy.count({ where: { status: "Active", unit: { property: { ownerId: user.id } } } }),
  ]);

  const byProperty: Record<string, { pendingRequests: number; totalRequests: number; openMaintenance: number }> = {};
  const slot = (propertyId: string) => (byProperty[propertyId] ??= { pendingRequests: 0, totalRequests: 0, openMaintenance: 0 });
  for (const row of requests) {
    const propertyId = propertyOf.get(row.unitId);
    if (!propertyId) continue;
    slot(propertyId).totalRequests += row._count._all;
    if (row.status === "Pending" && row.stage === "OfferedToOwner") slot(propertyId).pendingRequests += row._count._all;
  }
  for (const row of openMaintenance) {
    const propertyId = propertyOf.get(row.unitId);
    if (propertyId) slot(propertyId).openMaintenance += row._count._all;
  }
  const all = Object.values(byProperty);
  response.json({
    pendingRequests: all.reduce((sum, item) => sum + item.pendingRequests, 0),
    openMaintenance: all.reduce((sum, item) => sum + item.openMaintenance, 0),
    activeTenancies: tenancies,
    byProperty,
  });
});

// How often the owner's homes are seen: shown in lists, opened, and asked about. Counts only.
ownerRouter.get("/stats", async (request, response) => {
  const user = currentUser(request);
  const days = z.coerce.number().int().min(1).max(365).default(30).parse(request.query.days);
  response.json(await statsForOwner(user.id, days));
});

// The owner's money: what is on its way, and a statement for every payout. An owner sees only their own.
ownerRouter.get("/money", async (request, response) => {
  response.json(await ownerMoney(currentUser(request).id));
});

ownerRouter.get("/money/:id", async (request, response) => {
  const user = currentUser(request);
  const payout = await prisma.payout.findFirst({ where: { id: routeParam(request, "id"), ownerId: user.id, status: "Paid" }, include: payoutInclude });
  if (!payout) throw notFound("Statement not found");
  response.json(serializePayout(payout, { forOwner: true }));
});

export default ownerRouter;
