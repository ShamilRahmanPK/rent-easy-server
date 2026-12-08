import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { currentUser, isStaff, requireAuth, requireStaff } from "../../middleware/auth.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { documentUpload } from "../../middleware/upload.js";
import { createInvoice, getFinanceSettings, pesoText, tellTenantAboutInvoice, todayOnly } from "../../services/billing.js";
import { maskContacts } from "../../services/contactMask.js";
import { notifyAdmins, notifyUser } from "../../services/notifications.js";
import { removeStoredFiles, serializeFile, storePrivateFile } from "../../services/files.js";
import {
  ACTIVE_STATUSES,
  actionsFor,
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
    data: { tenancyId: tenancy.id, unitId: tenancy.unitId, reportedById: user.id, category: input.category, priority: input.priority, title: input.title, description: maskContacts(input.description).text },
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
    // The team handles new reports. An owner only has repairs waiting for their agreement.
    prisma.maintenanceRequest.count({ where: { AND: [visibleTo(user, isStaff(user) ? undefined : "owner"), isStaff(user) ? { status: "Open" } : { approval: "Asked", status: { in: ACTIVE_STATUSES } }] } }),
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

maintenanceRouter.delete("/:id/photos/:fileId", async (request, response) => {
  const user = currentUser(request);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Closed" || record.status === "Cancelled") throw conflict("This request is finished, so its photos stay as they are");
  if (!actionsFor(user, record).includes("removephoto")) throw forbidden("Only the team and the tenant can remove a photo");
  const file = record.files.find((item) => item.id === routeParam(request, "fileId"));
  if (!file) throw notFound("That photo is not on this request");
  await prisma.fileAsset.delete({ where: { id: file.id } });
  await removeStoredFiles(file.storagePath, file.thumbPath);
  await writeAudit({ request, actorId: user.id, action: "maintenance.remove_photo", entity: "MaintenanceRequest", entityId: record.id, before: { name: file.originalName } });
  response.status(204).end();
});

// ───────────── Talk and change the status ─────────────

maintenanceRouter.post("/:id/comments", async (request, response) => {
  const user = currentUser(request);
  const { message } = commentSchema.parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Closed" || record.status === "Cancelled") throw conflict("This request is finished");

  // The tenant and the owner deal through RentEasy, so contact details typed here are hidden.
  const safeMessage = isStaff(user) ? message : maskContacts(message).text;
  await prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, message: safeMessage } });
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

// ───────────── RentEasy arranges the repair ─────────────

const estimateSchema = z.object({
  amount: z.coerce.number().positive("Enter the price").max(9_999_999),
  vendor: z.string().trim().max(120).optional(),
  // Tenant damage is not the owner's cost, so the owner is not asked.
  payer: z.enum(["owner", "tenant"]).default("owner"),
  note: z.string().trim().max(300).optional(),
});

// The team prices the job. Up to the limit in settings it goes ahead; above it the owner is asked first.
maintenanceRouter.post("/:id/estimate", requireStaff, async (request, response) => {
  const user = currentUser(request);
  const input = estimateSchema.parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Closed" || record.status === "Cancelled") throw conflict("This request is finished");
  if (record.cost !== null && (record.chargeInvoiceId || (await prisma.payoutLine.findUnique({ where: { maintenanceId: record.id } })))) throw conflict("The cost was already charged");
  const limit = (await getFinanceSettings()).repairAutoLimit;
  const approval = input.payer === "tenant" || input.amount <= limit ? "NotNeeded" : "Asked";
  await prisma.$transaction([
    prisma.maintenanceRequest.update({ where: { id: record.id }, data: { estimate: input.amount, vendor: input.vendor ?? null, payer: input.payer, approval, approvalNote: null, approvalAt: null, ...(record.status === "Open" ? { status: "Acknowledged" } : {}) } }),
    prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, message: approval === "Asked" ? `The team priced this repair at ${pesoText(input.amount)}. The owner is asked to agree.` : `The team priced this repair at ${pesoText(input.amount)} and is arranging it.` } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: "maintenance.estimate", entity: "MaintenanceRequest", entityId: record.id, after: { amount: input.amount, approval } });
  const ownerId = record.unit.property.ownerId;
  if (approval === "Asked") {
    await notifyUser({ userId: ownerId, type: "maintenance.approval", title: "A repair needs your agreement", message: `“${record.title}” at ${record.unit.property.name}, ${record.unit.unitNumber}: ${pesoText(input.amount)}. Agree or decline in the app.`, link: `/maintenance/${record.id}` });
  } else if (input.payer === "owner") {
    await notifyUser({ userId: ownerId, type: "maintenance.update", title: "A small repair is going ahead", message: `“${record.title}” at ${record.unit.property.name}, ${record.unit.unitNumber}: about ${pesoText(input.amount)}, under ${pesoText(limit)}, so we are arranging it. The cost comes off your next payout.`, link: `/maintenance/${record.id}` });
  }
  await notifyUser({ userId: record.tenancy.tenantId, type: "maintenance.update", title: "Your repair is being arranged", message: `RentEasy is arranging “${record.title}”.`, link: `/maintenance/${record.id}` });
  response.json(serializeMaintenance(await loadMaintenanceFor(user, record.id), user, { detail: true }));
});

