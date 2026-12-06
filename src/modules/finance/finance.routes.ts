import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { routeParam } from "../../lib/http.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { isoDateField, moneyField, toDateOnly } from "../../lib/validation.js";
import { currentUser, isSuperAdmin, requireAuth, requireFinance } from "../../middleware/auth.js";
import {
  applyLateFees,
  assertInvoiceOpen,
  assertPositiveItems,
  balanceOf,
  billableTenancyInclude,
  createInvoice,
  generateMonth,
  getFinanceSettings,
  invoiceCode,
  isOpenStatus,
  isPeriod,
  loadInvoice,
  nextPeriod,
  periodOf,
  pesoText,
  recalculate,
  round2,
  saveFinanceSettings,
  serializeInvoice,
  tellTenantAboutInvoice,
  todayOnly,
  invoiceInclude,
  type BillLine,
} from "../../services/billing.js";
import { addMessage, caseInclude, caseLink, tellRenter } from "../../services/cases.js";
import { formatPropertyCode } from "../../lib/formatCode.js";
import { findActiveUserIdsWithRoles, notifyUser } from "../../services/notifications.js";
import { depositReturnInclude, payReturn, serializeReturn } from "../../services/moveOut.js";
import { addAdjustment, discardDraft, generatePayouts, markPaid, payoutInclude, previousPeriod, removeLine, serializePayout } from "../../services/payouts.js";

// Mounted at /api/finance. The accountant's books: bills, payments, reconciliation, refund approvals. A super admin can do the same.
export const financeRouter = Router();
financeRouter.use(requireAuth, requireFinance);

const DAY_MS = 24 * 60 * 60 * 1000;
const methodField = z.enum(["gcash", "maya", "bank", "cash", "other"]);
const sumOf = (rows: Array<{ amount: unknown }>) => round2(rows.reduce((total, row) => total + Number(row.amount), 0));
const day = (date: Date) => date.toISOString().slice(0, 10);

// ───────────── Overview ─────────────

financeRouter.get("/summary", async (_request, response) => {
  const [toApprove, unchecked, disputed, overdueRows] = await Promise.all([
    prisma.casePayment.count({ where: { kind: "refund", approval: "Pending" } }),
    Promise.all([prisma.invoicePayment.count({ where: { check: { in: ["Unchecked", "Claimed"] } } }), prisma.casePayment.count({ where: { kind: { in: ["advance", "refund"] }, approval: "Approved", check: "Unchecked" } })]),
    Promise.all([prisma.invoicePayment.count({ where: { check: "Disputed" } }), prisma.casePayment.count({ where: { check: "Disputed" } })]),
    prisma.invoice.count({ where: { status: { in: ["Open", "PartiallyPaid"] }, dueDate: { lt: todayOnly() } } }),
  ]);
  const [claimed, payoutsToPay] = await Promise.all([prisma.invoicePayment.count({ where: { check: "Claimed" } }), prisma.payout.count({ where: { status: "Draft", net: { gt: 0 } } })]);
  const depositsToReturn = await prisma.depositReturn.count({ where: { status: "Proposed" } });
  response.json({ toApprove, toReconcile: unchecked[0] + unchecked[1], disputed: disputed[0] + disputed[1], overdue: overdueRows, claimed, payoutsToPay, depositsToReturn });
});

