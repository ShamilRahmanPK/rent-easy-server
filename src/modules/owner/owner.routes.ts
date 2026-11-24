import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { formatPropertyCode, formatUnitCode } from "../../lib/formatCode.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";

// Mounted at /api/owner. What an owner needs to know about their own properties.
const ownerRouter = Router();
ownerRouter.use(requireAuth);

const listSchema = paginationSchema.extend({
  status: z.enum(["Pending", "Approved", "Rejected", "Cancelled"]).optional(),
  propertyId: z.string().max(50).optional(),
});

// Renters ask through RentEasy, so an owner sees who is interested and what they wrote, never their contact details.
ownerRouter.get("/requests", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, status, propertyId } = listSchema.parse(request.query);
  const where: Prisma.RentRequestWhereInput = {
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
        message: row.message,
        createdAt: row.createdAt,
        decidedAt: row.decidedAt,
        unit: { id: row.unit.id, code: formatUnitCode(row.unit.unitSerial), unitNumber: row.unit.unitNumber, monthlyRent: Number(row.unit.monthlyRent) },
        property: { id: row.unit.property.id, code: formatPropertyCode(row.unit.property.propertyNumber), name: row.unit.property.name },
        requester: {
          fullName: row.user.fullName,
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
    unitIds.length > 0 ? prisma.rentRequest.groupBy({ by: ["unitId", "status"], where: { unitId: { in: unitIds } }, _count: { _all: true } }) : [],
    unitIds.length > 0 ? prisma.maintenanceRequest.groupBy({ by: ["unitId"], where: { unitId: { in: unitIds }, status: { in: ["Open", "Acknowledged", "InProgress"] } }, _count: { _all: true } }) : [],
    prisma.tenancy.count({ where: { status: "Active", unit: { property: { ownerId: user.id } } } }),
  ]);

  const byProperty: Record<string, { pendingRequests: number; totalRequests: number; openMaintenance: number }> = {};
  const slot = (propertyId: string) => (byProperty[propertyId] ??= { pendingRequests: 0, totalRequests: 0, openMaintenance: 0 });
  for (const row of requests) {
    const propertyId = propertyOf.get(row.unitId);
    if (!propertyId) continue;
    slot(propertyId).totalRequests += row._count._all;
    if (row.status === "Pending") slot(propertyId).pendingRequests += row._count._all;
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

export default ownerRouter;
