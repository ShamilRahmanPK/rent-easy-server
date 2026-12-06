import type { InvoiceItemKind, Prisma } from "@prisma/client";
import { conflict, notFound, unprocessable } from "../lib/errors.js";
import { formatPropertyCode, formatUnitCode } from "../lib/formatCode.js";
import { prisma } from "../lib/prisma.js";
import { notifyUser } from "./notifications.js";
import { getSetting, setSetting } from "./settings.js";

// Rent billing, the way a property manager's books work:
//
//   1. Every active tenancy gets one bill a month (rent, association dues, any services). It is made ahead of time.
//   2. The tenant pays; the accountant records the payment, and later matches it to the bank, GCash or Maya statement.
//   3. A bill not paid after its grace days is overdue; the accountant adds the late fee once, after looking at it.
//   4. Mistakes are fixed with a visible adjustment or by voiding the bill, never by editing history.

const DAY_MS = 24 * 60 * 60 * 1000;
export const round2 = (value: number) => Math.round(value * 100) / 100;

// ───────────── Settings ─────────────

export interface FinanceSettings {
  // Percent of the rent charged once when a bill stays unpaid after the grace days.
  lateFeePercent: number;
  graceDays: number;
  // How many days before a month starts its bills are made.
  invoiceLeadDays: number;
  // Charge the first and last month by the days actually lived in the home.
  prorate: boolean;
  // Add the property's association dues to the monthly bill.
  includeDues: boolean;
  // A refund at or above this amount needs a super admin to approve, not only the accountant (0 means no limit).
  refundSuperAdminLimit: number;
  // What RentEasy keeps from the rent it collects for an owner: a percent of the rent, or a fixed amount per rented home each month.
  mgmtFeeMode: "percent" | "fixed";
  mgmtFeeValue: number;
  // Owners are paid on this day of the month, for rent confirmed up to the end of the month before.
  payoutDay: number;
  // A payout at or above this amount needs a super admin to record it (0 means no limit).
  payoutSuperAdminLimit: number;
  // Shown to tenants on every bill: where to send the money.
  payInstructions: string;
  // RentEasy arranges repairs. A job priced at or below this goes ahead without asking the owner.
  repairAutoLimit: number;
  // A tenant must give notice at least this many days before moving out.
  noticeDays: number;
}

export const FINANCE_DEFAULTS: FinanceSettings = { lateFeePercent: 5, graceDays: 5, invoiceLeadDays: 10, prorate: true, includeDues: true, refundSuperAdminLimit: 0, mgmtFeeMode: "percent", mgmtFeeValue: 0, payoutDay: 5, payoutSuperAdminLimit: 0, payInstructions: "", repairAutoLimit: 2000, noticeDays: 30 };
const KEY = "finance";

export async function getFinanceSettings(): Promise<FinanceSettings> {
  const stored = await getSetting(KEY);
  if (!stored) return { ...FINANCE_DEFAULTS };
  try {
    return { ...FINANCE_DEFAULTS, ...(JSON.parse(stored) as Partial<FinanceSettings>) };
  } catch {
    return { ...FINANCE_DEFAULTS };
  }
}

export async function saveFinanceSettings(values: FinanceSettings): Promise<FinanceSettings> {
  await setSetting(KEY, JSON.stringify(values));
  return values;
}

// ───────────── Dates ─────────────

