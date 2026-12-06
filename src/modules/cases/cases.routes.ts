import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { routeParam } from "../../lib/http.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../../lib/errors.js";
import { pageResult, pageWindow, paginationSchema } from "../../lib/pagination.js";
import { prisma } from "../../lib/prisma.js";
import { isoDateField, toDateOnly } from "../../lib/validation.js";
import { currentUser, isAccountant, isStaff, isSuperAdmin, requireAuth, requireSuperAdmin, type AuthUser } from "../../middleware/auth.js";
import { uploadLimiter } from "../../middleware/rateLimit.js";
import { documentUpload } from "../../middleware/upload.js";
import {
  addMessage,
  assertOpen,
  assertStaffNotInvolved,
  assertStage,
  caseInclude,
  caseLink,
  closeCase,
  finalizeCase,
  holdHome,
  loadCaseFor,
  money,
  serializeCase,
  serializeCaseItem,
  tellFinance,
  tellOwner,
  tellRenter,
  tellTeam,
  viewOf,
  waitingOn,
} from "../../services/cases.js";
import { getFinanceSettings } from "../../services/billing.js";
import { getDealSettings } from "../../services/deals.js";
import { removeStoredFiles, storePrivateFile } from "../../services/files.js";
import { notifyUser } from "../../services/notifications.js";

// Mounted at /api/cases. A rent request handled by RentEasy: the renter, the owner and the team each have their own conversation.
const casesRouter = Router();
casesRouter.use(requireAuth);

const MAX_MESSAGE_FILES = 3;
const MAX_MESSAGE_LENGTH = 3000;
const peso = (value: number) => `PHP ${value.toLocaleString("en-PH", { maximumFractionDigits: 2 })}`;
const DAY_MS = 24 * 60 * 60 * 1000;

const listSchema = paginationSchema.extend({
  view: z.enum(["open", "closed", "all"]).default("open"),
  stage: z.enum(["Submitted", "InReview", "RenterConfirmed", "OfferedToOwner", "OwnerAccepted", "OwnerDeclined", "Completed", "Closed"]).optional(),
  assigned: z.enum(["me", "none", "any"]).optional(),
  waitingOn: z.enum(["team", "renter", "owner"]).optional(),
  role: z.enum(["renter", "owner"]).optional(),
  q: z.string().trim().max(100).optional(),
});
const messageSchema = z.object({ thread: z.enum(["renter", "owner", "internal"]).optional(), body: z.string().max(MAX_MESSAGE_LENGTH).default("") });
const assignSchema = z.object({ adminId: z.string().max(50) });
const paymentSchema = z.object({
  amount: z.coerce.number().positive("Enter the amount").max(99_999_999),
  method: z.enum(["gcash", "maya", "bank", "cash", "other"]),
  reference: z.string().trim().max(120).optional(),
  note: z.string().trim().max(1000).optional(),
  receivedAt: isoDateField.optional(),
});
const holdSchema = z.object({ days: z.coerce.number().int().min(1).max(14) });
const offerSchema = z.object({
  monthlyRent: z.coerce.number().positive().max(999_999_999).optional(),
  moveInDate: isoDateField.optional(),
  leaseMonths: z.coerce.number().int().min(1).max(120).optional(),
  note: z.string().trim().max(1500).optional(),
});
const ownerResponseSchema = z.object({ action: z.enum(["accept", "decline"]), note: z.string().trim().max(1500).optional() });
const finalizeSchema = z.object({ startDate: isoDateField.optional() });
const closeSchema = z.object({ reason: z.string().trim().min(5, "Say why in at least 5 characters").max(300), keepAdvance: z.boolean().optional() });

async function visibleWhere(user: AuthUser, role?: "renter" | "owner"): Promise<Prisma.RentRequestWhereInput> {
  const mine: Prisma.RentRequestWhereInput = { userId: user.id };
  const owned: Prisma.RentRequestWhereInput = { offeredAt: { not: null }, unit: { property: { ownerId: user.id } } };
  if (role === "renter") return mine;
  if (role === "owner") return owned;
  return isStaff(user) || isAccountant(user) ? {} : { OR: [mine, owned] };
}

