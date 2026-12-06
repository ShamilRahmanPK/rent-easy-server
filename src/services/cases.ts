import type { CaseStage, FileAsset, MessageThread, Prisma } from "@prisma/client";
import { writeAudit } from "../lib/audit.js";
import { conflict, forbidden, notFound, unprocessable } from "../lib/errors.js";
import { formatPropertyCode, formatUnitCode } from "../lib/formatCode.js";
import { prisma } from "../lib/prisma.js";
import { isAccountant, isStaff, type AuthUser } from "../middleware/auth.js";
import { maskContacts } from "./contactMask.js";
import { getDealSettings, serviceFeeFor } from "./deals.js";
import { serializeFile } from "./files.js";
import { createLeaseDraft } from "./leases.js";
import { findActiveUserIdsWithRoles, notifyAdmins, notifyUser } from "./notifications.js";
import { applyAdvanceToFirstBill } from "./billing.js";
import { createTenancy } from "./tenancy.js";

// A rent request is handled as a "case" by RentEasy:
//
//   Submitted -> InReview -> RenterConfirmed -> OfferedToOwner -> OwnerAccepted -> Completed
//                                                  \-> OwnerDeclined -> (the team decides) -> Closed
//
// The renter and the owner never talk to each other. Each has a conversation with the RentEasy team, and the team keeps private notes.
// While the request is open its status stays Pending; it becomes Approved when the deal is completed.
const DAY_MS = 24 * 60 * 60 * 1000;

export const caseInclude = {
  unit: { include: { property: { select: { id: true, propertyNumber: true, name: true, city: true, kind: true, ownerId: true, owner: { select: { id: true, fullName: true } } } } } },
  user: { select: { id: true, userNumber: true, fullName: true, email: true, phone: true, createdAt: true, emailVerified: true, idType: true, idNumber: true, idDocumentFileId: true } },
  assignedAdmin: { select: { id: true, fullName: true } },
  messages: { include: { author: { select: { id: true, fullName: true } }, files: true }, orderBy: { createdAt: "asc" } },
  payments: { include: { files: true, recordedBy: { select: { fullName: true } }, approvedBy: { select: { fullName: true } }, checkedBy: { select: { fullName: true } } }, orderBy: { receivedAt: "asc" } },
} satisfies Prisma.RentRequestInclude;

export type CaseRecord = Prisma.RentRequestGetPayload<{ include: typeof caseInclude }>;
// "finance" is the accountant: they see the case and its money, but do not run the deal.
export type CaseView = "staff" | "renter" | "owner" | "finance";

