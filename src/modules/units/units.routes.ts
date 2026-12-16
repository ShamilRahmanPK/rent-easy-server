import { Router } from "express";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, unprocessable } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { serializeUnit } from "../../lib/propertySerializers.js";
import { unitFields, toUnitData } from "./unit.schema.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { imageUpload } from "../../middleware/upload.js";
import { removeStoredFiles, serializeFile, storeImage } from "../../services/files.js";
import { notifyUser } from "../../services/notifications.js";
import { notifyPriceDrop } from "../../services/savedAlerts.js";
import { getCurrency } from "../../services/settings.js";
import { MAX_UNIT_PHOTOS, loadManageableProperty, loadManageableUnit } from "../../services/propertyAccess.js";
import { assertUnitFitsProperty, countOtherUnits } from "../../services/unitRules.js";
import { packList } from "../../lib/listColumn.js";
import { toDateOnly } from "../../lib/validation.js";

// Mounted at /api. Authentication is added per route so public routes mounted later are not affected.
const unitsRouter = Router();

const createUnitSchema = unitFields;
const updateUnitSchema = unitFields.partial().strict();
const statusSchema = z.object({ status: z.enum(["Vacant", "UnderMaintenance"]) });

async function assertUnitNumberFree(propertyId: string, unitNumber: string, exceptUnitId?: string) {
  const clash = await prisma.unit.findFirst({
    where: { propertyId, unitNumber: { equals: unitNumber }, ...(exceptUnitId ? { id: { not: exceptUnitId } } : {}) },
  });
  if (clash) throw conflict(`Unit "${unitNumber}" already exists in this property`);
}

unitsRouter.post("/properties/:propertyId/units", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const property = await loadManageableProperty(user, routeParam(request, "propertyId"));
  if (property.listingStatus === "Archived") throw conflict("This property is archived");

  const input = createUnitSchema.parse(request.body);
  await assertUnitNumberFree(property.id, input.unitNumber);
  assertUnitFitsProperty(property, input, await countOtherUnits(property.id));

  const unit = await prisma.unit.create({
    data: { ...toUnitData(input), propertyId: property.id, unitNumber: input.unitNumber, unitType: input.unitType, bedrooms: input.bedrooms, bathrooms: input.bathrooms, floorArea: input.floorArea, furnishing: input.furnishing, monthlyRent: input.monthlyRent },
    include: { files: true },
  });
  await writeAudit({ request, actorId: user.id, action: "unit.create", entity: "Unit", entityId: unit.id, after: { propertyId: property.id, unitNumber: unit.unitNumber } });
  response.status(201).json(serializeUnit(unit));
});

// Adds many units at once to a building: for every floor from..to, "perFloor" units sharing one template.
// Numbers are floor then position, so floor 3 with 4 units gives 301, 302, 303, 304 (ground floor is G01, basement B101).
const bulkSchema = z.object({
  fromFloor: z.coerce.number().int().min(-5).max(200),
  toFloor: z.coerce.number().int().min(-5).max(200),
  perFloor: z.coerce.number().int().min(1).max(50),
  prefix: z.string().trim().max(10).optional(),
  template: unitFields.omit({ unitNumber: true, floor: true }),
});

const MAX_BULK_UNITS = 300;

function bulkUnitNumber(prefix: string, floor: number, position: number): string {
  const slot = String(position).padStart(2, "0");
  const level = floor === 0 ? "G" : floor < 0 ? `B${Math.abs(floor)}` : String(floor);
  return `${prefix}${level}${slot}`;
}

unitsRouter.post("/properties/:propertyId/units/bulk", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const property = await loadManageableProperty(user, routeParam(request, "propertyId"));
  if (property.listingStatus === "Archived") throw conflict("This property is archived");
  if (property.kind !== "building") throw conflict("Adding many units at once is for whole buildings");

  const input = bulkSchema.parse(request.body);
  if (input.toFloor < input.fromFloor) throw badRequest("The last floor must not be below the first floor");
  const floors = input.toFloor - input.fromFloor + 1;
  if (floors * input.perFloor > MAX_BULK_UNITS) throw unprocessable(`At most ${MAX_BULK_UNITS} units can be added at once`);

  assertUnitFitsProperty(property, input.template, 0);
  const numbers: Array<{ unitNumber: string; floor: number }> = [];
  for (let floor = input.fromFloor; floor <= input.toFloor; floor += 1) {
    for (let position = 1; position <= input.perFloor; position += 1) numbers.push({ unitNumber: bulkUnitNumber(input.prefix ?? "", floor, position), floor });
  }
  const clashes = await prisma.unit.findMany({ where: { propertyId: property.id, unitNumber: { in: numbers.map((item) => item.unitNumber) } }, select: { unitNumber: true } });
  if (clashes.length > 0) throw conflict(`These unit numbers already exist: ${clashes.slice(0, 5).map((item) => item.unitNumber).join(", ")}${clashes.length > 5 ? "…" : ""}`);

  const { availableFrom, features, ...rest } = input.template;
  await prisma.unit.createMany({
    data: numbers.map(({ unitNumber, floor }) => ({
      ...rest,
      unitNumber,
      floor,
      propertyId: property.id,
      features: packList(features),
      availableFrom: availableFrom ? toDateOnly(availableFrom) : null,
    })),
  });
  await writeAudit({ request, actorId: user.id, action: "unit.bulk_create", entity: "Property", entityId: property.id, after: { count: numbers.length } });
  const created = await prisma.unit.findMany({ where: { propertyId: property.id, unitNumber: { in: numbers.map((item) => item.unitNumber) } }, include: { files: true }, orderBy: { unitNumber: "asc" } });
  response.status(201).json(created.map(serializeUnit));
});