// ───────────── Lists and numbers ─────────────

casesRouter.get("/", async (request, response) => {
  const user = currentUser(request);
  const { page, pageSize, view, stage, assigned, waitingOn: waiting, role, q } = listSchema.parse(request.query);
  const where: Prisma.RentRequestWhereInput = {
    AND: [
      await visibleWhere(user, role),
      ...(view === "open" ? [{ status: "Pending" as const }] : view === "closed" ? [{ status: { not: "Pending" as const } }] : []),
      ...(stage ? [{ stage }] : []),
      ...(assigned === "me" ? [{ assignedAdminId: user.id }] : assigned === "none" ? [{ assignedAdminId: null }] : []),
      ...(q ? [{ OR: [{ user: { fullName: { contains: q } } }, { unit: { unitNumber: { contains: q } } }, { unit: { property: { name: { contains: q } } } }] }] : []),
    ],
  };
  if (waiting) {
    // "Waiting on" depends on the conversation, so it is worked out here rather than in the database.
    const rows = await prisma.rentRequest.findMany({ where, include: caseInclude, orderBy: { lastActivityAt: "desc" }, take: 500 });
    const filtered = rows.filter((row) => waitingOn(row) === waiting);
    const start = (page - 1) * pageSize;
    response.json(pageResult(filtered.slice(start, start + pageSize).map((row) => serializeCaseItem(row, user)), filtered.length, page, pageSize));
    return;
  }
  const [total, rows] = await Promise.all([
    prisma.rentRequest.count({ where }),
    prisma.rentRequest.findMany({ where, include: caseInclude, orderBy: { lastActivityAt: "desc" }, ...pageWindow(page, pageSize) }),
  ]);
  response.json(pageResult(rows.map((row) => serializeCaseItem(row, user)), total, page, pageSize));
});

// Small numbers for the menus: what is waiting on this person.
casesRouter.get("/summary", async (request, response) => {
  const user = currentUser(request);
  const open = await prisma.rentRequest.findMany({ where: { AND: [await visibleWhere(user), { status: "Pending" }] }, include: caseInclude, take: 500 });
  if (isAccountant(user) && !isStaff(user)) {
    response.json({ open: open.length, reserved: open.filter((row) => row.reservedUntil).length });
    return;
  }
  if (isStaff(user)) {
    const waitingForTeam = open.filter((row) => waitingOn(row) === "team");
    response.json({
      open: open.length,
      unassigned: open.filter((row) => !row.assignedAdminId).length,
      waitingOnTeam: waitingForTeam.length,
      mine: waitingForTeam.filter((row) => row.assignedAdminId === user.id).length,
      reserved: open.filter((row) => row.reservedUntil).length,
    });
    return;
  }
  response.json({
    open: open.length,
    renterWaiting: open.filter((row) => viewOf(user, row) === "renter" && waitingOn(row) === "renter").length,
    ownerWaiting: open.filter((row) => viewOf(user, row) === "owner" && waitingOn(row) === "owner").length,
  });
});