export const caseLink = (id: string) => `/cases/${id}`;
const firstName = (fullName: string) => fullName.trim().split(/\s+/)[0] ?? fullName;
// An owner sees "Anna R." until the lease is made, never the full name.
const shortName = (fullName: string) => {
  const parts = fullName.trim().split(/\s+/);
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1][0]}.` : parts[0];
};
const dayOnly = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);

// Staff manage a case unless they are the renter or the owner in it; then they see it as that person would.
export function viewOf(user: AuthUser, record: Pick<CaseRecord, "userId" | "offeredAt" | "unit">): CaseView | null {
  if (record.userId === user.id) return "renter";
  if (record.unit.property.ownerId === user.id) return record.offeredAt ? "owner" : null;
  if (isStaff(user)) return "staff";
  return isAccountant(user) ? "finance" : null;
}

export function money(record: Pick<CaseRecord, "payments">) {
  let advance = 0, refunded = 0, refundPending = 0, fee = 0, applied = 0;
  for (const payment of record.payments) {
    const amount = Number(payment.amount);
    if (payment.kind === "refund" && payment.approval === "Rejected") continue;
    if (payment.kind === "advance") advance += amount;
    else if (payment.kind === "refund") {
      // A refund still waiting for approval is already counted as leaving, so it cannot be asked for twice.
      if (payment.approval === "Pending") refundPending += amount;
      else refunded += amount;
    }
    else if (payment.kind === "applied_to_rent") applied += amount;
    else fee += amount;
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return { advanceReceived: round(advance), refunded: round(refunded), refundPending: round(refundPending), serviceFeeKept: round(fee), appliedToRent: round(applied), held: round(advance - refunded - refundPending - fee - applied) };
}

// Who has to do something next.
export type WaitingOn = "team" | "renter" | "owner" | null;
export function waitingOn(record: Pick<CaseRecord, "status" | "stage" | "messages">): WaitingOn {
  if (record.status !== "Pending") return null;
  const last = (thread: MessageThread) => record.messages.filter((m) => m.thread === thread && m.authorKind !== "system").at(-1);
  switch (record.stage) {
    case "InReview": {
      const latest = last("renter");
      return !latest || latest.authorKind === "renter" ? "team" : "renter";
    }
    case "OfferedToOwner":
      return last("owner")?.authorKind === "owner" ? "team" : "owner";
    default:
      return "team";
  }
}

export function actionsFor(user: AuthUser, record: CaseRecord): string[] {
  const view = viewOf(user, record);
  if (!view) return [];
  const open = record.status === "Pending";
  const actions: string[] = [];
  if (view === "renter") {
    if (open) actions.push("message", "withdraw");
    if (open && record.stage === "InReview") actions.push("confirm");
  } else if (view === "owner") {
    if (open) actions.push("message");
    if (open && record.stage === "OfferedToOwner") actions.push("accept", "decline");
  } else if (view === "finance") {
    // The accountant sees the case and handles its money; the deal itself belongs to the admins.
    if (open) {
      actions.push("message:internal");
      if (["RenterConfirmed", "OfferedToOwner", "OwnerAccepted"].includes(record.stage)) actions.push("record_advance");
    }
    if (money(record).held > 0) actions.push("refund");
  } else {
    if (open) {
      actions.push("message:renter", "message:internal");
      if (record.offeredAt) actions.push("message:owner");
      if (!record.assignedAdminId || record.stage === "Submitted") actions.push("take");
      actions.push("assign", "close");
      if (["RenterConfirmed", "OfferedToOwner", "OwnerAccepted"].includes(record.stage)) actions.push("record_advance");
      if (record.reservedUntil) actions.push("extend_hold");
      if (record.stage === "RenterConfirmed") actions.push("offer");
      if (record.stage === "OwnerAccepted") actions.push("finalize");
      if (money(record).held > 0) actions.push("refund");
    } else if (money(record).held > 0) {
      actions.push("refund");
    }
  }
  return actions;
}

function serializeMessage(message: CaseRecord["messages"][number], user: AuthUser) {
  return {
    id: message.id,
    thread: message.thread,
    authorKind: message.authorKind,
    authorName: message.authorKind === "system" ? "RentEasy" : message.authorKind === "team" ? `${firstName(message.author?.fullName ?? "Team")} (RentEasy)` : (message.author?.fullName ?? ""),
    body: message.body,
    masked: message.masked,
    createdAt: message.createdAt,
    mine: message.authorId === user.id,
    files: message.files.map((file: FileAsset) => serializeFile(file)),
  };
}

function serializePayment(payment: CaseRecord["payments"][number]) {
  return {
    id: payment.id,
    kind: payment.kind,
    amount: Number(payment.amount),
    method: payment.method,
    reference: payment.reference,
    note: payment.note,
    receivedAt: payment.receivedAt,
    recordedBy: payment.recordedBy.fullName,
    approval: payment.approval,
    approvedBy: payment.approvedBy?.fullName ?? null,
    approvalNote: payment.approvalNote,
    check: payment.check,
    checkedBy: payment.checkedBy?.fullName ?? null,
    checkedAt: payment.checkedAt,
    statementRef: payment.statementRef,
    files: payment.files.map((file: FileAsset) => serializeFile(file)),
  };
}

const unitSummary = (record: CaseRecord) => ({
  id: record.unit.id,
  code: formatUnitCode(record.unit.unitSerial),
  unitNumber: record.unit.unitNumber,
  unitType: record.unit.unitType,
  monthlyRent: Number(record.unit.monthlyRent),
  status: record.unit.status,
});
const propertySummary = (record: CaseRecord) => ({
  id: record.unit.property.id,
  code: formatPropertyCode(record.unit.property.propertyNumber),
  name: record.unit.property.name,
  city: record.unit.property.city,
  kind: record.unit.property.kind,
});
const offerSummary = (record: CaseRecord) =>
  record.offeredAt
    ? { sentAt: record.offeredAt, monthlyRent: Number(record.offerRent ?? record.unit.monthlyRent), moveInDate: dayOnly(record.offerMoveIn), leaseMonths: record.offerLeaseMonths, note: record.offerNote }
    : null;

// What the person looking at the case may see. The owner never sees the renter's contact details or the money.
export async function serializeCase(record: CaseRecord, user: AuthUser) {
  const view = viewOf(user, record);
  if (!view) throw notFound("Case not found");
  const settings = await getDealSettings();
  const base = {
    id: record.id,
    view,
    status: record.status,
    stage: record.stage,
    waitingOn: waitingOn(record),
    unit: unitSummary(record),
    property: propertySummary(record),
    createdAt: record.createdAt,
    lastActivityAt: record.lastActivityAt,
    completedAt: record.completedAt,
    closedReason: view === "owner" ? null : record.closedReason,
    reservedUntil: record.reservedUntil,
    actions: actionsFor(user, record),
    terms: { advanceMonths: settings.advanceMonths, advanceAmount: Math.round(Number(record.unit.monthlyRent) * settings.advanceMonths * 100) / 100, holdDays: settings.holdDays },
  };
  const request = { message: record.message, moveInDate: dayOnly(record.moveInDate), occupants: record.occupants, hasPets: record.hasPets, occupation: record.occupation, leaseMonths: record.leaseMonths };

  if (view === "renter") {
    const totals = money(record);
    return {
      ...base,
      request,
      offerSent: Boolean(record.offeredAt),
      ownerAnswered: record.ownerDecision !== null && record.stage !== "OwnerDeclined",
      messages: record.messages.filter((m) => m.thread === "renter").map((m) => serializeMessage(m, user)),
      money: { advanceReceived: totals.advanceReceived, refunded: totals.refunded, refundPending: totals.refundPending },
    };
  }
  if (view === "owner") {
    return {
      ...base,
      renter: { name: shortName(record.user.fullName), verified: Boolean(record.user.emailVerified && record.user.idType && record.user.idNumber && record.user.idDocumentFileId), memberSince: record.user.createdAt },
      request: { moveInDate: dayOnly(record.moveInDate), occupants: record.occupants, hasPets: record.hasPets, occupation: record.occupation, leaseMonths: record.leaseMonths },
      offer: offerSummary(record),
      decision: record.ownerDecision,
      messages: record.messages.filter((m) => m.thread === "owner").map((m) => serializeMessage(m, user)),
      advanceReceived: money(record).advanceReceived > 0,
    };
  }
  const totals = money(record);
  const fee = serviceFeeFor(settings, Number(record.offerRent ?? record.unit.monthlyRent));
  return {
    ...base,
    request,
    renter: { id: record.user.id, userId: record.user.userNumber, name: record.user.fullName, email: record.user.email, phone: record.user.phone, verified: Boolean(record.user.emailVerified && record.user.idType && record.user.idNumber && record.user.idDocumentFileId), memberSince: record.user.createdAt },
    owner: { id: record.unit.property.owner.id, name: record.unit.property.owner.fullName },
    assignedAdmin: record.assignedAdmin ? { id: record.assignedAdmin.id, name: record.assignedAdmin.fullName } : null,
    offer: offerSummary(record),
    decision: record.ownerDecision,
    ownerNote: record.ownerNote,
    renterConfirmedAt: record.renterConfirmedAt,
    messages: record.messages.map((m) => serializeMessage(m, user)),
    payments: record.payments.map(serializePayment),
    money: totals,
    serviceFee: { amount: fee, mode: settings.serviceFeeMode, value: settings.serviceFeeValue },
  };
}

export function serializeCaseItem(record: CaseRecord, user: AuthUser) {
  const view = viewOf(user, record);
  if (!view) throw notFound("Case not found");
  return {
    id: record.id,
    view,
    status: record.status,
    stage: record.stage,
    waitingOn: waitingOn(record),
    unit: unitSummary(record),
    property: propertySummary(record),
    renterName: view === "owner" ? shortName(record.user.fullName) : record.user.fullName,
    moveInDate: dayOnly(record.moveInDate),
    assignedAdmin: view !== "owner" && view !== "renter" && record.assignedAdmin ? { id: record.assignedAdmin.id, name: record.assignedAdmin.fullName } : null,
    reservedUntil: record.reservedUntil,
    lastActivityAt: record.lastActivityAt,
    createdAt: record.createdAt,
    messageCount: record.messages.filter((m) => (view === "staff" || view === "finance" ? true : m.thread === (view === "owner" ? "owner" : "renter"))).length,
    ...(view === "staff" || view === "finance" ? { held: money(record).held } : {}),
  };
}

export async function loadCaseFor(user: AuthUser, id: string): Promise<CaseRecord> {
  const record = await prisma.rentRequest.findUnique({ where: { id }, include: caseInclude });
  if (!record || !viewOf(user, record)) throw notFound("Case not found");
  return record;
}

// ───────────── Messages and notices ─────────────

export async function addMessage(input: { caseId: string; thread: MessageThread; author: AuthUser | null; kind: "renter" | "owner" | "team" | "system"; body: string }) {
  // The other side must not be able to pass a phone number or an email around the team.
  const masked = input.kind === "renter" || input.kind === "owner" ? maskContacts(input.body) : { text: input.body, masked: false };
  const message = await prisma.caseMessage.create({ data: { caseId: input.caseId, thread: input.thread, authorId: input.author?.id ?? null, authorKind: input.kind, body: masked.text, masked: masked.masked } });
  await prisma.rentRequest.update({ where: { id: input.caseId }, data: { lastActivityAt: new Date() } });
  return message;
}

async function teamToTell(record: CaseRecord, exceptUserId?: string): Promise<string[]> {
  if (record.assignedAdminId && record.assignedAdminId !== exceptUserId) return [record.assignedAdminId];
  if (record.assignedAdminId) return [];
  const admins = await prisma.user.findMany({ where: { status: "Active", roles: { some: { role: { in: ["admin", "super_admin"] } } }, id: { not: exceptUserId ?? "" } }, select: { id: true } });
  return admins.map((admin) => admin.id);
}

// One simple email for every step of a case.
const caseEmail = (headline: string, details: string) => ({ template: "case_update", variables: { headline, details } });

export async function tellRenter(record: CaseRecord, title: string, message: string) {
  await notifyUser({ userId: record.userId, type: "case.update", title, message, link: caseLink(record.id), email: caseEmail(title, message) });
}
export async function tellOwner(record: CaseRecord, title: string, message: string) {
  await notifyUser({ userId: record.unit.property.ownerId, type: "case.update", title, message, link: caseLink(record.id), email: caseEmail(title, message) });
}
// The accountant is told about money: new requests, advances to check, refunds to approve.
export async function tellFinance(record: Pick<CaseRecord, "id">, title: string, message: string, exceptUserId?: string) {
  const ids = (await findActiveUserIdsWithRoles(["accountant"])).filter((id) => id !== exceptUserId);
  await Promise.all(ids.map((userId) => notifyUser({ userId, type: "case.finance", title, message, link: caseLink(record.id) })));
}
export async function tellTeam(record: CaseRecord, title: string, message: string, exceptUserId?: string) {
  const ids = await teamToTell(record, exceptUserId);
  await Promise.all(ids.map((userId) => notifyUser({ userId, type: "case.team", title, message, link: caseLink(record.id) })));
}

// ───────────── Reserving a home ─────────────

// The home is held for this renter. Other renters cannot see or request it while it is held.
export async function holdHome(record: CaseRecord, days: number): Promise<Date> {
  const until = new Date(Date.now() + days * DAY_MS);
  await prisma.$transaction(async (tx) => {
    const unit = await tx.unit.findUniqueOrThrow({ where: { id: record.unitId } });
    if (unit.status === "Occupied" || unit.status === "UnderMaintenance") throw conflict(`This home is ${unit.status === "Occupied" ? "already rented" : "under maintenance"}`);
    if (unit.status === "Reserved" && !record.reservedUntil) throw conflict("This home is already reserved for another renter");
    await tx.unit.update({ where: { id: unit.id }, data: { status: "Reserved" } });
    await tx.rentRequest.update({ where: { id: record.id }, data: { reservedUntil: until, lastActivityAt: new Date() } });
  });
  return until;
}

export async function releaseHold(record: Pick<CaseRecord, "id" | "unitId" | "reservedUntil">) {
  if (!record.reservedUntil) return;
  await prisma.$transaction(async (tx) => {
    await tx.unit.updateMany({ where: { id: record.unitId, status: "Reserved" }, data: { status: "Vacant" } });
    await tx.rentRequest.update({ where: { id: record.id }, data: { reservedUntil: null } });
  });
}

// ───────────── Ending a case ─────────────

export async function closeCase(record: CaseRecord, actor: AuthUser, options: { reason: string; keepAdvance?: boolean; byRenter?: boolean; request?: Parameters<typeof writeAudit>[0]["request"] }) {
  if (record.status !== "Pending") throw conflict("This case is already finished");
  const held = money(record).held;
  if (held > 0 && !options.keepAdvance && !options.byRenter) {
    throw conflict(`PHP ${held.toLocaleString("en-PH")} of the renter's advance is still held. Record the refund first, or say that it is kept`);
  }
  await releaseHold(record);
  await prisma.rentRequest.update({
    where: { id: record.id },
    data: { status: options.byRenter ? "Cancelled" : "Rejected", stage: "Closed", closedReason: options.reason.slice(0, 300), decidedById: options.byRenter ? null : actor.id, decidedAt: new Date(), lastActivityAt: new Date() },
  });
  await writeAudit({ request: options.request, actorId: actor.id, action: options.byRenter ? "case.withdraw" : "case.close", entity: "RentRequest", entityId: record.id, after: { reason: options.reason } });

  const after = await prisma.rentRequest.findUniqueOrThrow({ where: { id: record.id }, include: caseInclude });
  if (options.byRenter) {
    await tellTeam(after, "A renter withdrew a request", `${record.user.fullName} withdrew the request for ${record.unit.property.name}, ${record.unit.unitNumber}.${held > 0 ? ` PHP ${held.toLocaleString("en-PH")} of their advance is still held and may need a refund.` : ""}`, actor.id);
    if (record.offeredAt) await tellOwner(after, "A renter withdrew", `The renter interested in ${record.unit.unitNumber} at ${record.unit.property.name} is no longer going ahead.`);
    return after;
  }
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `This request was closed. ${options.reason}` });
  await tellRenter(after, "Your rent request was closed", `${record.unit.property.name}, ${record.unit.unitNumber}: ${options.reason}`);
  if (record.offeredAt) {
    await addMessage({ caseId: record.id, thread: "owner", author: null, kind: "system", body: "This request was closed. No further answer is needed." });
    await tellOwner(after, "A request was closed", `The request for ${record.unit.unitNumber} at ${record.unit.property.name} was closed by RentEasy. No answer is needed.`);
  }
  return after;
}

