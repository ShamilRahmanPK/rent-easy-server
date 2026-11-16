import { Router } from "express";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { emailField } from "../../lib/validation.js";
import { currentUser, isStaff, isSuperAdmin, requireAuth, requireVerifiedEmail } from "../../middleware/auth.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { documentUpload } from "../../middleware/upload.js";
import { assertIdentityComplete } from "../../services/accounts.js";
import { removeStoredFiles, serializeFile, storePrivateFile } from "../../services/files.js";
import {
  MAX_TRANSFER_DOCUMENTS,
  assertNotParty,
  assertPropertyCanBeTransferred,
  completeTransfer,
  countTransferDocuments,
  holdEnds,
  isOpen,
  isOverdue,
  isParty,
  loadTransferFor,
  notifyAdminsOfReview,
  responderId,
  responseDeadline,
  serializeTransfer,
  tellAbout,
  transferInclude,
} from "../../services/transfers.js";

// Mounted at /api. Authentication is added per route.
const transfersRouter = Router();

const handoverSchema = z.object({ toEmail: emailField, message: z.string().trim().max(1000).nullable().optional() });
const claimSchema = z.object({
  message: z.string().trim().min(10, "Tell the owner and the review team why you are the rightful owner (at least 10 characters)").max(1000),
  acceptsTenancies: z.literal(true, { error: "Confirm that you accept the existing tenants, leases and deposits" }),
});
const respondSchema = z.object({ action: z.enum(["accept", "decline"]), note: z.string().trim().max(1000).nullable().optional(), acceptsTenancies: z.boolean().optional() });
const reviewSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), note: z.string().trim().max(1000).nullable().optional() }),
  z.object({ action: z.literal("reject"), note: z.string().trim().min(5, "Explain the reason in at least 5 characters").max(1000) }),
]);
const noteSchema = z.object({ note: z.string().trim().min(5, "Say why in at least 5 characters").max(1000) });
const listSchema = paginationSchema.extend({
  status: z.enum(["AwaitingResponse", "InReview", "OnHold", "Completed", "Declined", "Rejected", "Cancelled"]).optional(),
  queue: z.enum(["review"]).optional(),
});

async function loadProperty(propertyId: string) {
  const property = await prisma.property.findUnique({ where: { id: propertyId } });
  if (!property) throw notFound("Property not found");
  return property;
}

async function withExtras(transfer: Awaited<ReturnType<typeof loadTransferFor>>, user: ReturnType<typeof currentUser>) {
  const [activeTenancies, units] = await Promise.all([
    prisma.tenancy.count({ where: { status: "Active", unit: { propertyId: transfer.propertyId } } }),
    prisma.unit.count({ where: { propertyId: transfer.propertyId } }),
  ]);
  return serializeTransfer(transfer, user, { activeTenancies, units });
}

async function createTransfer(data: Prisma.OwnershipTransferUncheckedCreateInput) {
  try {
    return await prisma.ownershipTransfer.create({ data, include: transferInclude });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw conflict("This property already has an ownership transfer in progress");
    throw error;
  }
}

// ───────────── Start a transfer ─────────────

// The owner gives the property to another registered, verified person.
transfersRouter.post("/properties/:id/transfers", requireAuth, requireVerifiedEmail, async (request, response) => {
  const user = currentUser(request);
  const input = handoverSchema.parse(request.body);
  const property = await loadProperty(routeParam(request, "id"));
  if (property.ownerId !== user.id) throw notFound("Property not found");
  await assertPropertyCanBeTransferred(property);

  const owner = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  assertIdentityComplete(owner, "Your");
  const target = await prisma.user.findUnique({ where: { email: input.toEmail } });
  if (!target) throw notFound("Nobody has a RentEasy account with that email. Ask them to register first");
  if (target.id === user.id) throw badRequest("You already own this property");
  if (target.status !== "Active" || !target.emailVerified) throw conflict("The new owner's account is not active or their email is not verified");
  assertIdentityComplete(target, "The new owner's");

  const created = await createTransfer({ propertyId: property.id, kind: "handover", initiatedById: user.id, fromOwnerId: user.id, toUserId: target.id, message: input.message ?? null });
  await writeAudit({ request, actorId: user.id, action: "transfer.create", entity: "OwnershipTransfer", entityId: created.id, after: { kind: "handover", propertyId: property.id } });
  await tellAbout(created, [target.id], "Someone wants to hand you a property", `${user.fullName} wants to transfer ${property.name} to you. Open the request to accept or decline.`);
  response.status(201).json(await withExtras(created, user));
});