// What RentEasy has earned: the service fees kept, and the advances still held. Only a super admin sees it.
casesRouter.get("/earnings", requireSuperAdmin, async (_request, response) => {
  const [payments, completed] = await Promise.all([
    prisma.casePayment.findMany({ where: { approval: { not: "Rejected" } }, select: { kind: true, amount: true, receivedAt: true, caseId: true, approval: true } }),
    prisma.rentRequest.findMany({
      where: { stage: "Completed" },
      orderBy: { completedAt: "desc" },
      take: 20,
      select: { id: true, completedAt: true, user: { select: { fullName: true } }, unit: { select: { unitNumber: true, property: { select: { name: true } } } }, payments: { where: { kind: "service_fee" }, select: { amount: true } } },
    }),
  ]);
  const sum = (kind: string) => payments.filter((p) => p.kind === kind && (kind !== "refund" || p.approval === "Approved")).reduce((total, p) => total + Number(p.amount), 0);
  const pendingRefunds = payments.filter((p) => p.kind === "refund" && p.approval === "Pending").reduce((total, p) => total + Number(p.amount), 0);
  const months = new Map<string, { month: string; fees: number; advances: number; refunds: number; deals: number }>();
  const slot = (date: Date) => {
    const key = date.toISOString().slice(0, 7);
    if (!months.has(key)) months.set(key, { month: key, fees: 0, advances: 0, refunds: 0, deals: 0 });
    return months.get(key)!;
  };
  for (const p of payments) {
    const row = slot(p.receivedAt), amount = Number(p.amount);
    if (p.kind === "service_fee") row.fees += amount;
    else if (p.kind === "advance") row.advances += amount;
    else if (p.kind === "refund" && p.approval === "Approved") row.refunds += amount;
  }
  const completedCount = await prisma.rentRequest.count({ where: { stage: "Completed" } });
  const completedRows = await prisma.rentRequest.findMany({ where: { stage: "Completed", completedAt: { not: null } }, select: { completedAt: true } });
  for (const row of completedRows) if (row.completedAt) slot(row.completedAt).deals += 1;
  const round = (n: number) => Math.round(n * 100) / 100;
  const advances = sum("advance"), refunds = sum("refund"), fees = sum("service_fee"), applied = sum("applied_to_rent");
  response.json({
    totals: { serviceFees: round(fees), advancesReceived: round(advances), refunded: round(refunds), heldNow: round(advances - refunds - pendingRefunds - fees - applied), dealsCompleted: completedCount },
    byMonth: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)).slice(0, 12).map((row) => ({ ...row, fees: round(row.fees), advances: round(row.advances), refunds: round(row.refunds) })),
    recentDeals: completed.map((row) => ({ id: row.id, completedAt: row.completedAt, renter: row.user.fullName, home: `${row.unit.property.name}, ${row.unit.unitNumber}`, fee: round(row.payments.reduce((total, p) => total + Number(p.amount), 0)) })),
  });
});

casesRouter.get("/:id", async (request, response) => {
  const user = currentUser(request);
  response.json(await serializeCase(await loadCaseFor(user, routeParam(request, "id")), user));
});

// ───────────── Conversations ─────────────

casesRouter.post("/:id/messages", uploadLimiter, documentUpload(MAX_MESSAGE_FILES, 10).array("files", MAX_MESSAGE_FILES), async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  const view = viewOf(user, record)!;
  const input = messageSchema.parse(request.body ?? {});
  const files = (request.files as Express.Multer.File[] | undefined) ?? [];
  const body = input.body.trim();
  if (!body && files.length === 0) throw unprocessable("Write a message or attach a file");

  // Each person writes only in their own conversation.
  const thread = view === "renter" ? "renter" : view === "owner" ? "owner" : view === "finance" ? "internal" : input.thread;
  if (!thread) throw unprocessable("Choose which conversation this message is for");
  if (view === "renter" && input.thread && input.thread !== "renter") throw forbidden("You can only write in your own conversation");
  if (view === "owner" && input.thread && input.thread !== "owner") throw forbidden("You can only write in your own conversation");
  if (view === "finance" && input.thread && input.thread !== "internal") throw forbidden("The accountant writes in the team notes only");
  if (view === "renter" || view === "owner") assertOpen(record);
  if (view === "staff" || view === "finance") assertStaffNotInvolved(user, record);
  if (thread === "owner" && !record.offeredAt) throw conflict("The owner has not been asked yet");

  const stored: string[] = [];
  let message;
  try {
    message = await addMessage({ caseId: record.id, thread, author: user, kind: view === "staff" || view === "finance" ? "team" : view, body: body || "(sent a file)" });
    for (const file of files) {
      const saved = await storePrivateFile(file, `cases/${record.id}`);
      stored.push(saved.storagePath);
      await prisma.fileAsset.create({ data: { kind: "case_file", isPrivate: true, caseMessageId: message.id, storagePath: saved.storagePath, sizeBytes: saved.sizeBytes, mimeType: saved.mimeType, originalName: file.originalname } });
    }
  } catch (error) {
    await removeStoredFiles(...stored);
    throw error;
  }

  const preview = (body || "sent a file").slice(0, 140);
  if (view === "renter") await tellTeam(record, "A renter wrote to you", `${record.user.fullName} (${record.unit.property.name}, ${record.unit.unitNumber}): ${preview}`);
  else if (view === "owner") await tellTeam(record, "An owner wrote to you", `${record.unit.property.owner.fullName} (${record.unit.property.name}, ${record.unit.unitNumber}): ${preview}`);
  else if (thread === "renter") await tellRenter(record, "A message from RentEasy", preview);
  else if (thread === "owner") await tellOwner(record, "A message from RentEasy", preview);
  response.status(201).json(await serializeCase(await loadCaseFor(user, record.id), user));
});

