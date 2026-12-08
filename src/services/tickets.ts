import type { MaintenanceStatus } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { isAccountant, isFinance, isStaff, type AuthUser } from "../middleware/auth.js";
import { caseInclude, viewOf, waitingOn } from "./cases.js";
import { invoiceCode } from "./billing.js";
import { maintenanceInclude, sidesOf } from "./maintenance.js";

// One list for every job that needs a person. A "ticket" is not a new record: it is the rent request, the repair,
// the payment waiting to be matched, the move-out or the deposit, shown together with who must act next.
export type TicketKind = "rent" | "repair" | "payment" | "moveout" | "deposit";
export type TicketWaiting = "team" | "owner" | "renter" | "accountant";
export type TicketAs = "team" | "finance" | "owner" | "renter";

export interface Ticket {
  key: string;
  kind: TicketKind;
  type: string;
  title: string;
  place: string;
  who: string;
  waiting: TicketWaiting | null;
  as: TicketAs;
  mine: boolean;
  stage: number;
  steps: string[];
  at: Date;
  ref: { type: "case" | "maintenance" | "invoice" | "tenancy"; id: string };
  // For moving out and deposits: the facts to show, so the page does not need to fetch the tenancy.
  facts?: Array<{ k: string; v: string }>;
}

const STEPS: Record<TicketKind, string[]> = {
  rent: ["Asked", "Checking", "Owner says yes", "Moving in"],
  repair: ["Reported", "Estimate", "Owner agrees", "Fixed"],
  payment: ["Claimed", "Matched", "Counted"],
  moveout: ["Notice", "Check home", "Settle deposit", "Done"],
  deposit: ["Proposed", "Approved", "Paid"],
};
export const TYPE_LABEL: Record<TicketKind, string> = { rent: "Rent request", repair: "Repair", payment: "Payment", moveout: "Move-out", deposit: "Deposit" };

// Is this ticket waiting on the person who is looking at it?
function isMine(user: AuthUser, waiting: TicketWaiting | null, as: TicketAs): boolean {
  if (!waiting) return false;
  if (waiting === "accountant") return as === "finance" || (as === "team" && isFinance(user));
  return waiting === as;
}

const ACTIVE: MaintenanceStatus[] = ["Open", "Acknowledged", "InProgress", "Resolved"];
const place = (unit: { unitNumber: string; property: { name: string } }) => `${unit.property.name}, ${unit.unitNumber}`;