// Someone else applies to take the property over. The owner has a set time to answer.
transfersRouter.post("/properties/:id/claims", requireAuth, requireVerifiedEmail, async (request, response) => {
  const user = currentUser(request);
  const input = claimSchema.parse(request.body);
  const property = await loadProperty(routeParam(request, "id"));
  if (property.approvalStatus !== "Approved" || property.listingStatus === "Archived") throw notFound("Property not found");
  if (property.ownerId === user.id) throw badRequest("You already own this property");
  await assertPropertyCanBeTransferred(property);

  assertIdentityComplete(await prisma.user.findUniqueOrThrow({ where: { id: user.id } }), "Your");
  const created = await createTransfer({
    propertyId: property.id,
    kind: "claim",
    initiatedById: user.id,
    fromOwnerId: property.ownerId,
    toUserId: user.id,
    message: input.message,
    acceptsTenancies: true,
    responseDeadline: responseDeadline(),
  });
  await writeAudit({ request, actorId: user.id, action: "transfer.create", entity: "OwnershipTransfer", entityId: created.id, after: { kind: "claim", propertyId: property.id } });
  await tellAbout(created, [property.ownerId], "Someone claims your property", `${user.fullName} applied to take over ${property.name}. Open the request to respond.`);
  response.status(201).json(await withExtras(created, user));
});

// ───────────── Read ─────────────

transfersRouter.get("/transfers", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, status, queue } = listSchema.parse(request.query);

  const where: Prisma.OwnershipTransferWhereInput = {
    ...(isStaff(user) ? {} : { OR: [{ fromOwnerId: user.id }, { toUserId: user.id }, { initiatedById: user.id }] }),
    ...(status ? { status } : {}),
    ...(queue === "review" ? { OR: [{ status: "InReview" }, { kind: "claim", status: "AwaitingResponse", responseDeadline: { lt: new Date() } }] } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.ownershipTransfer.count({ where }),
    prisma.ownershipTransfer.findMany({ where, include: transferInclude, orderBy: { createdAt: "desc" }, ...pageWindow(page, pageSize) }),
  ]);
  response.json(pageResult(rows.map((row) => serializeTransfer(row, user)), total, page, pageSize));
});

transfersRouter.get("/transfers/:id", requireAuth, async (request, response) => {
  const user = currentUser(request);
  response.json(await withExtras(await loadTransferFor(user, routeParam(request, "id")), user));
});

// Who owned a property before. Visible to the current owner and to staff.
transfersRouter.get("/properties/:id/ownership-history", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const property = await loadProperty(routeParam(request, "id"));
  if (!isStaff(user) && property.ownerId !== user.id) throw notFound("Property not found");
  const rows = await prisma.ownershipHistory.findMany({
    where: { propertyId: property.id },
    include: { fromUser: { select: { fullName: true, email: true } }, toUser: { select: { fullName: true, email: true } } },
    orderBy: { effectiveAt: "desc" },
  });
  response.json(rows.map((row) => ({ id: row.id, effectiveAt: row.effectiveAt, from: row.fromUser, to: row.toUser, transferId: row.transferId })));
});

// ───────────── Proof ─────────────