financeRouter.get("/overview", async (_request, response) => {
  const today = todayOnly();
  const month = periodOf(today);
  const monthStart = new Date(`${month}-01T00:00:00.000Z`);
  const nextMonthStart = new Date(`${nextPeriod(month)}-01T00:00:00.000Z`);
  const weekAhead = new Date(today.getTime() + 7 * DAY_MS);
  const sixMonthsAgo = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5, 1));

  const [openInvoices, monthInvoices, monthPayments, recentInvoices, recentPayments, caseMoney, fees, refundsAwaiting] = await Promise.all([
    prisma.invoice.findMany({ where: { status: { in: ["Open", "PartiallyPaid"] } }, select: { total: true, paidTotal: true, dueDate: true } }),
    prisma.invoice.findMany({ where: { status: { not: "Void" }, period: month }, select: { total: true } }),
    prisma.invoicePayment.findMany({ where: { receivedAt: { gte: monthStart, lt: nextMonthStart }, check: { notIn: ["Disputed", "Claimed"] } }, select: { amount: true } }),
    prisma.invoice.findMany({ where: { status: { not: "Void" }, period: { not: null }, dueDate: { gte: sixMonthsAgo } }, select: { dueDate: true, total: true } }),
    prisma.invoicePayment.findMany({ where: { receivedAt: { gte: sixMonthsAgo }, check: { notIn: ["Disputed", "Claimed"] } }, select: { amount: true, receivedAt: true } }),
    prisma.casePayment.findMany({ where: { approval: { not: "Rejected" } }, select: { kind: true, amount: true, approval: true } }),
    prisma.casePayment.findMany({ where: { kind: "service_fee", receivedAt: { gte: monthStart, lt: nextMonthStart } }, select: { amount: true } }),
    prisma.casePayment.findMany({ where: { kind: "refund", approval: "Pending" }, select: { amount: true } }),
  ]);

  const owing = openInvoices.map((row) => ({ ...row, balance: balanceOf(row) }));
  const overdue = owing.filter((row) => row.dueDate < today);
  const dueSoon = owing.filter((row) => row.dueDate >= today && row.dueDate <= weekAhead);
  const dealSum = (kind: string, approval?: string) => sumOf(caseMoney.filter((row) => row.kind === kind && (!approval || row.approval === approval)));
  const heldAdvances = round2(dealSum("advance") - dealSum("refund") - dealSum("service_fee") - dealSum("applied_to_rent"));

  const months = new Map<string, { month: string; billed: number; collected: number }>();
  for (let step = 0; step < 6; step += 1) {
    const key = periodOf(new Date(Date.UTC(sixMonthsAgo.getUTCFullYear(), sixMonthsAgo.getUTCMonth() + step, 1)));
    months.set(key, { month: key, billed: 0, collected: 0 });
  }
  for (const row of recentInvoices) {
    const slot = months.get(periodOf(row.dueDate));
    if (slot) slot.billed += Number(row.total);
  }
  for (const row of recentPayments) {
    const slot = months.get(periodOf(row.receivedAt));
    if (slot) slot.collected += Number(row.amount);
  }

  response.json({
    month,
    billedThisMonth: sumOf(monthInvoices.map((row) => ({ amount: row.total }))),
    collectedThisMonth: sumOf(monthPayments),
    outstanding: round2(owing.reduce((total, row) => total + row.balance, 0)),
    outstandingCount: owing.length,
    overdue: { count: overdue.length, amount: round2(overdue.reduce((total, row) => total + row.balance, 0)) },
    dueSoon: { count: dueSoon.length, amount: round2(dueSoon.reduce((total, row) => total + row.balance, 0)) },
    dealFeesThisMonth: sumOf(fees),
    advancesHeld: heldAdvances,
    refundsAwaiting: { count: refundsAwaiting.length, amount: sumOf(refundsAwaiting) },
    byMonth: [...months.values()].map((row) => ({ ...row, billed: round2(row.billed), collected: round2(row.collected) })),
  });
});

// ───────────── Bills ─────────────

const listSchema = paginationSchema.extend({
  status: z.enum(["all", "open", "overdue", "paid", "void"]).default("open"),
  period: z.string().refine(isPeriod, "Use the format YYYY-MM").optional(),
  q: z.string().trim().max(100).optional(),
});

financeRouter.get("/invoices", async (request, response) => {
  const { page, pageSize, status, period, q } = listSchema.parse(request.query);
  const today = todayOnly();
  const code = q ? Number(q.replace(/\D/g, "")) : NaN;
  const where: Prisma.InvoiceWhereInput = {
    AND: [
      status === "open" ? { status: { in: ["Open", "PartiallyPaid"] } } : status === "overdue" ? { status: { in: ["Open", "PartiallyPaid"] }, dueDate: { lt: today } } : status === "paid" ? { status: "Paid" } : status === "void" ? { status: "Void" } : {},
      period ? { period } : {},
      q
        ? { OR: [...(Number.isInteger(code) && code > 0 ? [{ invoiceNumber: code }] : []), { tenant: { fullName: { contains: q } } }, { tenancy: { unit: { unitNumber: { contains: q } } } }, { tenancy: { unit: { property: { name: { contains: q } } } } }] }
        : {},
    ],
  };
  const [total, rows] = await Promise.all([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({ where, include: invoiceInclude, orderBy: [{ dueDate: "asc" }, { invoiceNumber: "asc" }], ...pageWindow(page, pageSize) }),
  ]);
  response.json(pageResult(rows.map((row) => serializeInvoice(row)), total, page, pageSize));
});

financeRouter.get("/invoices/:id", async (request, response) => {
  response.json(serializeInvoice(await loadInvoice(routeParam(request, "id"))));
});

// Homes that have a tenant right now, for choosing who to bill.
financeRouter.get("/tenancies", async (request, response) => {
  const q = z.string().trim().max(100).optional().parse(request.query.q);
  const rows = await prisma.tenancy.findMany({
    where: { status: "Active", ...(q ? { OR: [{ tenant: { fullName: { contains: q } } }, { unit: { unitNumber: { contains: q } } }, { unit: { property: { name: { contains: q } } } }] } : {}) },
    include: billableTenancyInclude,
    orderBy: { startDate: "desc" },
    take: 30,
  });
  response.json(
    rows.map((row) => ({
      id: row.id,
      tenantId: row.tenantId,
      tenant: row.tenant.fullName,
      home: `${row.unit.property.name}, ${row.unit.unitNumber}`,
      propertyCode: formatPropertyCode(row.unit.property.propertyNumber),
      monthlyRent: Number(row.lease?.monthlyRent ?? row.unit.monthlyRent),
    }))
  );
});

const lineSchema = z.object({
  kind: z.enum(["rent", "association_dues", "utility", "service", "deposit", "adjustment"]),
  label: z.string().trim().min(2, "Say what the charge is for").max(160),
  amount: z.coerce.number().max(999_999_999).refine((value) => value !== 0, "Enter an amount"),
});
const newInvoiceSchema = z.object({
  tenancyId: z.string().max(50),
  title: z.string().trim().min(2).max(160),
  dueDate: isoDateField,
  note: z.string().trim().max(1000).optional(),
  items: z.array(lineSchema).min(1).max(20),
});

