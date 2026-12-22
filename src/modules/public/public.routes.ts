import { containsAllItems, unpackList } from "../../lib/listColumn.js";
import { readSessionToken } from "../../lib/session.js";
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { routeParam } from "../../lib/http.js";
import { notFound } from "../../lib/errors.js";
import { formatPropertyCode, formatUnitCode } from "../../lib/formatCode.js";
import { pageResult } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { money } from "../../lib/serializers.js";
import { photosOf, serializeUnit } from "../../lib/propertySerializers.js";
import { AMENITY_TAGS } from "../../lib/validation.js";
import { buildListingWhere, distanceKm, listingQuerySchema, publiclyVisible } from "../../services/listingSearch.js";
import { publicLimiter } from "../../middleware/rateLimit.js";
import { getDealSettings } from "../../services/deals.js";
import { countImpressions, countView } from "../../services/listingStats.js";
import { getCurrency } from "../../services/settings.js";

const publicRouter = Router();
publicRouter.use(publicLimiter);

publicRouter.get("/config", async (_request, response) => {
  const deals = await getDealSettings();
  // What a renter is told about holding a home.
  response.json({ currency: await getCurrency(), advanceMonths: deals.advanceMonths, holdDays: deals.holdDays });
});

// Values the search screen needs to build its filters.
publicRouter.get("/filters", async (_request, response) => {
  const [rawCityRows, rent] = await Promise.all([
    prisma.$queryRaw<Array<{ city: string; count: bigint | number }>>`
      SELECT p.city AS city, COUNT(*) AS count
      FROM Unit u JOIN Property p ON p.id = u.propertyId
      WHERE u.status = 'Vacant' AND p.approvalStatus = 'Approved' AND p.listingStatus = 'Listed'
      GROUP BY p.city ORDER BY count DESC, p.city ASC`,
    prisma.unit.aggregate({ where: publiclyVisible, _min: { monthlyRent: true }, _max: { monthlyRent: true } }),
  ]);
  const cityRows = rawCityRows.map((row) => ({ city: row.city, count: Number(row.count) }));
  const cities = [...cityRows].sort((a, b) => a.city.localeCompare(b.city));
  response.json({
    currency: await getCurrency(),
    cities: cities.map((row) => row.city),
    cityCounts: cityRows,
    rent: { min: money(rent._min.monthlyRent), max: money(rent._max.monthlyRent) },
    propertyTypes: ["apartment_building", "condominium", "house", "townhouse", "commercial"],
    amenities: AMENITY_TAGS,
  });
});