// ───────────── The team takes a case ─────────────

casesRouter.post("/:id/take", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can take a case");
  assertStaffNotInvolved(user, record);
  assertOpen(record);
  if (record.assignedAdminId && record.assignedAdminId !== user.id && record.stage !== "Submitted") throw conflict(`${record.assignedAdmin?.fullName ?? "Someone"} already has this case. Ask for it to be reassigned`);

  await prisma.rentRequest.update({ where: { id: record.id }, data: { assignedAdminId: user.id, stage: record.stage === "Submitted" ? "InReview" : record.stage, lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: "case.take", entity: "RentRequest", entityId: record.id });
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `${user.fullName.split(" ")[0]} from the RentEasy team is looking after your request. We may ask you a few questions here, and we will tell you every step.` });
  await tellRenter(record, "The RentEasy team is looking at your request", `${user.fullName.split(" ")[0]} will take care of your request for ${record.unit.property.name}, ${record.unit.unitNumber}. Open it to read and answer our questions.`);
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

casesRouter.post("/:id/assign", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can reassign a case");
  assertOpen(record);
  const { adminId } = assignSchema.parse(request.body);
  const target = await prisma.user.findUnique({ where: { id: adminId }, include: { roles: true } });
  if (!target || target.status !== "Active" || !target.roles.some((r) => r.role === "admin" || r.role === "super_admin")) throw badRequest("Choose an active admin");
  assertStaffNotInvolved(target as unknown as AuthUser, record);

  await prisma.rentRequest.update({ where: { id: record.id }, data: { assignedAdminId: target.id, stage: record.stage === "Submitted" ? "InReview" : record.stage, lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: "case.assign", entity: "RentRequest", entityId: record.id, after: { adminId: target.id } });
  if (target.id !== user.id) await notifyUser({ userId: target.id, type: "case.team", title: "A rental case was given to you", message: `${record.user.fullName} for ${record.unit.property.name}, ${record.unit.unitNumber}.`, link: caseLink(record.id) });
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

// ───────────── The renter ─────────────

casesRouter.post("/:id/confirm", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "renter") throw forbidden("Only the renter can confirm");
  assertOpen(record);
  assertStage(record, ["InReview"], record.stage === "Submitted" ? "The RentEasy team has not started on your request yet" : "You have already confirmed");

  await prisma.rentRequest.update({ where: { id: record.id }, data: { stage: "RenterConfirmed", renterConfirmedAt: new Date(), lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: "case.confirm", entity: "RentRequest", entityId: record.id });
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: "Thank you. You confirmed that you want this home. The RentEasy team will now speak to the owner and keep you updated here." });
  await tellTeam(record, "A renter confirmed", `${record.user.fullName} wants ${record.unit.property.name}, ${record.unit.unitNumber}. You can ask the owner now, or take an advance to hold the home.`);
  await tellFinance(record, "A renter is ready to pay", `${record.user.fullName} confirmed ${record.unit.property.name}, ${record.unit.unitNumber}. An advance may come in soon.`);
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

casesRouter.post("/:id/withdraw", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "renter") throw forbidden("Only the renter can withdraw");
  await closeCase(record, user, { reason: "Withdrawn by the renter", byRenter: true, request });
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

// ───────────── Money: an advance holds the home ─────────────

async function storeReceipt(paymentId: string, file: Express.Multer.File | undefined) {
  if (!file) return;
  const saved = await storePrivateFile(file, `payments/${paymentId}`);
  await prisma.fileAsset.create({ data: { kind: "payment_receipt", isPrivate: true, paymentId, storagePath: saved.storagePath, sizeBytes: saved.sizeBytes, mimeType: saved.mimeType, originalName: file.originalname } });
}

casesRouter.post("/:id/advance", uploadLimiter, documentUpload(1, 10).single("receipt"), async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (!["staff", "finance"].includes(viewOf(user, record) ?? "")) throw forbidden("Only the team can record a payment");
  assertStaffNotInvolved(user, record);
  assertOpen(record);
  assertStage(record, ["RenterConfirmed", "OfferedToOwner", "OwnerAccepted"], "The renter has to confirm that they want the home before an advance is taken");
  const input = paymentSchema.parse(request.body ?? {});
  const settings = await getDealSettings();

  const payment = await prisma.casePayment.create({ data: { caseId: record.id, kind: "advance", amount: input.amount, method: input.method, reference: input.reference ?? null, note: input.note ?? null, receivedAt: input.receivedAt ? toDateOnly(input.receivedAt) : new Date(), recordedById: user.id } });
  await storeReceipt(payment.id, request.file);
  // The first advance reserves the home; a second one only adds to the money held.
  const until = record.reservedUntil ?? (await holdHome(record, settings.holdDays));
  await writeAudit({ request, actorId: user.id, action: "case.advance", entity: "RentRequest", entityId: record.id, after: { amount: input.amount, method: input.method } });

  const day = until.toISOString().slice(0, 10);
  await tellFinance(record, "An advance to check", `${peso(input.amount)} from ${record.user.fullName} for ${record.unit.property.name}, ${record.unit.unitNumber}${input.reference ? ` (reference ${input.reference})` : ""}. Please match it to the statement.`, user.id);
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `We received your advance of ${peso(input.amount)}${input.reference ? ` (reference ${input.reference})` : ""}. This home is reserved for you until ${day}.` });
  const after = await loadCaseFor(user, record.id);
  await tellRenter(after, "We received your advance", `${peso(input.amount)} received. ${record.unit.property.name}, ${record.unit.unitNumber} is reserved for you until ${day}.`);
  if (record.offeredAt) {
    await addMessage({ caseId: record.id, thread: "owner", author: null, kind: "system", body: "The renter has paid an advance, so this home is reserved for them." });
    await tellOwner(after, "The renter paid an advance", `The advance for ${record.unit.unitNumber} at ${record.unit.property.name} is received, so the renter is serious. RentEasy is waiting for your answer.`);
  }
  response.status(201).json(await serializeCase(after, user));
});

