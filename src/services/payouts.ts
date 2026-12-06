import type { PaymentMethod, Prisma } from "@prisma/client";
import { conflict, forbidden, notFound, unprocessable } from "../lib/errors.js";
import { prisma } from "../lib/prisma.js";
import { getFinanceSettings, round2, todayOnly, type FinanceSettings } from "./billing.js";
import { notifyUser } from "./notifications.js";

// Paying owners, the way a property manager does it:
//
//   1. RentEasy collects the rent. Only rent the accountant has matched to the statement is the owner's money.
//   2. Once a month (the payout day) the rent matched up to the end of the month before is added up for each owner.
//   3. RentEasy keeps its fee (a percent of the rent, or a fixed amount for each rented home), less any costs it paid for the owner.
//   4. The accountant checks the statement, pays the owner, and records how. The owner sees a statement for every payout.
//   A tenant payment can be paid out only once. Deposits and advances held for a deal are never part of this.

const money = (value: number) => `PHP ${value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const payoutCode = (number: number) => `PAY-${String(number).padStart(5, "0")}`;
const monthEnd = (period: string) => {
  const [year, month] = period.split("-").map(Number);
  return new Date(Date.UTC(year, month, 0));
};
export const previousPeriod = (from: Date = todayOnly()) => {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

interface Collected {
  paymentId: string;
  ownerId: string;
  tenancyId: string;
  label: string;
  rent: number;
}

// Matched tenant payments that were not paid out yet, with the share of each that is rent.
async function collect(where: { ownerId?: string; upTo?: Date }): Promise<Collected[]> {
  const payments = await prisma.invoicePayment.findMany({
    where: {
      check: "Confirmed",
      payoutLines: { none: {} },
      invoice: { status: { not: "Void" }, ...(where.ownerId ? { tenancy: { unit: { property: { ownerId: where.ownerId } } } } : {}) },
      ...(where.upTo ? { receivedAt: { lte: where.upTo } } : {}),
    },
    include: { invoice: { include: { items: true, tenancy: { select: { id: true, unit: { select: { unitNumber: true, property: { select: { name: true, ownerId: true } } } } } } } } },
    orderBy: { receivedAt: "asc" },
  });
  const rows: Collected[] = [];
  for (const payment of payments) {
    const invoice = payment.invoice;
    const total = Number(invoice.total);
    const rentItems = invoice.items.filter((item) => item.kind === "rent").reduce((sum, item) => sum + Number(item.amount), 0);
    if (total <= 0 || rentItems <= 0) continue;
    const share = round2(Number(payment.amount) * Math.min(1, rentItems / total));
    if (share <= 0) continue;
    const unit = invoice.tenancy.unit;
    rows.push({ paymentId: payment.id, ownerId: unit.property.ownerId, tenancyId: invoice.tenancy.id, label: `Rent, ${unit.property.name} ${unit.unitNumber}${invoice.period ? ` (${invoice.period})` : ""}`, rent: share });
  }
  return rows;
}

// The fee RentEasy keeps, one line for each rented home that had rent in this batch.
function feeLines(rows: Collected[], settings: FinanceSettings) {
  const perHome = new Map<string, { rent: number; label: string }>();
  for (const row of rows) {
    const found = perHome.get(row.tenancyId) ?? { rent: 0, label: row.label.replace(/^Rent, /, "").replace(/ \(\d{4}-\d{2}\)$/, "") };
    found.rent = round2(found.rent + row.rent);
    perHome.set(row.tenancyId, found);
  }
  return [...perHome.entries()].map(([tenancyId, home]) => {
    const raw = settings.mgmtFeeMode === "percent" ? (home.rent * settings.mgmtFeeValue) / 100 : settings.mgmtFeeValue;
    const fee = round2(Math.min(raw, home.rent));
    const how = settings.mgmtFeeMode === "percent" ? `${settings.mgmtFeeValue}% of ${money(home.rent)}` : "fixed amount";
    return { tenancyId, label: `RentEasy fee, ${home.label} (${how})`, amount: -fee };
  });
}

// Repairs RentEasy arranged for an owner and has recorded the cost of, not yet taken off any payout.
async function unchargedRepairs(ownerId?: string) {
  const rows = await prisma.maintenanceRequest.findMany({
    where: { payer: "owner", cost: { gt: 0 }, payoutLine: null, ...(ownerId ? { unit: { property: { ownerId } } } : {}) },
    include: { unit: { select: { unitNumber: true, property: { select: { name: true, ownerId: true } } } }, tenancy: { select: { id: true } } },
  });
  return rows.map((row) => ({ id: row.id, ownerId: row.unit.property.ownerId, tenancyId: row.tenancy.id, label: `Repair: ${row.title.slice(0, 80)}, ${row.unit.property.name} ${row.unit.unitNumber}`, amount: -Number(row.cost) }));
}

export function assertFeeSet(settings: FinanceSettings) {
  if (settings.mgmtFeeValue <= 0) throw unprocessable("Set RentEasy's fee in Finance settings first, so owners are paid the right amount");
}

async function retotal(payoutId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const lines = await db.payoutLine.findMany({ where: { payoutId } });
  const sum = (kind: string) => round2(lines.filter((line) => line.kind === kind).reduce((total, line) => total + Number(line.amount), 0));
  const rent = sum("rent");
  const fee = sum("fee");
  const adjustments = round2(sum("adjustment") + sum("repair"));
  return db.payout.update({ where: { id: payoutId }, data: { rent, fee, adjustments, net: round2(rent + fee + adjustments) } });
}

// Makes (or refreshes) the draft payout of every owner who has matched rent up to the end of the month. Costs added by hand are kept.
export async function generatePayouts(period: string): Promise<{ created: number; refreshed: number; owners: number }> {
  const settings = await getFinanceSettings();
  assertFeeSet(settings);
  // A draft of this month is made again from scratch, so its own payments are free to be picked up again.
  await prisma.payoutLine.deleteMany({ where: { kind: { in: ["rent", "fee", "repair"] }, payout: { period, status: "Draft" } } });
  const rows = await collect({ upTo: monthEnd(period) });
  const byOwner = new Map<string, Collected[]>();
  for (const row of rows) byOwner.set(row.ownerId, [...(byOwner.get(row.ownerId) ?? []), row]);
  const repairs = await unchargedRepairs();
  for (const repair of repairs) if (!byOwner.has(repair.ownerId)) byOwner.set(repair.ownerId, []);
  let created = 0;
  let refreshed = 0;
  for (const [ownerId, ownerRows] of byOwner) {
    const existing = await prisma.payout.findUnique({ where: { ownerId_period: { ownerId, period } } });
    // This month is already paid. What came later is picked up in the next month's payout.
    if (existing?.status === "Paid") continue;
    await prisma.$transaction(async (tx) => {
      const payout = existing ?? (await tx.payout.create({ data: { ownerId, period } }));
      await tx.payoutLine.createMany({ data: ownerRows.map((row) => ({ payoutId: payout.id, kind: "rent" as const, label: row.label, amount: row.rent, tenancyId: row.tenancyId, invoicePaymentId: row.paymentId })) });
      await tx.payoutLine.createMany({ data: repairs.filter((repair) => repair.ownerId === ownerId).map((repair) => ({ payoutId: payout.id, kind: "repair" as const, label: repair.label, amount: repair.amount, tenancyId: repair.tenancyId, maintenanceId: repair.id })) });
      await tx.payoutLine.createMany({ data: feeLines(ownerRows, settings).map((line) => ({ payoutId: payout.id, kind: "fee" as const, label: line.label, amount: line.amount, tenancyId: line.tenancyId })) });
      await retotal(payout.id, tx);
    });
    if (existing) refreshed += 1;
    else created += 1;
  }
  return { created, refreshed, owners: byOwner.size };
}

export async function addAdjustment(payoutId: string, label: string, amount: number) {
  const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
  if (!payout) throw notFound("Payout not found");
  if (payout.status === "Paid") throw conflict("This payout was already paid");
  await prisma.payoutLine.create({ data: { payoutId, kind: "adjustment", label, amount } });
  return retotal(payoutId);
}

export async function removeLine(payoutId: string, lineId: string) {
  const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
  if (!payout) throw notFound("Payout not found");
  if (payout.status === "Paid") throw conflict("This payout was already paid");
  const line = await prisma.payoutLine.findFirst({ where: { id: lineId, payoutId } });
  if (!line) throw notFound("Line not found");
  if (line.kind !== "adjustment") throw unprocessable("Rent and fee lines come from the payments. Remove the payment match instead, or make the payout again.");
  await prisma.payoutLine.delete({ where: { id: lineId } });
  return retotal(payoutId);
}

export async function markPaid(payoutId: string, input: { method: PaymentMethod; reference: string; paidAt: Date }, actor: { id: string; isSuperAdmin: boolean }) {
  const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
  if (!payout) throw notFound("Payout not found");
  if (payout.status === "Paid") throw conflict("This payout was already paid");
  const net = Number(payout.net);
  if (net <= 0) throw unprocessable("There is nothing to pay. The costs are as large as the rent, so this will carry over once more rent is matched.");
  const settings = await getFinanceSettings();
  if (settings.payoutSuperAdminLimit > 0 && net >= settings.payoutSuperAdminLimit && !actor.isSuperAdmin) throw forbidden(`A payout of ${money(settings.payoutSuperAdminLimit)} or more needs a super admin`);
  const paid = await prisma.payout.update({ where: { id: payoutId }, data: { status: "Paid", method: input.method, reference: input.reference, paidAt: input.paidAt, paidById: actor.id } });
  await notifyUser({ userId: payout.ownerId, type: "payout.paid", title: "Your rent payout was sent", message: `${money(net)} for ${payout.period} was sent to you. See the statement for the details.`, link: `/owner/money/${payout.id}` });
  return paid;
}

// A draft nobody has paid can be thrown away. The payments become free again.
export async function discardDraft(payoutId: string) {
  const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
  if (!payout) throw notFound("Payout not found");
  if (payout.status === "Paid") throw conflict("A paid payout cannot be removed");
  await prisma.payout.delete({ where: { id: payoutId } });
}

export const payoutInclude = { owner: { select: { id: true, fullName: true, email: true } }, paidBy: { select: { fullName: true } }, lines: { orderBy: [{ kind: "asc" }, { id: "asc" }] } } satisfies Prisma.PayoutInclude;
export type PayoutRecord = Prisma.PayoutGetPayload<{ include: typeof payoutInclude }>;

export function serializePayout(payout: PayoutRecord, options: { forOwner?: boolean } = {}) {
  return {
    id: payout.id,
    code: payoutCode(payout.number),
    period: payout.period,
    status: payout.status,
    rent: Number(payout.rent),
    fee: Number(payout.fee),
    adjustments: Number(payout.adjustments),
    net: Number(payout.net),
    method: payout.method,
    reference: payout.reference,
    paidAt: payout.paidAt ? payout.paidAt.toISOString().slice(0, 10) : null,
    paidBy: payout.paidBy?.fullName ?? null,
    owner: options.forOwner ? undefined : payout.owner,
    lines: payout.lines.map((line) => ({ id: line.id, kind: line.kind, label: line.label, amount: Number(line.amount) })),
  };
}

// What an owner sees: money on its way (matched rent not paid out yet, less the fee), rent still waiting to be matched, and past payouts.
export async function ownerMoney(ownerId: string) {
  const settings = await getFinanceSettings();
  const rows = await collect({ ownerId });
  const drafts = await prisma.payout.findMany({ where: { ownerId, status: "Draft" }, include: { lines: true } });
  const manual = drafts.reduce((sum, draft) => sum + draft.lines.filter((line) => line.kind === "adjustment").reduce((total, line) => total + Number(line.amount), 0), 0);
  const repairCosts = (await unchargedRepairs(ownerId)).reduce((sum, repair) => sum + repair.amount, 0) + drafts.reduce((sum, draft) => sum + draft.lines.filter((line) => line.kind === "repair").reduce((total, line) => total + Number(line.amount), 0), 0);
  const adjustments = manual + repairCosts;
  // Rent already in a draft is still on its way, so it is counted with the rent that has no draft yet.
  const inDrafts = (kind: string) => drafts.reduce((sum, draft) => sum + draft.lines.filter((line) => line.kind === kind).reduce((total, line) => total + Number(line.amount), 0), 0);
  const rent = round2(rows.reduce((sum, row) => sum + row.rent, 0) + inDrafts("rent"));
  const fee = round2((settings.mgmtFeeValue > 0 ? feeLines(rows, settings).reduce((sum, line) => sum + line.amount, 0) : 0) + inDrafts("fee"));
  const waiting = await prisma.invoicePayment.aggregate({ where: { check: "Unchecked", invoice: { status: { not: "Void" }, tenancy: { unit: { property: { ownerId } } } } }, _sum: { amount: true } });
  const past = await prisma.payout.findMany({ where: { ownerId, status: "Paid" }, include: payoutInclude, orderBy: { period: "desc" }, take: 36 });
  const paidTotal = round2(past.reduce((sum, payout) => sum + Number(payout.net), 0));
  return {
    onItsWay: { rent, fee, adjustments: round2(adjustments), net: round2(rent + fee + adjustments), feeSet: settings.mgmtFeeValue > 0 },
    payoutDay: settings.payoutDay,
    feeText: settings.mgmtFeeValue > 0 ? (settings.mgmtFeeMode === "percent" ? `${settings.mgmtFeeValue}% of the rent` : `${money(settings.mgmtFeeValue)} for each rented home, each month`) : null,
    waitingForCheck: round2(Number(waiting._sum.amount ?? 0)),
    paidTotal,
    payouts: past.map((payout) => serializePayout(payout, { forOwner: true })),
  };
}

// Run by the background job: on and after the payout day, prepare last month's drafts once. The accountant still checks and pays.
export async function prepareMonthlyDrafts(): Promise<void> {
  const settings = await getFinanceSettings();
  if (settings.mgmtFeeValue <= 0) return;
  if (todayOnly().getUTCDate() < settings.payoutDay) return;
  const result = await generatePayouts(previousPeriod());
  if (result.created > 0) {
    const finance = await prisma.user.findMany({ where: { roles: { some: { role: { in: ["accountant", "super_admin"] } } }, status: "Active" }, select: { id: true } });
    await Promise.all(finance.map((user) => notifyUser({ userId: user.id, type: "payout.ready", title: "Owner payouts are ready to check", message: `${result.created} payout${result.created === 1 ? " is" : "s are"} ready for ${previousPeriod()}. Check them against the statement, then pay.`, link: "/finance/payouts" })));
  }
}
