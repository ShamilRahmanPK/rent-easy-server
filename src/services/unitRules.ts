import type { Property, UnitType } from "@prisma/client";
import { conflict, unprocessable } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";

// Which kinds of rentable unit each kind of property may hold.
//   House or flat, rented whole:    exactly one unit (the house or the flat itself).
//   House or flat, rented by room:  any number of rooms or bedspaces, nothing else.
//   Building:                       anything.
export const WHOLE_UNIT_TYPES: UnitType[] = ["studio", "one_bedroom", "two_bedroom", "three_bedroom", "house"];
export const ROOM_UNIT_TYPES: UnitType[] = ["room", "bedspace"];

type RuleProperty = Pick<Property, "kind" | "rentMode">;
interface RuleUnit {
  unitType: UnitType;
  commercialUse?: string | null;
}

export function assertUnitFitsProperty(property: RuleProperty, unit: RuleUnit, otherUnitCount: number): void {
  if (unit.unitType === "commercial" && !unit.commercialUse) {
    throw unprocessable("Say what the commercial space is for: retail, office, warehouse or other");
  }
  if (unit.unitType !== "commercial" && unit.commercialUse) {
    throw unprocessable("Only commercial spaces have a commercial use");
  }
  if (property.kind === "building") return;

  const label = property.kind === "flat" ? "flat" : "house";
  if (property.rentMode === "by_room") {
    if (!ROOM_UNIT_TYPES.includes(unit.unitType)) {
      throw unprocessable(`This ${label} is rented room by room, so list rooms or bedspaces only`);
    }
    return;
  }
  if (!WHOLE_UNIT_TYPES.includes(unit.unitType) || (property.kind === "flat" && unit.unitType === "house")) {
    throw unprocessable(`This ${label} is rented as a whole, so list the ${label} itself, not rooms or shops`);
  }
  if (otherUnitCount > 0) throw conflict(`A ${label} rented as a whole has one listing. Switch it to "room by room" to list rooms`);
}

export async function countOtherUnits(propertyId: string, exceptUnitId?: string): Promise<number> {
  return prisma.unit.count({ where: { propertyId, ...(exceptUnitId ? { id: { not: exceptUnitId } } : {}) } });
}