financeRouter.post("/invoices", async (request, response) => {
  const user = currentUser(request);
  const input = newInvoiceSchema.parse(request.body);
  for (const item of input.items) if (item.amount < 0 && item.kind !== "adjustment") throw unprocessable("Only an adjustment can be a negative amount");
  assertPositiveItems(input.items as BillLine[]);
  const tenancy = await prisma.tenancy.findUnique({ where: { id: input.tenancyId } });
  if (!tenancy || tenancy.status !== "Active") throw notFound("There is no active tenancy to bill");
  const invoice = await createInvoice({ tenancyId: tenancy.id, tenantId: tenancy.tenantId, period: null, title: input.title, dueDate: toDateOnly(input.dueDate), items: input.items as BillLine[], note: input.note, createdById: user.id });
  await tellTenantAboutInvoice(invoice);
  await writeAudit({ request, actorId: user.id, action: "invoice.create", entity: "Invoice", entityId: invoice.id, after: { total: Number(invoice.total) } });
  response.status(201).json(serializeInvoice(await loadInvoice(invoice.id)));
});

// Makes the monthly bill for every active tenancy that does not have one yet.
financeRouter.post("/invoices/generate", async (request, response) => {
  const user = currentUser(request);
  const { period } = z.object({ period: z.string().refine(isPeriod, "Use the format YYYY-MM") }).parse(request.body);
  const result = await generateMonth(period, user.id);
  await writeAudit({ request, actorId: user.id, action: "invoice.generate", entity: "Invoice", after: { period, ...result } });
  response.json(result);
});

financeRouter.post("/invoices/late-fees", async (request, response) => {
  const user = currentUser(request);
  const result = await applyLateFees();
  await writeAudit({ request, actorId: user.id, action: "invoice.late_fees", entity: "Invoice", after: result });
  response.json(result);
});

const addItemSchema = z.object({
  kind: z.enum(["utility", "service", "deposit", "adjustment", "late_fee"]),
  label: z.string().trim().min(3, "Say why in a few words").max(160),
  amount: z.coerce.number().max(999_999_999).refine((value) => value !== 0, "Enter an amount"),
});

// A change to a bill is always a visible line, so the history can be followed.
financeRouter.post("/invoices/:id/items", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  assertInvoiceOpen(invoice);
  const input = addItemSchema.parse(request.body);
  if (input.amount < 0 && input.kind !== "adjustment") throw unprocessable("Only an adjustment can be a negative amount");
  const newTotal = round2(Number(invoice.total) + input.amount);
  if (newTotal < Number(invoice.paidTotal)) throw conflict(`${pesoText(Number(invoice.paidTotal))} is already paid, so the bill cannot go below that`);
  if (newTotal <= 0) throw unprocessable("A bill must stay above zero. Cancel it instead");
  await prisma.invoiceItem.create({ data: { invoiceId: invoice.id, kind: input.kind, label: input.label, amount: input.amount } });
  await recalculate(invoice.id);
  await writeAudit({ request, actorId: user.id, action: "invoice.add_item", entity: "Invoice", entityId: invoice.id, after: input });
  const after = await loadInvoice(invoice.id);
  if (input.amount > 0) await notifyUser({ userId: invoice.tenantId, type: "invoice.changed", title: "Your bill changed", message: `${invoiceCode(invoice.invoiceNumber)}: ${input.label}, ${pesoText(input.amount)}. New total ${pesoText(Number(after.total))}.`, link: `/my-bills/${invoice.id}` });
  response.status(201).json(serializeInvoice(after));
});

financeRouter.delete("/invoices/:id/items/:itemId", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  assertInvoiceOpen(invoice);
  const item = invoice.items.find((entry) => entry.id === routeParam(request, "itemId"));
  if (!item) throw notFound("Line not found");
  if (item.kind === "rent") throw conflict("The rent line cannot be removed. Cancel the bill instead");
  const newTotal = round2(Number(invoice.total) - Number(item.amount));
  if (newTotal < Number(invoice.paidTotal)) throw conflict("The bill cannot go below what is already paid");
  if (newTotal <= 0) throw unprocessable("A bill must stay above zero. Cancel it instead");
  await prisma.invoiceItem.delete({ where: { id: item.id } });
  await recalculate(invoice.id);
  await writeAudit({ request, actorId: user.id, action: "invoice.remove_item", entity: "Invoice", entityId: invoice.id, before: { label: item.label, amount: Number(item.amount) } });
  response.json(serializeInvoice(await loadInvoice(invoice.id)));
});

const paymentSchema = z.object({
  amount: moneyField,
  method: methodField,
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(300).optional(),
  receivedAt: isoDateField.optional(),
  // Tick when the payment was entered straight from the statement, so it needs no second check.
  matchedToStatement: z.boolean().optional(),
});

