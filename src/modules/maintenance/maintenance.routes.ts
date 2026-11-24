import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { currentUser, isStaff, requireAuth } from "../../middleware/auth.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { documentUpload } from "../../middleware/upload.js";
import { removeStoredFiles, serializeFile, storePrivateFile } from "../../services/files.js";
import {
  ACTIVE_STATUSES,
  MAX_MAINTENANCE_FILES,
  allowedNext,
  loadMaintenanceFor,
  maintenanceInclude,
  serializeMaintenance,
  sidesOf,
  tellAboutMaintenance,
} from "../../services/maintenance.js";

// Mounted at /api/maintenance.
const maintenanceRouter = Router();
maintenanceRouter.use(requireAuth);

const createSchema = z.object({
  tenancyId: z.string().max(50).optional(),
  category: z.enum(["plumbing", "electrical", "aircon", "appliance", "structure", "pest", "internet", "other"]),
  priority: z.enum(["low", "normal", "urgent"]).default("normal"),
  title: z.string().trim().min(3, "Give the problem a short title").max(160),
  description: z.string().trim().min(5, "Describe the problem in a few words").max(2000),
});
const commentSchema = z.object({ message: z.string().trim().min(1, "Write a message").max(2000) });
const statusSchema = z.object({ status: z.enum(["Acknowledged", "InProgress", "Resolved", "Closed", "Cancelled", "Open"]), note: z.string().trim().max(2000).optional() });
const listSchema = paginationSchema.extend({
  status: z.enum(["Open", "Acknowledged", "InProgress", "Resolved", "Closed", "Cancelled"]).optional(),
  active: z.enum(["true", "false"]).optional(),
  propertyId: z.string().max(50).optional(),
  role: z.enum(["tenant", "owner"]).optional(),
});

// What this person may see: their own reports, the requests on homes they own, and everything for staff.
function visibleTo(user: ReturnType<typeof currentUser>, role?: "tenant" | "owner"): Prisma.MaintenanceRequestWhereInput {
  if (isStaff(user) && !role) return {};
  const mine: Prisma.MaintenanceRequestWhereInput = { OR: [{ reportedById: user.id }, { tenancy: { tenantId: user.id } }] };
  const owned: Prisma.MaintenanceRequestWhereInput = { unit: { property: { ownerId: user.id } } };
  return role === "tenant" ? mine : role === "owner" ? owned : { OR: [mine, owned] };
}

// ───────────── Report a problem ─────────────

maintenanceRouter.post("/", async (request, response) => {
  const user = currentUser(request);
  const input = createSchema.parse(request.body);

  const tenancies = await prisma.tenancy.findMany({ where: { tenantId: user.id, status: "Active", ...(input.tenancyId ? { id: input.tenancyId } : {}) }, include: { unit: true } });
  if (tenancies.length === 0) throw forbidden("You can report a problem only for a home you are renting");
  if (tenancies.length > 1) throw badRequest("You rent more than one home. Choose which one the problem is in");
  const tenancy = tenancies[0];

  const created = await prisma.maintenanceRequest.create({
    data: { tenancyId: tenancy.id, unitId: tenancy.unitId, reportedById: user.id, category: input.category, priority: input.priority, title: input.title, description: input.description },
    include: maintenanceInclude,
  });
  await writeAudit({ request, actorId: user.id, action: "maintenance.create", entity: "MaintenanceRequest", entityId: created.id, after: { category: input.category, priority: input.priority } });
  await tellAboutMaintenance(created, user.id, input.priority === "urgent" ? "Urgent: a tenant reported a problem" : "A tenant reported a problem", `${user.fullName} at ${created.unit.property.name}, ${created.unit.unitNumber}: ${created.title}`, input.priority === "urgent");
  response.status(201).json(serializeMaintenance(created, user, { detail: true }));
});

// ───────────── Read ─────────────

maintenanceRouter.get("/", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, status, active, propertyId, role } = listSchema.parse(request.query);
  const where: Prisma.MaintenanceRequestWhereInput = {
    AND: [
      visibleTo(user, role),
      ...(status ? [{ status }] : []),
      ...(active === "true" ? [{ status: { in: ACTIVE_STATUSES } }] : active === "false" ? [{ status: { notIn: ACTIVE_STATUSES } }] : []),
      ...(propertyId ? [{ unit: { propertyId } }] : []),
    ],
  };
  const [total, rows] = await Promise.all([
    prisma.maintenanceRequest.count({ where }),
    prisma.maintenanceRequest.findMany({ where, include: maintenanceInclude, orderBy: [{ updatedAt: "desc" }], ...pageWindow(page, pageSize) }),
  ]);
  response.json(pageResult(rows.map((row) => serializeMaintenance(row, user)), total, page, pageSize));
});