casesRouter.post("/:id/extend-hold", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can extend a hold");
  assertStaffNotInvolved(user, record);
  assertOpen(record);
  if (!record.reservedUntil) throw conflict("This home is not being held");
  const { days } = holdSchema.parse(request.body);
  const until = new Date(Math.max(Date.now(), record.reservedUntil.getTime()) + days * DAY_MS);
  await prisma.$transaction([
    prisma.unit.updateMany({ where: { id: record.unitId, status: { in: ["Vacant", "Reserved"] } }, data: { status: "Reserved" } }),
    prisma.rentRequest.update({ where: { id: record.id }, data: { reservedUntil: until, lastActivityAt: new Date() } }),
  ]);
  await writeAudit({ request, actorId: user.id, action: "case.extend_hold", entity: "RentRequest", entityId: record.id, after: { days } });
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `We are holding this home for you until ${until.toISOString().slice(0, 10)}.` });
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

casesRouter.post("/:id/refund", uploadLimiter, documentUpload(1, 10).single("receipt"), async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  const view = viewOf(user, record);
  if (view !== "staff" && view !== "finance") throw forbidden("Only the team can record a refund");
  assertStaffNotInvolved(user, record);
  const input = paymentSchema.parse(request.body ?? {});
  const held = money(record).held;
  if (held <= 0) throw conflict("There is no advance held to refund");
  if (input.amount > held) throw unprocessable(`Only ${peso(held)} is held, so a larger refund is not possible`);

  // An admin asks for the refund and the accountant approves it, so one person cannot pay money out alone.
  // The accountant (or a super admin) paying it out records it as approved straight away, unless a limit says a super admin must.
  const settings = await getFinanceSettings();
  const overLimit = settings.refundSuperAdminLimit > 0 && input.amount >= settings.refundSuperAdminLimit && !isSuperAdmin(user);
  const approved = (isAccountant(user) || isSuperAdmin(user)) && !overLimit;
  const payment = await prisma.casePayment.create({
    data: {
      caseId: record.id, kind: "refund", amount: input.amount, method: input.method, reference: input.reference ?? null, note: input.note ?? null,
      receivedAt: input.receivedAt ? toDateOnly(input.receivedAt) : new Date(), recordedById: user.id,
      ...(approved ? { approval: "Approved" as const, approvedById: user.id, approvedAt: new Date() } : { approval: "Pending" as const }),
    },
  });
  await storeReceipt(payment.id, request.file);
  await prisma.rentRequest.update({ where: { id: record.id }, data: { lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: approved ? "case.refund" : "case.refund_request", entity: "RentRequest", entityId: record.id, after: { amount: input.amount } });
  if (approved) {
    await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: `We refunded ${peso(input.amount)} to you${input.reference ? ` (reference ${input.reference})` : ""}.` });
    await tellRenter(record, "Your advance was refunded", `${peso(input.amount)} was sent back to you for ${record.unit.property.name}, ${record.unit.unitNumber}.`);
  } else {
    await addMessage({ caseId: record.id, thread: "internal", author: null, kind: "system", body: `${user.fullName} asked for a refund of ${peso(input.amount)}. It waits for the accountant to approve.` });
    await tellFinance(record, "A refund to approve", `${user.fullName} asked to refund ${peso(input.amount)} to ${record.user.fullName} (${record.unit.property.name}, ${record.unit.unitNumber}).`, user.id);
  }
  response.status(201).json(await serializeCase(await loadCaseFor(user, record.id), user));
});