unitsRouter.get("/properties/:propertyId/units", requireAuth, async (request, response) => {
  const property = await loadManageableProperty(currentUser(request), routeParam(request, "propertyId"));
  const units = await prisma.unit.findMany({ where: { propertyId: property.id }, include: { files: true }, orderBy: { unitNumber: "asc" } });
  response.json(units.map(serializeUnit));
});

unitsRouter.get("/units/:id", requireAuth, async (request, response) => {
  const unit = await loadManageableUnit(currentUser(request), routeParam(request, "id"));
  const full = await prisma.unit.findUniqueOrThrow({ where: { id: unit.id }, include: { files: true } });
  response.json(serializeUnit(full));
});

unitsRouter.patch("/units/:id", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const unit = await loadManageableUnit(user, routeParam(request, "id"));
  const changes = updateUnitSchema.parse(request.body);

  if (changes.unitNumber) await assertUnitNumberFree(unit.propertyId, changes.unitNumber, unit.id);
  // Moving a unit away from "commercial" clears its commercial use on its own.
  if (changes.unitType && changes.unitType !== "commercial" && changes.commercialUse === undefined) changes.commercialUse = null;
  assertUnitFitsProperty(
    unit.property,
    { unitType: changes.unitType ?? unit.unitType, commercialUse: changes.commercialUse !== undefined ? changes.commercialUse : unit.commercialUse },
    await countOtherUnits(unit.propertyId, unit.id)
  );

  const updated = await prisma.unit.update({ where: { id: unit.id }, data: toUnitData(changes), include: { files: true } });
  await writeAudit({ request, actorId: user.id, action: "unit.update", entity: "Unit", entityId: unit.id, after: changes });
  if (changes.monthlyRent !== undefined && Number(changes.monthlyRent) < Number(unit.monthlyRent)) {
    await notifyPriceDrop({ id: unit.id, unitNumber: updated.unitNumber, propertyName: unit.property.name }, Number(unit.monthlyRent), Number(changes.monthlyRent), await getCurrency());
  }
  if (user.id !== unit.property.ownerId) {
    await notifyUser({
      userId: unit.property.ownerId,
      type: "unit.edited",
      collapseUnread: true,
      title: "A unit was edited by an admin",
      message: `An admin updated unit ${updated.unitNumber} of ${unit.property.name}.`,
      link: `/properties/${unit.propertyId}`,
    });
  }
  response.json(serializeUnit(updated));
});

// Occupied is set only by a tenancy; owners and admins can switch between Vacant and Under maintenance.
unitsRouter.patch("/units/:id/status", requireAuth, async (request, response) => {
  // (a reserved home is released by RentEasy when the deal ends or the hold runs out)
  const user = currentUser(request);
  const unit = await loadManageableUnit(user, routeParam(request, "id"));
  const { status } = statusSchema.parse(request.body);

  if (unit.status === "Occupied") throw conflict("The unit has an active tenancy. End the tenancy first.");
  if (unit.status === "Reserved") throw conflict("This home is reserved for a renter. RentEasy releases it when the deal ends or the hold runs out");
  if (unit.status === status) throw conflict(`The unit is already ${status}`);

  const updated = await prisma.unit.update({ where: { id: unit.id }, data: { status }, include: { files: true } });
  await writeAudit({ request, actorId: user.id, action: "unit.status", entity: "Unit", entityId: unit.id, before: { status: unit.status }, after: { status } });
  response.json(serializeUnit(updated));
});

unitsRouter.delete("/units/:id", requireAuth, async (request, response) => {
  const user = currentUser(request);
  const unit = await loadManageableUnit(user, routeParam(request, "id"));

  if ((await prisma.tenancy.count({ where: { unitId: unit.id } })) > 0) {
    throw conflict("This unit has tenancy history and cannot be deleted. Set it to Under maintenance instead.");
  }

  const files = await prisma.fileAsset.findMany({ where: { unitId: unit.id } });
  await prisma.unit.delete({ where: { id: unit.id } });
  await removeStoredFiles(...files.flatMap((file) => [file.storagePath, file.thumbPath]));
  await writeAudit({ request, actorId: user.id, action: "unit.delete", entity: "Unit", entityId: unit.id, before: { unitNumber: unit.unitNumber } });
  response.json({ ok: true });
});

unitsRouter.post("/units/:id/photos", requireAuth, uploadLimiter, imageUpload(MAX_UNIT_PHOTOS, 5).array("photos", MAX_UNIT_PHOTOS), async (request, response) => {
  const user = currentUser(request);
  const unit = await loadManageableUnit(user, routeParam(request, "id"));
  const files = (request.files as Express.Multer.File[] | undefined) ?? [];
  if (files.length === 0) throw badRequest('Attach images in the "photos" field');

  const existing = await prisma.fileAsset.count({ where: { unitId: unit.id, kind: "unit_photo" } });
  if (existing + files.length > MAX_UNIT_PHOTOS) throw unprocessable(`A unit can have at most ${MAX_UNIT_PHOTOS} photos (it has ${existing})`);

  const created = [];
  for (const [index, file] of files.entries()) {
    const stored = await storeImage(file, `units/${unit.id}`);
    created.push(
      await prisma.fileAsset.create({
        data: {
          kind: "unit_photo",
          unitId: unit.id,
          storagePath: stored.storagePath,
          thumbPath: stored.thumbPath,
          sizeBytes: stored.sizeBytes,
          originalName: file.originalname,
          mimeType: "image/webp",
          isCover: existing === 0 && index === 0,
          sortOrder: existing + index,
        },
      })
    );
  }
  await writeAudit({ request, actorId: user.id, action: "unit.add_photos", entity: "Unit", entityId: unit.id, after: { count: created.length } });
  response.status(201).json(created.map(serializeFile));
});

export default unitsRouter;