// For menu badges: what is waiting on me.
maintenanceRouter.get("/summary", async (request, response) => {
  const user = currentUser(request);
  const [toHandle, toConfirm, mineOpen] = await Promise.all([
    prisma.maintenanceRequest.count({ where: { AND: [visibleTo(user, isStaff(user) ? undefined : "owner"), { status: "Open" }] } }),
    prisma.maintenanceRequest.count({ where: { AND: [visibleTo(user, "tenant"), { status: "Resolved" }] } }),
    prisma.maintenanceRequest.count({ where: { AND: [visibleTo(user, "tenant"), { status: { in: ACTIVE_STATUSES } }] } }),
  ]);
  response.json({ toHandle, toConfirm, mineOpen });
});

maintenanceRouter.get("/:id", async (request, response) => {
  const user = currentUser(request);
  response.json(serializeMaintenance(await loadMaintenanceFor(user, routeParam(request, "id")), user, { detail: true }));
});

// ───────────── Photos (private: the tenant, the owner and the team) ─────────────

maintenanceRouter.post("/:id/photos", uploadLimiter, documentUpload(MAX_MAINTENANCE_FILES, 10).array("photos", MAX_MAINTENANCE_FILES), async (request, response) => {
  const user = currentUser(request);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Closed" || record.status === "Cancelled") throw conflict("This request is finished");
  const files = (request.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) throw badRequest('Attach files in the "photos" field');
  if (record.files.length + files.length > MAX_MAINTENANCE_FILES) throw unprocessable(`At most ${MAX_MAINTENANCE_FILES} photos or files are allowed (there are ${record.files.length})`);

  const created = [];
  const stored: string[] = [];
  try {
    for (const file of files) {
      const saved = await storePrivateFile(file, `maintenance/${record.id}`);
      stored.push(saved.storagePath);
      created.push(await prisma.fileAsset.create({ data: { kind: "maintenance_photo", isPrivate: true, maintenanceId: record.id, storagePath: saved.storagePath, sizeBytes: saved.sizeBytes, mimeType: saved.mimeType, originalName: file.originalname } }));
    }
  } catch (error) {
    await removeStoredFiles(...stored);
    await prisma.fileAsset.deleteMany({ where: { id: { in: created.map((item) => item.id) } } });
    throw error;
  }
  await writeAudit({ request, actorId: user.id, action: "maintenance.add_photos", entity: "MaintenanceRequest", entityId: record.id, after: { count: created.length } });
  response.status(201).json(created.map(serializeFile));
});

// ───────────── Talk and change the status ─────────────

maintenanceRouter.post("/:id/comments", async (request, response) => {
  const user = currentUser(request);
  const { message } = commentSchema.parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Closed" || record.status === "Cancelled") throw conflict("This request is finished");

  await prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, message } });
  await prisma.maintenanceRequest.update({ where: { id: record.id }, data: { updatedAt: new Date() } });
  await tellAboutMaintenance(record, user.id, "New message on a maintenance request", `${user.fullName} on “${record.title}”: ${message.slice(0, 160)}`);
  response.status(201).json(serializeMaintenance(await loadMaintenanceFor(user, record.id), user, { detail: true }));
});

maintenanceRouter.post("/:id/status", async (request, response) => {
  const user = currentUser(request);
  const { status, note } = statusSchema.parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));

  if (!allowedNext(sidesOf(user, record), record.status).includes(status)) {
    throw conflict(`This request is ${record.status === "InProgress" ? "in progress" : record.status.toLowerCase()}, so it cannot be set to ${status === "InProgress" ? "in progress" : status.toLowerCase()} by you`);
  }
  // Saying "it is not fixed" needs a reason, so the owner knows what is still wrong.
  if (status === "Open" && record.status === "Resolved" && !note) throw unprocessable("Tell the owner what is still wrong");

  const now = new Date();
  await prisma.$transaction([
    prisma.maintenanceRequest.update({
      where: { id: record.id },
      data: { status, ...(status === "Resolved" ? { resolvedAt: now } : {}), ...(status === "Closed" || status === "Cancelled" ? { closedAt: now } : {}), ...(status === "Open" ? { resolvedAt: null } : {}) },
    }),
    prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, statusChange: status, message: note || null } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: `maintenance.${status.toLowerCase()}`, entity: "MaintenanceRequest", entityId: record.id });

  const label: Record<string, string> = { Acknowledged: "was received", InProgress: "is being worked on", Resolved: "was marked as fixed", Closed: "was confirmed as fixed and closed", Cancelled: "was cancelled", Open: "was reopened" };
  await tellAboutMaintenance(record, user.id, "Maintenance request updated", `“${record.title}” ${label[status]}.${note ? ` Note: ${note.slice(0, 160)}` : ""}`);
  response.json(serializeMaintenance(await loadMaintenanceFor(user, record.id), user, { detail: true }));
});

export default maintenanceRouter;
