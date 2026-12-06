import { Router } from "express";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { currentUser, isAccountant, isStaff, requireAuth, type AuthUser } from "../../middleware/auth.js";
import { removeStoredFiles, resolveStoredPath, serializeFile } from "../../services/files.js";
import { MIN_PROPERTY_PHOTOS } from "../../services/propertyAccess.js";

const filesRouter = Router();
filesRouter.use(requireAuth);

async function loadAccessibleFile(user: AuthUser, fileId: string) {
  const asset = await prisma.fileAsset.findUnique({
    where: { id: fileId },
    include: { caseMessage: { select: { thread: true, case: { select: { userId: true, offeredAt: true, unit: { select: { property: { select: { ownerId: true } } } } } } } }, payment: { select: { case: { select: { userId: true } } } }, maintenance: { select: { reportedById: true, tenancy: { select: { tenantId: true } }, unit: { select: { property: { select: { ownerId: true } } } } } }, transfer: { select: { fromOwnerId: true, toUserId: true, initiatedById: true } }, property: { select: { ownerId: true, submittedAt: true, approvalStatus: true, listingStatus: true } }, unit: { select: { property: { select: { ownerId: true, approvalStatus: true, listingStatus: true } } } } },
  });
  if (!asset) throw notFound("File not found");

  // Proof for an ownership transfer is visible to the people in the transfer and to staff.
  if (asset.transfer) {
    const party = [asset.transfer.fromOwnerId, asset.transfer.toUserId, asset.transfer.initiatedById].includes(user.id);
    if (!isStaff(user) && !party) throw notFound("File not found");
    return asset;
  }

  // Files in a rental case: the renter and the team see the renter's conversation, the owner and the team see the owner's.
  if (asset.caseMessage) {
    const { thread, case: rentalCase } = asset.caseMessage;
    const allowed = thread === "renter" ? rentalCase.userId === user.id : thread === "owner" ? Boolean(rentalCase.offeredAt) && rentalCase.unit.property.ownerId === user.id : false;
    if (!isStaff(user) && !allowed) throw notFound("File not found");
    return asset;
  }
  // A receipt is for the renter who paid and the team.
  if (asset.payment) {
    if (!isStaff(user) && !isAccountant(user) && asset.payment.case.userId !== user.id) throw notFound("File not found");
    return asset;
  }
  // Photos of a problem are for the tenant, the owner of the home and the team.
  if (asset.maintenance) {
    const people = [asset.maintenance.reportedById, asset.maintenance.tenancy.tenantId, asset.maintenance.unit.property.ownerId];
    if (!isStaff(user) && !people.includes(user.id)) throw notFound("File not found");
    return asset;
  }

  const ownerId = asset.property?.ownerId ?? asset.unit?.property.ownerId ?? asset.userId;
  if (!isStaff(user) && ownerId !== user.id) throw notFound("File not found");
  return asset;
}

filesRouter.get("/:id/download", async (request, response) => {
  const asset = await loadAccessibleFile(currentUser(request), routeParam(request, "id"));
  response.setHeader("Cache-Control", "private, no-store");
  response.download(resolveStoredPath(asset.storagePath), asset.originalName);
});

filesRouter.patch("/:id/cover", async (request, response) => {
  const user = currentUser(request);
  const asset = await loadAccessibleFile(user, routeParam(request, "id"));
  if (asset.kind !== "property_photo" && asset.kind !== "unit_photo") throw badRequest("Only photos can be the cover");

  const scope = asset.propertyId ? { propertyId: asset.propertyId } : { unitId: asset.unitId };
  await prisma.$transaction([
    prisma.fileAsset.updateMany({ where: { ...scope, kind: asset.kind }, data: { isCover: false } }),
    prisma.fileAsset.update({ where: { id: asset.id }, data: { isCover: true } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: "file.set_cover", entity: "FileAsset", entityId: asset.id });
  response.json(serializeFile(await prisma.fileAsset.findUniqueOrThrow({ where: { id: asset.id } })));
});

filesRouter.delete("/:id", async (request, response) => {
  const user = currentUser(request);
  const asset = await loadAccessibleFile(user, routeParam(request, "id"));
  if (asset.kind === "avatar" || asset.kind === "id_document") throw badRequest("Upload a new file to replace this one");
  if (asset.kind === "transfer_document") throw badRequest("Proof for an ownership transfer cannot be deleted");
  if (asset.kind === "maintenance_photo") throw badRequest("Photos on a maintenance request stay with it");
  if (asset.kind === "case_file" || asset.kind === "payment_receipt") throw badRequest("Files on a rental case stay with it");

  const siblingScope = asset.propertyId ? { propertyId: asset.propertyId } : { unitId: asset.unitId };
  const siblings = await prisma.fileAsset.count({ where: { ...siblingScope, kind: asset.kind, id: { not: asset.id } } });

  if (asset.kind === "property_photo" && asset.property?.submittedAt && siblings < MIN_PROPERTY_PHOTOS) {
    throw conflict(`A submitted property needs at least ${MIN_PROPERTY_PHOTOS} photos`);
  }
  if (asset.kind === "ownership_document" && asset.property?.submittedAt && siblings === 0) {
    throw conflict("A submitted property needs at least one ownership document");
  }
  if (asset.kind === "unit_photo" && asset.unit?.property.listingStatus === "Listed" && siblings === 0) {
    throw conflict("A listed unit needs at least one photo");
  }

  await prisma.fileAsset.delete({ where: { id: asset.id } });
  await removeStoredFiles(asset.storagePath, asset.thumbPath);

  // If the cover was removed, the next photo becomes the cover.
  if (asset.isCover) {
    const next = await prisma.fileAsset.findFirst({ where: { ...siblingScope, kind: asset.kind }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
    if (next) await prisma.fileAsset.update({ where: { id: next.id }, data: { isCover: true } });
  }
  await writeAudit({ request, actorId: user.id, action: "file.delete", entity: "FileAsset", entityId: asset.id, before: { kind: asset.kind } });
  response.json({ ok: true });
});

export default filesRouter;
