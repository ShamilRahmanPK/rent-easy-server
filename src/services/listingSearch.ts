import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { normalizeCity } from "../lib/cityNames.js";
import { containsAllItems } from "../lib/listColumn.js";
import { AMENITY_TAGS } from "../lib/validation.js";

// A unit is public only while it is vacant and its property is approved and listed.
export const publiclyVisible: Prisma.UnitWhereInput = {
  status: "Vacant",
  property: { approvalStatus: "Approved", listingStatus: "Listed" },
};

// What renters pick on the search page, and the unit types behind each choice.
export const RENTAL_TYPE_UNITS = {
  whole_home: ["house"],
  flat: ["studio", "one_bedroom", "two_bedroom", "three_bedroom"],
  room: ["room"],
  bedspace: ["bedspace"],
  commercial: ["commercial"],
} as const;

export const listingQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(12),
  q: z.string().trim().max(100).optional(),
  city: z.string().trim().max(100).optional(),
  minRent: z.coerce.number().min(0).optional(),
  maxRent: z.coerce.number().min(0).optional(),
  bedrooms: z.coerce.number().int().min(0).max(20).optional(),
  bathrooms: z.coerce.number().min(0).max(20).optional(),
  propertyType: z.enum(["apartment_building", "condominium", "house", "townhouse", "commercial"]).optional(),
  // What kind of place: "whole_home", "flat", "room", "bedspace" or "commercial"; several can be combined with commas.
  rentalType: z
    .string()
    .optional()
    .transform((value) => (value ? value.split(",").map((item) => item.trim()).filter(Boolean) : []))
    .pipe(z.array(z.enum(["whole_home", "flat", "room", "bedspace", "commercial"]))),
  furnishing: z.enum(["Unfurnished", "SemiFurnished", "FullyFurnished"]).optional(),
  amenities: z
    .string()
    .optional()
    .transform((value) => (value ? value.split(",").map((item) => item.trim()).filter(Boolean) : []))
    .pipe(z.array(z.enum(AMENITY_TAGS))),
  // "Near me": where the renter is (from the phone or browser) and how far to look, in kilometres.
  nearLat: z.coerce.number().min(-90).max(90).optional(),
  nearLng: z.coerce.number().min(-180).max(180).optional(),
  radiusKm: z.coerce.number().min(0.5).max(100).default(5),
  sort: z.enum(["newest", "price_asc", "price_desc", "nearest"]).default("newest"),
});


export function buildListingWhere(query: ListingQuery): Prisma.UnitWhereInput {
  return {
    ...publiclyVisible,
    ...(query.minRent !== undefined || query.maxRent !== undefined
      ? { monthlyRent: { ...(query.minRent !== undefined ? { gte: query.minRent } : {}), ...(query.maxRent !== undefined ? { lte: query.maxRent } : {}) } }
      : {}),
    ...(query.bedrooms !== undefined ? { bedrooms: { gte: query.bedrooms } } : {}),
    ...(query.bathrooms !== undefined ? { bathrooms: { gte: query.bathrooms } } : {}),
    ...(query.furnishing ? { furnishing: query.furnishing } : {}),
    ...(query.rentalType.length > 0 ? { unitType: { in: query.rentalType.flatMap((type) => RENTAL_TYPE_UNITS[type]) } } : {}),
    property: {
      approvalStatus: "Approved",
      listingStatus: "Listed",
      ...(query.city ? { city: { equals: normalizeCity(query.city) } } : {}),
      ...(query.propertyType ? { propertyType: query.propertyType } : {}),
      ...(query.amenities.length > 0 ? { AND: containsAllItems(query.amenities).map((condition) => ({ amenities: condition })) } : {}),
      ...(query.q
        ? {
            OR: [
              { name: { contains: query.q } },
              { city: { contains: query.q } },
              { streetAddress: { contains: query.q } },
              { province: { contains: query.q } },
              { landmark: { contains: query.q } },
              { buildingName: { contains: query.q } },
            ],
          }
        : {}),
    },
  };
}

export type ListingQuery = z.infer<typeof listingQuerySchema>;

// The text a saved search keeps: the filters only (no page), in a stable order, as a query string like the Homes page uses.
export function normalizeSearchQuery(raw: string): string {
  const params = new URLSearchParams(raw.replace(/^\?/, ""));
  params.delete("page");
  params.delete("pageSize");
  // Where someone is standing is not part of a search worth saving.
  params.delete("nearLat");
  params.delete("nearLng");
  params.delete("radiusKm");
  if (params.get("sort") === "nearest") params.delete("sort");
  const keep = [...params.entries()].filter(([, value]) => value !== "").sort(([a], [b]) => a.localeCompare(b));
  return new URLSearchParams(keep).toString();
}

export function parseSearchQuery(raw: string): ListingQuery {
  return listingQuerySchema.parse(Object.fromEntries(new URLSearchParams(raw)));
}

// Straight-line distance between two points on the earth, in kilometres.
export function distanceKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}