transfersRouter.post("/transfers/:id/documents", requireAuth, uploadLimiter, documentUpload(MAX_TRANSFER_DOCUMENTS, 10).array("documents", MAX_TRANSFER_DOCUMENTS), async (request, response) => {
  const user = currentUser(request);
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  if (transfer.initiatedById !== user.id && !isStaff(user)) throw forbidden("Only the person who started the transfer can add proof");
  if (transfer.status !== "AwaitingResponse" && transfer.status !== "InReview") throw conflict("Proof can only be added while the transfer is open for review");

  const files = (request.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) throw badRequest('Attach files in the "documents" field');
  const existing = await countTransferDocuments(transfer.id);
  if (existing + files.length > MAX_TRANSFER_DOCUMENTS) throw unprocessable(`At most ${MAX_TRANSFER_DOCUMENTS} documents are allowed (there are ${existing})`);

  const created = [];
  const stored: string[] = [];
  try {
    for (const file of files) {
      const saved = await storePrivateFile(file, `transfers/${transfer.id}`);
      stored.push(saved.storagePath);
      created.push(await prisma.fileAsset.create({ data: { kind: "transfer_document", isPrivate: true, transferId: transfer.id, storagePath: saved.storagePath, sizeBytes: saved.sizeBytes, mimeType: saved.mimeType, originalName: file.originalname } }));
    }
  } catch (error) {
    await removeStoredFiles(...stored);
    await prisma.fileAsset.deleteMany({ where: { id: { in: created.map((item) => item.id) } } });
    throw error;
  }
  await writeAudit({ request, actorId: user.id, action: "transfer.add_documents", entity: "OwnershipTransfer", entityId: transfer.id, after: { count: created.length } });
  response.status(201).json(created.map(serializeFile));
});

// ───────────── The other side answers ─────────────

transfersRouter.post("/transfers/:id/respond", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const input = respondSchema.parse(request.body);
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  if (transfer.status !== "AwaitingResponse") throw conflict("This transfer is not waiting for an answer");
  if (responderId(transfer) !== user.id) throw forbidden("Only the other person can answer this transfer");

  const now = new Date();
  if (input.action === "decline") {
    await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "Declined", responseNote: input.note ?? null, respondedAt: now } });
    await writeAudit({ request, actorId: user.id, action: "transfer.decline", entity: "OwnershipTransfer", entityId: transfer.id });
    await tellAbout(transfer, [transfer.initiatedById], "Transfer declined", `${user.fullName} declined the transfer of ${transfer.property.name}.${input.note ? ` Note: ${input.note}` : ""}`);
    return response.json(await withExtras(await loadTransferFor(user, transfer.id), user));
  }

  // A new owner takes the tenants, leases and deposits as they are; that must be said out loud.
  if (transfer.kind === "handover" && input.acceptsTenancies !== true) throw unprocessable("Confirm that you accept the existing tenants, leases and deposits");
  if ((await countTransferDocuments(transfer.id)) === 0) throw conflict("No proof has been uploaded yet. The person who started the transfer must add the deed of sale, title or similar document first");

  await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "InReview", acceptsTenancies: true, responseNote: input.note ?? null, respondedAt: now } });
  await writeAudit({ request, actorId: user.id, action: "transfer.accept", entity: "OwnershipTransfer", entityId: transfer.id });
  const updated = await loadTransferFor(user, transfer.id);
  await tellAbout(updated, [transfer.initiatedById], "Transfer accepted", `${user.fullName} accepted. The review team will now check the documents.`);
  await notifyAdminsOfReview(updated);
  response.json(await withExtras(updated, user));
});

// ───────────── Staff decides ─────────────