financeRouter.post("/invoices/:id/payments", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  assertInvoiceOpen(invoice);
  const input = paymentSchema.parse(request.body);
  const balance = balanceOf(invoice);
  if (balance <= 0) throw conflict("This bill is already paid");
  if (input.amount > balance + 0.005) throw unprocessable(`Only ${pesoText(balance)} is still owed on this bill`);
  const receivedAt = input.receivedAt ? toDateOnly(input.receivedAt) : todayOnly();
  if (receivedAt.getTime() > todayOnly().getTime()) throw unprocessable("The payment date cannot be in the future");
  if (input.method !== "cash" && !input.reference) throw unprocessable("Add the reference number from the bank, GCash or Maya, so the payment can be matched later");

  const payment = await prisma.invoicePayment.create({
    data: {
      invoiceId: invoice.id,
      amount: input.amount,
      method: input.method,
      reference: input.reference ?? null,
      note: input.note ?? null,
      receivedAt,
      recordedById: user.id,
      ...(input.matchedToStatement ? { check: "Confirmed" as const, checkedById: user.id, checkedAt: new Date(), statementRef: input.reference ?? "statement" } : {}),
    },
  });
  const after = await recalculate(invoice.id);
  await writeAudit({ request, actorId: user.id, action: "invoice.payment", entity: "Invoice", entityId: invoice.id, after: { paymentId: payment.id, amount: input.amount, method: input.method } });
  await notifyUser({
    userId: invoice.tenantId,
    type: "invoice.paid",
    title: after.status === "Paid" ? "Your bill is paid" : "We received your payment",
    message: `${pesoText(input.amount)} received for ${invoiceCode(invoice.invoiceNumber)}.${after.status === "Paid" ? " Thank you, nothing more is due on this bill." : ` ${pesoText(balanceOf(after))} is still due.`}`,
    link: `/my-bills/${invoice.id}`,
  });
  response.status(201).json(serializeInvoice(await loadInvoice(invoice.id)));
});

financeRouter.post("/invoices/:id/void", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  assertInvoiceOpen(invoice);
  const { reason } = z.object({ reason: z.string().trim().min(5, "Say why in at least 5 characters").max(300) }).parse(request.body);
  if (Number(invoice.paidTotal) > 0) throw conflict("This bill has payments. Mark them disputed first, or refund them, before cancelling it");
  await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "Void", voidReason: reason } });
  await writeAudit({ request, actorId: user.id, action: "invoice.void", entity: "Invoice", entityId: invoice.id, after: { reason } });
  await notifyUser({ userId: invoice.tenantId, type: "invoice.void", title: "A bill was cancelled", message: `${invoiceCode(invoice.invoiceNumber)} was cancelled. ${reason}`, link: `/my-bills/${invoice.id}` });
  response.json(serializeInvoice(await loadInvoice(invoice.id)));
});

financeRouter.post("/invoices/:id/remind", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  if (!isOpenStatus(invoice.status)) throw conflict("Nothing is due on this bill");
  await notifyUser({ userId: invoice.tenantId, type: "invoice.reminder", title: "A reminder about your bill", message: `${invoiceCode(invoice.invoiceNumber)}: ${pesoText(balanceOf(invoice))} is due ${day(invoice.dueDate)}.`, link: `/my-bills/${invoice.id}` });
  await writeAudit({ request, actorId: user.id, action: "invoice.remind", entity: "Invoice", entityId: invoice.id });
  response.json({ ok: true });
});

// ───────────── Reconciliation: match payments to the statement ─────────────

interface MoneyRow {
  source: "rent" | "deal";
  id: string;
  kind: "rent_payment" | "advance" | "refund";
  amount: number;
  method: string;
  reference: string | null;
  receivedAt: string;
  who: string;
  what: string;
  link: string;
  recordedBy: string;
  check: string;
  checkedBy: string | null;
  checkedAt: Date | null;
  statementRef: string | null;
}

const stateSchema = paginationSchema.extend({
  state: z.enum(["unchecked", "disputed", "confirmed", "all"]).default("unchecked"),
  source: z.enum(["all", "rent", "deal"]).default("all"),
  from: isoDateField.optional(),
  to: isoDateField.optional(),
});
const checkFilter = (state: string): Prisma.EnumPaymentCheckFilter | undefined => (state === "unchecked" ? { in: ["Unchecked", "Claimed"] } : state === "disputed" ? { equals: "Disputed" } : state === "confirmed" ? { equals: "Confirmed" } : undefined);

