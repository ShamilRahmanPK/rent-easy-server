import type { PaymentMethod, Prisma } from "@prisma/client";
import { conflict, forbidden, notFound, unprocessable } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import { getFinanceSettings, round2, todayOnly } from "./billing.js";
import { notifyAdmins, notifyUser, findActiveUserIdsWithRoles } from "./notifications.js";

// Moving out, the way a property manager does it:
//
//   1. The tenant gives notice with a move-out date, at least "noticeDays" ahead. That date becomes the end of the tenancy,
//      so the last month is billed by the days lived. They can take the notice back, or ask to stay (a renewal).
//   2. On the day, the team ends the tenancy. The home is free again.
//   3. The deposit RentEasy held is settled: the team lists what is kept (damage, unpaid bills), the rest goes back to the tenant
//      within 14 days of moving out. The accountant sends the money and records how.
const DAY_MS = 24 * 60 * 60 * 1000;
export const RETURN_DAYS = 14;
const pesoText = (value: number) => `PHP ${value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (date: Date) => date.toISOString().slice(0, 10);

// The part of what the tenant paid (and the accountant matched to the statement) that was for the deposit.
export async function depositHeld(tenancyId: string): Promise<number> {
  const payments = await prisma.invoicePayment.findMany({
    where: { check: "Confirmed", invoice: { tenancyId, status: { not: "Void" } } },
    include: { invoice: { include: { items: true } } },
  });
  let held = 0;
  for (const payment of payments) {
    const total = Number(payment.invoice.total);
    const deposit = payment.invoice.items.filter((item) => item.kind === "deposit").reduce((sum, item) => sum + Number(item.amount), 0);
    if (total > 0 && deposit > 0) held += Number(payment.amount) * Math.min(1, deposit / total);
  }
  return round2(held);
}

const tenancyFor = async (id: string) => {
  const tenancy = await prisma.tenancy.findUnique({ where: { id }, include: { unit: { include: { property: true } }, tenant: true, lease: true } });
  if (!tenancy) throw notFound("Tenancy not found");
  return tenancy;
};

// The tenant says when they are leaving.
export async function giveNotice(tenancyId: string, tenantId: string, moveOutDate: Date, reason?: string) {
  const tenancy = await tenancyFor(tenancyId);
  if (tenancy.tenantId !== tenantId) throw notFound("Tenancy not found");
  if (tenancy.status !== "Active") throw conflict("This tenancy has already ended");
  const { noticeDays } = await getFinanceSettings();
  const earliest = new Date(todayOnly().getTime() + noticeDays * DAY_MS);
  if (moveOutDate.getTime() < earliest.getTime()) throw unprocessable(`Notice must be at least ${noticeDays} days before you move out. The earliest date is ${day(earliest)}.`);
  if (moveOutDate.getTime() <= tenancy.startDate.getTime()) throw unprocessable("The move-out date must be after you moved in");
  await prisma.tenancy.update({ where: { id: tenancy.id }, data: { endDate: moveOutDate, noticeGivenAt: new Date(), noticeReason: reason ?? null, renewalAskedAt: null } });
  const where = `${tenancy.unit.property.name}, ${tenancy.unit.unitNumber}`;
  await notifyAdmins({ type: "tenancy.notice", title: "A tenant gave notice", message: `${tenancy.tenant.fullName} is moving out of ${where} on ${day(moveOutDate)}.`, link: "/admin/tenancies" });
  await notifyUser({ userId: tenancy.unit.property.ownerId, type: "tenancy.notice", title: "A tenant is moving out", message: `${tenancy.tenant.fullName} gave notice for ${where}. They move out on ${day(moveOutDate)}. RentEasy will arrange the check-out and find the next renter.`, link: "/owner/tenants" });
  await notifyUser({ userId: tenantId, type: "tenancy.notice", title: "We received your notice", message: `You are moving out of ${where} on ${day(moveOutDate)}. The team will contact you about the check-out. Your deposit is settled within ${RETURN_DAYS} days after you move out.`, link: "/my-home" });
}

export async function withdrawNotice(tenancyId: string, tenantId: string) {
  const tenancy = await tenancyFor(tenancyId);
  if (tenancy.tenantId !== tenantId) throw notFound("Tenancy not found");
  if (tenancy.status !== "Active" || !tenancy.noticeGivenAt) throw conflict("There is no notice to take back");
  await prisma.tenancy.update({ where: { id: tenancy.id }, data: { endDate: tenancy.lease?.endDate ?? null, noticeGivenAt: null, noticeReason: null } });
  await notifyAdmins({ type: "tenancy.notice", title: "A tenant took their notice back", message: `${tenancy.tenant.fullName} is staying at ${tenancy.unit.property.name}, ${tenancy.unit.unitNumber}.`, link: "/admin/tenancies" });
}

export async function askRenewal(tenancyId: string, tenantId: string) {
  const tenancy = await tenancyFor(tenancyId);
  if (tenancy.tenantId !== tenantId) throw notFound("Tenancy not found");
  if (tenancy.status !== "Active") throw conflict("This tenancy has already ended");
  await prisma.tenancy.update({ where: { id: tenancy.id }, data: { renewalAskedAt: new Date() } });
  await notifyAdmins({ type: "tenancy.renewal", title: "A tenant wants to stay", message: `${tenancy.tenant.fullName} asked to renew at ${tenancy.unit.property.name}, ${tenancy.unit.unitNumber}.`, link: "/admin/tenancies" });
}

// The team agrees a renewal: a new end date (or none), and the lease follows.
export async function extendTenancy(tenancyId: string, endDate: Date | null) {
  const tenancy = await tenancyFor(tenancyId);
  if (tenancy.status !== "Active") throw conflict("This tenancy has already ended");
  if (endDate && endDate.getTime() <= todayOnly().getTime()) throw unprocessable("The new end date must be in the future");
  await prisma.$transaction([
    prisma.tenancy.update({ where: { id: tenancy.id }, data: { endDate, noticeGivenAt: null, noticeReason: null, renewalAskedAt: null } }),
    ...(tenancy.lease ? [prisma.lease.update({ where: { id: tenancy.lease.id }, data: { endDate } })] : []),
  ]);
  const where = `${tenancy.unit.property.name}, ${tenancy.unit.unitNumber}`;
  const text = endDate ? `until ${day(endDate)}` : "with no end date";
  await notifyUser({ userId: tenancy.tenantId, type: "tenancy.renewed", title: "Your stay was renewed", message: `You can stay at ${where} ${text}.`, link: "/my-home" });
  await notifyUser({ userId: tenancy.unit.property.ownerId, type: "tenancy.renewed", title: "A tenancy was renewed", message: `${tenancy.tenant.fullName} stays at ${where} ${text}.`, link: "/owner/tenants" });
}

// ───────────── The deposit ─────────────

const returnInclude = { items: { orderBy: { id: "asc" } }, paidBy: { select: { fullName: true } }, tenancy: { include: { unit: { include: { property: { select: { name: true } } } }, tenant: { select: { id: true, fullName: true } } } } } satisfies Prisma.DepositReturnInclude;
export type DepositReturnRecord = Prisma.DepositReturnGetPayload<{ include: typeof returnInclude }>;
export { returnInclude as depositReturnInclude };

export function serializeReturn(record: DepositReturnRecord) {
  const due = record.dueDate.getTime();
  return {
    id: record.id,
    tenancyId: record.tenancyId,
    status: record.status,
    held: Number(record.held),
    deductions: Number(record.deductions),
    refund: Number(record.refund),
    dueDate: day(record.dueDate),
    overdue: record.status === "Proposed" && due < todayOnly().getTime(),
    note: record.note,
    method: record.method,
    reference: record.reference,
    paidAt: record.paidAt ? day(record.paidAt) : null,
    paidBy: record.paidBy?.fullName ?? null,
    items: record.items.map((item) => ({ id: item.id, label: item.label, amount: Number(item.amount) })),
    tenant: { id: record.tenancy.tenant.id, name: record.tenancy.tenant.fullName },
    home: `${record.tenancy.unit.property.name}, ${record.tenancy.unit.unitNumber}`,
  };
}

// The team settles the deposit after the tenant has moved out. It can be changed until it is paid.
export async function proposeReturn(tenancyId: string, items: { label: string; amount: number }[], note: string | undefined, userId: string) {
  const tenancy = await tenancyFor(tenancyId);
  if (tenancy.status !== "Ended") throw conflict("End the tenancy first. The deposit is settled after the tenant has moved out.");
  const existing = await prisma.depositReturn.findUnique({ where: { tenancyId } });
  if (existing?.status === "Paid") throw conflict("The deposit was already returned");
  const held = await depositHeld(tenancyId);
  if (held <= 0) throw unprocessable("No deposit was paid and matched for this tenancy, so there is nothing to return");
  const deductions = round2(items.reduce((sum, item) => sum + item.amount, 0));
  if (deductions > held) throw unprocessable(`The deductions (${pesoText(deductions)}) are more than the deposit held (${pesoText(held)})`);
  const base = tenancy.endDate ?? todayOnly();
  const dueDate = new Date(base.getTime() + RETURN_DAYS * DAY_MS);
  const data = { held, deductions, refund: round2(held - deductions), dueDate, note: note ?? null, proposedById: userId };
  const record = await prisma.$transaction(async (tx) => {
    const saved = existing ? await tx.depositReturn.update({ where: { id: existing.id }, data }) : await tx.depositReturn.create({ data: { ...data, tenancyId } });
    await tx.depositDeduction.deleteMany({ where: { returnId: saved.id } });
    if (items.length > 0) await tx.depositDeduction.createMany({ data: items.map((item) => ({ returnId: saved.id, label: item.label, amount: item.amount })) });
    return saved;
  });
  const where = `${tenancy.unit.property.name}, ${tenancy.unit.unitNumber}`;
  await notifyUser({ userId: tenancy.tenantId, type: "deposit.proposed", title: "Your deposit settlement is ready", message: `Held ${pesoText(held)}${deductions > 0 ? `, kept ${pesoText(deductions)}` : ""}, returning ${pesoText(Number(data.refund))} for ${where} by ${day(dueDate)}.`, link: "/my-home" });
  const finance = await findActiveUserIdsWithRoles(["accountant"]);
  await Promise.all(finance.map((id) => notifyUser({ userId: id, type: "deposit.proposed", title: "A deposit is ready to return", message: `${pesoText(Number(data.refund))} to ${tenancy.tenant.fullName} for ${where}, due ${day(dueDate)}.`, link: "/finance/deposits" })));
  return record.id;
}

export async function payReturn(id: string, input: { method: PaymentMethod; reference: string; paidAt: Date }, actor: { id: string; isSuperAdmin: boolean }) {
  const record = await prisma.depositReturn.findUnique({ where: { id }, include: { tenancy: { include: { unit: { include: { property: true } } } } } });
  if (!record) throw notFound("Deposit return not found");
  if (record.status === "Paid") throw conflict("This deposit was already returned");
  const refund = Number(record.refund);
  const { refundSuperAdminLimit } = await getFinanceSettings();
  if (refundSuperAdminLimit > 0 && refund >= refundSuperAdminLimit && !actor.isSuperAdmin) throw forbidden(`A refund of ${pesoText(refundSuperAdminLimit)} or more needs a super admin`);
  await prisma.depositReturn.update({ where: { id }, data: { status: "Paid", method: input.method, reference: input.reference, paidAt: input.paidAt, paidById: actor.id } });
  await notifyUser({ userId: record.tenancy.tenantId, type: "deposit.paid", title: "Your deposit was returned", message: `${pesoText(refund)} was sent to you for ${record.tenancy.unit.property.name}, ${record.tenancy.unit.unitNumber}.`, link: "/my-home" });
}
