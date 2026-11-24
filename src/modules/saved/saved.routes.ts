import { Router } from "express";
import { z } from "zod";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { money } from "../../lib/serializers.js";
import { photosOf } from "../../lib/propertySerializers.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { buildListingWhere, normalizeSearchQuery, parseSearchQuery, publiclyVisible } from "../../services/listingSearch.js";
import { getCurrency } from "../../services/settings.js";

// Mounted at /api/saved. A renter's saved homes and saved searches.
const savedRouter = Router();
savedRouter.use(requireAuth);

const MAX_SAVED_HOMES = 200;
const MAX_SAVED_SEARCHES = 20;

// ───────────── Saved homes ─────────────

// Only the ids, so the heart on every card can be filled in with one small request.
savedRouter.get("/homes/ids", async (request, response) => {
  const rows = await prisma.savedHome.findMany({ where: { userId: currentUser(request).id }, select: { unitId: true } });
  response.json({ ids: rows.map((row) => row.unitId) });
});

savedRouter.get("/homes", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize } = paginationSchema.parse(request.query);
  const where = { userId: user.id };
  const [total, rows, currency] = await Promise.all([
    prisma.savedHome.count({ where }),
    prisma.savedHome.findMany({
      where,
      orderBy: { createdAt: "desc" },
      ...pageWindow(page, pageSize),
      include: { unit: { include: { files: { where: { kind: "unit_photo" } }, property: { include: { files: { where: { kind: "property_photo" } } } } } } },
    }),
    getCurrency(),
  ]);
  const visibleIds = new Set((await prisma.unit.findMany({ where: { id: { in: rows.map((row) => row.unitId) }, ...publiclyVisible }, select: { id: true } })).map((unit) => unit.id));
  response.json({
    currency,
    ...pageResult(
      rows.map((row) => {
        const unit = row.unit;
        const gallery = [...photosOf(unit.files, "unit_photo"), ...photosOf(unit.property.files, "property_photo")];
        return {
          id: unit.id,
          savedAt: row.createdAt,
          // A home that was rented or taken down stays in the list so the renter understands why it is gone.
          available: visibleIds.has(unit.id),
          unitNumber: unit.unitNumber,
          unitType: unit.unitType,
          commercialUse: unit.commercialUse,
          bedrooms: unit.bedrooms,
          bathrooms: money(unit.bathrooms),
          floorArea: money(unit.floorArea),
          monthlyRent: money(unit.monthlyRent),
          coverPhoto: gallery[0] ?? null,
          property: { id: unit.property.id, name: unit.property.name, kind: unit.property.kind, city: unit.property.city, province: unit.property.province },
        };
      }),
      total,
      page,
      pageSize
    ),
  });
});

savedRouter.put("/homes/:unitId", async (request, response) => {
  const user = currentUser(request);
  const unitId = routeParam(request, "unitId");
  if (!(await prisma.unit.findFirst({ where: { id: unitId, ...publiclyVisible }, select: { id: true } }))) throw notFound("This home is not available");
  if ((await prisma.savedHome.count({ where: { userId: user.id } })) >= MAX_SAVED_HOMES && !(await prisma.savedHome.findUnique({ where: { userId_unitId: { userId: user.id, unitId } } }))) {
    throw conflict(`You can save up to ${MAX_SAVED_HOMES} homes. Remove some first`);
  }
  await prisma.savedHome.upsert({ where: { userId_unitId: { userId: user.id, unitId } }, create: { userId: user.id, unitId }, update: {} });
  response.json({ saved: true });
});

savedRouter.delete("/homes/:unitId", async (request, response) => {
  await prisma.savedHome.deleteMany({ where: { userId: currentUser(request).id, unitId: routeParam(request, "unitId") } });
  response.json({ saved: false });
});

// ───────────── Saved searches ─────────────

const RENT_LABEL = (value: number) => `PHP ${value.toLocaleString("en-PH", { maximumFractionDigits: 0 })}`;
const TYPE_LABEL: Record<string, string> = { whole_home: "whole homes", flat: "flats", room: "rooms", bedspace: "bedspaces", commercial: "commercial spaces" };