export async function listTickets(user: AuthUser): Promise<Ticket[]> {
  const staff = isStaff(user);
  const finance = isFinance(user);
  const involved = (extra: object) => (staff || finance ? {} : { OR: [extra, { unit: { property: { ownerId: user.id } } }] });
  const out: Ticket[] = [];
  const push = (ticket: Omit<Ticket, "mine" | "steps" | "type" | "key"> & { key?: string }) => {
    out.push({ ...ticket, key: ticket.key ?? `${ticket.kind}:${ticket.ref.id}`, type: TYPE_LABEL[ticket.kind], steps: STEPS[ticket.kind], mine: isMine(user, ticket.waiting, ticket.as) });
  };

  // Rent requests.
  const cases = await prisma.rentRequest.findMany({ where: { status: "Pending", ...(staff || finance || isAccountant(user) ? {} : { OR: [{ userId: user.id }, { unit: { property: { ownerId: user.id } } }] }) }, include: caseInclude, orderBy: { lastActivityAt: "desc" }, take: 1000 });
  for (const record of cases) {
    const view = viewOf(user, record);
    if (!view) continue;
    const stage = record.stage === "OwnerAccepted" || record.stage === "Completed" ? 3 : record.stage === "OfferedToOwner" || record.stage === "OwnerDeclined" ? 2 : record.stage === "Submitted" ? 0 : 1;
    const waiting = waitingOn(record);
    push({ kind: "rent", title: view === "owner" ? "Someone asked for this home" : `${record.user.fullName} asks for this home`, place: place(record.unit), who: view === "owner" ? "A checked renter" : record.user.fullName, waiting, as: view === "staff" ? "team" : view, stage, at: record.lastActivityAt, ref: { type: "case", id: record.id } });
  }

  // Repairs. The accountant is not part of a repair.
  const repairs = await prisma.maintenanceRequest.findMany({ where: { status: { in: ACTIVE }, ...(staff ? {} : { OR: [{ reportedById: user.id }, { tenancy: { tenantId: user.id } }, { unit: { property: { ownerId: user.id } } }] }) }, include: maintenanceInclude, orderBy: { updatedAt: "desc" }, take: 1000 });
  for (const record of repairs) {
    const sides = sidesOf(user, record);
    if (sides.length === 0) continue;
    const as: TicketAs = sides.includes("staff") ? "team" : sides.includes("owner") ? "owner" : "renter";
    const waiting: TicketWaiting = record.approval === "Asked" ? "owner" : record.status === "Resolved" ? "renter" : "team";
    const stage = record.status === "Resolved" ? 3 : record.approval === "Asked" ? 2 : record.approval === "NotAsked" ? (record.status === "Open" ? 0 : 1) : 2;
    push({ kind: "repair", title: record.title, place: place(record.unit), who: record.reportedBy.fullName, waiting, as, stage, at: record.updatedAt, ref: { type: "maintenance", id: record.id } });
  }

  // Payments waiting to be matched to the bank statement.
  const payments = await prisma.invoicePayment.findMany({
    where: { check: { in: ["Claimed", "Unchecked"] }, invoice: { status: { not: "Void" }, ...(staff || finance ? {} : { tenantId: user.id }) } },
    include: { invoice: { include: { tenant: { select: { fullName: true } }, tenancy: { include: { unit: { include: { property: { select: { name: true } } } } } } } } },
    orderBy: { createdAt: "desc" },
    take: 1000,
  });
  for (const payment of payments) {
    const invoice = payment.invoice;
    const as: TicketAs = finance ? "finance" : staff ? "team" : "renter";
    push({ key: `payment:${payment.id}`, kind: "payment", title: `${payment.check === "Claimed" ? (as === "renter" ? "You said you paid" : "Tenant says paid") : "Payment recorded"}: PHP ${Number(payment.amount).toLocaleString("en-PH")}`, place: `${invoiceCode(invoice.invoiceNumber)} · ${place(invoice.tenancy.unit)}`, who: invoice.tenant.fullName, waiting: "accountant", as, stage: 0, at: payment.createdAt, ref: { type: "invoice", id: invoice.id } });
  }

  // Moving out, and the deposit that follows.
  const tenancies = await prisma.tenancy.findMany({
    where: { OR: [{ noticeGivenAt: { not: null }, status: "Active" }, { status: "Ended", OR: [{ depositReturn: null }, { depositReturn: { status: "Proposed" } }] }], ...involved({ tenantId: user.id }) },
    include: { tenant: { select: { fullName: true } }, unit: { include: { property: { select: { name: true, ownerId: true } } } }, depositReturn: true },
    orderBy: { updatedAt: "desc" },
    take: 1000,
  });
  for (const tenancy of tenancies) {
    const isTenant = tenancy.tenantId === user.id;
    const isOwner = tenancy.unit.property.ownerId === user.id;
    if (!staff && !finance && !isTenant && !isOwner) continue;
    const as: TicketAs = isTenant ? "renter" : isOwner ? "owner" : finance && !staff ? "finance" : "team";
    const peso = (value: unknown) => `PHP ${Number(value).toLocaleString("en-PH")}`;
    const day = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : "Not set");
    const baseFacts = [{ k: "Home", v: place(tenancy.unit) }, { k: "Tenant", v: tenancy.tenant.fullName }, { k: "Move-out date", v: day(tenancy.endDate) }, { k: "Notice given", v: tenancy.noticeGivenAt ? day(tenancy.noticeGivenAt) : "No notice" }];
    if (tenancy.depositReturn?.status === "Proposed") {
      if (as === "owner") continue;
      const ret = tenancy.depositReturn;
      push({ kind: "deposit", title: `Return the deposit: PHP ${Number(tenancy.depositReturn.refund).toLocaleString("en-PH")}`, place: place(tenancy.unit), who: tenancy.tenant.fullName, waiting: "accountant", as, stage: 1, at: ret.updatedAt, ref: { type: "tenancy", id: tenancy.id }, facts: [...baseFacts, { k: "Deposit held", v: peso(ret.held) }, { k: "Kept for damage or bills", v: peso(ret.deductions) }, { k: "To return", v: peso(ret.refund) }, { k: "Due by", v: day(ret.dueDate) }] });
    } else {
      const ended = tenancy.status === "Ended";
      if (as === "finance") continue;
      push({ kind: "moveout", title: ended ? "Moved out: settle the deposit" : `Leaving on ${tenancy.endDate?.toISOString().slice(0, 10) ?? "a date to set"}`, place: place(tenancy.unit), who: tenancy.tenant.fullName, waiting: "team", as, stage: ended ? 2 : 0, at: tenancy.updatedAt, ref: { type: "tenancy", id: tenancy.id }, facts: baseFacts });
    }
  }

  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}
