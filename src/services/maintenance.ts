import type { FileAsset, MaintenanceStatus, Prisma } from "@prisma/client";
import { forbidden, notFound } from "../lib/errors.js";
import { formatPropertyCode, formatUnitCode } from "../lib/formatCode.js";
import { prisma } from "../lib/prisma.js";
import { isStaff, type AuthUser } from "../middleware/auth.js";
import { serializeFile } from "./files.js";
import { notifyUser } from "./notifications.js";

// A tenant reports a problem with their home. The owner and the RentEasy team follow it to the end, and the tenant confirms it is fixed.
//
//   Open -> Acknowledged -> InProgress -> Resolved -> Closed      (the tenant confirms, or it closes by itself after 7 days)
//   Open -> Cancelled                                            (the tenant changes their mind)
//   Resolved -> Open                                             (the tenant says it is not fixed)
export const ACTIVE_STATUSES: MaintenanceStatus[] = ["Open", "Acknowledged", "InProgress"];
export const MAX_MAINTENANCE_FILES = 8;
const AUTO_CLOSE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export const maintenanceInclude = {
  unit: { include: { property: { select: { id: true, propertyNumber: true, name: true, ownerId: true } } } },
  reportedBy: { select: { id: true, fullName: true } },
  tenancy: { select: { tenantId: true } },
  files: true,
  comments: { include: { author: { select: { id: true, fullName: true } } }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.MaintenanceRequestInclude;

export type MaintenanceRecord = Prisma.MaintenanceRequestGetPayload<{ include: typeof maintenanceInclude }>;

export type Side = "tenant" | "owner" | "staff";

// A person can be the tenant and the owner at once (of different homes), so ask about this particular request.
export function sidesOf(user: AuthUser, record: Pick<MaintenanceRecord, "reportedById" | "tenancy" | "unit">): Side[] {
  const sides: Side[] = [];
  if (record.reportedById === user.id || record.tenancy.tenantId === user.id) sides.push("tenant");
  if (record.unit.property.ownerId === user.id) sides.push("owner");
  if (isStaff(user)) sides.push("staff");
  return sides;
}

const MANAGER_NEXT: Record<string, MaintenanceStatus[]> = {
  Open: ["Acknowledged", "InProgress", "Resolved"],
  Acknowledged: ["InProgress", "Resolved"],
  InProgress: ["Resolved"],
};
const TENANT_NEXT: Record<string, MaintenanceStatus[]> = { Open: ["Cancelled"], Resolved: ["Closed", "Open"] };

export function allowedNext(sides: Side[], status: MaintenanceStatus): MaintenanceStatus[] {
  const next = new Set<MaintenanceStatus>();
  if (sides.includes("owner") || sides.includes("staff")) for (const item of MANAGER_NEXT[status] ?? []) next.add(item);
  if (sides.includes("tenant")) for (const item of TENANT_NEXT[status] ?? []) next.add(item);
  return [...next];
}

export function actionsFor(user: AuthUser, record: MaintenanceRecord): string[] {
  const sides = sidesOf(user, record);
  const actions = allowedNext(sides, record.status).map((status) => `status:${status}`);
  if (record.status !== "Closed" && record.status !== "Cancelled") actions.push("comment", "upload");
  return actions;
}

const roleLabel = (record: MaintenanceRecord, authorId: string) =>
  authorId === record.reportedById || authorId === record.tenancy.tenantId ? "Tenant" : authorId === record.unit.property.ownerId ? "Owner" : "RentEasy team";

export function serializeMaintenance(record: MaintenanceRecord, user: AuthUser, options: { detail?: boolean } = {}) {
  return {
    id: record.id,
    category: record.category,
    priority: record.priority,
    title: record.title,
    description: record.description,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    resolvedAt: record.resolvedAt,
    closedAt: record.closedAt,
    unit: { id: record.unit.id, code: formatUnitCode(record.unit.unitSerial), unitNumber: record.unit.unitNumber },
    property: { id: record.unit.property.id, code: formatPropertyCode(record.unit.property.propertyNumber), name: record.unit.property.name },
    reportedBy: { fullName: record.reportedBy.fullName },
    photoCount: record.files.length,
    commentCount: record.comments.length,
    actions: actionsFor(user, record),
    ...(options.detail
      ? {
          files: record.files.map((file: FileAsset) => serializeFile(file)),
          comments: record.comments.map((comment) => ({
            id: comment.id,
            message: comment.message,
            statusChange: comment.statusChange,
            createdAt: comment.createdAt,
            author: { fullName: comment.author.fullName, role: roleLabel(record, comment.authorId) },
            mine: comment.authorId === user.id,
          })),
        }
      : {}),
  };
}

// Anyone outside the request gets "not found", so ids cannot be probed.
export async function loadMaintenanceFor(user: AuthUser, id: string): Promise<MaintenanceRecord> {
  const record = await prisma.maintenanceRequest.findUnique({ where: { id }, include: maintenanceInclude });
  if (!record || sidesOf(user, record).length === 0) throw notFound("Maintenance request not found");
  return record;
}

export function assertCanAct(user: AuthUser, record: MaintenanceRecord) {
  if (sidesOf(user, record).length === 0) throw forbidden("You cannot act on this request");
}

export const maintenanceLink = (id: string) => `/maintenance/${id}`;

// Tells the people on the other side. The person who acted is never told about their own action.
export async function tellAboutMaintenance(record: MaintenanceRecord, actorId: string, title: string, message: string, extraStaff = false) {
  const people = new Set<string>([record.reportedById, record.tenancy.tenantId, record.unit.property.ownerId]);
  people.delete(actorId);
  await Promise.all(
    [...people].map((userId) =>
      notifyUser({ userId, type: "maintenance.update", title, message, link: maintenanceLink(record.id), email: { template: "maintenance_update", variables: { headline: title, details: message } } })
    )
  );
  if (extraStaff) {
    const { notifyAdmins } = await import("./notifications.js");
    await notifyAdmins({ type: "maintenance.urgent", title, message, link: maintenanceLink(record.id) }, actorId);
  }
}

// A request the tenant never confirmed closes by itself after a week, so nothing stays open forever.
export async function closeStaleResolved(): Promise<number> {
  const stale = await prisma.maintenanceRequest.findMany({ where: { status: "Resolved", resolvedAt: { lt: new Date(Date.now() - AUTO_CLOSE_DAYS * DAY_MS) } }, include: maintenanceInclude });
  for (const record of stale) {
    await prisma.$transaction([
      prisma.maintenanceRequest.update({ where: { id: record.id }, data: { status: "Closed", closedAt: new Date() } }),
      prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: record.reportedById, statusChange: "Closed", message: `Closed automatically after ${AUTO_CLOSE_DAYS} days without a reply.` } }),
    ]);
    await tellAboutMaintenance(record, "", "Maintenance request closed", `“${record.title}” was closed because nobody replied for ${AUTO_CLOSE_DAYS} days.`);
  }
  return stale.length;
}