// The owner agrees to a price, or declines it.
maintenanceRouter.post("/:id/decision", async (request, response) => {
  const user = currentUser(request);
  const input = z.object({ decision: z.enum(["approve", "decline"]), note: z.string().trim().max(300).optional() }).parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (!sidesOf(user, record).includes("owner")) throw forbidden("Only the owner of this home can decide");
  if (record.approval !== "Asked") throw conflict("There is no price waiting for your answer");
  if (input.decision === "decline" && !input.note) throw unprocessable("Tell us why, so we can find another way");
  const approved = input.decision === "approve";
  await prisma.$transaction([
    prisma.maintenanceRequest.update({ where: { id: record.id }, data: { approval: approved ? "Approved" : "Declined", approvalNote: input.note ?? null, approvalAt: new Date() } }),
    prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, message: approved ? `The owner agreed to ${pesoText(Number(record.estimate))}.${input.note ? ` ${input.note}` : ""}` : `The owner did not agree. ${input.note}` } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: `maintenance.${approved ? "approve" : "decline"}`, entity: "MaintenanceRequest", entityId: record.id });
  await notifyAdmins({ type: "maintenance.decision", title: approved ? "The owner agreed to a repair" : "The owner declined a repair", message: `“${record.title}” at ${record.unit.property.name}, ${record.unit.unitNumber}.${input.note ? ` ${input.note.slice(0, 160)}` : ""}`, link: `/maintenance/${record.id}` }, user.id);
  response.json(serializeMaintenance(await loadMaintenanceFor(user, record.id), user, { detail: true }));
});

// The work is done and paid for. The owner's share comes off their next payout; tenant damage is billed to the tenant.
maintenanceRouter.post("/:id/cost", requireStaff, async (request, response) => {
  const user = currentUser(request);
  const input = z.object({ amount: z.coerce.number().positive("Enter what it cost").max(9_999_999), payer: z.enum(["owner", "tenant"]), note: z.string().trim().max(300).optional(), vendor: z.string().trim().max(120).optional() }).parse(request.body);
  const record = await loadMaintenanceFor(user, routeParam(request, "id"));
  if (record.status === "Cancelled") throw conflict("This request was cancelled");
  if (record.chargeInvoiceId || (await prisma.payoutLine.findUnique({ where: { maintenanceId: record.id } }))) throw conflict("The cost was already charged");
  if (input.payer === "tenant" && (input.note ?? "").length < 5) throw unprocessable("Say what the tenant damaged, so the bill makes sense to them");

  if (input.payer === "owner") {
    const limit = (await getFinanceSettings()).repairAutoLimit;
    if (record.approval === "Declined") throw unprocessable("The owner declined this repair. Price it again or ask them first.");
    if (record.approval === "Asked") throw unprocessable("The owner has not answered yet");
    if (input.amount > limit) {
      if (record.approval !== "Approved") throw unprocessable(`This is above ${pesoText(limit)}, so the owner must agree first. Price the job to ask them.`);
      if (input.amount > Number(record.estimate ?? 0) * 1.1) throw unprocessable(`The owner agreed to ${pesoText(Number(record.estimate))}. This is more than 10% above it, so ask them again.`);
    }
  }

  let invoiceId: string | null = null;
  if (input.payer === "tenant") {
    const invoice = await createInvoice({
      tenancyId: record.tenancyId,
      tenantId: record.tenancy.tenantId,
      period: null,
      title: `Repair: ${record.title}`.slice(0, 160),
      dueDate: new Date(todayOnly().getTime() + 7 * 86_400_000),
      items: [{ kind: "service", label: input.note ?? record.title, amount: input.amount }],
      createdById: user.id,
    });
    invoiceId = invoice.id;
    await tellTenantAboutInvoice(invoice);
  }
  await prisma.$transaction([
    prisma.maintenanceRequest.update({ where: { id: record.id }, data: { cost: input.amount, payer: input.payer, costNote: input.note ?? null, costAt: new Date(), chargeInvoiceId: invoiceId, ...(input.vendor ? { vendor: input.vendor } : {}) } }),
    prisma.maintenanceComment.create({ data: { requestId: record.id, authorId: user.id, message: input.payer === "tenant" ? `The repair cost ${pesoText(input.amount)}. It was billed to the tenant.` : `The repair cost ${pesoText(input.amount)}. It will be taken off the owner's next payout.` } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: "maintenance.cost", entity: "MaintenanceRequest", entityId: record.id, after: { amount: input.amount, payer: input.payer } });
  if (input.payer === "owner") await notifyUser({ userId: record.unit.property.ownerId, type: "maintenance.update", title: "A repair cost was recorded", message: `“${record.title}” cost ${pesoText(input.amount)}. It is taken off your next payout and listed on the statement.`, link: `/maintenance/${record.id}` });
  response.json(serializeMaintenance(await loadMaintenanceFor(user, record.id), user, { detail: true }));
});

export default maintenanceRouter;