transfersRouter.post("/transfers/:id/review", requireAuth, async (request, response) => {
  const user = currentUser(request);
  if (!isStaff(user)) throw forbidden("Only an admin can review a transfer");
  const input = reviewSchema.parse(request.body);
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  assertNotParty(user, transfer);
  if (transfer.status !== "InReview" && !isOverdue(transfer)) throw conflict("This transfer is not ready for review");

  const now = new Date();
  if (input.action === "reject") {
    await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "Rejected", reviewedById: user.id, reviewedAt: now, decisionNote: input.note } });
    await writeAudit({ request, actorId: user.id, action: "transfer.reject", entity: "OwnershipTransfer", entityId: transfer.id, after: { note: input.note } });
    await tellAbout(transfer, [transfer.fromOwnerId, transfer.toUserId], "Transfer not approved", `The transfer of ${transfer.property.name} was not approved. Reason: ${input.note}`);
    return response.json(await withExtras(await loadTransferFor(user, transfer.id), user));
  }

  // The whole building changes hands only with a super admin's approval.
  if (transfer.property.kind === "building" && !isSuperAdmin(user)) throw forbidden("Transfers of a whole building must be approved by a super admin");
  if ((await countTransferDocuments(transfer.id)) === 0) throw conflict("There are no documents to check. Ask for the deed of sale or title first");

  const property = await prisma.property.findUniqueOrThrow({ where: { id: transfer.propertyId } });
  if (property.ownerId !== transfer.fromOwnerId) throw conflict("The owner of this property has changed since the transfer started");
  const newOwner = await prisma.user.findUniqueOrThrow({ where: { id: transfer.toUserId } });
  if (newOwner.status !== "Active" || !newOwner.emailVerified) throw conflict("The new owner's account is not active or their email is not verified");
  assertIdentityComplete(newOwner, "The new owner's");

  const effectiveAt = holdEnds();
  await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "OnHold", reviewedById: user.id, reviewedAt: now, decisionNote: input.note ?? null, effectiveAt, respondedAt: transfer.respondedAt ?? now } });
  await writeAudit({ request, actorId: user.id, action: "transfer.approve", entity: "OwnershipTransfer", entityId: transfer.id, after: { effectiveAt } });
  const day = effectiveAt.toISOString().slice(0, 10);
  await tellAbout(transfer, [transfer.fromOwnerId, transfer.toUserId], "Transfer approved", `The transfer of ${transfer.property.name} is approved and takes effect on ${day}. Until then the current owner can still object.`);
  response.json(await withExtras(await loadTransferFor(user, transfer.id), user));
});

// A super admin can finish an approved transfer without waiting for the hold to end.
transfersRouter.post("/transfers/:id/complete", requireAuth, async (request, response) => {
  const user = currentUser(request);
  if (!isSuperAdmin(user)) throw forbidden("Only a super admin can complete a transfer early");
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  assertNotParty(user, transfer);
  if (transfer.status !== "OnHold") throw conflict("Only an approved transfer that is on hold can be completed");
  if (!(await completeTransfer(transfer.id, user.id))) throw conflict("The transfer could not be completed");
  response.json(await withExtras(await loadTransferFor(user, transfer.id), user));
});

// ───────────── Cancel or object ─────────────

transfersRouter.post("/transfers/:id/cancel", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  if (!isOpen(transfer.status)) throw conflict("This transfer is already finished");
  const staffNotInvolved = isStaff(user) && !isParty(user, transfer);
  if (transfer.initiatedById !== user.id && !staffNotInvolved) throw forbidden("Only the person who started the transfer, or an admin, can cancel it");

  await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "Cancelled" } });
  await writeAudit({ request, actorId: user.id, action: "transfer.cancel", entity: "OwnershipTransfer", entityId: transfer.id });
  await tellAbout(transfer, [transfer.fromOwnerId, transfer.toUserId, transfer.initiatedById], "Transfer cancelled", `The transfer of ${transfer.property.name} was cancelled.`);
  response.json(await withExtras(await loadTransferFor(user, transfer.id), user));
});

// While an approved transfer is on hold, the current owner can say it is wrong. It goes back to the review team.
transfersRouter.post("/transfers/:id/object", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const { note } = noteSchema.parse(request.body);
  const transfer = await loadTransferFor(user, routeParam(request, "id"));
  if (transfer.status !== "OnHold") throw conflict("You can only object while an approved transfer is on hold");
  if (transfer.fromOwnerId !== user.id) throw forbidden("Only the current owner can object");

  await prisma.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "InReview", objectionNote: note, effectiveAt: null, reviewedById: null, reviewedAt: null } });
  await writeAudit({ request, actorId: user.id, action: "transfer.object", entity: "OwnershipTransfer", entityId: transfer.id, after: { note } });
  const updated = await loadTransferFor(user, transfer.id);
  await notifyAdminsOfReview(updated);
  await tellAbout(updated, [transfer.toUserId], "The current owner objected", `The transfer of ${transfer.property.name} is back in review.`);
  response.json(await withExtras(updated, user));
});

export default transfersRouter;