// The deal is agreed by both sides: the renter becomes the tenant, the service fee is taken from the advance, and a lease is drafted.
export async function finalizeCase(record: CaseRecord, actor: AuthUser, options: { startDate: Date; request?: Parameters<typeof writeAudit>[0]["request"] }) {
  if (record.status !== "Pending") throw conflict("This case is already finished");
  if (record.stage !== "OwnerAccepted") throw conflict("The owner has not accepted yet");

  const tenancy = await createTenancy({ unitId: record.unitId, tenantId: record.userId, startDate: options.startDate, createdById: actor.id, approvedRequestId: record.id });

  const settings = await getDealSettings();
  const fee = serviceFeeFor(settings, Number(record.offerRent ?? record.unit.monthlyRent));
  const held = money(record).held;
  const taken = Math.min(fee, Math.max(0, held));
  await prisma.$transaction(async (tx) => {
    await tx.rentRequest.update({ where: { id: record.id }, data: { status: "Approved", stage: "Completed", decidedById: actor.id, decidedAt: new Date(), completedAt: new Date(), reservedUntil: null, lastActivityAt: new Date() } });
    if (taken > 0) await tx.casePayment.create({ data: { caseId: record.id, kind: "service_fee", amount: taken, method: "other", note: "Service fee kept from the advance", receivedAt: new Date(), recordedById: actor.id } });
    // What is left of the advance becomes the first month's rent, so nothing stays "held" once the deal is done.
    const rest = Math.round((held - taken) * 100) / 100;
    if (rest > 0) await tx.casePayment.create({ data: { caseId: record.id, kind: "applied_to_rent", amount: rest, method: "other", note: "Applied to the first month's rent", receivedAt: new Date(), recordedById: actor.id } });
  });
  if (fee > taken) {
    await addMessage({ caseId: record.id, thread: "internal", author: actor, kind: "team", body: `Service fee: PHP ${fee.toLocaleString("en-PH")}. Only PHP ${taken.toLocaleString("en-PH")} could be kept from the advance, so PHP ${(fee - taken).toLocaleString("en-PH")} is still to be collected.` });
  }
  const lease = await createLeaseDraft(tenancy.id, actor.id);
  // The first month's bill is made now, and what is left of the advance pays for it.
  await applyAdvanceToFirstBill(tenancy.id, Math.round((held - taken) * 100) / 100, actor.id);
  await tellFinance(record, "A deal is complete", `${record.user.fullName} is now the tenant of ${record.unit.property.name}, ${record.unit.unitNumber}. Service fee kept: PHP ${taken.toLocaleString("en-PH")}.${fee > taken ? ` PHP ${(fee - taken).toLocaleString("en-PH")} of the fee is still to be collected.` : ""}`, actor.id);
  await writeAudit({ request: options.request, actorId: actor.id, action: "case.finalize", entity: "RentRequest", entityId: record.id, after: { tenancyId: tenancy.id, leaseId: lease.id, fee: taken } });

  const after = await prisma.rentRequest.findUniqueOrThrow({ where: { id: record.id }, include: caseInclude });
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: "Everything is agreed. You are now the tenant of this home. We are preparing your lease agreement for you to read and sign." });
  await addMessage({ caseId: record.id, thread: "owner", author: null, kind: "system", body: "Everything is agreed. The renter is now your tenant. A lease agreement is being prepared for both of you to sign." });
  await tellRenter(after, "Your rental is confirmed", `You are now the tenant of ${record.unit.property.name}, ${record.unit.unitNumber}. Your lease agreement is being prepared for you to read and sign.`);
  await tellOwner(after, "A tenant is confirmed for your home", `${record.unit.unitNumber} at ${record.unit.property.name} is rented. A lease agreement is being prepared for you and the tenant to sign.`);
  return { record: after, tenancyId: tenancy.id, leaseId: lease.id };
}