async function moneyRows(input: { state: string; source: string; from?: string; to?: string }): Promise<MoneyRow[]> {
  const check = checkFilter(input.state);
  const dates = { ...(input.from ? { gte: toDateOnly(input.from) } : {}), ...(input.to ? { lte: toDateOnly(input.to) } : {}) };
  const receivedAt = input.from || input.to ? { receivedAt: dates } : {};
  const [rent, deals] = await Promise.all([
    input.source === "deal" ? [] : prisma.invoicePayment.findMany({ where: { ...(check ? { check } : {}), ...receivedAt }, include: { recordedBy: { select: { fullName: true } }, checkedBy: { select: { fullName: true } }, invoice: { select: { id: true, invoiceNumber: true, tenant: { select: { fullName: true } } } } }, orderBy: { receivedAt: "desc" }, take: 1000 }),
    input.source === "rent" ? [] : prisma.casePayment.findMany({ where: { kind: { in: ["advance", "refund"] }, approval: "Approved", ...(check ? { check } : {}), ...receivedAt }, include: { recordedBy: { select: { fullName: true } }, checkedBy: { select: { fullName: true } }, case: { select: { id: true, user: { select: { fullName: true } }, unit: { select: { unitNumber: true, property: { select: { name: true } } } } } } }, orderBy: { receivedAt: "desc" }, take: 1000 }),
  ]);
  const rows: MoneyRow[] = [
    ...rent.map((p): MoneyRow => ({ source: "rent", id: p.id, kind: "rent_payment", amount: Number(p.amount), method: p.method, reference: p.reference, receivedAt: day(p.receivedAt), who: p.invoice.tenant.fullName, what: `Rent bill ${invoiceCode(p.invoice.invoiceNumber)}`, link: `/finance/invoices/${p.invoice.id}`, recordedBy: p.recordedBy.fullName, check: p.check, checkedBy: p.checkedBy?.fullName ?? null, checkedAt: p.checkedAt, statementRef: p.statementRef })),
    ...deals.map((p): MoneyRow => ({ source: "deal", id: p.id, kind: p.kind === "refund" ? "refund" : "advance", amount: Number(p.amount), method: p.method, reference: p.reference, receivedAt: day(p.receivedAt), who: p.case.user.fullName, what: `${p.kind === "refund" ? "Refund" : "Advance"} for ${p.case.unit.property.name}, ${p.case.unit.unitNumber}`, link: caseLink(p.case.id), recordedBy: p.recordedBy.fullName, check: p.check, checkedBy: p.checkedBy?.fullName ?? null, checkedAt: p.checkedAt, statementRef: p.statementRef })),
  ];
  return rows.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}

financeRouter.get("/reconciliation", async (request, response) => {
  const { page, pageSize, ...filters } = stateSchema.parse(request.query);
  const rows = await moneyRows(filters);
  const start = (page - 1) * pageSize;
  // Money in (rent and advances) and money out (refunds) are shown apart, since a statement lists them apart.
  const totals = { in: round2(rows.filter((row) => row.kind !== "refund").reduce((sum, row) => sum + row.amount, 0)), out: round2(rows.filter((row) => row.kind === "refund").reduce((sum, row) => sum + row.amount, 0)) };
  response.json({ ...pageResult(rows.slice(start, start + pageSize), rows.length, page, pageSize), totals });
});

const checkSchema = z.object({
  result: z.enum(["Confirmed", "Disputed", "Unchecked"]),
  statementRef: z.string().trim().max(120).optional(),
});

async function setCheck(source: "rent" | "deal", id: string, result: "Confirmed" | "Disputed" | "Unchecked", statementRef: string | undefined, userId: string) {
  if (source === "rent" && result !== "Confirmed") {
    const paidOut = await prisma.payoutLine.findFirst({ where: { invoicePaymentId: id, payout: { status: "Paid" } } });
    if (paidOut) throw conflict("This payment was already paid out to the owner, so its match cannot be changed");
  }
  const data = { check: result, checkedById: result === "Unchecked" ? null : userId, checkedAt: result === "Unchecked" ? null : new Date(), statementRef: result === "Unchecked" ? null : (statementRef ?? null) };
  if (source === "rent") {
    const payment = await prisma.invoicePayment.findUnique({ where: { id } });
    if (!payment) throw notFound("Payment not found");
    await prisma.invoicePayment.update({ where: { id }, data });
    await recalculate(payment.invoiceId);
    return payment.invoiceId;
  }
  const payment = await prisma.casePayment.findUnique({ where: { id } });
  if (!payment || !["advance", "refund"].includes(payment.kind)) throw notFound("Payment not found");
  if (payment.approval !== "Approved") throw conflict("A refund must be approved before it can be matched");
  await prisma.casePayment.update({ where: { id }, data });
  return payment.caseId;
}

financeRouter.post("/reconciliation/:source/:id", async (request, response) => {
  const user = currentUser(request);
  const source = z.enum(["rent", "deal"]).parse(routeParam(request, "source"));
  const input = checkSchema.parse(request.body);
  if (input.result === "Confirmed" && !input.statementRef) throw unprocessable("Add the statement line or reference you matched it to");
  await setCheck(source, routeParam(request, "id"), input.result, input.statementRef, user.id);
  await writeAudit({ request, actorId: user.id, action: `payment.${input.result.toLowerCase()}`, entity: source === "rent" ? "InvoicePayment" : "CasePayment", entityId: routeParam(request, "id"), after: input });
  response.json({ ok: true });
});

const bulkSchema = z.object({
  items: z.array(z.object({ source: z.enum(["rent", "deal"]), id: z.string().max(50) })).min(1).max(200),
  statementRef: z.string().trim().min(1, "Add the statement name or date, for example GCash Dec 2026").max(120),
});

// Confirms many payments at once against one statement.
financeRouter.post("/reconciliation/bulk", async (request, response) => {
  const user = currentUser(request);
  const input = bulkSchema.parse(request.body);
  let confirmed = 0;
  for (const item of input.items) {
    try {
      await setCheck(item.source, item.id, "Confirmed", input.statementRef, user.id);
      confirmed += 1;
    } catch {
      // A payment that cannot be matched (for example a refund not yet approved) is skipped.
    }
  }
  await writeAudit({ request, actorId: user.id, action: "payment.bulk_confirm", entity: "Payment", after: { count: confirmed, statementRef: input.statementRef } });
  response.json({ confirmed, skipped: input.items.length - confirmed });
});

// ───────────── Approvals: refunds ─────────────

