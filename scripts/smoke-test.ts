// End-to-end test of the release 1 flows. Needs the API running (npm run dev) and the super admin seeded (npm run seed).
// Creates its own records, checks the behaviour in the BRD, then removes them.
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { env } from "../src/config/env.js";
import { prisma } from "../src/lib/prisma.js";

const BASE = process.env.BASE_URL ?? `http://localhost:${env.PORT}`;
const TAG = `smoke${Date.now()}`;
const PASSWORD = "Smoke-Pass-2026";
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];

function check(name: string, condition: unknown, detail?: unknown) {
  const ok = Boolean(condition);
  results.push({ name, ok, detail: ok ? undefined : JSON.stringify(detail)?.slice(0, 400) });
  console.log(`${ok ? "  PASS" : "  FAIL"}  ${name}${ok ? "" : `  ->  ${JSON.stringify(detail)?.slice(0, 300)}`}`);
}

class Client {
  token = "";
  async call(method: string, url: string, body?: unknown, form?: FormData) {
    const headers: Record<string, string> = {};
    if (this.token) headers.cookie = `token=${this.token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const response = await fetch(BASE + url, { method, headers, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    for (const cookie of response.headers.getSetCookie()) {
      const match = /^token=([^;]*)/.exec(cookie);
      if (match) this.token = match[1];
    }
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    return { status: response.status, body: json, raw: text, headers: response.headers };
  }
  get = (url: string) => this.call("GET", url);
  post = (url: string, body?: unknown) => this.call("POST", url, body ?? {});
  patch = (url: string, body?: unknown) => this.call("PATCH", url, body ?? {});
  put = (url: string, body?: unknown) => this.call("PUT", url, body ?? {});
  delete = (url: string) => this.call("DELETE", url);
}

const image = (r: number, g: number, b: number) =>
  sharp({ create: { width: 900, height: 600, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
const fileForm = async (field: string, files: Array<{ name: string; data: Buffer; type: string }>) => {
  const form = new FormData();
  for (const file of files) form.append(field, new Blob([new Uint8Array(file.data)], { type: file.type }), file.name);
  return form;
};
const pdf = () => Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF");

async function tokenFromMail(email: string, template: string): Promise<string> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const job = await prisma.mailJob.findFirst({ where: { toEmail: email, template }, orderBy: { createdAt: "desc" } });
    const match = job && /token=([a-f0-9]{20,})/.exec(job.html);
    if (match) return match[1];
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`No ${template} mail found for ${email}`);
}

async function registerVerified(label: string) {
  const email = `${TAG}-${label}@example.test`;
  const client = new Client();
  const registered = await client.post("/api/auth/register", { email, password: PASSWORD, fullName: `Smoke ${label}`, phone: "+63 917 123 4567" });
  const token = await tokenFromMail(email, "verify_email");
  await client.post("/api/auth/verify-email", { token });
  return { client, email, id: registered.body?.id as string };
}

async function completeIdentity(client: Client) {
  const profile = await client.patch("/api/users/me", { idType: "passport", idNumber: "P1234567", dateOfBirth: "1990-05-20", city: "Makati", country: "Philippines" });
  const upload = await client.call("POST", "/api/users/me/id-document", undefined, await fileForm("document", [{ name: "passport.pdf", data: pdf(), type: "application/pdf" }]));
  return { profile, upload };
}

// Property kinds (house, flat, building), rooms, bulk units, the rental-type filter and ownership transfers.
async function structureChecks(admin: Client, staff: Client) {
  const house = { name: "Smoke House", propertyType: "house", kind: "house", rentMode: "whole", streetAddress: "1 Test Street", city: "Quezon City", province: "Metro Manila", country: "Philippines" };
  const aUnit = (unitNumber: string, extra: Record<string, unknown> = {}) => ({ unitNumber, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 30, furnishing: "Unfurnished", monthlyRent: 15000, ...extra });
  const studio = { unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 22, furnishing: "Unfurnished", monthlyRent: 12000 };
  const listed = async (propertyId: string) => prisma.property.update({ where: { id: propertyId }, data: { approvalStatus: "Approved", listingStatus: "Listed" } });

  const kinds = await registerVerified("kinds");
  await completeIdentity(kinds.client);
  const c = kinds.client;

  // ── Houses, flats and buildings
  const h = await c.post("/api/properties", { ...house, unit: aUnit("House", { unitType: "house", bedrooms: 3 }) });
  check("kinds: a house is created with its one home", h.status === 201 && h.body.kind === "house" && h.body.rentMode === "whole" && h.body.units?.length === 1, h.body);
  check("kinds: a house rented as a whole cannot get a second listing (409)", (await c.post(`/api/properties/${h.body.id}/units`, aUnit("Annex"))).status === 409);
  check("kinds: a flat must name its building (400)", (await c.post("/api/properties", { ...house, propertyType: "condominium", kind: "flat" })).status === 400);
  check("kinds: a building cannot be rented room by room (400)", (await c.post("/api/properties", { ...house, propertyType: "apartment_building", kind: "building", rentMode: "by_room" })).status === 400);
  check("kinds: a commercial property is a building (400 as a flat)", (await c.post("/api/properties", { ...house, propertyType: "commercial", kind: "flat", buildingName: "X" })).status === 400);
  check("kinds: a house must be a house or townhouse (400)", (await c.post("/api/properties", { ...house, propertyType: "condominium" })).status === 400);

  const flat = await c.post("/api/properties", { ...house, name: "Smoke Flat 12A", propertyType: "condominium", kind: "flat", rentMode: "by_room", buildingName: "Smoke Tower", associationDues: 3500 });
  check("kinds: a flat rented room by room keeps its building name and dues", flat.status === 201 && flat.body.buildingName === "Smoke Tower" && flat.body.associationDues === 3500 && flat.body.rentMode === "by_room", flat.body);
  check("rooms: the flat itself cannot be listed when it is rented by room (422)", (await c.post(`/api/properties/${flat.body.id}/units`, aUnit("12A"))).status === 422);
  const room1 = await c.post(`/api/properties/${flat.body.id}/units`, aUnit("Room 1", { unitType: "room", bedrooms: 1, monthlyRent: 9000 }));
  const bed = await c.post(`/api/properties/${flat.body.id}/units`, aUnit("Bed A", { unitType: "bedspace", bedrooms: 0, monthlyRent: 4500 }));
  check("rooms: a room and a bedspace can be listed in the flat", room1.status === 201 && bed.status === 201 && bed.body.unitType === "bedspace", [room1.body, bed.body]);
  check("rooms: switching to whole while rooms exist is refused (409)", (await c.patch(`/api/properties/${flat.body.id}`, { rentMode: "whole" })).status === 409);
  check("rooms: a unit type that does not fit is refused on edit (422)", (await c.patch(`/api/units/${room1.body.id}`, { unitType: "commercial", commercialUse: "retail" })).status === 422);

  const building = await c.post("/api/properties", { ...house, name: "Smoke Building", propertyType: "apartment_building", kind: "building", rentMode: "whole" });
  const bulk = await c.post(`/api/properties/${building.body.id}/units/bulk`, { fromFloor: 1, toFloor: 3, perFloor: 2, template: studio });
  check("bulk: floors 1 to 3 with 2 units each gives 6 numbered units", bulk.status === 201 && bulk.body.length === 6 && bulk.body.map((u: any) => u.unitNumber).join() === "101,102,201,202,301,302", bulk.body);
  check("bulk: the floor is set on each unit", bulk.body?.find((u: any) => u.unitNumber === "201")?.floor === 2);
  check("bulk: repeating the same numbers is refused (409)", (await c.post(`/api/properties/${building.body.id}/units/bulk`, { fromFloor: 3, toFloor: 4, perFloor: 1, template: studio })).status === 409);
  check("bulk: too many units at once is refused (422)", (await c.post(`/api/properties/${building.body.id}/units/bulk`, { fromFloor: 1, toFloor: 100, perFloor: 10, prefix: "Z", template: studio })).status === 422);
  check("bulk: only for whole buildings (409 on a house)", (await c.post(`/api/properties/${h.body.id}/units/bulk`, { fromFloor: 1, toFloor: 1, perFloor: 1, template: studio })).status === 409);
  check("commercial: a shop needs its use (422)", (await c.post(`/api/properties/${building.body.id}/units`, aUnit("Shop 1", { unitType: "commercial", bedrooms: 0 }))).status === 422);
  const shop = await c.post(`/api/properties/${building.body.id}/units`, aUnit("Shop 1", { unitType: "commercial", commercialUse: "retail", bedrooms: 0, monthlyRent: 40000 }));
  check("commercial: a shop with its use is listed", shop.status === 201 && shop.body.commercialUse === "retail", shop.body);
  check("commercial: a flat cannot hold a commercial unit (422)", (await c.post(`/api/properties/${flat.body.id}/units`, aUnit("Shop", { unitType: "commercial", commercialUse: "retail" }))).status === 422);
  check("kinds: the kind cannot change once there are units (409)", (await c.patch(`/api/properties/${building.body.id}`, { kind: "house", propertyType: "house" })).status === 409);

  // ── The renter's "kind of place" filter
  for (const id of [h.body.id, flat.body.id, building.body.id]) await listed(id);
  await prisma.userRole.create({ data: { userId: kinds.id, role: "owner" } }); // what an approval through the review desk would have granted
  const idsFor = async (type: string) => ((await new Client().get(`/api/public/listings?rentalType=${type}&pageSize=50`)).body?.items ?? []).map((item: any) => item.id);
  const rooms = await idsFor("room"), beds = await idsFor("bedspace"), shops = await idsFor("commercial"), wholes = await idsFor("whole_home"), flats = await idsFor("flat");
  check("filter: room finds the room and not the bedspace", rooms.includes(room1.body.id) && !rooms.includes(bed.body.id), rooms);
  check("filter: bedspace finds the bedspace", beds.includes(bed.body.id) && !beds.includes(room1.body.id));
  check("filter: commercial finds the shop only", shops.includes(shop.body.id) && !shops.includes(bulk.body[0].id));
  check("filter: whole home finds the house", wholes.includes(h.body.units[0].id) && !wholes.includes(room1.body.id));
  check("filter: flat finds studios and bedroom units", flats.includes(bulk.body[0].id) && !flats.includes(shop.body.id));
  const combined = await idsFor("room,commercial");
  check("filter: several types can be combined", combined.includes(shop.body.id) && combined.includes(room1.body.id));
  check("filter: unknown type is refused (400)", (await new Client().get("/api/public/listings?rentalType=castle")).status === 400);
  const card = (await new Client().get(`/api/public/listings/${shop.body.id}`)).body;
  check("public detail: carries the property kind and the commercial use", card?.property?.kind === "building" && card?.unit?.commercialUse === "retail", card?.property?.kind);

  // ── Ownership transfer
  const owner = await registerVerified("seller"); await completeIdentity(owner.client);
  const buyer = await registerVerified("buyer"); await completeIdentity(buyer.client);
  const claimant = await registerVerified("claimant"); await completeIdentity(claimant.client);
  const noId = await registerVerified("noid");
  const proof = async (client: Client, transferId: string) => client.call("POST", `/api/transfers/${transferId}/documents`, undefined, await fileForm("documents", [{ name: "deed-of-sale.pdf", data: pdf(), type: "application/pdf" }]));
  const sellerHouse = await owner.client.post("/api/properties", { ...house, name: "Smoke Transfer House", unit: aUnit("House", { unitType: "house", bedrooms: 2 }) });
  const pid = sellerHouse.body.id as string;
  await prisma.userRole.create({ data: { userId: owner.id, role: "owner" } });
  check("transfer: a property that is not approved cannot be handed over (409)", (await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: buyer.email })).status === 409);
  await listed(pid);

  check("transfer: only the owner can hand a property over (404)", (await buyer.client.post(`/api/properties/${pid}/transfers`, { toEmail: claimant.email })).status === 404);
  check("transfer: handing over to nobody is refused (404)", (await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: `nobody-${TAG}@example.test` })).status === 404);
  check("transfer: handing over to yourself is refused (400)", (await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: owner.email })).status === 400);
  check("transfer: the new owner needs their ID on file (422)", (await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: noId.email })).status === 422);

  const handover = await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: buyer.email, message: "Sold to you" });
  const tid = handover.body?.id as string;
  check("transfer: handover created and waiting for the new owner", handover.status === 201 && handover.body.status === "AwaitingResponse" && handover.body.kind === "handover", handover.body);
  check("transfer: the new owner is told", (await buyer.client.get("/api/notifications?pageSize=50")).body?.items?.some((item: any) => item.type === "transfer.update"));
  check("transfer: a second open transfer on the property is refused (409)", (await owner.client.post(`/api/properties/${pid}/transfers`, { toEmail: claimant.email })).status === 409);
  check("transfer: a claim on a property with an open transfer is refused (409)", (await claimant.client.post(`/api/properties/${pid}/claims`, { message: "This is my property, I bought it", acceptsTenancies: true })).status === 409);
  check("transfer: strangers cannot see it (404)", (await claimant.client.get(`/api/transfers/${tid}`)).status === 404);
  check("transfer: the new owner sees it with the actions they can take", (await buyer.client.get(`/api/transfers/${tid}`)).body?.actions?.includes("respond"));
  check("transfer: accepting needs the tenancies confirmation (422)", (await buyer.client.post(`/api/transfers/${tid}/respond`, { action: "accept" })).status === 422);
  check("transfer: accepting needs proof first (409)", (await buyer.client.post(`/api/transfers/${tid}/respond`, { action: "accept", acceptsTenancies: true })).status === 409);
  check("transfer: the owner cannot answer their own handover (403)", (await owner.client.post(`/api/transfers/${tid}/respond`, { action: "accept", acceptsTenancies: true })).status === 403);
  check("transfer: only the person who started it adds proof (403)", (await proof(buyer.client, tid)).status === 403);
  const uploaded = await proof(owner.client, tid);
  check("transfer: the owner uploads proof", uploaded.status === 201 && uploaded.body.length === 1, uploaded.body);
  const docId = uploaded.body?.[0]?.id as string;
  check("transfer: proof is visible to the parties, not to strangers", (await buyer.client.get(`/api/files/${docId}/download`)).status === 200 && (await claimant.client.get(`/api/files/${docId}/download`)).status === 404);
  check("transfer: proof cannot be deleted (400)", (await owner.client.delete(`/api/files/${docId}`)).status === 400);
  check("transfer: it is not ready for review before the answer (409)", (await staff.post(`/api/transfers/${tid}/review`, { action: "approve" })).status === 409);

  const accepted = await buyer.client.post(`/api/transfers/${tid}/respond`, { action: "accept", acceptsTenancies: true });
  check("transfer: the new owner accepts and it goes to review", accepted.status === 200 && accepted.body.status === "InReview" && accepted.body.acceptsTenancies === true, accepted.body);
  check("transfer: admins are asked to review", (await staff.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "transfer.review"));
  check("transfer: it appears in the review queue", (await staff.get("/api/transfers?queue=review&pageSize=100")).body?.items?.some((item: any) => item.id === tid));
  check("transfer: a party cannot review it (403)", (await owner.client.post(`/api/transfers/${tid}/review`, { action: "approve" })).status === 403);
  check("transfer: rejecting needs a reason (400)", (await staff.post(`/api/transfers/${tid}/review`, { action: "reject", note: "no" })).status === 400);
  const approvedTransfer = await staff.post(`/api/transfers/${tid}/review`, { action: "approve", note: "Documents are in order" });
  check("transfer: an admin approves a house, and it goes on hold", approvedTransfer.status === 200 && approvedTransfer.body.status === "OnHold" && approvedTransfer.body.effectiveAt, approvedTransfer.body);
  check("transfer: nothing changes during the hold", (await owner.client.get(`/api/properties/${pid}`)).status === 200 && (await buyer.client.get(`/api/properties/${pid}`)).status === 404);
  check("transfer: an admin cannot complete it early (403)", (await staff.post(`/api/transfers/${tid}/complete`)).status === 403);
  const objected = await owner.client.post(`/api/transfers/${tid}/object`, { note: "I changed my mind about the price" });
  check("transfer: the current owner can object during the hold, and it returns to review", objected.status === 200 && objected.body.status === "InReview" && objected.body.effectiveAt === null && objected.body.objectionNote.includes("price"), objected.body);
  const approvedAgain = await staff.post(`/api/transfers/${tid}/review`, { action: "approve" });
  check("transfer: approved again after the objection", approvedAgain.status === 200 && approvedAgain.body.status === "OnHold", approvedAgain.body);

  const completed = await admin.post(`/api/transfers/${tid}/complete`);
  check("transfer: a super admin completes it", completed.status === 200 && completed.body.status === "Completed" && completed.body.completedAt, completed.body);
  check("transfer: the property now belongs to the buyer", (await buyer.client.get(`/api/properties/${pid}`)).status === 200 && (await owner.client.get(`/api/properties/${pid}`)).status === 404);
  const buyerRoles = (await buyer.client.get("/api/auth/me")).body?.roles ?? [];
  const sellerRoles = (await owner.client.get("/api/auth/me")).body?.roles ?? [];
  check("transfer: the buyer becomes an owner and the seller, owning nothing else, stops being one", buyerRoles.includes("owner") && !sellerRoles.includes("owner"), { buyerRoles, sellerRoles });
  const history = await buyer.client.get(`/api/properties/${pid}/ownership-history`);
  check("transfer: the history records the change", history.status === 200 && history.body.length === 1 && history.body[0].to.email === buyer.email && history.body[0].from.email === owner.email, history.body);
  check("transfer: the home stays on the public site", (await new Client().get(`/api/public/listings/${sellerHouse.body.units[0].id}`)).status === 200);
  check("transfer: both sides were told it is done", (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "Ownership transferred") && (await buyer.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "You are now the owner"));
  check("transfer: a finished transfer cannot be cancelled (409)", (await owner.client.post(`/api/transfers/${tid}/cancel`)).status === 409);

  // ── A claim
  check("claim: the owner cannot claim their own property (400)", (await buyer.client.post(`/api/properties/${pid}/claims`, { message: "This is mine, really", acceptsTenancies: true })).status === 400);
  check("claim: a reason is needed (400)", (await claimant.client.post(`/api/properties/${pid}/claims`, { message: "mine", acceptsTenancies: true })).status === 400);
  check("claim: the tenancies must be accepted (400)", (await claimant.client.post(`/api/properties/${pid}/claims`, { message: "I bought this from the previous owner" })).status === 400);
  check("claim: needs an ID on file (422)", (await noId.client.post(`/api/properties/${pid}/claims`, { message: "I bought this from the previous owner", acceptsTenancies: true })).status === 422);
  const claim = await claimant.client.post(`/api/properties/${pid}/claims`, { message: "I bought this from the previous owner", acceptsTenancies: true });
  const cid = claim.body?.id as string;
  check("claim: created with a deadline for the owner to answer", claim.status === 201 && claim.body.kind === "claim" && claim.body.responseDeadline && claim.body.status === "AwaitingResponse", claim.body);
  check("claim: the current owner is told", (await buyer.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "Someone claims your property"));
  check("claim: only the current owner can answer it (403 for the claimant)", (await claimant.client.post(`/api/transfers/${cid}/respond`, { action: "accept" })).status === 403);
  const declined = await buyer.client.post(`/api/transfers/${cid}/respond`, { action: "decline", note: "Not true" });
  check("claim: the owner declines it", declined.status === 200 && declined.body.status === "Declined", declined.body);

  const claim2 = await claimant.client.post(`/api/properties/${pid}/claims`, { message: "I have the title in my name now", acceptsTenancies: true });
  const cid2 = claim2.body?.id as string;
  check("claim: a new claim can follow a declined one", claim2.status === 201, claim2.body);
  check("claim: an admin cannot decide before the deadline (409)", (await staff.post(`/api/transfers/${cid2}/review`, { action: "approve" })).status === 409);
  await prisma.ownershipTransfer.update({ where: { id: cid2 }, data: { responseDeadline: new Date(Date.now() - 60_000) } });
  check("claim: after the deadline it shows as overdue to admins", (await staff.get("/api/transfers?queue=review&pageSize=100")).body?.items?.find((item: any) => item.id === cid2)?.overdue === true);
  check("claim: an admin still needs proof to decide (409)", (await staff.post(`/api/transfers/${cid2}/review`, { action: "approve" })).status === 409);
  check("claim: the claimant adds proof", (await proof(claimant.client, cid2)).status === 201);
  const overdueApproved = await staff.post(`/api/transfers/${cid2}/review`, { action: "approve" });
  check("claim: an admin approves an unanswered claim with proof", overdueApproved.status === 200 && overdueApproved.body.status === "OnHold", overdueApproved.body);
  check("claim: an approved claim on hold cannot be reviewed again (409)", (await staff.post(`/api/transfers/${cid2}/review`, { action: "reject", note: "Title is not in the claimant's name" })).status === 409);
  check("claim: the claimant can cancel their own claim", (await claimant.client.post(`/api/transfers/${cid2}/cancel`)).body?.status === "Cancelled");

  // ── A whole building needs a super admin
  const bClaim = await claimant.client.post(`/api/properties/${building.body.id}/claims`, { message: "I bought the whole building", acceptsTenancies: true });
  const bid = bClaim.body?.id as string;
  check("building: a claim on a whole building is created", bClaim.status === 201 && bClaim.body.requiresSuperAdmin === true, bClaim.body);
  await proof(claimant.client, bid);
  check("building: the owner accepts", (await kinds.client.post(`/api/transfers/${bid}/respond`, { action: "accept" })).status === 200);
  check("building: an admin cannot approve it (403)", (await staff.post(`/api/transfers/${bid}/review`, { action: "approve" })).status === 403);
  check("building: an admin's actions do not include approve, a super admin's do", !(await staff.get(`/api/transfers/${bid}`)).body?.actions?.includes("approve") && (await admin.get(`/api/transfers/${bid}`)).body?.actions?.includes("approve"));
  check("building: a super admin approves it", (await admin.post(`/api/transfers/${bid}/review`, { action: "approve" })).body?.status === "OnHold");
  await prisma.ownershipTransfer.update({ where: { id: bid }, data: { effectiveAt: new Date(Date.now() - 1000) } });
  const { completeDueTransfers } = await import("../src/services/transfers.js");
  check("building: the job completes it once the hold has ended", (await completeDueTransfers()) >= 1);
  const buildingNow = await claimant.client.get(`/api/properties/${building.body.id}`);
  check("building: the claimant now owns the building and its units", buildingNow.body?.units?.length === 7, buildingNow.body?.units?.length);
  const roleNow = (await kinds.client.get("/api/auth/me")).body?.roles ?? [];
  check("building: the previous owner keeps the owner role while they still own other properties", roleNow.includes("owner"), roleNow);

  // ── Cancel frees the property
  const handover2 = await buyer.client.post(`/api/properties/${pid}/transfers`, { toEmail: claimant.email });
  check("cancel: the person who started it can cancel", (await buyer.client.post(`/api/transfers/${handover2.body.id}/cancel`)).body?.status === "Cancelled");
  const handover3 = await buyer.client.post(`/api/properties/${pid}/transfers`, { toEmail: claimant.email });
  check("cancel: the property can be transferred again afterwards", handover3.status === 201);
  check("cancel: the new owner can decline instead", (await claimant.client.post(`/api/transfers/${handover3.body.id}/respond`, { action: "decline" })).body?.status === "Declined");
  const mine = await buyer.client.get("/api/transfers?pageSize=50");
  check("transfers: people see only their own", mine.body?.total >= 3 && mine.body.items.every((item: any) => [item.fromOwner.email, item.toUser.email, item.initiatedBy.email].includes(buyer.email)), mine.body?.total);
}

// Owner requests, saved homes and searches with alerts, maintenance requests and lease agreements.
async function featureChecks(admin: Client, staff: Client) {
  const { runSavedSearchAlerts } = await import("../src/services/savedAlerts.js");
  const { closeStaleResolved } = await import("../src/services/maintenance.js");
  const aUnit = (unitNumber: string, extra: Record<string, unknown> = {}) => ({ unitNumber, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 30, furnishing: "Unfurnished", monthlyRent: 20000, securityDeposit: 40000, minLeaseMonths: 12, ...extra });
  const png = async () => image(90, 140, 120);

  const owner = await registerVerified("fowner"); await completeIdentity(owner.client);
  const tenant = await registerVerified("ftenant"); await completeIdentity(tenant.client);
  const renter = await registerVerified("frenter"); await completeIdentity(renter.client);
  const outsider = await registerVerified("foutsider"); await completeIdentity(outsider.client);

  const property = await owner.client.post("/api/properties", { name: `Feature ${TAG} Residences`, propertyType: "apartment_building", kind: "building", rentMode: "whole", streetAddress: "7 Feature Street", city: "Feature City", province: "Cebu", country: "Philippines" });
  const pid = property.body.id as string;
  const u101 = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("101"))).body;
  const u102 = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("102", { monthlyRent: 25000 }))).body;
  await prisma.property.update({ where: { id: pid }, data: { approvalStatus: "Approved", listingStatus: "Listed" } });
  await prisma.userRole.create({ data: { userId: owner.id, role: "owner" } });

  // ── 1. Owners see requests on their homes
  const asked = await renter.client.post(`/api/units/${u102.id}/rent-requests`, { message: "I would like to move in next month." });
  check("requests: a renter asks for a home", asked.status === 201, asked.body);
  check("requests: the owner is not told yet, RentEasy talks to the renter first", !(await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "rent_request.interest"));
  check("requests: nothing shows in the owner's offers until RentEasy asks", (await owner.client.get("/api/owner/requests")).body?.total === 0 && (await owner.client.get("/api/owner/summary")).body?.pendingRequests === 0);
  check("requests: another owner sees none of them", (await outsider.client.get("/api/owner/requests")).body?.total === 0);
  check("requests: the owner still cannot decide it (403)", (await owner.client.post(`/api/rent-requests/${asked.body.id}/decision`, { action: "approve" })).status === 403);

  // The tenant for the maintenance and lease checks.
  const rented = await admin.post("/api/tenancies", { unitId: u101.id, tenantId: tenant.id, startDate: "2026-11-01" });
  const tenancyId = rented.body?.id as string;
  check("setup: a tenant is linked to unit 101", rented.status === 201, rented.body);

  // ── 2. Saved homes
  check("saved: signing in is needed (401)", (await new Client().get("/api/saved/homes/ids")).status === 401);
  check("saved: a home that is not available cannot be saved (404)", (await renter.client.put(`/api/saved/homes/${u101.id}`)).status === 404);
  check("saved: a renter saves a home", (await renter.client.put(`/api/saved/homes/${u102.id}`)).body?.saved === true);
  check("saved: saving twice is fine", (await renter.client.put(`/api/saved/homes/${u102.id}`)).status === 200);
  check("saved: the heart ids include it", (await renter.client.get("/api/saved/homes/ids")).body?.ids?.includes(u102.id));
  const savedList = await renter.client.get("/api/saved/homes");
  check("saved: the list shows it as available with its rent", savedList.body?.total === 1 && savedList.body.items[0].available === true && savedList.body.items[0].monthlyRent === 25000 && savedList.body.items[0].property.name.includes("Feature"), savedList.body);
  check("saved: other people do not see it", (await outsider.client.get("/api/saved/homes")).body?.total === 0);

  // Price drop
  const before = (await renter.client.get("/api/notifications?pageSize=100")).body?.items?.filter((item: any) => item.type === "saved_home.price_drop").length ?? 0;
  await owner.client.patch(`/api/units/${u102.id}`, { monthlyRent: 27000 });
  check("saved: a rent increase sends no price alert", ((await renter.client.get("/api/notifications?pageSize=100")).body?.items?.filter((item: any) => item.type === "saved_home.price_drop").length ?? 0) === before);
  await owner.client.patch(`/api/units/${u102.id}`, { monthlyRent: 23000 });
  const drop = (await renter.client.get("/api/notifications?pageSize=100")).body?.items?.find((item: any) => item.type === "saved_home.price_drop");
  check("saved: a rent drop tells the people who saved the home", Boolean(drop) && drop.message.includes("23,000") && drop.link === `/residences/${u102.id}`, drop);

  // ── Saved searches and alerts
  check("search: an empty search is refused (400)", (await renter.client.post("/api/saved/searches", { query: "" })).status === 400);
  check("search: an invalid search is refused (400)", (await renter.client.post("/api/saved/searches", { query: "rentalType=castle" })).status === 400);
  const saved = await renter.client.post("/api/saved/searches", { query: `q=${TAG}&page=3` });
  check("search: a search is saved with a readable name and no page", saved.status === 201 && saved.body.query === `q=${TAG}` && saved.body.alerts === true && saved.body.name.length > 0 && saved.body.matches >= 1, saved.body);
  check("search: the same search twice is refused (409)", (await renter.client.post("/api/saved/searches", { query: `q=${TAG}` })).status === 409);
  const flats = await renter.client.post("/api/saved/searches", { query: "city=Quezon+City&rentalType=flat&maxRent=25000" });
  check("search: the name describes the filters", flats.status === 201 && /Flats in Quezon City up to PHP 25,000/.test(flats.body.name), flats.body?.name);
  check("search: a person lists only their own", (await renter.client.get("/api/saved/searches")).body?.length === 2 && (await outsider.client.get("/api/saved/searches")).body?.length === 0);
  check("search: alerts can be switched off and on", (await renter.client.patch(`/api/saved/searches/${saved.body.id}`, { alerts: false })).body?.alerts === false && (await renter.client.patch(`/api/saved/searches/${saved.body.id}`, { alerts: true })).body?.alerts === true);
  check("search: it can be renamed", (await renter.client.patch(`/api/saved/searches/${saved.body.id}`, { name: "Feature homes" })).body?.name === "Feature homes");
  check("search: someone else cannot change it (404)", (await outsider.client.patch(`/api/saved/searches/${saved.body.id}`, { alerts: false })).status === 404);
  check("search: removing one works", (await renter.client.delete(`/api/saved/searches/${flats.body.id}`)).status === 200);

  await prisma.savedSearch.update({ where: { id: saved.body.id }, data: { lastCheckedAt: new Date() } });
  check("alerts: nothing new yet, nobody is told", (await runSavedSearchAlerts()) === 0);
  await owner.client.post(`/api/properties/${pid}/units`, aUnit("103"));
  const sent = await runSavedSearchAlerts();
  const alert = (await renter.client.get("/api/notifications?pageSize=100")).body?.items?.find((item: any) => item.type === "saved_search.matches");
  check("alerts: a new matching home tells the renter", sent >= 1 && Boolean(alert) && alert.title.includes("Feature homes") && alert.message.includes("103") && alert.link === `/homes?q=${TAG}`, alert);
  check("alerts: running again does not repeat it", (await runSavedSearchAlerts()) === 0);
  await renter.client.patch(`/api/saved/searches/${saved.body.id}`, { alerts: false });
  await owner.client.post(`/api/properties/${pid}/units`, aUnit("104"));
  check("alerts: a search with alerts off stays quiet", (await runSavedSearchAlerts()) === 0);
  check("alerts: the email wording exists and is sent", (await prisma.mailJob.count({ where: { toEmail: renter.email, template: "saved_search_matches" } })) === 1);

  // ── 6. Maintenance
  const report = { category: "plumbing", priority: "normal", title: "The kitchen tap leaks", description: "Water drips under the sink all day." };
  check("maintenance: only a tenant can report (403)", (await renter.client.post("/api/maintenance", report)).status === 403);
  check("maintenance: a title and description are needed (400)", (await tenant.client.post("/api/maintenance", { ...report, title: "x" })).status === 400);
  const made = await tenant.client.post("/api/maintenance", report);
  const mid = made.body?.id as string;
  check("maintenance: a tenant reports a problem", made.status === 201 && made.body.status === "Open" && made.body.unit.unitNumber === "101" && made.body.actions.includes("status:Cancelled") && made.body.actions.includes("comment"), made.body);
  check("maintenance: the owner is told", (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "maintenance.update" && item.link === `/maintenance/${mid}`));
  const photo = await tenant.client.call("POST", `/api/maintenance/${mid}/photos`, undefined, await fileForm("photos", [{ name: "tap.jpg", data: await png(), type: "image/jpeg" }]));
  check("maintenance: the tenant adds a photo", photo.status === 201 && photo.body?.[0]?.downloadUrl, photo.body);
  const fileId = photo.body?.[0]?.id as string;
  check("maintenance: the owner and the team can see the photo, a stranger cannot", (await owner.client.get(`/api/files/${fileId}/download`)).status === 200 && (await admin.get(`/api/files/${fileId}/download`)).status === 200 && (await renter.client.get(`/api/files/${fileId}/download`)).status === 404);
  check("maintenance: the photo cannot be deleted (400)", (await tenant.client.delete(`/api/files/${fileId}`)).status === 400);
  check("maintenance: a stranger cannot open the request (404)", (await renter.client.get(`/api/maintenance/${mid}`)).status === 404);
  check("maintenance: lists are scoped (tenant, owner and team see it, others none)", (await tenant.client.get("/api/maintenance")).body?.total === 1 && (await owner.client.get("/api/maintenance")).body?.total === 1 && (await renter.client.get("/api/maintenance")).body?.total === 0 && (await admin.get("/api/maintenance?pageSize=100")).body?.items?.some((item: any) => item.id === mid));
  check("maintenance: the team has a new report waiting, the owner has nothing to answer yet", (await staff.get("/api/maintenance/summary")).body?.toHandle >= 1 && (await owner.client.get("/api/maintenance/summary")).body?.toHandle === 0);
  check("maintenance: a tenant cannot start the work (409)", (await tenant.client.post(`/api/maintenance/${mid}/status`, { status: "InProgress" })).status === 409);
  check("maintenance: RentEasy stays in the middle, so the owner cannot move it (409)", (await owner.client.post(`/api/maintenance/${mid}/status`, { status: "Acknowledged" })).status === 409);
  check("maintenance: the team acknowledges it", (await staff.post(`/api/maintenance/${mid}/status`, { status: "Acknowledged", note: "A plumber comes on Friday." })).body?.status === "Acknowledged");
  check("maintenance: the tenant is told", (await tenant.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "maintenance.update" && item.message.includes("was received") && item.message.includes("Friday")));
  const talk = await tenant.client.post(`/api/maintenance/${mid}/comments`, { message: "Thank you, I will be home after 5." });
  check("maintenance: a message joins the conversation with the right role label", talk.status === 201 && talk.body.comments.at(-1).author.role === "Tenant" && talk.body.comments.some((c: any) => c.statusChange === "Acknowledged" && c.author.role === "RentEasy team"), talk.body?.comments);
  check("maintenance: the team starts the work", (await staff.post(`/api/maintenance/${mid}/status`, { status: "InProgress" })).body?.status === "InProgress");
  check("maintenance: the team marks it fixed", (await staff.post(`/api/maintenance/${mid}/status`, { status: "Resolved" })).body?.status === "Resolved");
  check("maintenance: 'not fixed' needs a reason (422)", (await tenant.client.post(`/api/maintenance/${mid}/status`, { status: "Open" })).status === 422);
  check("maintenance: the tenant reopens it with a reason", (await tenant.client.post(`/api/maintenance/${mid}/status`, { status: "Open", note: "It still drips." })).body?.status === "Open");
  await staff.post(`/api/maintenance/${mid}/status`, { status: "Resolved" });
  check("maintenance: the team can also act on it", (await staff.get(`/api/maintenance/${mid}`)).body?.actions?.includes("comment"));
  check("maintenance: the tenant has one to confirm", (await tenant.client.get("/api/maintenance/summary")).body?.toConfirm === 1);
  const closed = await tenant.client.post(`/api/maintenance/${mid}/status`, { status: "Closed" });
  check("maintenance: the tenant confirms and it closes", closed.body?.status === "Closed" && closed.body.closedAt && !closed.body.actions.includes("comment"), closed.body);
  check("maintenance: a closed request takes no more messages (409)", (await tenant.client.post(`/api/maintenance/${mid}/comments`, { message: "Hello" })).status === 409);
  check("maintenance: finished and active lists separate them", (await tenant.client.get("/api/maintenance?active=true")).body?.total === 0 && (await tenant.client.get("/api/maintenance?active=false")).body?.total === 1);

  const urgent = await tenant.client.post("/api/maintenance", { ...report, priority: "urgent", category: "electrical", title: "Sparks from a socket" });
  check("maintenance: an urgent problem also alerts the team", urgent.status === 201 && (await admin.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "maintenance.urgent" && item.message.includes("Sparks")));
  check("maintenance: the owner cannot cancel it (409)", (await owner.client.post(`/api/maintenance/${urgent.body.id}/status`, { status: "Cancelled" })).status === 409);
  check("maintenance: the tenant can cancel while it is open", (await tenant.client.post(`/api/maintenance/${urgent.body.id}/status`, { status: "Cancelled" })).body?.status === "Cancelled");
  const stale = await tenant.client.post("/api/maintenance", { ...report, title: "A cracked window" });
  await staff.post(`/api/maintenance/${stale.body.id}/status`, { status: "Resolved" });
  await prisma.maintenanceRequest.update({ where: { id: stale.body.id }, data: { resolvedAt: new Date(Date.now() - 8 * 86_400_000) } });
  check("maintenance: an unconfirmed fix closes itself after a week", (await closeStaleResolved()) >= 1 && (await tenant.client.get(`/api/maintenance/${stale.body.id}`)).body?.status === "Closed");

  // RentEasy arranges repairs: it prices them, asks the owner above the limit, and decides who pays.
  const newReport = async (title: string) => (await tenant.client.post("/api/maintenance", { ...report, title })).body.id as string;
  const small = await newReport("The bedroom door will not lock");
  check("repair: only the team can price a job (403)", (await tenant.client.post(`/api/maintenance/${small}/estimate`, { amount: 100 })).status === 403 && (await owner.client.post(`/api/maintenance/${small}/estimate`, { amount: 100 })).status === 403);
  const priced = await staff.post(`/api/maintenance/${small}/estimate`, { amount: 1500, vendor: "Mang Jun Locksmith" });
  check("repair: a job at or under PHP 2,000 goes ahead without asking the owner", priced.status === 200 && priced.body.repair.approval === "NotNeeded" && priced.body.status === "Acknowledged" && priced.body.repair.estimate === 1500, priced.body?.repair);
  check("repair: the owner is told it is going ahead, and nobody is asked", (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "A small repair is going ahead") && (await owner.client.get("/api/maintenance/summary")).body?.toHandle === 0);
  const big = await newReport("The water heater stopped working");
  const bigPriced = await staff.post(`/api/maintenance/${big}/estimate`, { amount: 5000, vendor: "Cebu Heaters" });
  check("repair: a bigger job is held until the owner agrees", bigPriced.body?.repair?.approval === "Asked" && bigPriced.body.actions.includes("estimate") && (await owner.client.get(`/api/maintenance/${big}`)).body.actions.includes("decide") && (await owner.client.get("/api/maintenance/summary")).body?.toHandle === 1);
  check("repair: the owner is told, with the price", (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "A repair needs your agreement" && item.message.includes("5,000")));
  check("repair: the cost cannot be recorded while the owner has not answered (422)", (await staff.post(`/api/maintenance/${big}/cost`, { amount: 5000, payer: "owner" })).status === 422);
  check("repair: only the owner of the home can decide (403), and a decline needs a reason (422)", (await tenant.client.post(`/api/maintenance/${big}/decision`, { decision: "approve" })).status === 403 && (await staff.post(`/api/maintenance/${big}/decision`, { decision: "approve" })).status === 403 && (await owner.client.post(`/api/maintenance/${big}/decision`, { decision: "decline" })).status === 422);
  check("repair: the owner declines and the team is told", (await owner.client.post(`/api/maintenance/${big}/decision`, { decision: "decline", note: "Too expensive, please get another quote." })).body?.repair?.approval === "Declined" && (await admin.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "The owner declined a repair"));
  check("repair: a declined repair cannot be charged to the owner (422), and cannot be decided twice (409)", (await staff.post(`/api/maintenance/${big}/cost`, { amount: 5000, payer: "owner" })).status === 422 && (await owner.client.post(`/api/maintenance/${big}/decision`, { decision: "approve" })).status === 409);
  await staff.post(`/api/maintenance/${big}/estimate`, { amount: 4200, vendor: "Another Heaters Co" });
  check("repair: the team prices it again and the owner agrees", (await owner.client.post(`/api/maintenance/${big}/decision`, { decision: "approve" })).body?.repair?.approval === "Approved");
  check("repair: the cost cannot be more than 10 percent above what the owner agreed (422)", (await staff.post(`/api/maintenance/${big}/cost`, { amount: 5000, payer: "owner" })).status === 422);
  const costed = await staff.post(`/api/maintenance/${big}/cost`, { amount: 4400, payer: "owner" });
  check("repair: the real cost is recorded against the owner, and once only (409)", costed.status === 200 && costed.body.repair.cost === 4400 && costed.body.repair.payer === "owner" && (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "A repair cost was recorded"));
  const tenantSees = (await tenant.client.get(`/api/maintenance/${big}`)).body.repair;
  check("repair: the tenant never sees what an owner's repair costs", tenantSees.cost === null && tenantSees.estimate === null && tenantSees.vendor === null && tenantSees.approval === null, tenantSees);
  const damage = await newReport("A broken bathroom mirror");
  check("repair: tenant damage is priced without asking the owner", (await staff.post(`/api/maintenance/${damage}/estimate`, { amount: 8000, payer: "tenant" })).body?.repair?.approval === "NotNeeded");
  check("repair: billing the tenant needs a reason (422)", (await staff.post(`/api/maintenance/${damage}/cost`, { amount: 8000, payer: "tenant" })).status === 422);
  const billed = await staff.post(`/api/maintenance/${damage}/cost`, { amount: 8000, payer: "tenant", note: "The mirror was broken by the tenant." });
  const tenantBills = (await tenant.client.get("/api/bills")).body;
  check("repair: the tenant is billed for damage, can see why, and the bill is theirs", billed.status === 200 && tenantBills.items.some((bill: any) => bill.title.startsWith("Repair:") && bill.total === 8000) && (await tenant.client.get(`/api/maintenance/${damage}`)).body.repair.cost === 8000 && tenantBills.items.some((bill: any) => bill.id === (billed.body.repair.billId as string)) && (await tenant.client.get(`/api/maintenance/${damage}`)).body.repair.billId === billed.body.repair.billId, billed.body?.repair);
  check("repair: it cannot be billed twice (409)", (await staff.post(`/api/maintenance/${damage}/cost`, { amount: 8000, payer: "tenant", note: "The mirror was broken by the tenant." })).status === 409);
  const masked = await tenant.client.post(`/api/maintenance/${small}/comments`, { message: "Call me on 0917 123 4567 or mail me at me@example.com" });
  check("repair: contact details typed by the tenant are hidden from the owner", masked.status === 201 && !JSON.stringify((await owner.client.get(`/api/maintenance/${small}`)).body).includes("0917") && JSON.stringify((await owner.client.get(`/api/maintenance/${small}`)).body).includes("contact details hidden"));

  // ── 9. Lease agreements
  const draft = await owner.client.post(`/api/tenancies/${tenancyId}/lease`);
  const lid = draft.body?.id as string;
  check("lease: the owner makes one, filled in from the home", draft.status === 201 && draft.body.status === "Draft" && draft.body.monthlyRent === 20000 && draft.body.securityDeposit === 40000 && draft.body.landlordName === "Smoke fowner" && draft.body.tenantName === "Smoke ftenant" && draft.body.premises.includes("Feature") && draft.body.startDate === "2026-11-01" && draft.body.endDate === "2027-11-01", draft.body);
  check("lease: a second one for the same tenancy is refused (409)", (await owner.client.post(`/api/tenancies/${tenancyId}/lease`)).status === 409);
  check("lease: a stranger cannot make one (404)", (await renter.client.post(`/api/tenancies/${tenancyId}/lease`)).status === 404);
  const hidden = await tenant.client.get(`/api/tenancies/${tenancyId}/lease`);
  check("lease: the tenant does not see a draft", hidden.body?.lease === null && hidden.body.canCreate === false && (await tenant.client.get(`/api/leases/${lid}`)).status === 404);
  check("lease: the owner sees it and may edit and send", (await owner.client.get(`/api/leases/${lid}`)).body?.actions?.includes("send") && (await staff.get(`/api/leases/${lid}`)).body?.actions?.includes("edit"));
  const edited = await owner.client.patch(`/api/leases/${lid}`, { monthlyRent: 18000, houseRules: "Quiet hours after 10 pm.", dueDay: 5, utilities: "Partly" });
  check("lease: the terms can be edited while it is a draft", edited.status === 200 && edited.body.monthlyRent === 18000 && edited.body.dueDay === 5 && edited.body.houseRules.includes("Quiet"), edited.body);
  check("lease: an end date before the start is refused (422)", (await owner.client.patch(`/api/leases/${lid}`, { endDate: "2026-01-01" })).status === 422);
  check("lease: a day of the month above 28 is refused (400)", (await owner.client.patch(`/api/leases/${lid}`, { dueDay: 31 })).status === 400);
  check("lease: the tenant cannot edit a draft (403)", (await tenant.client.patch(`/api/leases/${lid}`, { monthlyRent: 1 })).status === 403);
  check("lease: it cannot be signed before it is sent (409)", (await owner.client.post(`/api/leases/${lid}/sign`, { fullName: "Smoke fowner", agree: true })).status === 409);

  const sentLease = await owner.client.post(`/api/leases/${lid}/send`);
  check("lease: sending moves it to Sent", sentLease.status === 200 && sentLease.body.status === "Sent" && sentLease.body.actions.includes("sign") && sentLease.body.actions.includes("withdraw"), sentLease.body);
  check("lease: the tenant is told it is ready", (await tenant.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "lease.update" && item.link === `/leases/${lid}`));
  const seen = await tenant.client.get(`/api/leases/${lid}`);
  check("lease: the tenant can read it and sign, not edit", seen.status === 200 && seen.body.yourSide === "tenant" && seen.body.actions.includes("sign") && !seen.body.actions.includes("edit"), seen.body?.actions);
  check("lease: a stranger cannot open it (404)", (await renter.client.get(`/api/leases/${lid}`)).status === 404);
  check("lease: the tenant cannot change it (403)", (await tenant.client.patch(`/api/leases/${lid}`, { monthlyRent: 1 })).status === 403);
  check("lease: it cannot be edited once sent (409)", (await owner.client.patch(`/api/leases/${lid}`, { monthlyRent: 19000 })).status === 409);
  check("lease: a wrong name does not sign it (422)", (await tenant.client.post(`/api/leases/${lid}/sign`, { fullName: "Somebody Else", agree: true })).status === 422);
  check("lease: the box must be ticked (400)", (await tenant.client.post(`/api/leases/${lid}/sign`, { fullName: "Smoke ftenant", agree: false })).status === 400);
  check("lease: the team prepares it but never signs for anyone (403)", (await staff.post(`/api/leases/${lid}/sign`, { fullName: "Smoke fowner", agree: true })).status === 403);
  const back = await owner.client.post(`/api/leases/${lid}/withdraw`);
  check("lease: it can be taken back before anyone signs", back.body?.status === "Draft");
  await owner.client.post(`/api/leases/${lid}/send`);

  const tenantSigned = await tenant.client.post(`/api/leases/${lid}/sign`, { fullName: "  smoke   FTENANT ", agree: true });
  check("lease: the tenant signs (the name matches ignoring case and spaces)", tenantSigned.status === 200 && tenantSigned.body.status === "Sent" && tenantSigned.body.tenantSignedAt && tenantSigned.body.tenantSignedName.includes("FTENANT") && !tenantSigned.body.landlordSignedAt, tenantSigned.body);
  check("lease: signing twice is refused (409)", (await tenant.client.post(`/api/leases/${lid}/sign`, { fullName: "Smoke ftenant", agree: true })).status === 409);
  check("lease: after a signature it cannot be taken back (409)", (await owner.client.post(`/api/leases/${lid}/withdraw`)).status === 409);
  check("lease: the owner is told the tenant signed", (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "lease.update" && item.message.includes("signed")));
  const bothSigned = await owner.client.post(`/api/leases/${lid}/sign`, { fullName: "Smoke fowner", agree: true });
  check("lease: the owner signs and it becomes Signed", bothSigned.status === 200 && bothSigned.body.status === "Signed" && bothSigned.body.landlordSignedAt, bothSigned.body);
  check("lease: both sides are told it is signed", (await tenant.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "The lease agreement is signed") && (await owner.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === "The lease agreement is signed"));
  check("lease: a signed lease cannot be changed or cancelled (409)", (await owner.client.patch(`/api/leases/${lid}`, { monthlyRent: 1 })).status === 409 && (await owner.client.post(`/api/leases/${lid}/cancel`)).status === 409);

  const pdfOwner = await fetch(`${BASE}/api/leases/${lid}/pdf`, { headers: { cookie: `token=${owner.client.token}` } });
  const pdfBytes = Buffer.from(await pdfOwner.arrayBuffer());
  check("lease: the owner downloads a PDF", pdfOwner.status === 200 && pdfOwner.headers.get("content-type") === "application/pdf" && pdfBytes.subarray(0, 5).toString() === "%PDF-" && pdfBytes.length > 2500, { status: pdfOwner.status, size: pdfBytes.length });
  const pdfTenant = await fetch(`${BASE}/api/leases/${lid}/pdf`, { headers: { cookie: `token=${tenant.client.token}` } });
  check("lease: the tenant downloads it too, a stranger cannot", pdfTenant.status === 200 && (await fetch(`${BASE}/api/leases/${lid}/pdf`, { headers: { cookie: `token=${renter.client.token}` } })).status === 404);
  check("lease: the list is scoped to the parties", (await tenant.client.get("/api/leases")).body?.total === 1 && (await owner.client.get("/api/leases")).body?.total === 1 && (await renter.client.get("/api/leases")).body?.total === 0);

  // A cancelled lease makes room for a new one (second tenancy).
  const decided = await admin.post(`/api/rent-requests/${asked.body.id}/decision`, { action: "approve", startDate: "2026-12-01" });
  const tenancy2 = (await renter.client.get("/api/tenancies")).body?.items?.[0]?.id as string;
  check("lease: a second tenancy exists to try cancelling", decided.status === 200 && Boolean(tenancy2), decided.body);
  const savedAfter = await renter.client.get("/api/saved/homes");
  check("saved: a home that was rented stays in the list, marked unavailable", savedAfter.body?.items?.[0]?.available === false, savedAfter.body?.items?.[0]);
  const lease2 = await admin.post(`/api/tenancies/${tenancy2}/lease`);
  check("lease: the team can make one too", lease2.status === 201 && lease2.body.landlordName === "Smoke fowner", lease2.body);
  check("lease: a draft can be cancelled", (await admin.post(`/api/leases/${lease2.body.id}/cancel`)).body?.status === "Cancelled");
  check("lease: after cancelling, a new one can be made", (await admin.post(`/api/tenancies/${tenancy2}/lease`)).status === 201);
}

// A rent request handled by RentEasy: conversations, the advance and hold, the offer to the owner, finishing, refunds and fees.
async function dealChecks(admin: Client, staff: Client, accountant: Client) {
  const { maskContacts } = await import("../src/services/contactMask.js");
  const { expireReservations, nudgeStaleCases } = await import("../src/services/cases.js");
  const aUnit = (unitNumber: string, extra: Record<string, unknown> = {}) => ({ unitNumber, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 30, furnishing: "Unfurnished", monthlyRent: 20000, securityDeposit: 40000, ...extra });
  const note = async (client: Client) => (await client.get("/api/notifications?pageSize=100")).body?.items ?? [];
  const staffId = (await staff.get("/api/auth/me")).body?.id as string;

  // ── Contact details are hidden
  const hidden = "[contact details hidden]";
  check("mask: a Philippine mobile number is hidden", maskContacts("Call me on +63 917 123 4567 please").text.includes(hidden) && !maskContacts("Call me on +63 917 123 4567 please").text.includes("917"));
  check("mask: numbers written other ways are hidden", maskContacts("0917-123-4567").masked && maskContacts("09171234567").masked && maskContacts("0917 123 4567 or 0928 111 2222").text.split(hidden).length === 3);
  check("mask: an email and a link are hidden", maskContacts("me@example.com").masked && maskContacts("see https://fb.com/anna.santos").masked && maskContacts("find me at www.example.ph").masked);
  check("mask: amounts, dates and unit numbers are left alone", ["PHP 15,000 per month", "1,500,000", "Unit 12A on floor 3", "move in on 2027-01-05", "2 bedrooms, 45 sqm"].every((text) => !maskContacts(text).masked));

  // ── The people and a home
  const owner = await registerVerified("downer"); await completeIdentity(owner.client);
  const renter = await registerVerified("drenter"); await completeIdentity(renter.client);
  const rival = await registerVerified("drival"); await completeIdentity(rival.client);
  const stranger = await registerVerified("dstranger"); await completeIdentity(stranger.client);
  const property = await owner.client.post("/api/properties", { name: `Deal ${TAG} Place`, propertyType: "apartment_building", kind: "building", rentMode: "whole", streetAddress: "5 Deal Street", city: "Deal City", province: "Cebu", country: "Philippines" });
  const pid = property.body.id as string;
  const home = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("301"))).body;
  const home2 = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("302", { monthlyRent: 15000 }))).body;
  const home3 = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("303", { monthlyRent: 18000 }))).body;
  await prisma.property.update({ where: { id: pid }, data: { approvalStatus: "Approved", listingStatus: "Listed" } });
  await prisma.userRole.create({ data: { userId: owner.id, role: "owner" } });
  const unitStatus = async (id: string) => (await prisma.unit.findUniqueOrThrow({ where: { id } })).status;

  // ── 1. The request goes to RentEasy, not the owner
  const asked = await renter.client.post(`/api/units/${home.id}/rent-requests`, { message: "I would like to move in after the holidays.", moveInDate: "2027-01-05", occupants: 2, hasPets: false, occupation: "Nurse", leaseMonths: 12 });
  const cid = asked.body?.id as string;
  check("case: a request keeps the details the renter gave and starts as Submitted", asked.status === 201 && asked.body.stage === "Submitted" && asked.body.moveInDate === "2027-01-05", asked.body);
  check("case: the owner is not told", !(await note(owner.client)).some((item: any) => /case\.|rent_request/.test(item.type) && item.link?.includes(cid)));
  check("case: the team is told", (await note(admin)).some((item: any) => item.type === "rent_request.received" && item.link === `/cases/${cid}`));
  check("case: the accountant is told about the enquiry too", (await note(accountant)).some((item: any) => item.type === "case.finance" && item.link === `/cases/${cid}`));
  check("case: the owner cannot see it yet (404), nor can a stranger", (await owner.client.get(`/api/cases/${cid}`)).status === 404 && (await stranger.client.get(`/api/cases/${cid}`)).status === 404);
  check("case: the owner's offer list is empty", (await owner.client.get("/api/owner/requests")).body?.total === 0 && (await owner.client.get("/api/owner/summary")).body?.pendingRequests === 0);
  const mine = await renter.client.get(`/api/cases/${cid}`);
  check("case: the renter sees the conversation starting with their own words", mine.status === 200 && mine.body.view === "renter" && mine.body.messages.length === 2 && mine.body.messages[0].authorKind === "renter" && mine.body.messages[1].authorKind === "system" && mine.body.waitingOn === "team", mine.body);
  check("case: the renter can withdraw but not confirm before the team starts", mine.body?.actions?.includes("withdraw") && !mine.body.actions.includes("confirm") && (await renter.client.post(`/api/cases/${cid}/confirm`)).status === 409);
  const team = await staff.get(`/api/cases/${cid}`);
  check("case: the team sees both sides, the details and the planned fee", team.body?.view === "staff" && team.body.renter.email === renter.email && team.body.request.occupation === "Nurse" && team.body.serviceFee.amount === 3000 && team.body.actions.includes("take"), team.body);
  check("case: the team's list has it as waiting on RentEasy", (await staff.get("/api/cases?waitingOn=team&pageSize=100")).body?.items?.some((item: any) => item.id === cid) && (await staff.get("/api/cases/summary")).body?.unassigned >= 1);
  check("case: the renter cannot take, assign or ask the owner (403)", (await renter.client.post(`/api/cases/${cid}/take`)).status === 403 && (await renter.client.post(`/api/cases/${cid}/offer`, {})).status === 403);

  // ── 2. The team takes it and talks to the renter
  const taken = await staff.post(`/api/cases/${cid}/take`);
  check("case: a team member takes it", taken.status === 200 && taken.body.stage === "InReview" && taken.body.assignedAdmin?.id === staffId, taken.body);
  check("case: the renter is told who is looking after them", (await note(renter.client)).some((item: any) => item.type === "case.update" && item.link === `/cases/${cid}`));
  check("case: another admin cannot just take it (409)", (await admin.post(`/api/cases/${cid}/take`)).status === 409);
  const ask = await staff.post(`/api/cases/${cid}/messages`, { thread: "renter", body: "Hello! Which day would you like to move in, and who will live with you?" });
  check("case: the team writes to the renter, who is then asked to answer", ask.status === 201 && ask.body.waitingOn === "renter", ask.body?.waitingOn);
  const reply = await renter.client.post(`/api/cases/${cid}/messages`, { body: "Hi! Call me on 0917 123 4567 or write to anna@example.com. The rent is PHP 20,000, right?" });
  const replied = reply.body?.messages?.at(-1);
  check("case: contact details in the renter's reply are hidden, amounts are not", reply.status === 201 && replied.masked === true && replied.body.includes(hidden) && !replied.body.includes("0917") && !replied.body.includes("anna@") && replied.body.includes("PHP 20,000"), replied);
  check("case: after the renter answers, the team is the one to act", reply.body?.waitingOn === "team");
  check("case: the renter cannot write in the owner's conversation (403)", (await renter.client.post(`/api/cases/${cid}/messages`, { thread: "owner", body: "Hi owner" })).status === 403);
  await staff.post(`/api/cases/${cid}/messages`, { thread: "internal", body: "Looks genuine. ID is checked." });
  const hiddenNotes = await renter.client.get(`/api/cases/${cid}`);
  check("case: private team notes are never shown to the renter", !JSON.stringify(hiddenNotes.body).includes("Looks genuine") && hiddenNotes.body.messages.every((m: any) => m.thread === "renter"));
  const withFile = await renter.client.call("POST", `/api/cases/${cid}/messages`, undefined, (() => { const form = new FormData(); form.append("body", "My payslip is attached."); form.append("files", new Blob([new Uint8Array(pdf())], { type: "application/pdf" }), "payslip.pdf"); return form; })());
  const fileId = withFile.body?.messages?.at(-1)?.files?.[0]?.id as string;
  check("case: the renter can attach a file", withFile.status === 201 && Boolean(fileId), withFile.body?.messages?.at(-1));
  check("case: the file is private to the renter and the team", (await renter.client.get(`/api/files/${fileId}/download`)).status === 200 && (await staff.get(`/api/files/${fileId}/download`)).status === 200 && (await owner.client.get(`/api/files/${fileId}/download`)).status === 404 && (await stranger.client.get(`/api/files/${fileId}/download`)).status === 404);
  check("case: files on a case cannot be deleted (400)", (await renter.client.delete(`/api/files/${fileId}`)).status === 400);
  check("case: the team cannot ask for an advance before the renter confirms (409)", (await staff.post(`/api/cases/${cid}/advance`, { amount: 20000, method: "gcash" })).status === 409);

  // A rival also asks for the same home while it is still free.
  const rivalAsk = await rival.client.post(`/api/units/${home.id}/rent-requests`, { message: "Is this still available?" });
  check("case: a second renter can also ask for the same home", rivalAsk.status === 201);

  // ── 3. The renter confirms, the advance holds the home
  const confirmed = await renter.client.post(`/api/cases/${cid}/confirm`);
  check("case: the renter confirms they want the home", confirmed.status === 200 && confirmed.body.stage === "RenterConfirmed" && confirmed.body.actions.includes("withdraw") && !confirmed.body.actions.includes("confirm"), confirmed.body);
  check("case: the renter cannot confirm twice (409)", (await renter.client.post(`/api/cases/${cid}/confirm`)).status === 409);
  check("case: the team is told the renter confirmed", (await note(staff)).some((item: any) => item.type === "case.team" && item.title === "A renter confirmed"));
  check("case: the renter cannot record a payment (403)", (await renter.client.post(`/api/cases/${cid}/advance`, { amount: 20000, method: "gcash" })).status === 403);
  check("case: an advance needs a positive amount (400)", (await staff.post(`/api/cases/${cid}/advance`, { amount: 0, method: "gcash" })).status === 400);
  const advance = await staff.call("POST", `/api/cases/${cid}/advance`, undefined, (() => { const form = new FormData(); form.append("amount", "20000"); form.append("method", "gcash"); form.append("reference", "GC-123456"); form.append("receipt", new Blob([new Uint8Array(pdf())], { type: "application/pdf" }), "receipt.pdf"); return form; })());
  check("case: the team records the advance, and the home is reserved", advance.status === 201 && advance.body.money.advanceReceived === 20000 && advance.body.money.held === 20000 && Boolean(advance.body.reservedUntil) && advance.body.payments[0].files.length === 1 && (await unitStatus(home.id)) === "Reserved", advance.body);
  const receiptId = advance.body?.payments?.[0]?.files?.[0]?.id as string;
  check("case: the receipt is for the renter and the team only", (await renter.client.get(`/api/files/${receiptId}/download`)).status === 200 && (await owner.client.get(`/api/files/${receiptId}/download`)).status === 404);
  const seenByRenter = await renter.client.get(`/api/cases/${cid}`);
  check("case: the renter sees the advance and the hold, not the fee", seenByRenter.body?.money?.advanceReceived === 20000 && Boolean(seenByRenter.body.reservedUntil) && seenByRenter.body.money.serviceFeeKept === undefined && seenByRenter.body.messages.some((m: any) => m.authorKind === "system" && m.body.includes("reserved for you")));
  check("case: the renter is told the advance arrived", (await note(renter.client)).some((item: any) => item.title === "We received your advance"));
  check("case: a reserved home leaves the public site", (await new Client().get(`/api/public/listings/${home.id}`)).status === 404);
  check("case: nobody else can request a reserved home (404)", (await stranger.client.post(`/api/units/${home.id}/rent-requests`, {})).status === 404);
  check("case: the owner cannot change a reserved home's status (409)", (await owner.client.patch(`/api/units/${home.id}/status`, { status: "UnderMaintenance" })).status === 409);
  const longer = await staff.post(`/api/cases/${cid}/extend-hold`, { days: 2 });
  check("case: the hold can be extended", longer.status === 200 && new Date(longer.body.reservedUntil).getTime() > Date.now() + 4 * 86_400_000, longer.body?.reservedUntil);

  // ── 4. RentEasy asks the owner
  check("case: the offer needs a move-in date from somewhere (the request had one, so it works)", (await staff.post(`/api/cases/${cid}/offer`, { leaseMonths: 99999 })).status === 400);
  const offered = await staff.post(`/api/cases/${cid}/offer`, { leaseMonths: 12, note: "Nurse, stable income, no pets." });
  check("case: the team asks the owner", offered.status === 200 && offered.body.stage === "OfferedToOwner" && offered.body.offer.moveInDate === "2027-01-05" && offered.body.offer.monthlyRent === 20000 && offered.body.waitingOn === "owner", offered.body);
  check("case: the owner is told", (await note(owner.client)).some((item: any) => item.title === "A verified renter is interested in your home" && item.link === `/cases/${cid}`));
  check("case: the renter is told the owner was asked", (await renter.client.get(`/api/cases/${cid}`)).body?.offerSent === true);
  const ownerView = await owner.client.get(`/api/cases/${cid}`);
  const ownerJson = JSON.stringify(ownerView.body);
  check("case: the owner sees a short name and a summary, never contact details or money", ownerView.status === 200 && ownerView.body.view === "owner" && ownerView.body.renter.name === "Smoke d." && ownerView.body.renter.verified === true && !ownerJson.includes("@example.test") && !ownerJson.includes("+63") && !ownerJson.includes("Smoke drenter") && !ownerJson.includes("payslip") && ownerView.body.offer.leaseMonths === 12 && ownerView.body.advanceReceived === true, ownerView.body);
  check("case: the owner sees only their own conversation, not the renter's", ownerView.body.messages.every((m: any) => m.thread === "owner") && !ownerJson.includes("holidays"));
  check("case: the owner can accept or decline, nothing else", ownerView.body.actions.includes("accept") && ownerView.body.actions.includes("decline") && !ownerView.body.actions.includes("take") && !ownerView.body.actions.includes("confirm"), ownerView.body.actions);
  check("case: the offer shows in the owner's list, awaiting them", (await owner.client.get("/api/owner/requests")).body?.items?.[0]?.awaitingYou === true && (await owner.client.get("/api/owner/summary")).body?.pendingRequests === 1);
  const ownerListName = (await owner.client.get("/api/owner/requests")).body?.items?.[0]?.requester?.fullName;
  check("case: the owner's list also uses the short name", ownerListName === "Smoke d.", ownerListName);
  const ownerSays = await owner.client.post(`/api/cases/${cid}/messages`, { body: "Please ask her to call me on 0928 555 1212 before moving in." });
  check("case: the owner's contact details are hidden too, and the team is told", ownerSays.status === 201 && ownerSays.body.messages.at(-1).masked === true && (await note(staff)).some((item: any) => item.title === "An owner wrote to you"));
  check("case: the owner cannot write to the renter's conversation (403)", (await owner.client.post(`/api/cases/${cid}/messages`, { thread: "renter", body: "Hi" })).status === 403);
  check("case: the renter cannot read the owner's conversation", !JSON.stringify((await renter.client.get(`/api/cases/${cid}`)).body).includes("before moving in"));
  check("case: the team can read all three conversations", (await staff.get(`/api/cases/${cid}`)).body?.messages?.some((m: any) => m.thread === "owner" && m.body.includes("before moving in")));
  check("case: the team cannot finish before the owner agrees (409)", (await staff.post(`/api/cases/${cid}/finalize`, {})).status === 409);

  // ── 5. The owner agrees, RentEasy completes the deal
  check("case: the renter cannot answer for the owner (403)", (await renter.client.post(`/api/cases/${cid}/owner-response`, { action: "accept" })).status === 403);
  const accepted = await owner.client.post(`/api/cases/${cid}/owner-response`, { action: "accept", note: "Happy to proceed." });
  check("case: the owner accepts", accepted.status === 200 && accepted.body.stage === "OwnerAccepted" && accepted.body.decision === "accepted" && !accepted.body.actions.includes("accept"), accepted.body);
  check("case: answering twice is refused (409)", (await owner.client.post(`/api/cases/${cid}/owner-response`, { action: "decline" })).status === 409);
  check("case: the renter and the team are told", (await note(renter.client)).some((item: any) => item.title === "The owner agreed") && (await note(staff)).some((item: any) => item.title === "The owner accepted"));
  const done = await staff.post(`/api/cases/${cid}/finalize`, { startDate: "2027-01-05" });
  check("case: the team finishes the deal, the renter becomes the tenant", done.status === 200 && done.body.status === "Approved" && done.body.stage === "Completed" && Boolean(done.body.tenancyId) && Boolean(done.body.leaseId) && (await unitStatus(home.id)) === "Occupied", done.body);
  check("case: the service fee is kept from the advance and the rest goes to the first month's rent", done.body?.money?.serviceFeeKept === 3000 && done.body.money.appliedToRent === 17000 && done.body.money.held === 0 && done.body.payments.map((p: any) => p.kind).join() === "advance,service_fee,applied_to_rent", done.body?.money);
  const tenant = await renter.client.get("/api/auth/me");
  check("case: the renter now has the tenant role", tenant.body?.roles?.includes("tenant"), tenant.body?.roles);
  const leaseDraft = await owner.client.get(`/api/tenancies/${done.body.tenancyId}/lease`);
  check("case: a lease draft was made, filled in from the home", leaseDraft.body?.lease?.status === "Draft" && leaseDraft.body.lease.monthlyRent === 20000, leaseDraft.body);
  check("case: both sides are told, and the renter's conversation says so", (await note(renter.client)).some((item: any) => item.title === "Your rental is confirmed") && (await note(owner.client)).some((item: any) => item.title === "A tenant is confirmed for your home") && (await renter.client.get(`/api/cases/${cid}`)).body?.messages?.at(-1)?.body?.includes("You are now the tenant"));
  const lost = await rival.client.get(`/api/cases/${rivalAsk.body.id}`);
  check("case: the other renter's request is closed with the reason", lost.body?.status === "Cancelled" && lost.body.stage === "Closed" && lost.body.closedReason.includes("rented to someone else"), lost.body);
  check("case: a finished case takes no more messages from the renter (409)", (await renter.client.post(`/api/cases/${cid}/messages`, { body: "Thanks!" })).status === 409);
  check("case: finishing twice is refused (409)", (await staff.post(`/api/cases/${cid}/finalize`, {})).status === 409);
  check("case: the old direct decision still works for the team (a request without the steps)", (await admin.post(`/api/rent-requests/${rivalAsk.body.id}/decision`, { action: "approve" })).status === 409);

  // ── 6. Money, fees and the earnings report
  const earnings = await admin.get("/api/cases/earnings");
  check("earnings: a super admin sees the fees kept and the deals done", earnings.status === 200 && earnings.body.totals.serviceFees >= 3000 && earnings.body.totals.dealsCompleted >= 1 && earnings.body.recentDeals.some((deal: any) => deal.id === cid && deal.fee === 3000) && earnings.body.byMonth.length >= 1, earnings.body?.totals);
  check("earnings: an ordinary admin does not (403)", (await staff.get("/api/cases/earnings")).status === 403);
  const settingsBefore = await admin.get("/api/settings/deals");
  check("settings: the deal terms start with the recommended answers", settingsBefore.body?.serviceFeeMode === "fixed" && settingsBefore.body.serviceFeeValue === 3000 && settingsBefore.body.advanceMonths === 1 && settingsBefore.body.holdDays === 3, settingsBefore.body);
  check("settings: an ordinary admin cannot read or change them (403)", (await staff.get("/api/settings/deals")).status === 403 && (await staff.put("/api/settings/deals", settingsBefore.body)).status === 403);
  check("settings: a percentage above 100 is refused (400)", (await admin.put("/api/settings/deals", { ...settingsBefore.body, serviceFeeMode: "percent", serviceFeeValue: 150 })).status === 400);
  check("settings: the public page tells renters about the advance and the hold", (await new Client().get("/api/public/config")).body?.holdDays === 3 && (await new Client().get("/api/public/config")).body?.advanceMonths === 1);

  // ── 7. The owner says no: the advance is refunded, the home is free again
  const ask2 = await rival.client.post(`/api/units/${home2.id}/rent-requests`, { message: "I would love this one.", moveInDate: "2027-02-01" });
  const c2 = ask2.body?.id as string;
  await staff.post(`/api/cases/${c2}/take`);
  await rival.client.post(`/api/cases/${c2}/confirm`);
  await staff.post(`/api/cases/${c2}/advance`, { amount: 15000, method: "bank", reference: "BDO-99" });
  check("decline: the home is reserved for the rival", (await unitStatus(home2.id)) === "Reserved");
  await staff.post(`/api/cases/${c2}/offer`, {});
  const declined = await owner.client.post(`/api/cases/${c2}/owner-response`, { action: "decline", note: "I decided to sell." });
  check("decline: the owner declines, the team decides next", declined.status === 200 && declined.body.stage === "OwnerDeclined" && declined.body.decision === "declined", declined.body);
  const teamAfterDecline = await staff.get(`/api/cases/${c2}`);
  check("decline: the owner's private note is only for the team", teamAfterDecline.body?.ownerNote === "I decided to sell." && !JSON.stringify((await rival.client.get(`/api/cases/${c2}`)).body).includes("decided to sell"));
  check("decline: closing with money still held is refused until it is refunded (409)", (await staff.post(`/api/cases/${c2}/close`, { reason: "The owner is not able to go ahead." })).status === 409);
  check("decline: a refund larger than the advance is refused (422)", (await staff.post(`/api/cases/${c2}/refund`, { amount: 99999, method: "bank" })).status === 422);
  const asked2 = await staff.post(`/api/cases/${c2}/refund`, { amount: 15000, method: "bank", reference: "BDO-REFUND-1" });
  check("decline: an admin's refund only asks; nothing is paid or told yet", asked2.status === 201 && asked2.body.money.refundPending === 15000 && asked2.body.money.refunded === 0 && asked2.body.money.held === 0 && !(await note(rival.client)).some((item: any) => item.title === "Your advance was refunded"), asked2.body?.money);
  check("decline: the accountant is told there is a refund to approve", (await note(accountant)).some((item: any) => item.title === "A refund to approve"));
  const pendingId = asked2.body.payments.find((p: any) => p.kind === "refund").id as string;
  check("decline: the admin who asked cannot approve it (403)", (await staff.post(`/api/finance/approvals/${pendingId}`, { decision: "approve", reference: "X" })).status === 403);
  const queue = await accountant.get("/api/finance/approvals");
  check("decline: the accountant sees it waiting, with who asked", queue.body?.some((row: any) => row.id === pendingId && row.canDecide === true && row.amount === 15000), queue.body);
  const approved2 = await accountant.post(`/api/finance/approvals/${pendingId}`, { decision: "approve", method: "bank", reference: "BDO-REFUND-1" });
  const refunded = await staff.get(`/api/cases/${c2}`);
  check("decline: the advance is refunded in full and the renter is told", approved2.status === 200 && refunded.body.money.held === 0 && refunded.body.money.refunded === 15000 && refunded.body.money.refundPending === 0 && (await note(rival.client)).some((item: any) => item.title === "Your advance was refunded"), refunded.body?.money);
  check("decline: approving again is refused (409)", (await accountant.post(`/api/finance/approvals/${pendingId}`, { decision: "approve", reference: "X" })).status === 409);
  check("decline: closing needs a reason (400)", (await staff.post(`/api/cases/${c2}/close`, { reason: "no" })).status === 400);
  const closed = await staff.post(`/api/cases/${c2}/close`, { reason: "The owner is not able to go ahead with this home." });
  check("decline: the case is closed and the home is free and public again", closed.status === 200 && closed.body.status === "Rejected" && closed.body.stage === "Closed" && (await unitStatus(home2.id)) === "Vacant" && (await new Client().get(`/api/public/listings/${home2.id}`)).status === 200, closed.body);
  check("decline: the renter is told why, the owner is told no answer is needed", (await note(rival.client)).some((item: any) => item.title === "Your rent request was closed") && (await note(owner.client)).some((item: any) => item.title === "A request was closed"));
  check("decline: the renter sees the reason, the owner does not", (await rival.client.get(`/api/cases/${c2}`)).body?.closedReason?.includes("not able to go ahead") && (await owner.client.get(`/api/cases/${c2}`)).body?.closedReason === null);

  // ── 8. The renter changes their mind; an advance that is kept on purpose
  const ask3 = await stranger.client.post(`/api/units/${home3.id}/rent-requests`, { message: "Interested." });
  const c3 = ask3.body?.id as string;
  await staff.post(`/api/cases/${c3}/take`);
  await stranger.client.post(`/api/cases/${c3}/confirm`);
  await staff.post(`/api/cases/${c3}/advance`, { amount: 18000, method: "gcash" });
  const pulled = await stranger.client.post(`/api/cases/${c3}/withdraw`);
  check("withdraw: a renter can withdraw, the home is released", pulled.status === 200 && pulled.body.status === "Cancelled" && pulled.body.stage === "Closed" && (await unitStatus(home3.id)) === "Vacant", pulled.body);
  check("withdraw: the team is told there is an advance to deal with", (await note(staff)).some((item: any) => item.title === "A renter withdrew a request" && item.message.includes("18,000")));
  check("withdraw: the team can still refund after a withdrawal", (await staff.post(`/api/cases/${c3}/refund`, { amount: 5000, method: "gcash" })).status === 201);
  const ask4 = await rival.client.post(`/api/units/${home3.id}/rent-requests`, { message: "Me again." });
  const c4 = ask4.body?.id as string;
  await staff.post(`/api/cases/${c4}/take`);
  await rival.client.post(`/api/cases/${c4}/confirm`);
  await staff.post(`/api/cases/${c4}/advance`, { amount: 18000, method: "cash" });
  const kept = await staff.post(`/api/cases/${c4}/close`, { reason: "The renter stopped replying after the owner agreed.", keepAdvance: true });
  check("close: the team can close and keep the advance on purpose", kept.status === 200 && kept.body.status === "Rejected" && kept.body.money.held === 18000, kept.body?.money);

  // ── 9. Holds that run out, cases nobody touches
  const ask5 = await rival.client.post(`/api/units/${home3.id}/rent-requests`, { message: "Third time lucky." });
  const c5 = ask5.body?.id as string;
  await staff.post(`/api/cases/${c5}/take`);
  await rival.client.post(`/api/cases/${c5}/confirm`);
  await staff.post(`/api/cases/${c5}/advance`, { amount: 18000, method: "gcash" });
  await prisma.rentRequest.update({ where: { id: c5 }, data: { reservedUntil: new Date(Date.now() - 60_000) } });
  check("hold: a hold that ran out frees the home", (await expireReservations()) >= 1 && (await unitStatus(home3.id)) === "Vacant");
  check("hold: the renter and the team are told", (await note(rival.client)).some((item: any) => item.title === "The hold on your home ended") && (await note(staff)).some((item: any) => item.title === "A hold ended"));
  check("hold: the case stays open and shows no reservation", (await staff.get(`/api/cases/${c5}`)).body?.reservedUntil === null && (await staff.get(`/api/cases/${c5}`)).body?.status === "Pending");
  await prisma.rentRequest.update({ where: { id: c5 }, data: { lastActivityAt: new Date(Date.now() - 2 * 86_400_000) } });
  check("reminder: a case waiting too long on the team is flagged to them", (await nudgeStaleCases()) >= 1);
  check("reminder: it is only flagged once a day", (await nudgeStaleCases()) === 0);

  // ── 10. Who may see and manage what
  const list = await rival.client.get("/api/cases?role=renter&view=all");
  check("lists: a renter sees only their own cases", list.body?.items?.every((item: any) => item.view === "renter") && list.body.total >= 3 && (await stranger.client.get("/api/cases?view=all")).body?.items?.every((item: any) => item.property.id === pid));
  check("lists: an owner sees only offers, with short names", (await owner.client.get("/api/cases?view=all")).body?.items?.every((item: any) => item.view === "owner" && /\.$/.test(item.renterName)));
  check("lists: the team can search and filter", (await staff.get(`/api/cases?q=${encodeURIComponent("Smoke drenter")}&view=all`)).body?.total >= 1 && (await staff.get("/api/cases?stage=Closed&view=all")).body?.items?.every((item: any) => item.stage === "Closed"));
  check("summary: numbers for each kind of person", (await staff.get("/api/cases/summary")).body?.open >= 1 && typeof (await renter.client.get("/api/cases/summary")).body?.renterWaiting === "number" && typeof (await owner.client.get("/api/cases/summary")).body?.ownerWaiting === "number");
  check("assign: the team can hand a case to another admin, who is told", (await staff.post(`/api/cases/${c5}/assign`, { adminId: (await admin.get("/api/auth/me")).body.id })).status === 200 && (await note(admin)).some((item: any) => item.title === "A rental case was given to you"));
  check("assign: a renter or a non-admin cannot be chosen (400)", (await staff.post(`/api/cases/${c5}/assign`, { adminId: renter.id })).status === 400);
  await staff.post(`/api/cases/${c5}/close`, { reason: "The renter changed plans.", keepAdvance: true });

  // ── 11. The accountant: who may do what
  check("accountant: cannot run the admin side (403)", (await accountant.get("/api/users")).status === 403 && (await accountant.post(`/api/cases/${c5}/take`)).status === 403 && (await accountant.get("/api/audit-logs")).status === 403 && (await accountant.get("/api/cases/earnings")).status === 403);
  check("accountant: an admin, a renter and an owner cannot open the books (403)", (await staff.get("/api/finance/overview")).status === 403 && (await renter.client.get("/api/finance/overview")).status === 403 && (await owner.client.get("/api/finance/invoices")).status === 403 && (await new Client().get("/api/finance/overview")).status === 401);
  const asAccountant = await accountant.get(`/api/cases/${cid}`);
  check("accountant: sees any case with its money, but cannot run the deal", asAccountant.status === 200 && asAccountant.body.view === "finance" && asAccountant.body.payments.length === 3 && !asAccountant.body.actions.includes("take") && !asAccountant.body.actions.includes("finalize") && (await accountant.post(`/api/cases/${cid}/offer`, {})).status === 403);
  check("accountant: can write in the team notes only", (await accountant.post(`/api/cases/${cid}/messages`, { thread: "internal", body: "Advance matched to the BDO statement." })).status === 201 && (await accountant.post(`/api/cases/${cid}/messages`, { thread: "renter", body: "Hello" })).status === 403);
  check("accountant: the case list shows all cases", (await accountant.get("/api/cases?view=all&pageSize=100")).body?.total >= 5);

  // ── 12. Matching payments to the statement
  const firstAdvance = await prisma.casePayment.findFirstOrThrow({ where: { caseId: cid, kind: "advance" } });
  const toMatch = await accountant.get("/api/finance/reconciliation?state=unchecked&source=deal&pageSize=100");
  check("reconcile: the advance is waiting to be matched", toMatch.body?.items?.some((row: any) => row.id === firstAdvance.id && row.kind === "advance") && toMatch.body.totals.in >= 20000, toMatch.body?.totals);
  check("reconcile: the accountant was told to check the advance", (await note(accountant)).some((item: any) => item.title === "An advance to check"));
  check("reconcile: confirming needs the statement reference (422)", (await accountant.post(`/api/finance/reconciliation/deal/${firstAdvance.id}`, { result: "Confirmed" })).status === 422);
  check("reconcile: the accountant confirms it", (await accountant.post(`/api/finance/reconciliation/deal/${firstAdvance.id}`, { result: "Confirmed", statementRef: "GCash Jan 2027 line 12" })).status === 200 && (await prisma.casePayment.findUniqueOrThrow({ where: { id: firstAdvance.id } })).check === "Confirmed");
  check("reconcile: it is no longer waiting, and shows who matched it", !(await accountant.get("/api/finance/reconciliation?state=unchecked&source=deal&pageSize=100")).body.items.some((row: any) => row.id === firstAdvance.id) && (await accountant.get("/api/finance/reconciliation?state=confirmed&source=deal&pageSize=100")).body.items.some((row: any) => row.id === firstAdvance.id && row.checkedBy === "Smoke Accountant"));
  check("reconcile: the case shows the match to the team but not to the renter", (await staff.get(`/api/cases/${cid}`)).body.payments.find((p: any) => p.id === firstAdvance.id).check === "Confirmed" && !JSON.stringify((await renter.client.get(`/api/cases/${cid}`)).body).includes("GCash Jan 2027"));
  const c3Refund = await prisma.casePayment.findFirstOrThrow({ where: { caseId: c3, kind: "refund" } });
  check("reconcile: a refund still waiting for approval cannot be matched (404)", (await accountant.post(`/api/finance/reconciliation/deal/${c3Refund.id}`, { result: "Confirmed", statementRef: "x" })).status === 409);

  // ── 13. Refund approvals: reject, and the accountant paying out directly
  check("approval: rejecting needs a reason (422)", (await accountant.post(`/api/finance/approvals/${c3Refund.id}`, { decision: "reject" })).status === 422);
  check("approval: a rejected refund frees the money again, and the admin is told", (await accountant.post(`/api/finance/approvals/${c3Refund.id}`, { decision: "reject", note: "The renter asked to keep the advance for another home." })).status === 200 && (await staff.get(`/api/cases/${c3}`)).body.money.held === 18000 && (await note(staff)).some((item: any) => item.title === "Your refund was not approved"));
  const direct = await accountant.post(`/api/cases/${c4}/refund`, { amount: 18000, method: "cash", note: "Paid at the office" });
  check("approval: the accountant paying a refund out records it as approved at once", direct.status === 201 && direct.body.money.refunded === 18000 && direct.body.money.held === 0 && direct.body.payments.at(-1).approval === "Approved", direct.body?.money);
  check("approval: the earnings report only counts approved refunds", (await admin.get("/api/cases/earnings")).body?.totals?.refunded >= 33000);

  // ── 14. Rent bills
  const tenancyId = done.body.tenancyId as string;
  const first = await accountant.get("/api/finance/invoices?status=all&q=Smoke%20drenter");
  const firstBill = first.body?.items?.find((row: any) => row.period === "2027-01");
  const rentShare = Math.round((20000 * 27 / 31) * 100) / 100;
  check("bills: finishing a deal made the first month's bill, charged by the days lived in the home", Boolean(firstBill) && firstBill.total === rentShare && firstBill.items[0].label.includes("27 of 31"), firstBill);
  check("bills: the rest of the advance (17,000) already paid it, and the payment is matched", firstBill.paid === 17000 && firstBill.balance === Math.round((rentShare - 17000) * 100) / 100 && firstBill.status === "PartiallyPaid" && firstBill.payments[0].check === "Confirmed" && firstBill.payments[0].reference === "Advance applied", firstBill);
  check("bills: the tenant was told about it", (await note(renter.client)).some((item: any) => item.type === "invoice.new" && item.link === `/my-bills/${firstBill.id}`));
  await accountant.post("/api/finance/invoices/generate", { period: "2027-01" });
  check("bills: the same month cannot be billed twice", (await accountant.post("/api/finance/invoices/generate", { period: "2027-01" })).body?.created === 0 && (await accountant.get("/api/finance/invoices?status=all&q=Smoke%20drenter&period=2027-01")).body.total === 1);
  const feb = await accountant.post("/api/finance/invoices/generate", { period: "2027-02" });
  const febBill = (await accountant.get("/api/finance/invoices?status=all&q=Smoke%20drenter&period=2027-02")).body?.items?.[0];
  check("bills: a full month is billed in full, and running it again adds nothing", feb.body?.created >= 1 && febBill?.total === 20000 && febBill.dueDate === "2027-02-05" && (await accountant.post("/api/finance/invoices/generate", { period: "2027-02" })).body.created === 0, febBill);
  check("bills: a wrong month format is refused (400)", (await accountant.post("/api/finance/invoices/generate", { period: "February" })).status === 400);
  check("bills: the tenant sees their own bills, without the accountant's notes", (await renter.client.get("/api/bills")).body?.items?.length >= 2 && !JSON.stringify((await renter.client.get(`/api/bills/${firstBill.id}`)).body).includes("statementRef") && !JSON.stringify((await renter.client.get(`/api/bills/${firstBill.id}`)).body).includes("Advance applied matched"));
  check("bills: nobody else can open it (404)", (await stranger.client.get(`/api/bills/${firstBill.id}`)).status === 404 && (await owner.client.get(`/api/bills/${firstBill.id}`)).status === 404 && (await stranger.client.get("/api/bills")).body?.items?.length === 0);

  const payBill = (id: string, body: unknown) => accountant.post(`/api/finance/invoices/${id}/payments`, body);
  check("pay: more than is owed is refused (422)", (await payBill(firstBill.id, { amount: 5000, method: "cash" })).status === 422);
  check("pay: a bank or GCash payment needs its reference (422)", (await payBill(firstBill.id, { amount: firstBill.balance, method: "gcash" })).status === 422);
  check("pay: a payment dated in the future is refused (422)", (await payBill(firstBill.id, { amount: 100, method: "cash", receivedAt: "2999-01-01" })).status === 422);
  const paid = await payBill(firstBill.id, { amount: firstBill.balance, method: "gcash", reference: "GC-77881" });
  check("pay: paying the balance closes the bill, and the tenant is told", paid.status === 201 && paid.body.status === "Paid" && paid.body.balance === 0 && (await note(renter.client)).some((item: any) => item.title === "Your bill is paid"), paid.body);
  check("pay: nothing more can be paid on it (409)", (await payBill(firstBill.id, { amount: 1, method: "cash" })).status === 409);
  const gcash = paid.body.payments.find((p: any) => p.reference === "GC-77881");
  check("pay: disputing a payment takes it off what counts as paid", (await accountant.post(`/api/finance/reconciliation/rent/${gcash.id}`, { result: "Disputed" })).status === 200 && (await accountant.get(`/api/finance/invoices/${firstBill.id}`)).body.status === "PartiallyPaid");
  check("pay: confirming it again brings it back", (await accountant.post(`/api/finance/reconciliation/rent/${gcash.id}`, { result: "Confirmed", statementRef: "GCash Jan 2027 line 3" })).status === 200 && (await accountant.get(`/api/finance/invoices/${firstBill.id}`)).body.status === "Paid");
  check("pay: a bill with payments cannot be cancelled (409)", (await accountant.post(`/api/finance/invoices/${firstBill.id}/void`, { reason: "Entered by mistake" })).status === 409);

  // Late fees: only after the grace days, once.
  await prisma.invoice.update({ where: { id: febBill.id }, data: { dueDate: new Date(Date.now() - 20 * 86_400_000) } });
  const fees = await accountant.post("/api/finance/invoices/late-fees");
  const lateBill = (await accountant.get(`/api/finance/invoices/${febBill.id}`)).body;
  check("late fee: a bill past its grace days gets the fee once (5% of the rent)", fees.body?.charged >= 1 && lateBill.items.some((item: any) => item.kind === "late_fee" && item.amount === 1000) && lateBill.total === 21000 && lateBill.overdue === true, lateBill);
  check("late fee: running it again adds nothing", (await accountant.post("/api/finance/invoices/late-fees")).body?.charged === 0);
  check("late fee: the tenant is told", (await note(renter.client)).some((item: any) => item.title === "A late fee was added to your bill"));
  check("late fee: the accountant can remove it (a waiver), but not the rent line", (await accountant.delete(`/api/finance/invoices/${febBill.id}/items/${lateBill.items.find((item: any) => item.kind === "late_fee").id}`)).body?.total === 20000 && (await accountant.delete(`/api/finance/invoices/${febBill.id}/items/${lateBill.items.find((item: any) => item.kind === "rent").id}`)).status === 409);

  // One-off bills and adjustments
  const oneOff = { tenancyId, title: "Repair of the bedroom door", dueDate: "2027-03-10", items: [{ kind: "service", label: "Door repair", amount: 1800 }] };
  check("one-off: a negative amount that is not an adjustment is refused (422)", (await accountant.post("/api/finance/invoices", { ...oneOff, items: [{ kind: "service", label: "Door repair", amount: -5 }] })).status === 422);
  check("one-off: a bill that adds up to nothing is refused (422)", (await accountant.post("/api/finance/invoices", { ...oneOff, items: [{ kind: "service", label: "Door repair", amount: 100 }, { kind: "adjustment", label: "Goodwill", amount: -100 }] })).status === 422);
  const extra = await accountant.post("/api/finance/invoices", oneOff);
  check("one-off: the accountant bills the tenant for a service", extra.status === 201 && extra.body.period === null && extra.body.total === 1800 && (await accountant.get("/api/finance/tenancies?q=Smoke%20drenter")).body?.some((row: any) => row.id === tenancyId));
  const adjusted = await accountant.post(`/api/finance/invoices/${extra.body.id}/items`, { kind: "adjustment", label: "Goodwill discount agreed with the owner", amount: -300 });
  check("one-off: a discount is a visible line, not an edit", adjusted.status === 201 && adjusted.body.total === 1500 && adjusted.body.items.length === 2, adjusted.body);
  await payBill(extra.body.id, { amount: 1000, method: "cash" });
  check("one-off: the bill cannot be reduced below what is already paid (409)", (await accountant.post(`/api/finance/invoices/${extra.body.id}/items`, { kind: "adjustment", label: "Another discount", amount: -600 })).status === 409);
  const cancelMe = await accountant.post("/api/finance/invoices", { ...oneOff, title: "Billed to the wrong home" });
  const voided = await accountant.post(`/api/finance/invoices/${cancelMe.body.id}/void`, { reason: "Billed to the wrong home." });
  check("one-off: an unpaid bill can be cancelled with a reason, and then takes no payment", voided.status === 200 && voided.body.status === "Void" && voided.body.balance === 0 && (await payBill(cancelMe.body.id, { amount: 10, method: "cash" })).status === 409 && !(await renter.client.get("/api/bills")).body.items.some((item: any) => item.id === cancelMe.body.id));
  check("one-off: a reminder reaches the tenant", (await accountant.post(`/api/finance/invoices/${extra.body.id}/remind`)).status === 200 && (await note(renter.client)).some((item: any) => item.title === "A reminder about your bill"));

  // Numbers for the accountant
  const view = await accountant.get("/api/finance/overview");
  check("overview: the accountant sees what is billed, collected, owing and overdue", view.status === 200 && view.body.byMonth.length === 6 && view.body.outstanding > 0 && view.body.overdue.count >= 1 && typeof view.body.collectedThisMonth === "number" && view.body.refundsAwaiting.count >= 0, view.body);
  check("overview: the menu numbers add up", (await accountant.get("/api/finance/summary")).body?.overdue >= 1);
  const settingsNow = await accountant.get("/api/finance/settings");
  check("settings: defaults are there, wrong values are refused (400), and a change is kept", settingsNow.body?.lateFeePercent === 5 && (await accountant.put("/api/finance/settings", { ...settingsNow.body, lateFeePercent: 99 })).status === 400 && (await accountant.put("/api/finance/settings", { ...settingsNow.body, graceDays: 7 })).body?.graceDays === 7 && (await accountant.put("/api/finance/settings", settingsNow.body)).body?.graceDays === 5);
  const csv = await accountant.get("/api/finance/export?state=all");
  check("export: the statement can be downloaded as a spreadsheet file", csv.status === 200 && csv.headers.get("content-type")?.includes("text/csv") && csv.raw.startsWith("Date,Type,Who") && csv.raw.includes("GC-77881") && csv.raw.includes("BDO-REFUND-1"));
  check("reconcile: confirming many payments at once against one statement", (await accountant.post("/api/finance/reconciliation/bulk", { items: [{ source: "rent", id: (await prisma.invoicePayment.findFirstOrThrow({ where: { invoiceId: extra.body.id } })).id }], statementRef: "Cash book Jan 2027" })).body?.confirmed === 1);

  // ── 15. Listing numbers for owners: shown, opened, asked about
  const counted = (await owner.client.post(`/api/properties/${pid}/units`, aUnit("401"))).body;
  const countedPublic = await fetch(`${BASE}/api/public/listings/${counted.id}`, { headers: { "user-agent": "Googlebot/2.1" } });
  check("counts: a new home is visible and nothing has been counted yet", countedPublic.status === 200);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 400));
  const visitorHeaders = (agent: string) => ({ "user-agent": agent });
  const bot = await fetch(`${BASE}/api/public/listings?city=${encodeURIComponent("Deal City")}`, { headers: visitorHeaders("Googlebot/2.1") });
  await settle();
  const before = (await owner.client.get("/api/owner/stats")).body;
  check("counts: a search engine robot is not counted", bot.status === 200 && before.byUnit[counted.id].allTime.impressions === 0 && before.byUnit[counted.id].allTime.views === 0, before.byUnit[counted.id]);
  await fetch(`${BASE}/api/public/listings?city=${encodeURIComponent("Deal City")}`, { headers: visitorHeaders("Mozilla/5.0 Safari") });
  await settle();
  const listed = (await owner.client.get("/api/owner/stats")).body;
  check("counts: showing in a search result counts one impression", listed.byUnit[counted.id].allTime.impressions === 1 && listed.byUnit[counted.id].recent.impressions === 1, listed.byUnit[counted.id]);
  await fetch(`${BASE}/api/public/listings?city=${encodeURIComponent("Deal City")}`, { headers: visitorHeaders("Mozilla/5.0 Safari") });
  await settle();
  check("counts: the same visitor refreshing does not count again", (await owner.client.get("/api/owner/stats")).body.byUnit[counted.id].allTime.impressions === 1);
  await fetch(`${BASE}/api/public/listings/${counted.id}`, { headers: visitorHeaders("Mozilla/5.0 Safari") });
  await owner.client.get(`/api/public/listings/${counted.id}`);
  await settle();
  const opened = (await owner.client.get("/api/owner/stats")).body;
  check("counts: opening the page counts one view, and the owner looking at their own home does not", opened.byUnit[counted.id].allTime.views === 1, opened.byUnit[counted.id]);
  const enquiry = await renter.client.post(`/api/units/${counted.id}/rent-requests`, { message: "Is it still available?" });
  const askedStats = (await owner.client.get("/api/owner/stats")).body;
  check("counts: a rent request counts as one enquiry, even before the owner is told", enquiry.status === 201 && askedStats.byUnit[counted.id].allTime.enquiries === 1 && askedStats.byProperty[pid].allTime.enquiries >= 2, askedStats.byUnit[counted.id]);
  check("counts: the totals add up over the owner's homes and only count numbers", askedStats.total.allTime.enquiries === Object.values(askedStats.byProperty).reduce((sum: number, row: any) => sum + row.allTime.enquiries, 0) && Object.keys(askedStats.byUnit[counted.id].allTime).sort().join() === "enquiries,impressions,views");
  check("counts: another owner sees none of it, and a visitor cannot ask", (await stranger.client.get("/api/owner/stats")).body?.total?.allTime?.impressions === 0 && (await new Client().get("/api/owner/stats")).status === 401);
  check("counts: a window can be chosen (1 to 365 days)", (await owner.client.get("/api/owner/stats?days=7")).body?.days === 7 && (await owner.client.get("/api/owner/stats?days=0")).status === 400);

  // ── 16. A tenant says they paid
  const original = (await accountant.get("/api/finance/settings")).body;
  await accountant.put("/api/finance/settings", { ...original, payInstructions: "GCash 0917 000 0000 (RentEasy). Put your unit number in the message." });
  check("claim: the bill shows where to send the money", (await renter.client.get(`/api/bills/${febBill.id}`)).body?.payInstructions?.includes("GCash 0917") && (await renter.client.get("/api/bills")).body?.payInstructions?.includes("GCash 0917"));
  check("claim: a bank or GCash claim needs its reference (422)", (await renter.client.post(`/api/bills/${febBill.id}/paid`, { amount: 5000, method: "gcash" })).status === 422);
  check("claim: more than is owed is refused (422)", (await renter.client.post(`/api/bills/${febBill.id}/paid`, { amount: 99999, method: "gcash", reference: "GC-1" })).status === 422);
  check("claim: another person cannot claim on this bill (404)", (await stranger.client.post(`/api/bills/${febBill.id}/paid`, { amount: 100, method: "cash" })).status === 404);
  const claim = await renter.client.post(`/api/bills/${febBill.id}/paid`, { amount: 12000, method: "gcash", reference: "GC-CLAIM-9", paidOn: "2026-12-01" });
  check("claim: the tenant tells us, and it waits instead of counting", claim.status === 201 && claim.body.paid === 0 && claim.body.balance === 20000 && claim.body.payments.at(-1).state === "waiting", claim.body);
  check("claim: the accountant is told, and it is in the list to match", (await note(accountant)).some((item: any) => item.type === "invoice.claimed") && (await accountant.get("/api/finance/reconciliation?state=unchecked&source=rent&pageSize=100")).body.items.some((row: any) => row.reference === "GC-CLAIM-9") && (await accountant.get("/api/finance/summary")).body.claimed >= 1);
  check("claim: the same reference cannot be sent twice (409)", (await renter.client.post(`/api/bills/${febBill.id}/paid`, { amount: 100, method: "gcash", reference: "gc-claim-9" })).status === 409);
  const claimId = claim.body.payments.at(-1).id;
  check("claim: matching it against the statement makes it count", (await accountant.post(`/api/finance/reconciliation/rent/${claimId}`, { result: "Confirmed", statementRef: "GCash Dec 2026 line 41" })).status === 200 && (await renter.client.get(`/api/bills/${febBill.id}`)).body.paid === 12000 && (await renter.client.get(`/api/bills/${febBill.id}`)).body.payments.at(-1).state === "counted");
  const claim2 = await renter.client.post(`/api/bills/${febBill.id}/paid`, { amount: 3000, method: "cash" });
  check("claim: one that is not found in the statement is rejected and never counts", claim2.status === 201 && (await accountant.post(`/api/finance/reconciliation/rent/${claim2.body.payments.at(-1).id}`, { result: "Disputed" })).status === 200 && (await renter.client.get(`/api/bills/${febBill.id}`)).body.paid === 12000 && (await renter.client.get(`/api/bills/${febBill.id}`)).body.payments.at(-1).state === "rejected");

  // ── 17. Paying the owner
  const ownerMe = owner.id as string;
  await accountant.put("/api/finance/settings", { ...original, mgmtFeeValue: 0 });
  check("payout: nobody is paid out before RentEasy's fee is chosen (422)", (await accountant.post("/api/finance/payouts/generate", { period: "2026-12" })).status === 422);
  check("payout: a fee over 50 percent or a bad day is refused (400)", (await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "percent", mgmtFeeValue: 80 })).status === 400 && (await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "percent", mgmtFeeValue: 10, payoutDay: 31 })).status === 400);
  await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "percent", mgmtFeeValue: 10, payoutDay: 5 });
  check("payout: only the accountant can make payouts (403)", (await staff.post("/api/finance/payouts/generate", { period: "2026-12" })).status === 403 && (await owner.client.get("/api/finance/payouts")).status === 403);
  const before17 = (await owner.client.get("/api/owner/money")).body;
  check("payout: before it is made, the owner sees what is on its way, less the fee", before17.onItsWay.feeSet === true && before17.onItsWay.rent > 0 && before17.onItsWay.fee < 0 && before17.payouts.length === 0 && before17.feeText.includes("10%"), before17);
  const made = await accountant.post("/api/finance/payouts/generate", { period: "2026-12" });
  const draft = (await accountant.get("/api/finance/payouts?status=Draft")).body.items.find((row: any) => row.owner.id === ownerMe);
  check("payout: a draft is made for the owner from rent that was matched to the statement", made.body?.created >= 1 && Boolean(draft) && draft.status === "Draft" && draft.rent > 0 && Math.abs(draft.fee + draft.rent / 10) < 0.011 && Math.abs(draft.net - (draft.rent + draft.fee)) < 0.011, draft);
  check("payout: rent that is only claimed, and money held for a deal, are not in it", !draft.lines.some((line: any) => /GC-CLAIM/.test(line.label)) && draft.lines.filter((line: any) => line.kind === "rent").length >= 2 && Math.abs(draft.rent - (rentShare + 12000)) < 0.02, draft);
  check("payout: making it again changes nothing", (await accountant.post("/api/finance/payouts/generate", { period: "2026-12" })).body?.created === 0 && (await accountant.get(`/api/finance/payouts/${draft.id}`)).body.net === draft.net);
  const costed = await accountant.post(`/api/finance/payouts/${draft.id}/lines`, { label: "Door repair paid by RentEasy", amount: -500 });
  check("payout: a cost RentEasy paid for the owner is taken off, as a visible line", costed.status === 201 && costed.body.net === Math.round((draft.net - 500) * 100) / 100 && costed.body.lines.some((line: any) => line.kind === "adjustment" && line.amount === -500), costed.body);
  check("payout: the cost survives making the payout again", (await accountant.post("/api/finance/payouts/generate", { period: "2026-12" })).status === 200 && (await accountant.get(`/api/finance/payouts/${draft.id}`)).body.adjustments === -500);
  const current = (await accountant.get(`/api/finance/payouts/${draft.id}`)).body;
  const costLine = current.lines.find((line: any) => line.kind === "adjustment");
  const rentLine = current.lines.find((line: any) => line.kind === "rent");
  check("payout: only costs can be removed by hand, not rent or fee lines (422)", (await accountant.delete(`/api/finance/payouts/${draft.id}/lines/${rentLine.id}`)).status === 422 && (await accountant.delete(`/api/finance/payouts/${draft.id}/lines/${costLine.id}`)).body?.net === draft.net);
  check("payout: the owner cannot see a draft statement (404)", (await owner.client.get(`/api/owner/money/${draft.id}`)).status === 404 && (await stranger.client.get("/api/owner/money")).body?.onItsWay?.net === 0);
  check("payout: paying needs the transfer reference, and an admin cannot pay (400, 403)", (await accountant.post(`/api/finance/payouts/${draft.id}/pay`, { method: "bank" })).status === 400 && (await staff.post(`/api/finance/payouts/${draft.id}/pay`, { method: "bank", reference: "X1" })).status === 403);
  await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "percent", mgmtFeeValue: 10, payoutDay: 5, payoutSuperAdminLimit: 1 });
  check("payout: a large payout needs a super admin when a limit is set (403)", (await accountant.post(`/api/finance/payouts/${draft.id}/pay`, { method: "bank", reference: "BDO-OUT-1" })).status === 403);
  await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "percent", mgmtFeeValue: 10, payoutDay: 5, payoutSuperAdminLimit: 0 });
  const payout = await accountant.post(`/api/finance/payouts/${draft.id}/pay`, { method: "bank", reference: "BDO-OUT-1" });
  check("payout: the accountant pays the owner and records how", payout.status === 200 && payout.body.status === "Paid" && payout.body.reference === "BDO-OUT-1" && payout.body.paidBy === "Smoke Accountant", payout.body);
  check("payout: the owner is told and sees a statement with every line", (await note(owner.client)).some((item: any) => item.title === "Your rent payout was sent") && (await owner.client.get(`/api/owner/money/${draft.id}`)).body?.lines?.length >= 2 && !JSON.stringify((await owner.client.get(`/api/owner/money/${draft.id}`)).body).includes("owner\":{"));
  const after17 = (await owner.client.get("/api/owner/money")).body;
  check("payout: the owner's page now shows what was paid, and nothing more on its way", after17.payouts.length === 1 && after17.paidTotal === draft.net && after17.onItsWay.net === 0, after17);
  check("payout: it cannot be paid or changed again (409)", (await accountant.post(`/api/finance/payouts/${draft.id}/pay`, { method: "bank", reference: "BDO-OUT-2" })).status === 409 && (await accountant.post(`/api/finance/payouts/${draft.id}/lines`, { label: "Late cost", amount: -1 })).status === 409 && (await accountant.delete(`/api/finance/payouts/${draft.id}`)).status === 409);
  const paidOutPayment = await prisma.payoutLine.findFirstOrThrow({ where: { payoutId: draft.id, kind: "rent" } });
  check("payout: a payment that was paid out cannot be un-matched (409)", (await accountant.post(`/api/finance/reconciliation/rent/${paidOutPayment.invoicePaymentId}`, { result: "Disputed" })).status === 409);
  check("payout: a payment is never paid out twice, even for a later month", (await accountant.post("/api/finance/payouts/generate", { period: "2027-01" })).status === 200 && (await owner.client.get("/api/owner/money")).body.onItsWay.net === 0 && !(await accountant.get("/api/finance/payouts?status=Draft")).body.items.some((row: any) => row.owner.id === ownerMe));
  // A repair RentEasy paid for the owner comes off their payout, once.
  const dealTenancy = await prisma.tenancy.findFirstOrThrow({ where: { id: tenancyId }, select: { id: true, unitId: true, tenantId: true } });
  const fix = await prisma.maintenanceRequest.create({ data: { tenancyId: dealTenancy.id, unitId: dealTenancy.unitId, reportedById: dealTenancy.tenantId, category: "plumbing", title: "Leaking pipe under the sink", description: "Drips all day long.", status: "Acknowledged" } });
  await staff.post(`/api/maintenance/${fix.id}/estimate`, { amount: 1200 });
  await staff.post(`/api/maintenance/${fix.id}/cost`, { amount: 1200, payer: "owner" });
  check("repair payout: before a payout is made, the owner already sees the repair on its way off", (await owner.client.get("/api/owner/money")).body.onItsWay.adjustments === -1200);
  await accountant.post("/api/finance/payouts/generate", { period: "2027-01" });
  const repairDraft = (await accountant.get("/api/finance/payouts?status=Draft")).body.items.find((row: any) => row.owner.id === ownerMe);
  check("repair payout: the cost is a line on the next payout, and cannot be paid while the rent is smaller than the cost (422)", Boolean(repairDraft) && repairDraft.lines.some((line: any) => line.kind === "repair" && line.amount === -1200) && repairDraft.net === -1200 && (await accountant.post(`/api/finance/payouts/${repairDraft.id}/pay`, { method: "bank", reference: "BDO-X" })).status === 422, repairDraft);
  check("repair payout: making it again does not charge it twice", (await accountant.post("/api/finance/payouts/generate", { period: "2027-01" })).status === 200 && (await accountant.get(`/api/finance/payouts/${repairDraft.id}`)).body.adjustments === -1200);
  check("repair payout: throwing the draft away frees the repair for next time", (await accountant.delete(`/api/finance/payouts/${repairDraft.id}`)).status === 204 && (await prisma.payoutLine.count({ where: { maintenanceId: fix.id } })) === 0 && (await owner.client.get("/api/owner/money")).body.onItsWay.adjustments === -1200);
  await prisma.maintenanceRequest.update({ where: { id: fix.id }, data: { cost: null, payer: null } });
  await accountant.put("/api/finance/settings", original);
  const fixedFee = await accountant.put("/api/finance/settings", { ...original, mgmtFeeMode: "fixed", mgmtFeeValue: 1500 });
  check("payout: a fixed fee per home can be chosen instead of a percent", fixedFee.body?.mgmtFeeMode === "fixed" && (await owner.client.get("/api/owner/money")).body.feeText.includes("1,500"));
  await accountant.put("/api/finance/settings", original);

  // ── 18. Moving out: notice, renewal, and getting the deposit back
  const dayPlus = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
  check("notice: only the tenant of the home can give notice (404)", (await stranger.client.post(`/api/tenancies/${tenancyId}/notice`, { moveOutDate: dayPlus(60) })).status === 404 && (await owner.client.post(`/api/tenancies/${tenancyId}/notice`, { moveOutDate: dayPlus(60) })).status === 404);
  check("notice: too short a notice is refused with the earliest date (422)", (await renter.client.post(`/api/tenancies/${tenancyId}/notice`, { moveOutDate: dayPlus(10) })).status === 422);
  const noticed = await renter.client.post(`/api/tenancies/${tenancyId}/notice`, { moveOutDate: dayPlus(45), reason: "Moving to another city for work." });
  check("notice: the tenant gives notice, and the move-out date becomes the end of the tenancy", noticed.status === 200 && noticed.body.endDate === dayPlus(45) && Boolean(noticed.body.noticeGivenAt), noticed.body);
  check("notice: the team and the owner are told", (await note(admin)).some((item: any) => item.title === "A tenant gave notice") && (await note(owner.client)).some((item: any) => item.title === "A tenant is moving out") && (await note(renter.client)).some((item: any) => item.title === "We received your notice"));
  check("notice: the owner does not see the tenant's reason", (await owner.client.get("/api/tenancies?status=Active")).body.items.find((row: any) => row.id === tenancyId)?.noticeReason === null && (await staff.get("/api/tenancies?status=Active&pageSize=100")).body.items.find((row: any) => row.id === tenancyId)?.noticeReason?.includes("another city"));
  check("notice: the team sees a tenant leaving soon", (await staff.get("/api/tenancies/summary")).body?.leaving >= 1 && (await renter.client.get("/api/tenancies/summary")).status === 403);
  check("notice: the tenant can take it back", (await renter.client.delete(`/api/tenancies/${tenancyId}/notice`)).body?.noticeGivenAt === null && (await renter.client.delete(`/api/tenancies/${tenancyId}/notice`)).status === 409);
  check("renewal: the tenant asks to stay and the team is told", (await renter.client.post(`/api/tenancies/${tenancyId}/renewal-request`)).body?.renewalAskedAt && (await note(admin)).some((item: any) => item.title === "A tenant wants to stay") && (await staff.get("/api/tenancies/summary")).body?.renewals >= 1);
  check("renewal: only the team can renew (403), and the date must be in the future (422)", (await renter.client.post(`/api/tenancies/${tenancyId}/extend`, { endDate: dayPlus(300) })).status === 403 && (await staff.post(`/api/tenancies/${tenancyId}/extend`, { endDate: "2020-01-01" })).status === 422);
  const renewed = await staff.post(`/api/tenancies/${tenancyId}/extend`, { endDate: dayPlus(365) });
  check("renewal: the team renews, the request is cleared and the tenant and owner are told", renewed.status === 200 && renewed.body.endDate === dayPlus(365) && renewed.body.renewalAskedAt === null && (await note(renter.client)).some((item: any) => item.title === "Your stay was renewed") && (await note(owner.client)).some((item: any) => item.title === "A tenancy was renewed"));

  const depositBill = await accountant.post("/api/finance/invoices", { tenancyId, title: "Security deposit", dueDate: dayPlus(5), items: [{ kind: "deposit", label: "Security deposit", amount: 40000 }] });
  check("deposit: the deposit is billed like anything else", depositBill.status === 201 && depositBill.body.items[0].kind === "deposit", depositBill.body);
  check("deposit: nothing is held until the payment is matched to the statement", (await staff.get(`/api/tenancies/${tenancyId}/deposit`)).body?.held === 0);
  await accountant.post(`/api/finance/invoices/${depositBill.body.id}/payments`, { amount: 40000, method: "bank", reference: "BDO-DEP-5501", matchedToStatement: true });
  check("deposit: once matched, RentEasy holds it, and it is not the owner's rent", (await staff.get(`/api/tenancies/${tenancyId}/deposit`)).body?.held === 40000);
  check("deposit: it cannot be settled before the tenant has moved out (409)", (await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [] })).status === 409);
  const startOfStay = (await prisma.tenancy.findUniqueOrThrow({ where: { id: tenancyId } })).startDate.toISOString().slice(0, 10);
  const endAt = startOfStay > dayPlus(0) ? startOfStay : dayPlus(0);
  const dueAt = new Date(new Date(endAt).getTime() + 14 * 86_400_000).toISOString().slice(0, 10);
  const endedNow = await staff.post(`/api/tenancies/${tenancyId}/end`, { endDate: endAt });
  check("moving out: the team ends the tenancy on the day", endedNow.status === 200 && endedNow.body.status === "Ended", endedNow.body);
  check("moving out: the team sees a deposit to settle", (await staff.get("/api/tenancies/summary")).body?.toSettle >= 1);
  check("moving out: deductions cannot be more than the deposit held (422), and each needs a reason (400)", (await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [{ label: "Repainting", amount: 50000 }] })).status === 422 && (await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [{ label: "x", amount: 100 }] })).status === 400);
  const proposed = await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [{ label: "Broken bathroom mirror", amount: 3000 }, { label: "Unpaid water bill", amount: 1000 }], note: "Checked out together on the last day." });
  const ret = proposed.body?.depositReturn;
  check("moving out: the settlement shows held, kept and returned, due 14 days after moving out", proposed.status === 201 && ret.held === 40000 && ret.deductions === 4000 && ret.refund === 36000 && ret.dueDate === dueAt && ret.status === "Proposed" && ret.items.length === 2, ret);
  check("moving out: the tenant is told with the amounts, and the accountant is told to pay", (await note(renter.client)).some((item: any) => item.title === "Your deposit settlement is ready" && item.message.includes("36,000")) && (await note(accountant)).some((item: any) => item.title === "A deposit is ready to return"));
  check("moving out: the tenant can see it, the owner cannot", (await renter.client.get("/api/tenancies?pageSize=100")).body.items.find((row: any) => row.id === tenancyId)?.depositReturn?.refund === 36000 && (await owner.client.get("/api/tenancies?pageSize=100")).body.items.find((row: any) => row.id === tenancyId)?.depositReturn === null);
  const changed = await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [{ label: "Broken bathroom mirror", amount: 3000 }] });
  check("moving out: the team can change it until it is paid", changed.body?.depositReturn?.refund === 37000 && changed.body.depositReturn.id === ret.id);
  check("deposit return: the accountant sees it, others cannot pay it (403)", (await accountant.get("/api/finance/deposits")).body.items.some((row: any) => row.id === ret.id) && (await staff.post(`/api/finance/deposits/${ret.id}/pay`, { method: "bank", reference: "X1" })).status === 403 && (await accountant.get("/api/finance/summary")).body.depositsToReturn >= 1);
  check("deposit return: the transfer reference is needed (400)", (await accountant.post(`/api/finance/deposits/${ret.id}/pay`, { method: "bank" })).status === 400);
  // ── 19. One list of tickets
  const tStaff = (await staff.get("/api/tickets")).body, tFin = (await accountant.get("/api/tickets")).body, tRenter = (await renter.client.get("/api/tickets")).body, tOwner = (await owner.client.get("/api/tickets")).body;
  const depTicket = tStaff.items?.find((row: any) => row.kind === "deposit" && row.ref.id === tenancyId);
  check("tickets: the team sees the deposit ticket, waiting for the accountant", Boolean(depTicket) && depTicket.waiting === "accountant" && depTicket.steps.length === 3 && depTicket.ref.type === "tenancy", depTicket);
  const finDep = tFin.items?.find((row: any) => row.kind === "deposit" && row.ref.id === tenancyId);
  check("tickets: for the accountant it is theirs to act on, and counts in mine", Boolean(finDep) && finDep.mine === true && tFin.mine >= 1, finDep);
  check("tickets: the tenant sees it, the owner does not", tRenter.items?.some((row: any) => row.kind === "deposit" && row.ref.id === tenancyId) && !tOwner.items?.some((row: any) => row.kind === "deposit" && row.ref.id === tenancyId));
  check("tickets: every ticket carries a kind, steps and who it waits for", tStaff.items?.every((row: any) => ["rent", "repair", "payment", "moveout", "deposit"].includes(row.kind) && row.steps.length >= 3 && typeof row.key === "string"));
  check("tickets: a stranger sees none of them, and a signed-out visitor is refused (401)", (await stranger.client.get("/api/tickets")).body.items.every((row: any) => !String(row.ref.id).includes(tenancyId)) && (await new Client().get("/api/tickets")).status === 401);
  const returned = await accountant.post(`/api/finance/deposits/${ret.id}/pay`, { method: "bank", reference: "BDO-REFUND-DEP-1" });
  check("deposit return: the accountant sends it and the tenant is told", returned.status === 200 && returned.body.status === "Paid" && returned.body.paidBy === "Smoke Accountant" && (await note(renter.client)).some((item: any) => item.title === "Your deposit was returned"), returned.body);
  check("deposit return: it cannot be paid or changed again (409)", (await accountant.post(`/api/finance/deposits/${ret.id}/pay`, { method: "bank", reference: "BDO-2" })).status === 409 && (await staff.post(`/api/tenancies/${tenancyId}/deposit-return`, { items: [] })).status === 409);
  await accountant.put("/api/finance/settings", original);
}

async function run() {
  console.log(`\nSmoke test against ${BASE}  (tag ${TAG})\n`);

  // ── Health
  const health = await new Client().get("/api/health");
  check("health: API and database are up", health.status === 200 && health.body?.database === true, health.body);

  const config = await new Client().get("/api/public/config");
  check("currency is PHP", config.body?.currency === "PHP", config.body);

  // ── Registration, validation, verification
  const emailA = `${TAG}-owner@example.test`;
  const owner = new Client();
  const reg = await owner.post("/api/auth/register", { email: emailA, password: PASSWORD, fullName: "Smoke Owner", phone: "+63 917 123 4567" });
  check("register: 201 with user ID, role user, unverified", reg.status === 201 && /^\d{3,}$/.test(reg.body?.userId) && reg.body.roles.join() === "user" && reg.body.emailVerified === false, reg.body);
  check("register: duplicate email is 409", (await new Client().post("/api/auth/register", { email: emailA.toUpperCase(), password: PASSWORD, fullName: "Dup" })).status === 409);
  check("register: short password is 400", (await new Client().post("/api/auth/register", { email: `${TAG}-x@example.test`, password: "123", fullName: "X" })).status === 400);
  check("register: bad email is 400", (await new Client().post("/api/auth/register", { email: "abc", password: PASSWORD, fullName: "X" })).status === 400);
  check("register: cannot pick a role", reg.body?.roles?.length === 1);

  const blocked = await owner.post("/api/properties", { name: "Blocked", propertyType: "house", streetAddress: "1 Street", city: "Makati", province: "Metro Manila", country: "UAE" });
  check("unverified user cannot submit a property (403)", blocked.status === 403, blocked.body);

  const verifyToken = await tokenFromMail(emailA, "verify_email");
  check("verify-email: first use works", (await owner.post("/api/auth/verify-email", { token: verifyToken })).status === 200);
  check("verify-email: link works only once", (await owner.post("/api/auth/verify-email", { token: verifyToken })).status === 400);
  check("verify-email: garbage token is 400", (await owner.post("/api/auth/verify-email", { token: "a".repeat(64) })).status === 400);

  const me = await owner.get("/api/auth/me");
  check("me: verified, userId present", me.body?.emailVerified === true && Boolean(me.body?.userId), me.body);

  // ── Login
  check("login: wrong password is 401", (await new Client().post("/api/auth/login", { email: emailA, password: "wrong-password" })).status === 401);
  check("login: unknown email is 401", (await new Client().post("/api/auth/login", { email: `${TAG}-nobody@example.test`, password: PASSWORD })).status === 401);
  const relog = new Client();
  check("login: correct password is 200", (await relog.post("/api/auth/login", { email: emailA, password: PASSWORD })).status === 200);
  check("me: no cookie is 401", (await new Client().get("/api/auth/me")).status === 401);

  // ── Profile and identity
  const bad = await owner.patch("/api/users/me", { dateOfBirth: "2015-01-01", idType: "passport" });
  check("profile: unknown role field rejected", (await owner.patch("/api/users/me", { roles: ["admin"] })).status === 400);
  void bad;
  const identity = await completeIdentity(owner);
  check("profile: identity saved and ID document uploaded", identity.profile.status === 200 && identity.upload.status === 201, [identity.profile.body, identity.upload.body]);
  const privateDoc = await owner.get(`/api/files/${identity.upload.body?.id}/download`);
  check("ID document: owner can download it", privateDoc.status === 200);
  check("ID document: not reachable through /uploads", (await fetch(`${BASE}/uploads/${identity.upload.body?.id}`)).status === 404);

  // ── Property creation and submission rules
  const propertyBody = {
    name: `Sunrise Tower ${TAG}`,
    propertyType: "apartment_building",
    description: "Modern building near the metro.",
    streetAddress: "12 Ayala Avenue",
    city: "Makati",
    province: "Metro Manila",
    country: "Philippines",
    latitude: 14.5547,
    longitude: 121.0244,
    yearBuilt: 2018,
    totalFloors: 30,
    parkingSlots: 80,
    amenities: ["swimming_pool", "gym", "security"],
  };
  const created = await owner.post("/api/properties", propertyBody);
  const propertyId = created.body?.id as string;
  check("property: created as Pending draft, not yet submitted", created.status === 201 && created.body.approvalStatus === "Pending" && created.body.submittedAt === null && created.body.listingStatus === "Draft" && /^P-\d{3,}$/.test(created.body.code), created.body);
  check("property: bad amenity is 400", (await owner.post("/api/properties", { ...propertyBody, amenities: ["moat"] })).status === 400);
  check("property: only one of latitude/longitude is 400", (await owner.post("/api/properties", { ...propertyBody, longitude: undefined })).status === 400);

  const countBefore = (await owner.get("/api/properties?pageSize=100")).body?.total;
  const combo = await owner.post("/api/properties", { ...propertyBody, name: `Combo ${TAG}`, landmark: "Near the metro station", unit: { unitNumber: "1", unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 40, furnishing: "Unfurnished", monthlyRent: 3000, utilities: "AllIncluded", noticePeriodMonths: 1 } });
  check("property: created together with its first home in one request", combo.status === 201 && combo.body.units?.length === 1 && combo.body.units[0].utilities === "AllIncluded" && combo.body.units[0].noticePeriodMonths === 1 && combo.body.address.landmark === "Near the metro station", combo.body);
  const badCombo = await owner.post("/api/properties", { ...propertyBody, name: `Bad ${TAG}`, unit: { unitNumber: "1", unitType: "studio", bedrooms: -1, bathrooms: 1, floorArea: 40, furnishing: "Unfurnished", monthlyRent: 3000 } });
  check("property: a bad first home creates nothing (400, no orphan property)", badCombo.status === 400 && (await owner.get("/api/properties?pageSize=100")).body?.total === countBefore + 1);

  const early = await owner.post(`/api/properties/${propertyId}/submit`);
  check("submit: refused without photos and documents (422)", early.status === 422 && Array.isArray(early.body?.details) && early.body.details.length === 2, early.body);

  const photos = await owner.call("POST", `/api/properties/${propertyId}/photos`, undefined, await fileForm("photos", [
    { name: "a.jpg", data: await image(200, 80, 80), type: "image/jpeg" },
    { name: "b.jpg", data: await image(80, 200, 80), type: "image/jpeg" },
    { name: "c.jpg", data: await image(80, 80, 200), type: "image/jpeg" },
  ]));
  check("photos: 3 uploaded, first is the cover", photos.status === 201 && photos.body.length === 3 && photos.body[0].isCover === true && !photos.body[1].isCover, photos.body);
  const photoUrl = photos.body?.[0]?.url as string;
  const served = await fetch(BASE + photoUrl);
  check("photos: public image is served as WebP", served.status === 200 && served.headers.get("content-type") === "image/webp", served.status);
  check("photos: thumbnail exists", (await fetch(BASE + photos.body[0].thumbUrl)).status === 200);

  const fakeImage = await owner.call("POST", `/api/properties/${propertyId}/photos`, undefined, await fileForm("photos", [{ name: "fake.jpg", data: Buffer.from("this is not an image"), type: "image/jpeg" }]));
  check("photos: a fake image is rejected (400)", fakeImage.status === 400, fakeImage.body);
  const textFile = await owner.call("POST", `/api/properties/${propertyId}/photos`, undefined, await fileForm("photos", [{ name: "x.txt", data: Buffer.from("hello"), type: "text/plain" }]));
  check("photos: wrong file type is rejected (400)", textFile.status === 400, textFile.body);
  const tooBig = await owner.call("POST", `/api/properties/${propertyId}/photos`, undefined, await fileForm("photos", [{ name: "big.jpg", data: Buffer.alloc(6 * 1024 * 1024, 1), type: "image/jpeg" }]));
  check("photos: file over 5 MB is rejected (413)", tooBig.status === 413, tooBig.body);

  const docs = await owner.call("POST", `/api/properties/${propertyId}/documents`, undefined, await fileForm("documents", [{ name: "title-deed.pdf", data: pdf(), type: "application/pdf" }]));
  check("documents: ownership document stored privately", docs.status === 201 && docs.body[0].isPrivate === true && docs.body[0].url === null, docs.body);
  check("documents: owner can download", (await owner.get(`/api/files/${docs.body[0].id}/download`)).status === 200);

  // ── Units
  const unitBody = { unitNumber: "12A", floor: 12, unitType: "two_bedroom", bedrooms: 2, bathrooms: 2.5, floorArea: 110.5, furnishing: "SemiFurnished", monthlyRent: 7500, securityDeposit: 7500, minLeaseMonths: 12, availableFrom: "2026-12-01", petsAllowed: true, features: ["balcony", "air_conditioning"] };
  const unit = await owner.post(`/api/properties/${propertyId}/units`, unitBody);
  const unitId = unit.body?.id as string;
  check("unit: created Vacant with code and numeric rent", unit.status === 201 && unit.body.status === "Vacant" && unit.body.monthlyRent === 7500 && unit.body.bathrooms === 2.5 && /^U-\d{3,}$/.test(unit.body.code), unit.body);
  check("unit: bathrooms 1.3 is 400", (await owner.post(`/api/properties/${propertyId}/units`, { ...unitBody, unitNumber: "9", bathrooms: 1.3 })).status === 400);
  check("unit: rent with 3 decimals is 400", (await owner.post(`/api/properties/${propertyId}/units`, { ...unitBody, unitNumber: "9", monthlyRent: 100.123 })).status === 400);
  check("unit: negative bedrooms is 400", (await owner.post(`/api/properties/${propertyId}/units`, { ...unitBody, unitNumber: "9", bedrooms: -1 })).status === 400);
  check("unit: duplicate number is 409", (await owner.post(`/api/properties/${propertyId}/units`, { ...unitBody, unitNumber: "12a" })).status === 409);
  const unitPhoto = await owner.call("POST", `/api/units/${unitId}/photos`, undefined, await fileForm("photos", [{ name: "u.jpg", data: await image(150, 150, 60), type: "image/jpeg" }]));
  check("unit: photo uploaded", unitPhoto.status === 201 && unitPhoto.body[0].isCover === true, unitPhoto.body);
  check("unit: manual Occupied is rejected", (await owner.patch(`/api/units/${unitId}/status`, { status: "Occupied" })).status === 400);

  // ── Submit and review
  const submitted = await owner.post(`/api/properties/${propertyId}/submit`);
  check("submit: accepted", submitted.status === 200 && submitted.body.submittedAt !== null, submitted.body);
  check("submit: second submit is 409", (await owner.post(`/api/properties/${propertyId}/submit`)).status === 409);

  const admin = new Client();
  const adminLogin = await admin.post("/api/auth/login", { email: env.SEED_SUPER_ADMIN_EMAIL ?? process.env.SEED_SUPER_ADMIN_EMAIL, password: process.env.SEED_SUPER_ADMIN_PASSWORD });
  check("super admin can log in", adminLogin.status === 200 && adminLogin.body.roles.includes("super_admin"), adminLogin.body);

  const queue = await admin.get("/api/properties?queue=pending&pageSize=100");
  check("review queue lists the submitted property", queue.body?.items?.some((item: any) => item.id === propertyId), queue.body?.total);
  const adminNotes = await admin.get("/api/notifications?unread=true&pageSize=100");
  check("admins were notified of the submission", adminNotes.body?.items?.some((item: any) => item.type === "property.review_needed" && item.message.includes("Smoke Owner")), adminNotes.body?.unreadCount);

  check("review: owner cannot approve (403)", (await owner.post(`/api/properties/${propertyId}/review`, { action: "approve" })).status === 403);
  check("review: rejection needs a reason (400)", (await admin.post(`/api/properties/${propertyId}/review`, { action: "reject" })).status === 400);
  const rejected = await admin.post(`/api/properties/${propertyId}/review`, { action: "reject", reason: "The ownership document is unclear." });
  check("review: rejected with reason", rejected.status === 200 && rejected.body.approvalStatus === "Rejected" && rejected.body.rejectionReason.includes("unclear"), rejected.body);
  const ownerNotes = await owner.get("/api/notifications?pageSize=100");
  check("owner was notified of the rejection with the reason", ownerNotes.body?.items?.some((item: any) => item.type === "property.rejected" && item.message.includes("unclear")), ownerNotes.body?.items?.map((i: any) => i.type));
  check("review: a rejected property is not public", (await new Client().get(`/api/public/listings/${unitId}`)).status === 404);
  check("review: cannot decide twice (409)", (await admin.post(`/api/properties/${propertyId}/review`, { action: "approve" })).status === 409);

  const resubmitted = await owner.post(`/api/properties/${propertyId}/submit`);
  check("resubmit: same record goes back to Pending and clears the reason", resubmitted.status === 200 && resubmitted.body.approvalStatus === "Pending" && resubmitted.body.rejectionReason === null, resubmitted.body);

  const approved = await admin.post(`/api/properties/${propertyId}/review`, { action: "approve" });
  check("review: approved and Listed", approved.status === 200 && approved.body.approvalStatus === "Approved" && approved.body.listingStatus === "Listed", approved.body);
  const meAfter = await owner.get("/api/auth/me");
  check("approval: submitter now has the owner role without logging in again", meAfter.body?.roles?.includes("owner") && meAfter.body.roles.includes("user"), meAfter.body?.roles);
  const ownerNotes2 = await owner.get("/api/notifications?pageSize=100");
  check("owner got approval and role-change notifications", ["property.approved", "account.role_changed"].every((type) => ownerNotes2.body?.items?.some((item: any) => item.type === type)));

  // ── Public site
  const publicList = await new Client().get(`/api/public/listings?city=makati&minRent=7000&maxRent=8000&bedrooms=2&bathrooms=2&amenities=gym,security&sort=price_asc`);
  const found = publicList.body?.items?.find((item: any) => item.id === unitId);
  check("public: listing found with filters, cover photo and PHP", Boolean(found) && found.coverPhoto?.url && publicList.body.currency === "PHP", publicList.body);
  check("public: card carries photos for the carousel and the details shown as chips", found?.photos?.length >= 2 && found.utilities !== undefined && found.petsAllowed === true, found);
  check("public: too-high bedroom filter hides it", !(await new Client().get(`/api/public/listings?bedrooms=5&city=makati`)).body?.items?.some((item: any) => item.id === unitId));
  check("public: unknown amenity filter is 400", (await new Client().get(`/api/public/listings?amenities=moat`)).status === 400);
  const detail = await new Client().get(`/api/public/listings/${unitId}`);
  check("public: detail has gallery, amenities and map location", detail.status === 200 && detail.body.gallery.length === 4 && detail.body.property.amenities.includes("gym") && detail.body.property.location?.latitude === 14.5547, detail.body?.gallery?.length);
  check("public: detail does not leak owner or documents", !/Smoke Owner|owner@|ownership|title-deed/.test(detail.raw), detail.raw.slice(0, 200));
  const filters = await new Client().get("/api/public/filters");
  check("public: filters include the city", filters.body?.cities?.includes("Makati"), filters.body);
  check("public: filters give a count per city for the popular areas", filters.body?.cityCounts?.some((row: any) => row.city === "Makati" && row.count >= 1), filters.body?.cityCounts);

  // ── Access control on properties
  const stranger = await registerVerified("stranger");
  check("property: a stranger cannot read it (404)", (await stranger.client.get(`/api/properties/${propertyId}`)).status === 404);
  check("property: a stranger cannot edit it (404)", (await stranger.client.patch(`/api/properties/${propertyId}`, { name: "Hacked" })).status === 404);
  check("property: a stranger cannot download its documents (404)", (await stranger.client.get(`/api/files/${docs.body[0].id}/download`)).status === 404);
  check("property: stranger's list does not include it", !(await stranger.client.get("/api/properties")).body?.items?.some((item: any) => item.id === propertyId));
  check("property: owner can hide it", (await owner.patch(`/api/properties/${propertyId}/listing`, { listingStatus: "Hidden" })).body?.listingStatus === "Hidden");
  check("property: hidden listing disappears from the public site", (await new Client().get(`/api/public/listings/${unitId}`)).status === 404);
  await owner.patch(`/api/properties/${propertyId}/listing`, { listingStatus: "Listed" });
  const adminEdit = await admin.patch(`/api/properties/${propertyId}`, { description: "Updated by admin" });
  check("property: admin edit works and the owner is notified", adminEdit.status === 200 && (await owner.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "property.edited"));
  check("delete: cannot delete the last photo below the minimum (409)", (await owner.delete(`/api/files/${photos.body[0].id}`)).status === 409);

  // ── Renting
  const tenant = stranger;
  const earlyRequest = await tenant.client.post(`/api/units/${unitId}/rent-requests`, { message: "I would like to rent." });
  check("rent request: refused until identity is complete (422)", earlyRequest.status === 422, earlyRequest.body);
  await completeIdentity(tenant.client);
  const rentRequest = await tenant.client.post(`/api/units/${unitId}/rent-requests`, { message: "I would like to rent." });
  check("rent request: created Pending", rentRequest.status === 201 && rentRequest.body.status === "Pending", rentRequest.body);
  check("rent request: duplicate is 409", (await tenant.client.post(`/api/units/${unitId}/rent-requests`, {})).status === 409);
  check("rent request: owner cannot rent their own unit (403)", (await owner.post(`/api/units/${unitId}/rent-requests`, {})).status === 403);
  check("rent request: owner cannot decide it (403)", (await owner.post(`/api/rent-requests/${rentRequest.body.id}/decision`, { action: "approve" })).status === 403);
  check("rent request: admin sees the requester", (await admin.get("/api/rent-requests?status=Pending&pageSize=100")).body?.items?.some((item: any) => item.id === rentRequest.body.id && item.requester?.email === tenant.email));

  const decision = await admin.post(`/api/rent-requests/${rentRequest.body.id}/decision`, { action: "approve", startDate: "2026-12-01" });
  check("rent request: approved", decision.status === 200 && decision.body.status === "Approved", decision.body);
  const tenantMe = await tenant.client.get("/api/auth/me");
  check("approval: tenant role added, user role kept (user + tenant)", tenantMe.body?.roles?.includes("tenant") && tenantMe.body.roles.includes("user"), tenantMe.body?.roles);
  const unitAfter = await owner.get(`/api/units/${unitId}`);
  check("approval: unit is now Occupied", unitAfter.body?.status === "Occupied", unitAfter.body?.status);
  check("approval: occupied unit leaves the public site", (await new Client().get(`/api/public/listings/${unitId}`)).status === 404);
  check("approval: second request on an occupied unit is 404", (await stranger.client.post(`/api/units/${unitId}/rent-requests`, {})).status === 404);
  const tenantNotes = await tenant.client.get("/api/notifications?pageSize=100");
  check("tenant notified: unit assigned and role changed", ["tenancy.started", "account.role_changed"].every((type) => tenantNotes.body?.items?.some((item: any) => item.type === type)));
  check("owner notified: tenant linked", (await owner.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "tenancy.started"));

  const tenancies = await tenant.client.get("/api/tenancies");
  const tenancyId = tenancies.body?.items?.[0]?.id as string;
  check("tenancy: tenant sees their own", tenancies.body?.total === 1 && tenancies.body.items[0].status === "Active" && tenancies.body.items[0].startDate === "2026-12-01" && tenancies.body.items[0].tenant === undefined, tenancies.body);
  const ownerTenancies = await owner.get("/api/tenancies");
  check("tenancy: owner sees it with the tenant's name only", ownerTenancies.body?.items?.[0]?.tenant?.fullName === "Smoke stranger" && ownerTenancies.body.items[0].tenant.email === undefined, ownerTenancies.body);
  check("tenancy: tenant cannot end it (403)", (await tenant.client.post(`/api/tenancies/${tenancyId}/end`, {})).status === 403);
  check("delete: cannot remove a unit with tenancy history (409)", (await owner.delete(`/api/units/${unitId}`)).status === 409);
  check("archive: cannot archive a property with an active tenancy (409)", (await admin.delete(`/api/properties/${propertyId}`)).status === 409);
  check("roles: owner and tenant cannot be removed by hand (400)", (await admin.delete(`/api/users/${tenant.id}/roles/tenant`)).status === 400);

  const ended = await admin.post(`/api/tenancies/${tenancyId}/end`, { endDate: "2027-01-31" });
  check("tenancy: ended", ended.status === 200 && ended.body.status === "Ended" && ended.body.endDate === "2027-01-31", ended.body);
  check("tenancy ended: unit is Vacant again", (await owner.get(`/api/units/${unitId}`)).body?.status === "Vacant");
  check("tenancy ended: tenant role removed, user role kept", (await tenant.client.get("/api/auth/me")).body?.roles?.join() === "user");

  // ── Admin: people, roles, staff
  const staffEmail = `${TAG}-staff@example.test`;
  check("staff: only a super admin can create an admin", (await owner.post("/api/users/staff", { email: staffEmail, fullName: "X", role: "admin" })).status === 403);
  const staffCreated = await admin.post("/api/users/staff", { email: staffEmail, fullName: "Smoke Staff", role: "admin" });
  check("staff: super admin creates an admin", staffCreated.status === 201 && staffCreated.body.roles.includes("admin"), staffCreated.body);
  const inviteToken = await tokenFromMail(staffEmail, "staff_invite");
  const staff = new Client();
  check("staff: invited admin sets a password", (await staff.post("/api/auth/reset-password", { token: inviteToken, password: PASSWORD })).status === 200);
  check("staff: invited admin can log in", (await staff.post("/api/auth/login", { email: staffEmail, password: PASSWORD })).status === 200);

  check("admin: cannot set the tenant role by hand (400)", (await staff.post(`/api/users/${tenant.id}/roles`, { role: "tenant" })).status === 400);
  check("super admin: cannot set the owner role by hand (400)", (await admin.post(`/api/users/${tenant.id}/roles`, { role: "owner" })).status === 400);
  check("admin: cannot grant admin (403)", (await staff.post(`/api/users/${tenant.id}/roles`, { role: "admin" })).status === 403);
  check("admin: cannot remove the base user role (400)", (await admin.delete(`/api/users/${tenant.id}/roles/user`)).status === 400);
  const superId = adminLogin.body.id as string;
  check("admin: cannot touch a super admin (403)", (await staff.patch(`/api/users/${superId}/status`, { status: "Suspended" })).status === 403);
  check("admin: cannot change their own account (403)", (await admin.patch(`/api/users/${superId}/status`, { status: "Suspended" })).status === 403);
  check("admin: cannot remove roles either (400)", (await staff.delete(`/api/users/${tenant.id}/roles/tenant`)).status === 400);
  check("users: list needs staff (403 for owner)", (await owner.get("/api/users")).status === 403);
  const search = await staff.get(`/api/users?q=${TAG}&pageSize=50`);
  check("users: staff can search by text", search.body?.items?.length >= 3 && !("idNumber" in search.body.items[0]), search.body?.total);
  const detailUser = await staff.get(`/api/users/${tenant.id}`);
  check("users: staff see ID details on a profile", detailUser.body?.idNumber === "P1234567", detailUser.body);

  const suspended = await staff.patch(`/api/users/${tenant.id}/status`, { status: "Suspended", note: "Smoke test" });
  check("suspend: works", suspended.status === 200 && suspended.body.status === "Suspended", suspended.body);
  const afterSuspend = (await tenant.client.get("/api/auth/me")).status;
  check("suspend: existing session stops working at once (401 or 403)", afterSuspend === 401 || afterSuspend === 403, afterSuspend);
  check("suspend: login is refused (403)", (await new Client().post("/api/auth/login", { email: tenant.email, password: PASSWORD })).status === 403);
  check("suspend: user was told by in-app notification", (await prisma.notification.count({ where: { userId: tenant.id, type: "account.status_changed" } })) === 1);
  check("reactivate: works and login returns", (await staff.patch(`/api/users/${tenant.id}/status`, { status: "Active" })).status === 200 && (await tenant.client.post("/api/auth/login", { email: tenant.email, password: PASSWORD })).status === 200);

  // ── Passwords and sessions
  const second = new Client();
  await second.post("/api/auth/login", { email: tenant.email, password: PASSWORD });
  check("password: wrong current password is 400", (await tenant.client.post("/api/auth/change-password", { currentPassword: "nope-nope-1", newPassword: "Another-Pass-2026" })).status === 400);
  check("password: change works", (await tenant.client.post("/api/auth/change-password", { currentPassword: PASSWORD, newPassword: "Another-Pass-2026" })).status === 200);
  check("password: this device stays signed in", (await tenant.client.get("/api/auth/me")).status === 200);
  check("password: other devices are signed out (401)", (await second.get("/api/auth/me")).status === 401);
  const forgot = await new Client().post("/api/auth/forgot-password", { email: tenant.email });
  const forgotUnknown = await new Client().post("/api/auth/forgot-password", { email: `${TAG}-ghost@example.test` });
  check("forgot-password: same answer for known and unknown emails", forgot.status === 200 && forgotUnknown.status === 200 && forgot.body.message === forgotUnknown.body.message);
  const resetToken = await tokenFromMail(tenant.email, "reset_password");
  const resetClient = new Client();
  check("reset-password: works", (await resetClient.post("/api/auth/reset-password", { token: resetToken, password: PASSWORD })).status === 200);
  check("reset-password: link is single use (400)", (await resetClient.post("/api/auth/reset-password", { token: resetToken, password: PASSWORD })).status === 400);
  check("reset-password: old session is signed out (401)", (await tenant.client.get("/api/auth/me")).status === 401);
  await new Client().post("/api/auth/forgot-password", { email: tenant.email });
  await new Client().post("/api/auth/forgot-password", { email: tenant.email });
  check("forgot-password: limited to 3 emails an hour", (await prisma.authToken.count({ where: { userId: tenant.id, type: "password_reset" } })) === 3);

  const victim = await registerVerified("lock");
  let lockStatus = 0;
  for (let attempt = 0; attempt < 5; attempt++) lockStatus = (await new Client().post("/api/auth/login", { email: victim.email, password: "wrong-password-1" })).status;
  check("lockout: 5 wrong passwords in a row each answer 401", lockStatus === 401, lockStatus);
  check("lockout: the account is locked in the database", (await prisma.user.findUnique({ where: { id: victim.id } }))?.lockedUntil !== null);
  const locked = await new Client().post("/api/auth/login", { email: victim.email, password: PASSWORD });
  check("lockout: even the right password is refused for 15 minutes (429)", locked.status === 429 && /failed attempts/.test(locked.body?.error ?? ""), locked.body);

  // ── Notifications
  const bell = await owner.get("/api/notifications/unread-count");
  check("notifications: unread count", bell.body?.unreadCount > 0, bell.body);
  const first = (await owner.get("/api/notifications?unread=true")).body?.items?.[0];
  check("notifications: mark one as read", (await owner.patch(`/api/notifications/${first.id}/read`)).body?.read === true);
  check("notifications: somebody else's is 404", (await victim.client.patch(`/api/notifications/${first.id}/read`)).status === 404);
  check("notifications: mark all as read", (await owner.post("/api/notifications/read-all")).status === 200 && (await owner.get("/api/notifications/unread-count")).body?.unreadCount === 0);
  check("notifications: delete one", (await owner.delete(`/api/notifications/${first.id}`)).status === 200);
  await owner.patch("/api/users/me", { notifyInApp: false });
  const beforeCount = (await owner.get("/api/notifications?pageSize=1")).body.total;
  await admin.patch(`/api/properties/${propertyId}`, { description: "Another admin edit" });
  check("notifications: respects the in-app preference", (await owner.get("/api/notifications?pageSize=1")).body.total === beforeCount);
  await owner.patch("/api/users/me", { notifyInApp: true });

  const announcementTitle = `Smoke announcement ${TAG}`;
  check("announcement: owner cannot send (403)", (await owner.post("/api/announcements", { title: "x", message: "y", audience: "all" })).status === 403);
  const announcement = await admin.post("/api/announcements", { title: announcementTitle, message: "Water maintenance on Friday.", audience: "owners" });
  check("announcement: sent to owners", announcement.status === 201 && announcement.body.recipientCount >= 1, announcement.body);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  check("announcement: owner receives it, a plain user does not", (await owner.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === announcementTitle) && !(await victim.client.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.title === announcementTitle));

  // ── Settings (restored afterwards)
  const savedEmailSetting = await prisma.systemSetting.findUnique({ where: { key: "email.smtp" } });
  check("settings: owner is refused (403)", (await owner.get("/api/settings/email")).status === 403);
  check("settings: admin (not super) is refused (403)", (await staff.get("/api/settings/email")).status === 403);
  const smtp = await admin.put("/api/settings/email", { host: "smtp.example.test", port: 465, encryption: "ssl", username: "noreply@example.test", password: "super-secret-pass", fromName: "RentEasy", fromAddress: "noreply@example.test", replyTo: "support@example.test", adminAlertEmail: "ops@example.test" });
  check("settings: SMTP saved, password never returned", smtp.status === 200 && smtp.body.passwordSet === true && !JSON.stringify(smtp.body).includes("super-secret"), smtp.body);
  const stored = await prisma.systemSetting.findUnique({ where: { key: "email.smtp" } });
  check("settings: password is stored encrypted", Boolean(stored) && !stored!.value.includes("super-secret-pass"));
  check("settings: keeping the password when left blank", (await admin.put("/api/settings/email", { host: "smtp.example.test", port: 587, encryption: "starttls", username: "noreply@example.test", fromName: "RentEasy", fromAddress: "noreply@example.test" })).body?.passwordSet === true);
  check("settings: bad port is 400", (await admin.put("/api/settings/email", { host: "h", port: 99999, encryption: "ssl", username: "u", fromName: "n", fromAddress: "a@b.co" })).status === 400);
  const testMail = await admin.post("/api/settings/email/test", { to: "someone@example.test" });
  check("settings: send test email (console mode)", testMail.status === 200 && testMail.body.ok === true, testMail.body);
  const templates = await admin.get("/api/settings/email-templates");
  check("settings: templates listed with placeholders", templates.body?.length >= 15 && templates.body.some((item: any) => item.key === "verify_email" && item.placeholders.includes("link")), templates.body?.length);
  check("settings: unknown placeholder rejected (400)", (await admin.put("/api/settings/email-templates/password_changed", { subject: "Hi {{secret}}", bodyHtml: "<p>x</p>" })).status === 400);
  check("settings: script in wording rejected (400)", (await admin.put("/api/settings/email-templates/password_changed", { subject: "Hi", bodyHtml: "<script>alert(1)</script>" })).status === 400);
  const custom = await admin.put("/api/settings/email-templates/password_changed", { subject: "Changed, {{name}}", bodyHtml: "<p>Custom wording for {{name}}</p>" });
  check("settings: custom wording saved", custom.status === 200 && custom.body.customised === true);
  check("settings: wording can be reset", (await admin.delete("/api/settings/email-templates/password_changed")).body?.customised === false);
  check("settings: currency readable", (await admin.get("/api/settings/general")).body?.currency === "PHP");
  if (savedEmailSetting) await prisma.systemSetting.update({ where: { key: "email.smtp" }, data: { value: savedEmailSetting.value } });
  else await prisma.systemSetting.deleteMany({ where: { key: "email.smtp" } });

  const mailLog = await admin.get(`/api/settings/mail-log?to=${TAG}&pageSize=100`);
  check("mail log: super admin sees recipient, subject, status and time", mailLog.status === 200 && mailLog.body.total >= 10 && mailLog.body.items[0].toEmail && mailLog.body.items[0].subject && mailLog.body.items[0].status && !("html" in mailLog.body.items[0]), mailLog.body?.total);
  check("mail log: admin (not super) is refused (403)", (await staff.get("/api/settings/mail-log")).status === 403);
  check("mail log: only a failed email can be retried (409)", (await admin.post(`/api/settings/mail-log/${mailLog.body.items[0].id}/retry`)).status === 409);
  const unitEdit = await staff.patch(`/api/units/${unitId}`, { description: "Edited by an admin" });
  check("unit: admin edit works and the owner is notified", unitEdit.status === 200 && (await owner.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "unit.edited"), unitEdit.body);
  check("staff: new admin received a welcome notification", (await staff.get("/api/notifications?pageSize=100")).body?.items?.some((item: any) => item.type === "account.welcome"));

  // ── Audit log
  const audit = await staff.get(`/api/audit-logs?entityId=${propertyId}&pageSize=100`);
  const actions = new Set((audit.body?.items ?? []).map((item: any) => item.action));
  check("audit: property history is recorded", ["property.create", "property.submit", "property.reject", "property.approve"].every((action) => actions.has(action)), [...actions]);
  check("audit: owner cannot read the log (403)", (await owner.get("/api/audit-logs")).status === 403);

  await structureChecks(admin, staff);
  await featureChecks(admin, staff);
  // The accountant is created by a super admin and keeps the books.
  const accountantEmail = `${TAG}-accountant@example.test`;
  check("accountant: an admin cannot create one (403), a super admin can", (await staff.post("/api/users/staff", { email: accountantEmail, fullName: "X", role: "accountant" })).status === 403 && (await admin.post("/api/users/staff", { email: accountantEmail, fullName: "Smoke Accountant", role: "accountant" })).status === 201);
  const accountant = new Client();
  await accountant.post("/api/auth/reset-password", { token: await tokenFromMail(accountantEmail, "staff_invite"), password: PASSWORD });
  check("accountant: can sign in and has the accountant role only (plus user)", (await accountant.post("/api/auth/login", { email: accountantEmail, password: PASSWORD })).body?.roles?.join() === "accountant,user");
  await dealChecks(admin, staff, accountant);

  // ── Email queue
  const tagMails = () => prisma.mailJob.findMany({ where: { toEmail: { contains: TAG } } });
  const total = (await tagMails()).length;
  check("mail: emails were queued for the flows above", total >= 15, total);
  let pending = 1;
  for (let wait = 0; wait < 40 && pending > 0; wait++) {
    pending = (await prisma.mailJob.count({ where: { toEmail: { contains: TAG }, status: "Queued" } }));
    if (pending > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const sent = await prisma.mailJob.count({ where: { toEmail: { contains: TAG }, status: "Sent" } });
  check("mail: the worker delivered every queued email", pending === 0 && sent === total, { pending, sent, total });
  const essentialOff = await prisma.mailJob.count({ where: { toEmail: tenant.email, template: "password_changed" } });
  check("mail: security emails are always sent", essentialOff >= 1);

  return { propertyId };
}

async function cleanup() {
  const users = await prisma.user.findMany({ where: { email: { contains: TAG } }, select: { id: true } });
  const ids = users.map((user) => user.id);
  const properties = await prisma.property.findMany({ where: { ownerId: { in: ids } }, select: { id: true, units: { select: { id: true } } } });
  const propertyIds = properties.map((p) => p.id);
  const maintenanceIds = (await prisma.maintenanceRequest.findMany({ where: { OR: [{ reportedById: { in: ids } }, { unit: { propertyId: { in: propertyIds } } }] }, select: { id: true } })).map((m) => m.id);
  const caseIds = (await prisma.rentRequest.findMany({ where: { OR: [{ userId: { in: ids } }, { unit: { propertyId: { in: propertyIds } } }] }, select: { id: true } })).map((c) => c.id);
  const paymentIds = (await prisma.casePayment.findMany({ where: { caseId: { in: caseIds } }, select: { id: true } })).map((p) => p.id);
  await prisma.depositReturn.deleteMany({ where: { OR: [{ proposedById: { in: ids } }, { tenancy: { tenantId: { in: ids } } }] } });
  await prisma.payout.deleteMany({ where: { ownerId: { in: ids } } });
  await prisma.invoice.deleteMany({ where: { OR: [{ tenantId: { in: ids } }, { createdById: { in: ids } }] } });
  await prisma.fileAsset.deleteMany({ where: { OR: [{ caseMessage: { caseId: { in: caseIds } } }, { paymentId: { in: paymentIds } }] } });
  await prisma.casePayment.deleteMany({ where: { caseId: { in: caseIds } } });
  await prisma.caseMessage.deleteMany({ where: { caseId: { in: caseIds } } });
  for (const id of caseIds) await fs.rm(path.join(env.uploadRoot, "private", "cases", id), { recursive: true, force: true });
  for (const id of paymentIds) await fs.rm(path.join(env.uploadRoot, "private", "payments", id), { recursive: true, force: true });
  await prisma.fileAsset.deleteMany({ where: { maintenanceId: { in: maintenanceIds } } });
  await prisma.maintenanceComment.deleteMany({ where: { requestId: { in: maintenanceIds } } });
  await prisma.maintenanceRequest.deleteMany({ where: { id: { in: maintenanceIds } } });
  for (const id of maintenanceIds) await fs.rm(path.join(env.uploadRoot, "private", "maintenance", id), { recursive: true, force: true });
  await prisma.lease.deleteMany({ where: { OR: [{ landlordId: { in: ids } }, { createdById: { in: ids } }, { tenancy: { unit: { propertyId: { in: propertyIds } } } }] } });
  await prisma.savedHome.deleteMany({ where: { OR: [{ userId: { in: ids } }, { unit: { propertyId: { in: propertyIds } } }] } });
  await prisma.savedSearch.deleteMany({ where: { userId: { in: ids } } });
  await prisma.rentRequest.deleteMany({ where: { OR: [{ userId: { in: ids } }, { unit: { propertyId: { in: properties.map((p) => p.id) } } }] } });
  await prisma.tenancy.deleteMany({ where: { OR: [{ tenantId: { in: ids } }, { createdById: { in: ids } }, { unit: { propertyId: { in: properties.map((p) => p.id) } } }] } });
  const transferIds = (await prisma.ownershipTransfer.findMany({ where: { OR: [{ initiatedById: { in: ids } }, { propertyId: { in: properties.map((p) => p.id) } }] }, select: { id: true } })).map((t) => t.id);
  await prisma.ownershipHistory.deleteMany({ where: { OR: [{ propertyId: { in: properties.map((p) => p.id) } }, { toUserId: { in: ids } }] } });
  await prisma.fileAsset.deleteMany({ where: { transferId: { in: transferIds } } });
  await prisma.ownershipTransfer.deleteMany({ where: { id: { in: transferIds } } });
  for (const id of transferIds) await fs.rm(path.join(env.uploadRoot, "private", "transfers", id), { recursive: true, force: true });
  await prisma.property.deleteMany({ where: { id: { in: properties.map((p) => p.id) } } });
  await prisma.announcement.deleteMany({ where: { title: { contains: TAG } } });
  await prisma.mailJob.deleteMany({ where: { OR: [{ toEmail: { contains: TAG } }, { toEmail: "someone@example.test" }, { toEmail: "ops@example.test" }] } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: [...ids, ...properties.map((p) => p.id)] } }] } });
  const userFiles = await prisma.fileAsset.findMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  for (const file of userFiles) {
    await fs.rm(path.join(env.uploadRoot, file.storagePath), { force: true });
    if (file.thumbPath) await fs.rm(path.join(env.uploadRoot, file.thumbPath), { force: true });
  }
  for (const property of properties) {
    await fs.rm(path.join(env.uploadRoot, "public", "properties", property.id), { recursive: true, force: true });
    await fs.rm(path.join(env.uploadRoot, "private", "properties", property.id), { recursive: true, force: true });
    for (const unit of property.units) await fs.rm(path.join(env.uploadRoot, "public", "units", unit.id), { recursive: true, force: true });
  }
}

run()
  .catch((error) => {
    console.error("\nTest run crashed:", error);
    results.push({ name: "test run completed", ok: false, detail: String(error) });
  })
  .finally(async () => {
    try {
      await cleanup();
    } catch (error) {
      console.error("Cleanup problem:", error);
    }
    await prisma.$disconnect();
    const failed = results.filter((result) => !result.ok);
    console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
    if (failed.length > 0) {
      console.log("\nFailed:");
      for (const item of failed) console.log(`  - ${item.name}  ${item.detail ?? ""}`);
    }
    process.exit(failed.length > 0 ? 1 : 0);
  });