// ───────────── Background jobs ─────────────

// A hold that ran out frees the home again, unless the owner already agreed.
export async function expireReservations(): Promise<number> {
  const due = await prisma.rentRequest.findMany({ where: { status: "Pending", reservedUntil: { lt: new Date() }, stage: { not: "OwnerAccepted" } }, include: caseInclude });
  for (const record of due) {
    await releaseHold(record);
    await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: "The time we held this home for you has ended, and it is available to others again. Tell us if you still want it and we will try to hold it again." });
    await addMessage({ caseId: record.id, thread: "internal", author: null, kind: "system", body: "The hold on this home ended. Extend it, close the case, or record a refund if one is due." });
    await tellRenter(record, "The hold on your home ended", `${record.unit.property.name}, ${record.unit.unitNumber} is available to others again. Tell us if you still want it.`);
    await tellTeam(record, "A hold ended", `${record.unit.property.name}, ${record.unit.unitNumber}: the reservation for ${record.user.fullName} ran out.`);
  }
  return due.length;
}

// Cases nobody has touched are brought back to the team's attention, once a day.
export async function nudgeStaleCases(): Promise<number> {
  const settings = await getDealSettings();
  const dayAgo = new Date(Date.now() - DAY_MS);
  const ownerSince = new Date(Date.now() - settings.ownerAnswerDays * DAY_MS);
  const candidates = await prisma.rentRequest.findMany({ where: { status: "Pending", lastActivityAt: { lt: dayAgo }, OR: [{ nudgedAt: null }, { nudgedAt: { lt: dayAgo } }] }, include: caseInclude });
  let nudged = 0;
  for (const record of candidates) {
    const who = waitingOn(record);
    if (who === "team") {
      await tellTeam(record, "A rental case is waiting for you", `${record.user.fullName} for ${record.unit.property.name}, ${record.unit.unitNumber} has been waiting more than a day.`);
    } else if (who === "owner" && record.offeredAt && record.offeredAt < ownerSince) {
      await tellOwner(record, "RentEasy is waiting for your answer", `A verified renter is interested in ${record.unit.unitNumber} at ${record.unit.property.name}. Please accept or decline.`);
      await tellTeam(record, "An owner has not answered", `${record.unit.property.owner.fullName} has not answered the offer for ${record.unit.property.name}, ${record.unit.unitNumber} yet.`);
    } else continue;
    await prisma.rentRequest.update({ where: { id: record.id }, data: { nudgedAt: new Date() } });
    nudged += 1;
  }
  return nudged;
}

export function assertStaffNotInvolved(user: AuthUser, record: Pick<CaseRecord, "userId" | "unit">) {
  if (record.userId === user.id) throw forbidden("You cannot manage your own request. Ask another admin");
  if (record.unit.property.ownerId === user.id) throw forbidden("You cannot manage a request for your own home. Ask another admin");
}

export function assertOpen(record: Pick<CaseRecord, "status">) {
  if (record.status !== "Pending") throw conflict("This case is already finished");
}

export function assertStage(record: Pick<CaseRecord, "stage">, allowed: CaseStage[], message: string) {
  if (!allowed.includes(record.stage)) throw conflict(message);
}

export const unprocessableIf = (condition: unknown, message: string) => {
  if (condition) throw unprocessable(message);
};