financeRouter.get("/approvals", async (request, response) => {
  const state = z.enum(["pending", "decided"]).default("pending").parse(request.query.state);
  const user = currentUser(request);
  const settings = await getFinanceSettings();
  const rows = await prisma.casePayment.findMany({
    where: { kind: "refund", ...(state === "pending" ? { approval: "Pending" } : { approval: { in: ["Approved", "Rejected"] } }) },
    include: { recordedBy: { select: { id: true, fullName: true } }, approvedBy: { select: { fullName: true } }, case: { select: { id: true, user: { select: { fullName: true } }, unit: { select: { unitNumber: true, property: { select: { name: true } } } } } } },
    orderBy: state === "pending" ? { createdAt: "asc" } : { approvedAt: "desc" },
    take: 100,
  });
  response.json(
    rows.map((row) => {
      const amount = Number(row.amount);
      const needsSuperAdmin = settings.refundSuperAdminLimit > 0 && amount >= settings.refundSuperAdminLimit;
      return {
        id: row.id,
        caseId: row.case.id,
        amount,
        method: row.method,
        reference: row.reference,
        note: row.note,
        requestedBy: row.recordedBy.fullName,
        requestedAt: row.createdAt,
        renter: row.case.user.fullName,
        home: `${row.case.unit.property.name}, ${row.case.unit.unitNumber}`,
        approval: row.approval,
        decidedBy: row.approvedBy?.fullName ?? null,
        decidedAt: row.approvedAt,
        decisionNote: row.approvalNote,
        needsSuperAdmin,
        canDecide: row.approval === "Pending" && row.recordedBy.id !== user.id && (!needsSuperAdmin || isSuperAdmin(user)),
      };
    })
  );
});

const decisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().trim().max(300).optional(),
  // The accountant pays the refund out, so the real method and reference are entered here.
  method: methodField.optional(),
  reference: z.string().trim().max(120).optional(),
});

financeRouter.post("/approvals/:id", async (request, response) => {
  const user = currentUser(request);
  const input = decisionSchema.parse(request.body);
  const payment = await prisma.casePayment.findUnique({ where: { id: routeParam(request, "id") }, include: { case: { include: caseInclude } } });
  if (!payment || payment.kind !== "refund") throw notFound("Refund not found");
  if (payment.approval !== "Pending") throw conflict("This refund was already decided");
  if (payment.recordedById === user.id) throw forbidden("Another person has to approve a refund you asked for");
  const settings = await getFinanceSettings();
  const amount = Number(payment.amount);
  if (settings.refundSuperAdminLimit > 0 && amount >= settings.refundSuperAdminLimit && !isSuperAdmin(user)) throw forbidden(`A refund of ${pesoText(settings.refundSuperAdminLimit)} or more needs a super admin`);
  if (input.decision === "reject" && !input.note) throw unprocessable("Say why the refund is not approved");
  if (input.decision === "approve" && payment.method !== "cash" && !(input.reference ?? payment.reference)) throw unprocessable("Add the reference of the transfer you made");

  const record = payment.case;
  await prisma.casePayment.update({
    where: { id: payment.id },
    data:
      input.decision === "approve"
        ? { approval: "Approved", approvedById: user.id, approvedAt: new Date(), approvalNote: input.note ?? null, method: input.method ?? payment.method, reference: input.reference ?? payment.reference, receivedAt: todayOnly() }
        : { approval: "Rejected", approvedById: user.id, approvedAt: new Date(), approvalNote: input.note ?? null },
  });
  await prisma.rentRequest.update({ where: { id: record.id }, data: { lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: `refund.${input.decision}`, entity: "CasePayment", entityId: payment.id, after: { amount, note: input.note } });

  const home = `${record.unit.property.name}, ${record.unit.unitNumber}`;
  if (input.decision === "approve") {
    const reference = input.reference ?? payment.reference;
    await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `We refunded ${pesoText(amount)} to you${reference ? ` (reference ${reference})` : ""}.` });
    await tellRenter(record, "Your advance was refunded", `${pesoText(amount)} was sent back to you for ${home}.`);
    await addMessage({ caseId: record.id, thread: "internal", author: null, kind: "system", body: `Refund of ${pesoText(amount)} approved by ${user.fullName}.` });
  } else {
    await addMessage({ caseId: record.id, thread: "internal", author: null, kind: "system", body: `Refund of ${pesoText(amount)} was not approved by ${user.fullName}: ${input.note}` });
  }
  await notifyUser({ userId: payment.recordedById, type: "case.finance", title: input.decision === "approve" ? "Your refund was approved" : "Your refund was not approved", message: `${home}: ${pesoText(amount)}${input.note ? `. ${input.note}` : ""}`, link: caseLink(record.id) });
  response.json({ ok: true });
});

// ───────────── Owner payouts ─────────────

financeRouter.get("/payouts", async (request, response) => {
  const { status, period } = z.object({ status: z.enum(["Draft", "Paid"]).optional(), period: z.string().regex(/^\d{4}-\d{2}$/).optional() }).parse(request.query);
  const rows = await prisma.payout.findMany({ where: { ...(status ? { status } : {}), ...(period ? { period } : {}) }, include: payoutInclude, orderBy: [{ period: "desc" }, { number: "desc" }], take: 200 });
  const settings = await getFinanceSettings();
  response.json({ items: rows.map((row) => serializePayout(row)), feeSet: settings.mgmtFeeValue > 0, payoutDay: settings.payoutDay, suggestedPeriod: previousPeriod() });
});