// ───────────── Asking the owner ─────────────

casesRouter.post("/:id/offer", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can ask the owner");
  assertStaffNotInvolved(user, record);
  assertOpen(record);
  assertStage(record, ["RenterConfirmed"], record.stage === "InReview" ? "The renter has not confirmed yet" : "The owner was already asked");
  const input = offerSchema.parse(request.body ?? {});
  const moveIn = input.moveInDate ? toDateOnly(input.moveInDate) : record.moveInDate;
  if (!moveIn) throw unprocessable("Say the move-in date you are offering the owner");
  const rent = input.monthlyRent ?? Number(record.unit.monthlyRent);

  await prisma.rentRequest.update({
    where: { id: record.id },
    data: { stage: "OfferedToOwner", offeredAt: new Date(), offerRent: rent, offerMoveIn: moveIn, offerLeaseMonths: input.leaseMonths ?? record.leaseMonths ?? null, offerNote: input.note ?? null, lastActivityAt: new Date() },
  });
  await writeAudit({ request, actorId: user.id, action: "case.offer", entity: "RentRequest", entityId: record.id, after: { rent } });

  const after = await loadCaseFor(user, record.id);
  const months = after.offerLeaseMonths ? `, ${after.offerLeaseMonths}-month lease` : "";
  await addMessage({ caseId: record.id, thread: "owner", author: null, kind: "system", body: `RentEasy has a verified renter for your unit ${record.unit.unitNumber}: moving in on ${moveIn.toISOString().slice(0, 10)}${months}, at ${peso(rent)} a month.${input.note ? ` ${input.note}` : ""} Please accept or decline, and write here if you have a question.` });
  await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: "We have told the owner and are waiting for their answer. We will update you here." });
  await tellOwner(after, "A verified renter is interested in your home", `${record.unit.property.name}, ${record.unit.unitNumber}: move-in ${moveIn.toISOString().slice(0, 10)} at ${peso(rent)} a month. Please open it to accept or decline.`);
  await tellRenter(after, "We asked the owner", `We have told the owner of ${record.unit.property.name}, ${record.unit.unitNumber} and will update you here.`);
  response.json(await serializeCase(after, user));
});