export const todayOnly = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
};
export const periodOf = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
const periodStart = (period: string) => new Date(`${period}-01T00:00:00.000Z`);
const periodEnd = (period: string) => {
  const start = periodStart(period);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
};
const daysInPeriod = (period: string) => periodEnd(period).getUTCDate();
export const nextPeriod = (period: string) => periodOf(new Date(Date.UTC(periodStart(period).getUTCFullYear(), periodStart(period).getUTCMonth() + 1, 1)));
export const isPeriod = (value: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

export const invoiceCode = (invoiceNumber: number) => `INV-${String(invoiceNumber).padStart(5, "0")}`;

// ───────────── Calculating a month ─────────────

const tenancyForBilling = {
  unit: { include: { property: { select: { id: true, propertyNumber: true, name: true, ownerId: true, associationDues: true } } } },
  tenant: { select: { id: true, fullName: true } },
  lease: { select: { monthlyRent: true, dueDay: true, status: true } },
} satisfies Prisma.TenancyInclude;
export type BillableTenancy = Prisma.TenancyGetPayload<{ include: typeof tenancyForBilling }>;
export const billableTenancyInclude = tenancyForBilling;

export interface BillLine { kind: InvoiceItemKind; label: string; amount: number }

// Days of the month the tenant has the home, which is every day unless they moved in or out during the month.
export function daysLivedIn(tenancy: Pick<BillableTenancy, "startDate" | "endDate">, period: string): number {
  const from = new Date(Math.max(periodStart(period).getTime(), tenancy.startDate.getTime()));
  const to = new Date(Math.min(periodEnd(period).getTime(), tenancy.endDate ? tenancy.endDate.getTime() : Infinity));
  return Math.max(0, Math.round((to.getTime() - from.getTime()) / DAY_MS) + 1);
}

export function monthlyLines(tenancy: BillableTenancy, period: string, settings: FinanceSettings): BillLine[] {
  const monthDays = daysInPeriod(period);
  const lived = daysLivedIn(tenancy, period);
  const partial = settings.prorate && lived > 0 && lived < monthDays;
  const share = partial ? lived / monthDays : 1;
  const rent = Number(tenancy.lease?.monthlyRent ?? tenancy.unit.monthlyRent);
  const lines: BillLine[] = [{ kind: "rent", label: partial ? `Rent for ${lived} of ${monthDays} days` : "Monthly rent", amount: round2(rent * share) }];
  const dues = Number(tenancy.unit.property.associationDues ?? 0);
  if (settings.includeDues && dues > 0) lines.push({ kind: "association_dues", label: partial ? `Association dues for ${lived} of ${monthDays} days` : "Association dues", amount: round2(dues * share) });
  return lines.filter((line) => line.amount > 0);
}

function dueDateFor(tenancy: BillableTenancy, period: string): Date {
  const day = Math.min(28, Math.max(1, tenancy.lease?.dueDay ?? 1));
  const due = new Date(periodStart(period).getTime() + (day - 1) * DAY_MS);
  return due < tenancy.startDate ? tenancy.startDate : due;
}

const periodLabel = (period: string) => periodStart(period).toLocaleDateString("en-PH", { month: "long", year: "numeric", timeZone: "UTC" });
export const pesoText = (value: number) => `PHP ${value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ───────────── Making and keeping bills ─────────────

export const invoiceInclude = {
  items: { orderBy: { createdAt: "asc" } },
  payments: { include: { recordedBy: { select: { fullName: true } }, checkedBy: { select: { fullName: true } } }, orderBy: { receivedAt: "asc" } },
  tenant: { select: { id: true, userNumber: true, fullName: true, email: true, phone: true } },
  tenancy: { select: { id: true, startDate: true, endDate: true, status: true, unit: { select: { id: true, unitSerial: true, unitNumber: true, property: { select: { id: true, propertyNumber: true, name: true, ownerId: true } } } } } },
} satisfies Prisma.InvoiceInclude;
export type InvoiceRecord = Prisma.InvoiceGetPayload<{ include: typeof invoiceInclude }>;

// Adds the items up and works out what has been paid. A payment the accountant disputed does not count.
export async function recalculate(invoiceId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const invoice = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { items: true, payments: true } });
  const total = round2(invoice.items.reduce((sum, item) => sum + Number(item.amount), 0));
  const paid = round2(invoice.payments.filter((payment) => payment.check !== "Disputed" && payment.check !== "Claimed").reduce((sum, payment) => sum + Number(payment.amount), 0));
  const status = invoice.status === "Void" ? "Void" : paid >= total && total > 0 ? "Paid" : paid > 0 ? "PartiallyPaid" : "Open";
  return db.invoice.update({ where: { id: invoiceId }, data: { total, paidTotal: paid, status } });
}

export async function createInvoice(input: {
  tenancyId: string;
  tenantId: string;
  period: string | null;
  title: string;
  dueDate: Date;
  items: BillLine[];
  note?: string | null;
  createdById: string;
}) {
  const total = round2(input.items.reduce((sum, item) => sum + item.amount, 0));
  const invoice = await prisma.invoice.create({
    data: {
      tenancyId: input.tenancyId,
      tenantId: input.tenantId,
      period: input.period,
      title: input.title,
      issueDate: todayOnly(),
      dueDate: input.dueDate,
      total,
      note: input.note ?? null,
      createdById: input.createdById,
      items: { create: input.items.map((item) => ({ kind: item.kind, label: item.label, amount: item.amount })) },
    },
  });
  return invoice;
}

export async function tellTenantAboutInvoice(invoice: { id: string; invoiceNumber: number; title: string; total: unknown; dueDate: Date; tenantId: string }) {
  await notifyUser({
    userId: invoice.tenantId,
    type: "invoice.new",
    title: "A new bill for your home",
    message: `${invoiceCode(invoice.invoiceNumber)}: ${invoice.title}, ${pesoText(Number(invoice.total))}, due ${invoice.dueDate.toISOString().slice(0, 10)}.`,
    link: `/my-bills/${invoice.id}`,
  });
}

// One month's bill for one tenancy. Does nothing if the month is already billed.
export async function ensureMonthlyInvoice(tenancy: BillableTenancy, period: string, settings: FinanceSettings, createdById: string): Promise<{ id: string; created: boolean } | null> {
  if (daysLivedIn(tenancy, period) === 0) return null;
  const existing = await prisma.invoice.findUnique({ where: { tenancyId_period: { tenancyId: tenancy.id, period } } });
  if (existing) return { id: existing.id, created: false };
  const items = monthlyLines(tenancy, period, settings);
  if (items.length === 0) return null;
  try {
    const invoice = await createInvoice({ tenancyId: tenancy.id, tenantId: tenancy.tenantId, period, title: `Rent for ${periodLabel(period)}`, dueDate: dueDateFor(tenancy, period), items, createdById });
    await tellTenantAboutInvoice(invoice);
    return { id: invoice.id, created: true };
  } catch (error) {
    // Two people pressing the button at once: the other one made it first.
    if ((error as { code?: string }).code === "P2002") return { id: (await prisma.invoice.findUniqueOrThrow({ where: { tenancyId_period: { tenancyId: tenancy.id, period } } })).id, created: false };
    throw error;
  }
}

export async function activeTenanciesFor(period: string): Promise<BillableTenancy[]> {
  return prisma.tenancy.findMany({
    where: { status: "Active", startDate: { lte: periodEnd(period) }, OR: [{ endDate: null }, { endDate: { gte: periodStart(period) } }] },
    include: tenancyForBilling,
  });
}

export async function generateMonth(period: string, createdById: string): Promise<{ created: number; existing: number }> {
  const settings = await getFinanceSettings();
  let created = 0, existing = 0;
  for (const tenancy of await activeTenanciesFor(period)) {
    const result = await ensureMonthlyInvoice(tenancy, period, settings, createdById);
    if (!result) continue;
    if (result.created) created += 1;
    else existing += 1;
  }
  return { created, existing };
}

// The books need an author for bills made by the schedule: the first active super admin.
async function systemActorId(): Promise<string | null> {
  const admin = await prisma.user.findFirst({ where: { status: "Active", roles: { some: { role: "super_admin" } } }, orderBy: { createdAt: "asc" }, select: { id: true } });
  return admin?.id ?? null;
}

// Runs in the background: bills for this month and, when the lead time has come, the next one.
export async function generateDueInvoices(): Promise<number> {
  const actorId = await systemActorId();
  if (!actorId) return 0;
  const settings = await getFinanceSettings();
  const today = todayOnly();
  const current = periodOf(today);
  const next = nextPeriod(current);
  let created = (await generateMonth(current, actorId)).created;
  if (periodStart(next).getTime() - today.getTime() <= settings.invoiceLeadDays * DAY_MS) created += (await generateMonth(next, actorId)).created;
  if (created > 0) console.log(`[jobs] made ${created} rent bill(s)`);
  return created;
}

// ───────────── Overdue and late fees ─────────────

export const isOpenStatus = (status: string) => status === "Open" || status === "PartiallyPaid";
export const isOverdue = (invoice: { status: string; dueDate: Date }) => isOpenStatus(invoice.status) && invoice.dueDate.getTime() < todayOnly().getTime();
export const balanceOf = (invoice: { total: unknown; paidTotal: unknown }) => round2(Number(invoice.total) - Number(invoice.paidTotal));

// Adds the late fee, once, to every monthly bill that is past its grace days. Returns how many were charged.
export async function applyLateFees(): Promise<{ charged: number; amount: number }> {
  const settings = await getFinanceSettings();
  if (settings.lateFeePercent <= 0) return { charged: 0, amount: 0 };
  const cutoff = addDays(todayOnly(), -settings.graceDays);
  const late = await prisma.invoice.findMany({
    where: { status: { in: ["Open", "PartiallyPaid"] }, period: { not: null }, dueDate: { lt: cutoff }, items: { none: { kind: "late_fee" } } },
    include: { items: true },
  });
  let charged = 0, amount = 0;
  for (const invoice of late) {
    const rent = invoice.items.filter((item) => item.kind === "rent").reduce((sum, item) => sum + Number(item.amount), 0);
    const fee = round2((rent * settings.lateFeePercent) / 100);
    if (fee <= 0) continue;
    await prisma.invoiceItem.create({ data: { invoiceId: invoice.id, kind: "late_fee", label: `Late fee (${settings.lateFeePercent}% after ${settings.graceDays} grace days)`, amount: fee } });
    await recalculate(invoice.id);
    await notifyUser({ userId: invoice.tenantId, type: "invoice.late_fee", title: "A late fee was added to your bill", message: `${invoiceCode(invoice.invoiceNumber)} was not paid by ${invoice.dueDate.toISOString().slice(0, 10)}, so a late fee of ${pesoText(fee)} was added.`, link: `/my-bills/${invoice.id}` });
    charged += 1;
    amount += fee;
  }
  return { charged, amount: round2(amount) };
}

// ───────────── Reading ─────────────

export async function loadInvoice(id: string): Promise<InvoiceRecord> {
  const invoice = await prisma.invoice.findUnique({ where: { id }, include: invoiceInclude });
  if (!invoice) throw notFound("Bill not found");
  return invoice;
}

export function assertInvoiceOpen(invoice: Pick<InvoiceRecord, "status">) {
  if (invoice.status === "Void") throw conflict("This bill was cancelled");
}

export function serializeInvoice(invoice: InvoiceRecord, options: { forTenant?: boolean } = {}) {
  const unit = invoice.tenancy.unit;
  const overdue = isOverdue(invoice);
  return {
    id: invoice.id,
    code: invoiceCode(invoice.invoiceNumber),
    title: invoice.title,
    period: invoice.period,
    status: invoice.status,
    overdue,
    issueDate: invoice.issueDate.toISOString().slice(0, 10),
    dueDate: invoice.dueDate.toISOString().slice(0, 10),
    total: Number(invoice.total),
    paid: Number(invoice.paidTotal),
    balance: invoice.status === "Void" ? 0 : balanceOf(invoice),
    note: invoice.note,
    voidReason: invoice.voidReason,
    tenant: { id: invoice.tenant.id, name: invoice.tenant.fullName, ...(options.forTenant ? {} : { email: invoice.tenant.email, phone: invoice.tenant.phone }) },
    home: { unitId: unit.id, unitCode: formatUnitCode(unit.unitSerial), unitNumber: unit.unitNumber, propertyId: unit.property.id, propertyCode: formatPropertyCode(unit.property.propertyNumber), propertyName: unit.property.name },
    items: invoice.items.map((item) => ({ id: item.id, kind: item.kind, label: item.label, amount: Number(item.amount) })),
    payments: invoice.payments.map((payment) => ({
      id: payment.id,
      amount: Number(payment.amount),
      method: payment.method,
      reference: payment.reference,
      note: payment.note,
      receivedAt: payment.receivedAt.toISOString().slice(0, 10),
      recordedBy: payment.recordedBy.fullName,
      // A tenant sees whether their payment counts yet, not the accountant's working notes.
      state: payment.check === "Claimed" ? "waiting" : payment.check === "Disputed" ? "rejected" : "counted",
      ...(options.forTenant ? {} : { check: payment.check, checkedBy: payment.checkedBy?.fullName ?? null, checkedAt: payment.checkedAt, statementRef: payment.statementRef }),
    })),
    createdAt: invoice.createdAt,
  };
}

export function assertPositiveItems(items: BillLine[]) {
  if (items.length === 0) throw unprocessable("Add at least one line to the bill");
  if (round2(items.reduce((sum, item) => sum + item.amount, 0)) <= 0) throw unprocessable("A bill must add up to more than zero");
}

// When a deal is completed: the first month's bill is made, and what is left of the advance (after the service fee) pays for it.
export async function applyAdvanceToFirstBill(tenancyId: string, applied: number, actorId: string): Promise<void> {
  try {
    const tenancy = await prisma.tenancy.findUnique({ where: { id: tenancyId }, include: tenancyForBilling });
    if (!tenancy) return;
    const settings = await getFinanceSettings();
    const result = await ensureMonthlyInvoice(tenancy, periodOf(tenancy.startDate), settings, actorId);
    if (!result || applied <= 0) return;
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: result.id } });
    const amount = Math.min(applied, balanceOf(invoice));
    if (amount <= 0) return;
    // This is a transfer inside the books, not new money, so it is already matched.
    await prisma.invoicePayment.create({ data: { invoiceId: invoice.id, amount, method: "other", reference: "Advance applied", note: "The renter's advance, after the service fee", receivedAt: todayOnly(), recordedById: actorId, check: "Confirmed", checkedById: actorId, checkedAt: new Date(), statementRef: "Applied from advance" } });
    await recalculate(invoice.id);
  } catch (error) {
    // The deal is already complete; the accountant can make the bill by hand.
    console.error("Could not make the first bill:", error);
  }
}