publicRouter.get("/listings", async (request, response) => {
  const query = listingQuerySchema.parse(request.query);

  const baseWhere = buildListingWhere(query);
  const near = query.nearLat !== undefined && query.nearLng !== undefined ? { lat: query.nearLat, lng: query.nearLng } : null;
  const include = { files: { where: { kind: "unit_photo" as const } }, property: { include: { files: { where: { kind: "property_photo" as const } } } } };

  let total: number;
  let units: Awaited<ReturnType<typeof prisma.unit.findMany<{ include: typeof include }>>>;
  const distances = new Map<string, number>();
  const currency = await getCurrency();

  if (near) {
    // Homes with a pin on the map, inside the radius, nearest first. A renter's search is small enough to measure in memory.
    const pinned = await prisma.unit.findMany({
      where: { ...baseWhere, property: { ...(baseWhere.property as Prisma.PropertyWhereInput), latitude: { not: null }, longitude: { not: null } } },
      select: { id: true, createdAt: true, monthlyRent: true, property: { select: { latitude: true, longitude: true } } },
    });
    const inside = pinned
      .map((row) => ({ ...row, km: distanceKm(near.lat, near.lng, row.property.latitude as number, row.property.longitude as number) }))
      .filter((row) => row.km <= query.radiusKm);
    inside.sort((a, b) =>
      query.sort === "price_asc" ? Number(a.monthlyRent) - Number(b.monthlyRent)
      : query.sort === "price_desc" ? Number(b.monthlyRent) - Number(a.monthlyRent)
      : query.sort === "newest" ? b.createdAt.getTime() - a.createdAt.getTime()
      : a.km - b.km);
    total = inside.length;
    const pageRows = inside.slice((query.page - 1) * query.pageSize, query.page * query.pageSize);
    pageRows.forEach((row) => distances.set(row.id, row.km));
    const found = await prisma.unit.findMany({ where: { id: { in: pageRows.map((row) => row.id) } }, include });
    const byId = new Map(found.map((unit) => [unit.id, unit]));
    units = pageRows.map((row) => byId.get(row.id)).filter((unit): unit is NonNullable<typeof unit> => !!unit);
  } else {
    const orderBy: Prisma.UnitOrderByWithRelationInput[] =
      query.sort === "price_asc" ? [{ monthlyRent: "asc" }, { id: "asc" }] : query.sort === "price_desc" ? [{ monthlyRent: "desc" }, { id: "asc" }] : [{ createdAt: "desc" }, { id: "asc" }];
    [total, units] = await Promise.all([
      prisma.unit.count({ where: baseWhere }),
      prisma.unit.findMany({ where: baseWhere, orderBy, skip: (query.page - 1) * query.pageSize, take: query.pageSize, include }),
    ]);
  }

  const items = units.map((unit) => {
    const gallery = [...photosOf(unit.files, "unit_photo"), ...photosOf(unit.property.files, "property_photo")].slice(0, 5);
    const cover = gallery[0] ?? null;
    return {
      id: unit.id,
      code: formatUnitCode(unit.unitSerial),
      unitNumber: unit.unitNumber,
      unitType: unit.unitType,
      commercialUse: unit.commercialUse,
      bedrooms: unit.bedrooms,
      bathrooms: money(unit.bathrooms),
      floorArea: money(unit.floorArea),
      furnishing: unit.furnishing,
      monthlyRent: money(unit.monthlyRent),
      availableFrom: unit.availableFrom ? unit.availableFrom.toISOString().slice(0, 10) : null,
      coverPhoto: cover,
      photos: gallery,
      distanceKm: distances.has(unit.id) ? Math.round((distances.get(unit.id) as number) * 10) / 10 : null,
      utilities: unit.utilities,
      petsAllowed: unit.petsAllowed,
      minLeaseMonths: unit.minLeaseMonths,
      property: {
        id: unit.property.id,
        code: formatPropertyCode(unit.property.propertyNumber),
        name: unit.property.name,
        propertyType: unit.property.propertyType,
        kind: unit.property.kind,
        buildingName: unit.property.buildingName,
        city: unit.property.city,
        province: unit.property.province,
        landmark: unit.property.landmark,
        country: unit.property.country,
        // Lets the search page place the home on its map.
        location: unit.property.latitude !== null && unit.property.longitude !== null ? { latitude: unit.property.latitude, longitude: unit.property.longitude } : null,
      },
    };
  });

  countImpressions(request, units.map((unit) => ({ id: unit.id, ownerId: unit.property.ownerId })));
  response.json({ currency, ...pageResult(items, total, query.page, query.pageSize) });
});

publicRouter.get("/listings/:unitId", async (request, response) => {
  const unit = await prisma.unit.findFirst({
    where: { id: routeParam(request, "unitId"), ...publiclyVisible },
    include: { files: true, property: { include: { files: { where: { kind: "property_photo" } } } } },
  });
  if (!unit) throw notFound("Listing not found");

  const { property } = unit;
  countView(request, { id: unit.id, ownerId: unit.property.ownerId });
  const unitView = serializeUnit(unit);
  // Lets the page say "this is your own listing" instead of offering a request that would be refused.
  const sessionToken = typeof request.cookies?.token === "string" ? readSessionToken(request.cookies.token) : null;
  response.json({
    currency: await getCurrency(),
    viewerIsOwner: sessionToken !== null && sessionToken.id === property.ownerId,
    unit: unitView,
    gallery: [...unitView.photos, ...photosOf(property.files, "property_photo")],
    property: {
      id: property.id,
      code: formatPropertyCode(property.propertyNumber),
      name: property.name,
      propertyType: property.propertyType,
      kind: property.kind,
      buildingName: property.buildingName,
      associationDues: money(property.associationDues),
      description: property.description,
      address: { street: property.streetAddress, city: property.city, province: property.province, postalCode: property.postalCode, landmark: property.landmark, country: property.country },
      location: property.latitude !== null && property.longitude !== null ? { latitude: property.latitude, longitude: property.longitude } : null,
      yearBuilt: property.yearBuilt,
      totalFloors: property.totalFloors,
      parkingSlots: property.parkingSlots,
      amenities: unpackList(property.amenities),
    },
  });
});

export default publicRouter;