casesRouter.post("/:id/owner-response", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "owner") throw forbidden("Only the owner can answer an offer");
  assertOpen(record);
  assertStage(record, ["OfferedToOwner"], "There is nothing to answer right now");
  const input = ownerResponseSchema.parse(request.body ?? {});
  const accepted = input.action === "accept";

  await prisma.rentRequest.update({ where: { id: record.id }, data: { stage: accepted ? "OwnerAccepted" : "OwnerDeclined", ownerDecision: accepted ? "accepted" : "declined", ownerDecidedAt: new Date(), ownerNote: input.note ?? null, lastActivityAt: new Date() } });
  await writeAudit({ request, actorId: user.id, action: `case.owner_${accepted ? "accept" : "decline"}`, entity: "RentRequest", entityId: record.id });
  const after = await loadCaseFor(user, record.id);
  await addMessage({ caseId: record.id, thread: "owner", author: null, kind: "system", body: accepted ? "You accepted. Thank you. RentEasy will now prepare the lease agreement for you and the tenant." : "You declined. Thank you for letting us know." });
  await tellTeam(after, accepted ? "The owner accepted" : "The owner declined", `${record.unit.property.owner.fullName} ${accepted ? "accepted" : "declined"} the offer for ${record.unit.property.name}, ${record.unit.unitNumber}.${input.note ? ` Note: ${input.note.slice(0, 160)}` : ""}`);
  if (accepted) {
    await addMessage({ caseId: record.id, thread: "renter", author: null, kind: "system", body: "Good news: the owner agreed. We are preparing your lease agreement." });
    await tellRenter(after, "The owner agreed", `Good news: the owner of ${record.unit.property.name}, ${record.unit.unitNumber} agreed. We are preparing your lease agreement.`);
  }
  response.json(await serializeCase(after, user));
});

// ───────────── Finishing ─────────────

casesRouter.post("/:id/finalize", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can complete a deal");
  assertStaffNotInvolved(user, record);
  const input = finalizeSchema.parse(request.body ?? {});
  const startDate = input.startDate ? toDateOnly(input.startDate) : record.offerMoveIn ?? record.moveInDate ?? toDateOnly(new Date().toISOString().slice(0, 10));
  const result = await finalizeCase(record, user, { startDate, request });
  response.json({ ...(await serializeCase(await loadCaseFor(user, record.id), user)), tenancyId: result.tenancyId, leaseId: result.leaseId });
});

casesRouter.post("/:id/close", async (request, response) => {
  const user = currentUser(request);
  const record = await loadCaseFor(user, routeParam(request, "id"));
  if (viewOf(user, record) !== "staff") throw forbidden("Only the team can close a case");
  assertStaffNotInvolved(user, record);
  const input = closeSchema.parse(request.body ?? {});
  await closeCase(record, user, { reason: input.reason, keepAdvance: input.keepAdvance, request });
  response.json(await serializeCase(await loadCaseFor(user, record.id), user));
});

export default casesRouter;

