import type { Prisma } from "@prisma/client";
import { conflict, notFound } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";

export const leaseInclude = {
  tenancy: { include: { unit: { include: { property: { select: { id: true, name: true, ownerId: true } } } } } },
} satisfies Prisma.LeaseInclude;

const addMonths = (date: Date, months: number) => {
  const copy = new Date(date.getTime());
  copy.setUTCMonth(copy.getUTCMonth() + months);
  return copy;
};

// A draft lease for a tenancy, filled in from the home. Used by the owner, the team, and when a rental case is completed.
export async function createLeaseDraft(tenancyId: string, createdById: string) {
  const tenancy = await prisma.tenancy.findUnique({
    where: { id: tenancyId },
    include: { tenant: { select: { fullName: true } }, unit: { include: { property: { include: { owner: { select: { id: true, fullName: true } } } } } } },
  });
  if (!tenancy) throw notFound("Tenancy not found");
  if (tenancy.status !== "Active") throw conflict("A lease agreement is made for a tenancy that is active");
  const existing = await prisma.lease.findUnique({ where: { tenancyId: tenancy.id } });
  if (existing && existing.status !== "Cancelled") throw conflict("This tenancy already has a lease agreement");
  // A cancelled lease makes room for a new one; the audit log keeps the record of it.
  if (existing) await prisma.lease.delete({ where: { id: existing.id } });

  const { unit } = tenancy, { property } = unit;
  const premises = [`Unit ${unit.unitNumber}`, property.name, property.streetAddress, property.city, property.province].filter(Boolean).join(", ");
  return prisma.lease.create({
    data: {
      tenancyId: tenancy.id,
      landlordId: property.owner.id,
      landlordName: property.owner.fullName,
      tenantName: tenancy.tenant.fullName,
      premises,
      monthlyRent: unit.monthlyRent,
      securityDeposit: unit.securityDeposit,
      advanceMonths: 1,
      startDate: tenancy.startDate,
      endDate: unit.minLeaseMonths ? addMonths(tenancy.startDate, unit.minLeaseMonths) : null,
      dueDay: Math.min(28, tenancy.startDate.getUTCDate()),
      noticePeriodMonths: unit.noticePeriodMonths ?? 1,
      utilities: unit.utilities,
      petsAllowed: unit.petsAllowed,
      smokingAllowed: unit.smokingAllowed,
      createdById,
    },
    include: leaseInclude,
  });
}