financeRouter.post("/payouts/generate", async (request, response) => {
  const user = currentUser(request);
  const { period } = z.object({ period: z.string().regex(/^\d{4}-\d{2}$/, "Choose a month") }).parse(request.body);
  if (!isPeriod(period)) throw unprocessable("Choose a month");
  const result = await generatePayouts(period);
  await writeAudit({ request, actorId: user.id, action: "payout.generate", entity: "Payout", entityId: period, after: result });
  response.json(result);
});

async function loadPayout(id: string) {
  const payout = await prisma.payout.findUnique({ where: { id }, include: payoutInclude });
  if (!payout) throw notFound("Payout not found");
  return payout;
}

financeRouter.get("/payouts/:id", async (request, response) => {
  response.json(serializePayout(await loadPayout(routeParam(request, "id"))));
});

financeRouter.post("/payouts/:id/lines", async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  const input = z.object({ label: z.string().trim().min(3, "Say what this is for").max(160), amount: z.coerce.number().refine((value) => value !== 0 && Math.abs(value) <= 9_999_999, "Enter an amount") }).parse(request.body);
  await addAdjustment(id, input.label, round2(input.amount));
  await writeAudit({ request, actorId: user.id, action: "payout.adjust", entity: "Payout", entityId: id, after: input });
  response.status(201).json(serializePayout(await loadPayout(id)));
});

financeRouter.delete("/payouts/:id/lines/:lineId", async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  await removeLine(id, routeParam(request, "lineId"));
  await writeAudit({ request, actorId: user.id, action: "payout.unadjust", entity: "Payout", entityId: id });
  response.json(serializePayout(await loadPayout(id)));
});

financeRouter.post("/payouts/:id/pay", async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  const input = z.object({ method: methodField, reference: z.string().trim().min(2, "Add the reference number of the transfer").max(120), paidAt: isoDateField.optional() }).parse(request.body);
  const paidAt = input.paidAt ? toDateOnly(input.paidAt) : todayOnly();
  if (paidAt.getTime() > todayOnly().getTime()) throw unprocessable("The date cannot be in the future");
  await markPaid(id, { method: input.method, reference: input.reference, paidAt }, { id: user.id, isSuperAdmin: isSuperAdmin(user) });
  await writeAudit({ request, actorId: user.id, action: "payout.paid", entity: "Payout", entityId: id, after: { method: input.method, reference: input.reference } });
  response.json(serializePayout(await loadPayout(id)));
});

financeRouter.delete("/payouts/:id", async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  await discardDraft(id);
  await writeAudit({ request, actorId: user.id, action: "payout.discard", entity: "Payout", entityId: id });
  response.status(204).end();
});

// ───────────── Deposit returns ─────────────

financeRouter.get("/deposits", async (_request, response) => {
  const rows = await prisma.depositReturn.findMany({ include: depositReturnInclude, orderBy: [{ status: "asc" }, { dueDate: "asc" }], take: 200 });
  response.json({ items: rows.map(serializeReturn) });
});

financeRouter.post("/deposits/:id/pay", async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  const input = z.object({ method: methodField, reference: z.string().trim().min(2, "Add the reference number of the transfer").max(120), paidAt: isoDateField.optional() }).parse(request.body);
  const paidAt = input.paidAt ? toDateOnly(input.paidAt) : todayOnly();
  if (paidAt.getTime() > todayOnly().getTime()) throw unprocessable("The date cannot be in the future");
  await payReturn(id, { method: input.method, reference: input.reference, paidAt }, { id: user.id, isSuperAdmin: isSuperAdmin(user) });
  await writeAudit({ request, actorId: user.id, action: "deposit.paid", entity: "DepositReturn", entityId: id, after: { method: input.method, reference: input.reference } });
  response.json(serializeReturn(await prisma.depositReturn.findUniqueOrThrow({ where: { id }, include: depositReturnInclude })));
});

// ───────────── Settings ─────────────

const settingsSchema = z.object({
  lateFeePercent: z.coerce.number().min(0).max(50),
  graceDays: z.coerce.number().int().min(0).max(60),
  invoiceLeadDays: z.coerce.number().int().min(0).max(28),
  prorate: z.boolean(),
  includeDues: z.boolean(),
  refundSuperAdminLimit: z.coerce.number().min(0).max(999_999_999),
  mgmtFeeMode: z.enum(["percent", "fixed"]),
  mgmtFeeValue: z.coerce.number().min(0).max(999_999),
  payoutDay: z.coerce.number().int().min(1).max(28),
  payoutSuperAdminLimit: z.coerce.number().min(0).max(999_999_999),
  payInstructions: z.string().trim().max(600),
  repairAutoLimit: z.coerce.number().min(0).max(999_999),
  noticeDays: z.coerce.number().int().min(0).max(180),
}).refine((value) => value.mgmtFeeMode !== "percent" || value.mgmtFeeValue <= 50, { message: "A percent fee cannot be more than 50", path: ["mgmtFeeValue"] });

financeRouter.get("/settings", async (_request, response) => {
  response.json(await getFinanceSettings());
});