// A readable name for a search the person did not name, such as "Flats in Cebu City up to PHP 25,000".
function describeSearch(raw: string): string {
  const query = parseSearchQuery(raw);
  const kind = query.rentalType.length > 0 ? query.rentalType.map((type) => TYPE_LABEL[type]).join(" and ") : "Homes";
  const parts = [kind.charAt(0).toUpperCase() + kind.slice(1)];
  if (query.city) parts.push(`in ${query.city}`);
  if (query.minRent !== undefined && query.maxRent !== undefined) parts.push(`${RENT_LABEL(query.minRent)} to ${RENT_LABEL(query.maxRent)}`);
  else if (query.maxRent !== undefined) parts.push(`up to ${RENT_LABEL(query.maxRent)}`);
  else if (query.minRent !== undefined) parts.push(`from ${RENT_LABEL(query.minRent)}`);
  if (query.bedrooms !== undefined) parts.push(`${query.bedrooms}+ bedrooms`);
  if (query.q) parts.push(`“${query.q}”`);
  return parts.join(" ").slice(0, 120);
}

const createSearchSchema = z.object({ query: z.string().max(1000), name: z.string().trim().min(1).max(120).optional(), alerts: z.boolean().optional() });
const updateSearchSchema = z.object({ name: z.string().trim().min(1).max(120).optional(), alerts: z.boolean().optional() }).strict();

async function serializeSearch(search: { id: string; name: string; query: string; alerts: boolean; createdAt: Date }) {
  const matches = await prisma.unit.count({ where: buildListingWhere(parseSearchQuery(search.query)) });
  return { id: search.id, name: search.name, query: search.query, alerts: search.alerts, matches, createdAt: search.createdAt };
}

savedRouter.get("/searches", async (request, response) => {
  const rows = await prisma.savedSearch.findMany({ where: { userId: currentUser(request).id }, orderBy: { createdAt: "desc" } });
  response.json(await Promise.all(rows.map(serializeSearch)));
});

savedRouter.post("/searches", async (request, response) => {
  const user = currentUser(request);
  const input = createSearchSchema.parse(request.body);
  const query = normalizeSearchQuery(input.query);
  try {
    parseSearchQuery(query);
  } catch {
    throw badRequest("That search is not valid");
  }
  if (query === "") throw badRequest("Choose at least one filter before saving a search");
  if (await prisma.savedSearch.findFirst({ where: { userId: user.id, query } })) throw conflict("You already saved this search");
  if ((await prisma.savedSearch.count({ where: { userId: user.id } })) >= MAX_SAVED_SEARCHES) throw conflict(`You can save up to ${MAX_SAVED_SEARCHES} searches. Remove one first`);

  const created = await prisma.savedSearch.create({ data: { userId: user.id, query, name: input.name ?? describeSearch(query), alerts: input.alerts ?? true } });
  response.status(201).json(await serializeSearch(created));
});

async function ownSearch(userId: string, id: string) {
  const search = await prisma.savedSearch.findFirst({ where: { id, userId } });
  if (!search) throw notFound("Saved search not found");
  return search;
}

savedRouter.patch("/searches/:id", async (request, response) => {
  const user = currentUser(request);
  const search = await ownSearch(user.id, routeParam(request, "id"));
  const changes = updateSearchSchema.parse(request.body);
  // Turning alerts back on starts counting from now, so old matches are not announced.
  const updated = await prisma.savedSearch.update({ where: { id: search.id }, data: { ...changes, ...(changes.alerts === true && !search.alerts ? { lastCheckedAt: new Date() } : {}) } });
  response.json(await serializeSearch(updated));
});

savedRouter.delete("/searches/:id", async (request, response) => {
  const user = currentUser(request);
  const search = await ownSearch(user.id, routeParam(request, "id"));
  await prisma.savedSearch.delete({ where: { id: search.id } });
  response.json({ ok: true });
});

export default savedRouter;
