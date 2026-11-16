import type { FileAsset, OwnershipTransfer, Prisma, Property, User } from "@prisma/client";
import { env } from "../config/env.js";
import { writeAudit } from "../lib/audit.js";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { formatPropertyCode, formatUserCode } from "../lib/formatCode.js";
import { prisma } from "../lib/prisma.js";
import { isStaff, isSuperAdmin, type AuthUser } from "../middleware/auth.js";
import { grantRole, revokeRole } from "./accounts.js";
import { serializeFile } from "./files.js";
import { notifyAdmins, notifyUser } from "./notifications.js";

// Ownership transfer: a handover (the owner gives a property to someone) or a claim (someone applies to take it over).
//
//   AwaitingResponse  the other side has to answer (the new owner for a handover, the current owner for a claim)
//   InReview          both sides agree, an admin checks the proof
//   OnHold            approved; nothing changes until the hold ends, so the current owner can still object
//   Completed         the property now belongs to the new owner
//   Declined / Rejected / Cancelled   ended without a change
export const OPEN_STATUSES = ["AwaitingResponse", "InReview", "OnHold"] as const;
export const MAX_TRANSFER_DOCUMENTS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const person = { select: { id: true, userNumber: true, fullName: true, email: true } } as const;

export const transferInclude = {
  property: { select: { id: true, propertyNumber: true, name: true, kind: true, city: true, ownerId: true, listingStatus: true } },
  initiatedBy: person,
  fromOwner: person,
  toUser: person,
  reviewedBy: person,
  files: true,
} satisfies Prisma.OwnershipTransferInclude;

export type TransferRecord = Prisma.OwnershipTransferGetPayload<{ include: typeof transferInclude }>;

const present = (user: Pick<User, "id" | "userNumber" | "fullName" | "email">) => ({ id: user.id, userId: formatUserCode(user.userNumber), fullName: user.fullName, email: user.email });

export const isParty = (user: Pick<AuthUser, "id">, transfer: Pick<OwnershipTransfer, "fromOwnerId" | "toUserId" | "initiatedById">) =>
  user.id === transfer.fromOwnerId || user.id === transfer.toUserId || user.id === transfer.initiatedById;

// The person who has to answer while the transfer is waiting.
export const responderId = (transfer: Pick<OwnershipTransfer, "kind" | "fromOwnerId" | "toUserId">) => (transfer.kind === "handover" ? transfer.toUserId : transfer.fromOwnerId);

export const isOpen = (status: string) => (OPEN_STATUSES as readonly string[]).includes(status);

// A claim the current owner has not answered by the deadline can be decided by an admin.
export const isOverdue = (transfer: Pick<OwnershipTransfer, "kind" | "status" | "responseDeadline">) =>
  transfer.kind === "claim" && transfer.status === "AwaitingResponse" && !!transfer.responseDeadline && transfer.responseDeadline.getTime() < Date.now();

// What the viewer can do right now, so the screen only offers real actions.
export function allowedActions(user: AuthUser, transfer: TransferRecord): string[] {
  const actions: string[] = [];
  const staff = isStaff(user);
  const party = isParty(user, transfer);
  if (transfer.status === "AwaitingResponse" && responderId(transfer) === user.id) actions.push("respond");
  if ((transfer.status === "AwaitingResponse" || transfer.status === "InReview") && (transfer.initiatedById === user.id || staff)) actions.push("upload");
  if (isOpen(transfer.status) && (transfer.initiatedById === user.id || staff) && !(staff && party && transfer.initiatedById !== user.id)) actions.push("cancel");
  if (transfer.status === "OnHold" && transfer.fromOwnerId === user.id) actions.push("object");
  if (staff && !party && (transfer.status === "InReview" || isOverdue(transfer))) {
    if (transfer.property.kind !== "building" || isSuperAdmin(user)) actions.push("approve");
    actions.push("reject");
  }
  if (isSuperAdmin(user) && !party && transfer.status === "OnHold") actions.push("complete");
  return actions;
}

export function serializeTransfer(transfer: TransferRecord, user: AuthUser, extra: { activeTenancies?: number; units?: number } = {}) {
  const staff = isStaff(user);
  const canSeeFiles = staff || isParty(user, transfer);
  return {
    id: transfer.id,
    kind: transfer.kind,
    status: transfer.status,
    overdue: isOverdue(transfer),
    property: { id: transfer.property.id, code: formatPropertyCode(transfer.property.propertyNumber), name: transfer.property.name, kind: transfer.property.kind, city: transfer.property.city },
    initiatedBy: present(transfer.initiatedBy),
    fromOwner: present(transfer.fromOwner),
    toUser: present(transfer.toUser),
    message: transfer.message,
    acceptsTenancies: transfer.acceptsTenancies,
    responseNote: transfer.responseNote,
    respondedAt: transfer.respondedAt,
    responseDeadline: transfer.responseDeadline,
    reviewedBy: transfer.reviewedBy ? present(transfer.reviewedBy) : null,
    reviewedAt: transfer.reviewedAt,
    decisionNote: transfer.decisionNote,
    objectionNote: transfer.objectionNote,
    effectiveAt: transfer.effectiveAt,
    completedAt: transfer.completedAt,
    requiresSuperAdmin: transfer.property.kind === "building",
    documents: canSeeFiles ? transfer.files.filter((file: FileAsset) => file.kind === "transfer_document").map(serializeFile) : [],
    ...(extra.activeTenancies !== undefined ? { activeTenancies: extra.activeTenancies } : {}),
    ...(extra.units !== undefined ? { units: extra.units } : {}),
    actions: allowedActions(user, transfer),
    createdAt: transfer.createdAt,
    updatedAt: transfer.updatedAt,
  };
}