financeRouter.put("/settings", async (request, response) => {
  const user = currentUser(request);
  const input = settingsSchema.parse(request.body);
  const before = await getFinanceSettings();
  const saved = await saveFinanceSettings(input);
  await writeAudit({ request, actorId: user.id, action: "finance.settings", entity: "SystemSetting", entityId: "finance", before, after: saved });
  response.json(saved);
});

// ───────────── Export ─────────────

const csvCell = (value: unknown) => {
  const text = value === null || value === undefined ? "" : String(value);
  // A cell that starts with = + - or @ could run as a formula in a spreadsheet, so it is prefixed.
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

financeRouter.get("/export", async (request, response) => {
  const filters = stateSchema.omit({ page: true, pageSize: true }).parse({ state: "all", ...request.query });
  const rows = await moneyRows(filters);
  const header = ["Date", "Type", "Who", "What", "Direction", "Amount", "Method", "Reference", "Recorded by", "Matched", "Matched by", "Statement"];
  const lines = rows.map((row) => [row.receivedAt, row.kind.replace("_", " "), row.who, row.what, row.kind === "refund" ? "Out" : "In", row.amount.toFixed(2), row.method, row.reference, row.recordedBy, row.check, row.checkedBy, row.statementRef].map(csvCell).join(","));
  response.setHeader("Content-Type", "text/csv; charset=utf-8");
  response.setHeader("Content-Disposition", `attachment; filename="renteasy-payments-${day(todayOnly())}.csv"`);
  response.send([header.join(","), ...lines].join("\n"));
});

// ───────────── What a tenant sees ─────────────

// Mounted at /api/bills. A tenant sees their own bills and nothing else.
export const billsRouter = Router();
billsRouter.use(requireAuth);

billsRouter.get("/", async (request, response) => {
  const user = currentUser(request);
  const rows = await prisma.invoice.findMany({ where: { tenantId: user.id, status: { not: "Void" } }, include: invoiceInclude, orderBy: [{ dueDate: "desc" }], take: 100 });
  const items = rows.map((row) => serializeInvoice(row, { forTenant: true }));
  const settings = await getFinanceSettings();
  response.json({
    payInstructions: settings.payInstructions,
    items,
    due: round2(items.filter((row) => row.status !== "Paid").reduce((sum, row) => sum + row.balance, 0)),
    overdue: items.filter((row) => row.overdue).length,
  });
});

billsRouter.get("/:id", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  // Anyone else gets "not found", so bill numbers cannot be probed.
  if (invoice.tenantId !== user.id) throw notFound("Bill not found");
  response.json({ ...serializeInvoice(invoice, { forTenant: true }), payInstructions: (await getFinanceSettings()).payInstructions });
});

// "I paid": the tenant tells us about a payment they sent. It shows on the bill as waiting, and counts only after the accountant sees it in the statement.
billsRouter.post("/:id/paid", async (request, response) => {
  const user = currentUser(request);
  const invoice = await loadInvoice(routeParam(request, "id"));
  if (invoice.tenantId !== user.id) throw notFound("Bill not found");
  assertInvoiceOpen(invoice);
  const input = z.object({ amount: moneyField, method: methodField, reference: z.string().trim().max(120).optional(), note: z.string().trim().max(300).optional(), paidOn: isoDateField.optional() }).parse(request.body);
  const balance = balanceOf(invoice);
  if (balance <= 0) throw conflict("This bill is already paid");
  if (input.amount > balance + 0.005) throw unprocessable(`Only ${pesoText(balance)} is still owed on this bill`);
  if (input.method !== "cash" && !input.reference) throw unprocessable("Add the reference number from your bank, GCash or Maya, so we can find your payment");
  const paidOn = input.paidOn ? toDateOnly(input.paidOn) : todayOnly();
  if (paidOn.getTime() > todayOnly().getTime()) throw unprocessable("The date cannot be in the future");
  if (invoice.payments.filter((payment) => payment.check === "Claimed").length >= 3) throw conflict("You already told us about payments on this bill. We are checking them.");
  if (input.reference && invoice.payments.some((payment) => payment.reference?.toLowerCase() === input.reference?.toLowerCase())) throw conflict("A payment with this reference is already on the bill");
  const payment = await prisma.invoicePayment.create({ data: { invoiceId: invoice.id, amount: input.amount, method: input.method, reference: input.reference ?? null, note: input.note ?? null, receivedAt: paidOn, recordedById: user.id, check: "Claimed" } });
  const finance = await findActiveUserIdsWithRoles(["accountant"]);
  await Promise.all(finance.map((userId) => notifyUser({ userId, type: "invoice.claimed", title: "A tenant says they paid", message: `${invoice.tenant.fullName} says ${pesoText(input.amount)} was paid for ${invoiceCode(invoice.invoiceNumber)}. Find it in the statement and match it.`, link: `/finance/invoices/${invoice.id}` })));
  await writeAudit({ request, actorId: user.id, action: "invoice.claim", entity: "Invoice", entityId: invoice.id, after: { paymentId: payment.id, amount: input.amount } });
  response.status(201).json({ ...serializeInvoice(await loadInvoice(invoice.id), { forTenant: true }), payInstructions: (await getFinanceSettings()).payInstructions });
});