// Anyone outside the transfer gets "not found", so ids cannot be probed.
export async function loadTransferFor(user: AuthUser, transferId: string): Promise<TransferRecord> {
  const transfer = await prisma.ownershipTransfer.findUnique({ where: { id: transferId }, include: transferInclude });
  if (!transfer || (!isStaff(user) && !isParty(user, transfer))) throw notFound("Transfer not found");
  return transfer;
}

export async function countTransferDocuments(transferId: string): Promise<number> {
  return prisma.fileAsset.count({ where: { transferId, kind: "transfer_document" } });
}

export async function assertPropertyCanBeTransferred(property: Pick<Property, "id" | "approvalStatus" | "listingStatus">) {
  if (property.approvalStatus !== "Approved" || property.listingStatus === "Archived") throw conflict("Only an approved property that is not archived can change owner");
  const open = await prisma.ownershipTransfer.findFirst({ where: { propertyId: property.id, status: { in: [...OPEN_STATUSES] } } });
  if (open) throw conflict("This property already has an ownership transfer in progress");
}

export const transferLink = (transferId: string) => `/transfers/${transferId}`;

// One simple email for every step; the wording comes from the title and message.
export const transferEmail = (headline: string, details: string) => ({ template: "transfer_update", variables: { headline, details } });

export async function tellAbout(transfer: Pick<OwnershipTransfer, "id">, userIds: Array<string | null | undefined>, title: string, message: string) {
  const unique = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  await Promise.all(unique.map((userId) => notifyUser({ userId, type: "transfer.update", title, message, link: transferLink(transfer.id), email: transferEmail(title, message) })));
}

export const holdEnds = () => new Date(Date.now() + env.TRANSFER_HOLD_DAYS * DAY_MS);
export const responseDeadline = () => new Date(Date.now() + env.TRANSFER_RESPONSE_DAYS * DAY_MS);

export async function notifyAdminsOfReview(transfer: TransferRecord) {
  await notifyAdmins(
    {
      type: "transfer.review",
      title: "Ownership transfer to review",
      message: `${transfer.property.name}: ${transfer.fromOwner.fullName} to ${transfer.toUser.fullName}.`,
      link: "/admin/transfers",
    },
    // Admins who are part of the transfer are not asked to review it.
    undefined
  );
}

// Makes the transfer final. Runs when the hold has ended, or at once when a super admin completes it.
export async function completeTransfer(transferId: string, actorId?: string): Promise<boolean> {
  const done = await prisma.$transaction(async (tx) => {
    const transfer = await tx.ownershipTransfer.findUnique({ where: { id: transferId }, include: { property: true } });
    if (!transfer || transfer.status !== "OnHold") return null;

    // Something changed while the transfer waited, so it cannot go ahead.
    if (transfer.property.ownerId !== transfer.fromOwnerId || transfer.property.listingStatus === "Archived") {
      await tx.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "Cancelled", decisionNote: "The property changed while the transfer was on hold" } });
      return { cancelled: true as const, transfer };
    }

    const now = new Date();
    await tx.property.update({ where: { id: transfer.propertyId }, data: { ownerId: transfer.toUserId } });
    await tx.ownershipHistory.create({ data: { propertyId: transfer.propertyId, fromUserId: transfer.fromOwnerId, toUserId: transfer.toUserId, transferId: transfer.id, effectiveAt: now } });
    await tx.ownershipTransfer.update({ where: { id: transfer.id }, data: { status: "Completed", completedAt: now } });
    await grantRole(tx, transfer.toUserId, "owner");
    const stillOwns = await tx.property.count({ where: { ownerId: transfer.fromOwnerId, listingStatus: { not: "Archived" } } });
    if (stillOwns === 0) await revokeRole(tx, transfer.fromOwnerId, "owner");
    return { cancelled: false as const, transfer };
  });
  if (!done) return false;

  const { transfer, cancelled } = done;
  if (cancelled) {
    await tellAbout(transfer, [transfer.fromOwnerId, transfer.toUserId], "Ownership transfer cancelled", `The transfer of ${transfer.property.name} was cancelled because the property changed while it was on hold.`);
    return false;
  }

  await writeAudit({ actorId: actorId ?? null, action: "transfer.complete", entity: "OwnershipTransfer", entityId: transfer.id, after: { propertyId: transfer.propertyId, to: transfer.toUserId } });
  await tellAbout(transfer, [transfer.fromOwnerId], "Ownership transferred", `${transfer.property.name} now belongs to a new owner. You no longer manage it, and your records of it stay available.`);
  await tellAbout(transfer, [transfer.toUserId], "You are now the owner", `${transfer.property.name} is now yours to manage. Existing tenants and requests continue as they were.`);

  const tenants = await prisma.tenancy.findMany({ where: { status: "Active", unit: { propertyId: transfer.propertyId } }, select: { tenantId: true } });
  await Promise.all(
    [...new Set(tenants.map((row) => row.tenantId))].map((tenantId) =>
      notifyUser({ userId: tenantId, type: "property.new_owner", title: "Your home has a new owner", message: `${transfer.property.name} changed owner. Your tenancy and its terms stay the same.`, link: "/my-rentals" })
    )
  );
  return true;
}

// Called from the background job: finishes every transfer whose hold has ended.
export async function completeDueTransfers(): Promise<number> {
  const due = await prisma.ownershipTransfer.findMany({ where: { status: "OnHold", effectiveAt: { lte: new Date() } }, select: { id: true } });
  let completed = 0;
  for (const item of due) if (await completeTransfer(item.id)) completed += 1;
  return completed;
}

export function assertNotParty(user: AuthUser, transfer: Pick<OwnershipTransfer, "fromOwnerId" | "toUserId" | "initiatedById">) {
  if (isParty(user, transfer)) throw forbidden("You are part of this transfer, so another admin must review it");
}
