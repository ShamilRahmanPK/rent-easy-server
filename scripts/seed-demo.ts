import "dotenv/config";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import sharp from "sharp";
import { PrismaClient, type Prisma } from "@prisma/client";
import { packList } from "../src/lib/listColumn.js";

// Fills a database with a believable demo: owners, tenants, homes in several Philippine cities,
// rent requests in every state, tenancies, notifications, announcements, email log and history.
//
//   Add:     DATABASE_URL=... SEED_SUPER_ADMIN_EMAIL=... SEED_SUPER_ADMIN_PASSWORD=... DEMO_SITE_URL=https://renteasy.ph npm run seed:demo
//   Resume:  "-- --photos-only" adds only the missing pictures and files (it waits out the site's upload limit by itself)
//   Remove:  the same variables and "-- --remove" (deletes only accounts at @demo.renteasy.ph and what belongs to them)
//
// Photos are uploaded through the running website (DEMO_SITE_URL), because the website keeps its pictures on its own disk.
// Leave DEMO_SITE_URL out to add the data without photos. Demo accounts get random passwords nobody knows.

const prisma = new PrismaClient();
const DEMO_DOMAIN = "@demo.renteasy.ph";
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);
const dateOnly = (date: Date) => new Date(date.toISOString().slice(0, 10) + "T00:00:00.000Z");

type UnitSeed = {
  key: string;
  unitNumber: string;
  floor: number;
  unitType: "studio" | "one_bedroom" | "two_bedroom" | "three_bedroom" | "house" | "room" | "bedspace" | "commercial";
  commercialUse?: "retail" | "office" | "warehouse" | "other";
  bedrooms: number;
  bathrooms: number;
  floorArea: number;
  furnishing: "Unfurnished" | "SemiFurnished" | "FullyFurnished";
  monthlyRent: number;
  securityDeposit: number;
  utilities: "NotIncluded" | "Partly" | "AllIncluded";
  pets?: boolean;
  features: string[];
  description: string;
  status?: "Vacant" | "Occupied" | "UnderMaintenance";
};

type PropertySeed = {
  key: string;
  owner: "maria" | "jose" | "angela";
  name: string;
  propertyType: "apartment_building" | "condominium" | "house" | "townhouse" | "commercial";
  kind: "house" | "flat" | "building";
  rentMode?: "whole" | "by_room";
  buildingName?: string;
  associationDues?: number;
  description: string;
  streetAddress: string;
  city: string;
  province: string;
  postalCode: string;
  landmark: string;
  latitude: number;
  longitude: number;
  yearBuilt: number;
  totalFloors: number;
  parkingSlots: number;
  amenities: string[];
  state: "listed" | "pending" | "rejected";
  hue: number;
  ageDays: number;
  units: UnitSeed[];
};

const PROPERTIES: PropertySeed[] = [
  {
    key: "ayala", owner: "maria", name: "Ayala Greenbelt Residences", propertyType: "condominium", kind: "building",
    description: "A well-kept tower beside Greenbelt Park, a short walk from restaurants, offices and the Ayala MRT station.",
    streetAddress: "Legazpi Street, Legazpi Village", city: "Makati", province: "Metro Manila", postalCode: "1229", landmark: "Greenbelt Park",
    latitude: 14.5547, longitude: 121.0244, yearBuilt: 2016, totalFloors: 32, parkingSlots: 40,
    amenities: ["swimming_pool", "gym", "security", "elevator", "parking", "cctv"], state: "listed", hue: 150, ageDays: 28,
    units: [
      { key: "ayala-12a", unitNumber: "12A", floor: 12, unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 28, furnishing: "FullyFurnished", monthlyRent: 28000, securityDeposit: 56000, utilities: "NotIncluded", features: ["air_conditioning", "internet_ready", "kitchen_appliances"], description: "Bright studio with a city view, ready to move in." },
      { key: "ayala-18c", unitNumber: "18C", floor: 18, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 42, furnishing: "SemiFurnished", monthlyRent: 42000, securityDeposit: 84000, utilities: "Partly", features: ["air_conditioning", "balcony", "internet_ready"], description: "One bedroom with a balcony facing the park." },
      { key: "ayala-20b", unitNumber: "20B", floor: 20, unitType: "two_bedroom", bedrooms: 2, bathrooms: 2, floorArea: 68, furnishing: "FullyFurnished", monthlyRent: 65000, securityDeposit: 130000, utilities: "NotIncluded", features: ["air_conditioning", "balcony", "washing_machine", "parking_included"], description: "Spacious two bedroom, currently leased.", status: "Occupied" },
    ],
  },
  {
    key: "bgc", owner: "maria", name: "BGC Skyline Tower", propertyType: "condominium", kind: "building",
    description: "Modern high-rise in Bonifacio Global City with direct access to the High Street and a 24-hour concierge.",
    streetAddress: "5th Avenue, Bonifacio Global City", city: "Taguig", province: "Metro Manila", postalCode: "1634", landmark: "Bonifacio High Street",
    latitude: 14.5507, longitude: 121.0509, yearBuilt: 2020, totalFloors: 45, parkingSlots: 60,
    amenities: ["swimming_pool", "gym", "security", "elevator", "parking", "playground", "cctv"], state: "listed", hue: 215, ageDays: 24,
    units: [
      { key: "bgc-1504", unitNumber: "1504", floor: 15, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 45, furnishing: "FullyFurnished", monthlyRent: 48000, securityDeposit: 96000, utilities: "Partly", features: ["air_conditioning", "internet_ready", "washing_machine"], description: "Fully furnished one bedroom, minutes from the offices of BGC." },
      { key: "bgc-2210", unitNumber: "2210", floor: 22, unitType: "two_bedroom", bedrooms: 2, bathrooms: 2, floorArea: 78, furnishing: "SemiFurnished", monthlyRent: 75000, securityDeposit: 150000, utilities: "NotIncluded", features: ["air_conditioning", "balcony", "parking_included"], description: "Corner two bedroom with open views and one parking slot." },
    ],
  },
  {
    key: "cebu-lofts", owner: "jose", name: "Cebu IT Park Lofts", propertyType: "apartment_building", kind: "building",
    description: "Compact lofts for young professionals, a few minutes from the offices at Cebu IT Park and Ayala Center Cebu.",
    streetAddress: "Jose Maria del Mar Street, Lahug", city: "Cebu City", province: "Cebu", postalCode: "6000", landmark: "Cebu IT Park",
    latitude: 10.3279, longitude: 123.9055, yearBuilt: 2018, totalFloors: 8, parkingSlots: 12,
    amenities: ["security", "elevator", "parking", "cctv", "generator"], state: "listed", hue: 25, ageDays: 20,
    units: [
      { key: "cebu-l1", unitNumber: "L-101", floor: 1, unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 24, furnishing: "FullyFurnished", monthlyRent: 22000, securityDeposit: 44000, utilities: "AllIncluded", features: ["air_conditioning", "internet_ready"], description: "Efficient studio with internet and water included." },
      { key: "cebu-l2", unitNumber: "L-205", floor: 2, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 36, furnishing: "SemiFurnished", monthlyRent: 30000, securityDeposit: 60000, utilities: "Partly", pets: true, features: ["air_conditioning", "balcony"], description: "Pet-friendly one bedroom with a small balcony." },
      { key: "cebu-l3", unitNumber: "L-301", floor: 3, unitType: "studio", bedrooms: 0, bathrooms: 1, floorArea: 24, furnishing: "SemiFurnished", monthlyRent: 21000, securityDeposit: 42000, utilities: "AllIncluded", features: ["air_conditioning"], description: "Being repainted and checked, available again soon.", status: "UnderMaintenance" },
    ],
  },
  {
    key: "banilad", owner: "jose", name: "Banilad Family House", propertyType: "house", kind: "house",
    description: "A quiet family home with a garden in a gated subdivision, close to schools and the Banilad town centre.",
    streetAddress: "Orchid Street, Villa Verde Subdivision, Banilad", city: "Cebu City", province: "Cebu", postalCode: "6014", landmark: "Banilad Town Centre",
    latitude: 10.3412, longitude: 123.9111, yearBuilt: 2012, totalFloors: 2, parkingSlots: 2,
    amenities: ["security", "garden", "parking", "cctv"], state: "listed", hue: 95, ageDays: 16,
    units: [
      { key: "banilad-house", unitNumber: "House", floor: 0, unitType: "house", bedrooms: 3, bathrooms: 2.5, floorArea: 160, furnishing: "SemiFurnished", monthlyRent: 55000, securityDeposit: 110000, utilities: "NotIncluded", pets: true, features: ["air_conditioning", "kitchen_appliances", "parking_included"], description: "Three bedrooms, a garden and a two-car garage." },
    ],
  },
  {
    key: "lanang", owner: "angela", name: "Lanang Premier Townhomes", propertyType: "townhouse", kind: "building",
    description: "Two-storey townhomes in a secure community near Abreeza Mall and the Davao riverfront.",
    streetAddress: "Insular Village Phase 2, Lanang", city: "Davao City", province: "Davao del Sur", postalCode: "8000", landmark: "Abreeza Mall",
    latitude: 7.1019, longitude: 125.6477, yearBuilt: 2019, totalFloors: 2, parkingSlots: 10,
    amenities: ["security", "playground", "garden", "cctv", "parking"], state: "listed", hue: 330, ageDays: 12,
    units: [
      { key: "lanang-a", unitNumber: "TH-A", floor: 0, unitType: "three_bedroom", bedrooms: 3, bathrooms: 2, floorArea: 120, furnishing: "SemiFurnished", monthlyRent: 38000, securityDeposit: 76000, utilities: "NotIncluded", pets: true, features: ["air_conditioning", "washing_machine", "parking_included"], description: "Three bedroom townhome with a small yard." },
      { key: "lanang-b", unitNumber: "TH-B", floor: 0, unitType: "two_bedroom", bedrooms: 2, bathrooms: 1.5, floorArea: 90, furnishing: "Unfurnished", monthlyRent: 30000, securityDeposit: 60000, utilities: "NotIncluded", features: ["air_conditioning", "parking_included"], description: "Two bedroom townhome, currently leased.", status: "Occupied" },
    ],
  },
  {
    key: "baguio", owner: "angela", name: "Session Road Apartments", propertyType: "apartment_building", kind: "building",
    description: "Cool-climate apartments a short walk from Session Road, Burnham Park and the public market.",
    streetAddress: "Upper General Luna Road", city: "Baguio", province: "Benguet", postalCode: "2600", landmark: "Session Road",
    latitude: 16.4120, longitude: 120.5960, yearBuilt: 2014, totalFloors: 5, parkingSlots: 6,
    amenities: ["security", "cctv", "generator"], state: "listed", hue: 175, ageDays: 9,
    units: [
      { key: "baguio-2a", unitNumber: "2A", floor: 2, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 34, furnishing: "SemiFurnished", monthlyRent: 15000, securityDeposit: 30000, utilities: "NotIncluded", features: ["internet_ready"], description: "Cosy one bedroom for a single tenant or a couple." },
      { key: "baguio-3b", unitNumber: "3B", floor: 3, unitType: "two_bedroom", bedrooms: 2, bathrooms: 1, floorArea: 52, furnishing: "Unfurnished", monthlyRent: 20000, securityDeposit: 40000, utilities: "NotIncluded", pets: true, features: ["balcony"], description: "Two bedroom with mountain views." },
    ],
  },
  {
    key: "iloilo", owner: "jose", name: "Smallville Condo, Iloilo", propertyType: "condominium", kind: "flat", buildingName: "Smallville Condominium", associationDues: 2800,
    description: "A new condominium near Smallville Complex and the Iloilo business district.",
    streetAddress: "Diversion Road, Mandurriao", city: "Iloilo City", province: "Iloilo", postalCode: "5000", landmark: "Smallville Complex",
    latitude: 10.7202, longitude: 122.5621, yearBuilt: 2023, totalFloors: 20, parkingSlots: 25,
    amenities: ["swimming_pool", "gym", "security", "elevator"], state: "pending", hue: 260, ageDays: 2,
    units: [
      { key: "iloilo-806", unitNumber: "806", floor: 8, unitType: "one_bedroom", bedrooms: 1, bathrooms: 1, floorArea: 40, furnishing: "FullyFurnished", monthlyRent: 26000, securityDeposit: 52000, utilities: "Partly", features: ["air_conditioning", "internet_ready"], description: "Waiting for the review team." },
    ],
  },
  {
    key: "tagaytay", owner: "angela", name: "Tagaytay Hillside Cabin", propertyType: "house", kind: "house",
    description: "A cabin with a view of Taal Lake, ideal as a weekend or long-stay home.",
    streetAddress: "Barangay Maharlika East", city: "Tagaytay", province: "Cavite", postalCode: "4120", landmark: "Picnic Grove",
    latitude: 14.1153, longitude: 120.9621, yearBuilt: 2015, totalFloors: 2, parkingSlots: 3,
    amenities: ["garden", "parking", "security"], state: "rejected", hue: 40, ageDays: 6,
    units: [
      { key: "tagaytay-cabin", unitNumber: "Cabin", floor: 0, unitType: "house", bedrooms: 2, bathrooms: 1, floorArea: 85, furnishing: "FullyFurnished", monthlyRent: 35000, securityDeposit: 70000, utilities: "NotIncluded", features: ["balcony", "kitchen_appliances"], description: "Sent back to the owner for a clearer ownership document." },
    ],
  },
  {
    key: "kamuning-flat", owner: "maria", name: "Shared flat, Kamuning Heights", propertyType: "condominium", kind: "flat", rentMode: "by_room", buildingName: "Kamuning Heights", associationDues: 3200,
    description: "A three-bedroom flat shared by working professionals. Rent a private room or a single bedspace.",
    streetAddress: "K-1st Street, Kamuning", city: "Quezon City", province: "Metro Manila", postalCode: "1103", landmark: "Kamuning MRT Station",
    latitude: 14.6296, longitude: 121.0435, yearBuilt: 2017, totalFloors: 18, parkingSlots: 1,
    amenities: ["security", "elevator", "cctv"], state: "listed", hue: 20, ageDays: 7,
    units: [
      { key: "kam-r1", unitNumber: "Room 1", floor: 9, unitType: "room", bedrooms: 1, bathrooms: 1, floorArea: 14, furnishing: "FullyFurnished", monthlyRent: 11000, securityDeposit: 22000, utilities: "AllIncluded", features: ["air_conditioning", "internet_ready"], description: "Private room with its own bathroom." },
      { key: "kam-r2", unitNumber: "Room 2", floor: 9, unitType: "room", bedrooms: 1, bathrooms: 1, floorArea: 12, furnishing: "FullyFurnished", monthlyRent: 8500, securityDeposit: 17000, utilities: "AllIncluded", features: ["air_conditioning", "internet_ready"], description: "Private room, shared bathroom." },
      { key: "kam-b1", unitNumber: "Bed A", floor: 9, unitType: "bedspace", bedrooms: 0, bathrooms: 1, floorArea: 8, furnishing: "FullyFurnished", monthlyRent: 4500, securityDeposit: 4500, utilities: "AllIncluded", features: ["internet_ready"], description: "One bed in a shared room for two." },
    ],
  },
  {
    key: "sampaloc-dorm", owner: "jose", name: "Sampaloc Student Dorm", propertyType: "apartment_building", kind: "building",
    description: "A clean, secure dormitory a few minutes from the university belt. Rent a bedspace or a private room.",
    streetAddress: "Dos Castillas Street, Sampaloc", city: "Manila", province: "Metro Manila", postalCode: "1008", landmark: "University Belt",
    latitude: 14.6055, longitude: 120.9895, yearBuilt: 2010, totalFloors: 4, parkingSlots: 0,
    amenities: ["security", "cctv", "generator"], state: "listed", hue: 280, ageDays: 5,
    units: [
      { key: "dorm-1a", unitNumber: "101-A", floor: 1, unitType: "bedspace", bedrooms: 0, bathrooms: 1, floorArea: 6, furnishing: "FullyFurnished", monthlyRent: 3500, securityDeposit: 3500, utilities: "AllIncluded", features: ["internet_ready"], description: "Lower bunk in an 4-person room, shared bathroom." },
      { key: "dorm-1b", unitNumber: "101-B", floor: 1, unitType: "bedspace", bedrooms: 0, bathrooms: 1, floorArea: 6, furnishing: "FullyFurnished", monthlyRent: 3200, securityDeposit: 3200, utilities: "AllIncluded", features: ["internet_ready"], description: "Upper bunk in a 4-person room, shared bathroom." },
      { key: "dorm-201", unitNumber: "201", floor: 2, unitType: "room", bedrooms: 1, bathrooms: 1, floorArea: 14, furnishing: "SemiFurnished", monthlyRent: 7500, securityDeposit: 15000, utilities: "Partly", features: ["air_conditioning", "internet_ready"], description: "Private air-conditioned room." },
    ],
  },
  {
    key: "ortigas-center", owner: "angela", name: "Ortigas Business Plaza", propertyType: "commercial", kind: "building",
    description: "Commercial spaces on the ground and upper floors of a busy business plaza.",
    streetAddress: "ADB Avenue, Ortigas Center", city: "Pasig", province: "Metro Manila", postalCode: "1605", landmark: "Ortigas Center",
    latitude: 14.5866, longitude: 121.0615, yearBuilt: 2015, totalFloors: 12, parkingSlots: 80,
    amenities: ["security", "elevator", "parking", "cctv", "generator"], state: "listed", hue: 200, ageDays: 4,
    units: [
      { key: "ortigas-shop", unitNumber: "G-05", floor: 0, unitType: "commercial", commercialUse: "retail", bedrooms: 0, bathrooms: 1, floorArea: 45, furnishing: "Unfurnished", monthlyRent: 85000, securityDeposit: 170000, utilities: "NotIncluded", features: ["air_conditioning"], description: "Ground-floor shop with street frontage." },
      { key: "ortigas-office", unitNumber: "905", floor: 9, unitType: "commercial", commercialUse: "office", bedrooms: 0, bathrooms: 2, floorArea: 120, furnishing: "SemiFurnished", monthlyRent: 150000, securityDeposit: 300000, utilities: "Partly", features: ["air_conditioning", "internet_ready"], description: "Open-plan office, ready for fit-out." },
    ],
  },
];

const OWNERS = {
  maria: { name: "Maria Santos", phone: "+63 917 555 0101", idType: "philsys" as const, idNumber: "1234-5678-9012-3456" },
  jose: { name: "Jose Reyes", phone: "+63 918 555 0102", idType: "umid" as const, idNumber: "CRN-0033-1234567-8" },
  angela: { name: "Angela Dela Cruz", phone: "+63 919 555 0103", idType: "driving_license" as const, idNumber: "N03-12-123456" },
};
const TENANTS = {
  carlo: { name: "Carlo Mendoza", phone: "+63 920 555 0201", idType: "philsys" as const, idNumber: "2345-6789-0123-4567" },
  bea: { name: "Bea Villanueva", phone: "+63 921 555 0202", idType: "passport" as const, idNumber: "P1234567A" },
  ramon: { name: "Ramon Aquino", phone: "+63 922 555 0203", idType: "sss_id" as const, idNumber: "34-1234567-8" },
};
const RENTERS = {
  lea: { name: "Lea Ramos", phone: "+63 923 555 0301", idType: "voters_id" as const, idNumber: "VIN-2020-12345" },
  paolo: { name: "Paolo Garcia", phone: "+63 924 555 0302", idType: "postal_id" as const, idNumber: "PRN-1234567890" },
};

const slug = (name: string) => name.toLowerCase().replace(/[^a-z]+/g, ".").replace(/^\.|\.$/g, "");

// A simple room-like picture in the property's colour, so the demo does not show empty frames.
async function placeholderPhoto(label: string, hue: number, variant: number): Promise<Buffer> {
  const light = `hsl(${hue},35%,${86 - variant * 4}%)`;
  const mid = `hsl(${hue},30%,${70 - variant * 4}%)`;
  const dark = `hsl(${hue},35%,${28 + variant * 3}%)`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1067" viewBox="0 0 1600 1067">
    <defs><linearGradient id="w" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${light}"/><stop offset="1" stop-color="${mid}"/></linearGradient></defs>
    <rect width="1600" height="1067" fill="url(#w)"/>
    <rect y="760" width="1600" height="307" fill="${dark}" opacity="0.85"/>
    <rect x="${180 + variant * 80}" y="170" width="360" height="420" rx="6" fill="#ffffff" opacity="0.8"/>
    <rect x="${180 + variant * 80 + 176}" y="170" width="8" height="420" fill="${mid}"/>
    <rect x="${820 - variant * 60}" y="${520 + variant * 20}" width="560" height="240" rx="26" fill="${dark}"/>
    <rect x="${860 - variant * 60}" y="${470 + variant * 20}" width="480" height="90" rx="22" fill="${mid}"/>
    <text x="1540" y="960" text-anchor="end" font-family="Georgia, serif" font-size="56" fill="#ffffff">${label}</text>
  </svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 86 }).toBuffer();
}

async function removeDemo() {
  const demoUsers = await prisma.user.findMany({ where: { email: { endsWith: DEMO_DOMAIN } }, select: { id: true } });
  const ids = demoUsers.map((user) => user.id);
  if (ids.length === 0) return console.log("No demo data found.");
  const properties = await prisma.property.findMany({ where: { ownerId: { in: ids } }, select: { id: true } });
  const propertyIds = properties.map((property) => property.id);
  const units = await prisma.unit.findMany({ where: { propertyId: { in: propertyIds } }, select: { id: true } });
  const unitIds = units.map((unit) => unit.id);

  const transferIds = (await prisma.ownershipTransfer.findMany({ where: { OR: [{ propertyId: { in: propertyIds } }, { initiatedById: { in: ids } }] }, select: { id: true } })).map((item) => item.id);
  await prisma.ownershipHistory.deleteMany({ where: { OR: [{ propertyId: { in: propertyIds } }, { toUserId: { in: ids } }] } });
  await prisma.fileAsset.deleteMany({ where: { transferId: { in: transferIds } } });
  await prisma.ownershipTransfer.deleteMany({ where: { id: { in: transferIds } } });
  await prisma.tenancy.deleteMany({ where: { OR: [{ unitId: { in: unitIds } }, { tenantId: { in: ids } }] } });
  await prisma.rentRequest.deleteMany({ where: { OR: [{ unitId: { in: unitIds } }, { userId: { in: ids } }] } });
  await prisma.property.deleteMany({ where: { id: { in: propertyIds } } });
  await prisma.announcement.deleteMany({ where: { title: { startsWith: "[Demo] " } } });
  await prisma.mailJob.deleteMany({ where: { toEmail: { endsWith: DEMO_DOMAIN } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...propertyIds, ...unitIds, ...ids, ...transferIds] } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  console.log(`Removed ${ids.length} demo accounts and ${propertyIds.length} properties. Photo files stay on the website's disk (they are small).`);
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF");

// The website allows only so many uploads per 15 minutes. When it says "slow down", wait it out and carry on.
async function sendWithRetry(label: string, send: () => Promise<Response>): Promise<Response> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const response = await send();
    if (response.status !== 429) return response;
    const waitSeconds = Math.min(Math.max(Number(response.headers.get("retry-after")) || 60, 10), 900);
    console.log(`  The site's upload limit is reached (${label}). Waiting ${waitSeconds} seconds, then continuing...`);
    await new Promise((resolve) => setTimeout(resolve, (waitSeconds + 2) * 1000));
  }
  throw new Error(`Still limited by the site after many tries: ${label}`);
}

// Adds the pictures and files that live on the website's disk. It works from what is in the database, so it can be run again
// ("-- --photos-only") to finish an interrupted run: anything that already has its files is skipped.
async function uploadAssets(adminEmail: string) {
  const site = process.env.DEMO_SITE_URL?.replace(/\/+$/, "");
  if (!site) return console.log("DEMO_SITE_URL not set, so no photos were added.");
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (!password) throw new Error("Set SEED_SUPER_ADMIN_PASSWORD to upload photos");

  const login = await fetch(`${site}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: adminEmail, password }) });
  if (!login.ok) throw new Error(`Could not sign in to ${site} to upload photos (${login.status})`);
  const cookie = (login.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
  const pdfBlob = () => new Blob([new Uint8Array(PDF)], { type: "application/pdf" });

  // Every demo person gets an ID copy, so the identity checks pass when you approve things during the demo.
  const people = await prisma.user.findMany({ where: { email: { endsWith: DEMO_DOMAIN }, idDocumentFileId: null }, select: { id: true, email: true } });
  for (const person of people) {
    const response = await sendWithRetry(person.email, () => {
      const form = new FormData();
      form.append("document", pdfBlob(), "demo-id.pdf");
      return fetch(`${site}/api/users/${person.id}/id-document`, { method: "POST", headers: { Cookie: cookie }, body: form });
    });
    if (!response.ok) throw new Error(`ID upload failed for ${person.email} (${response.status})`);
  }
  console.log(people.length > 0 ? `ID copies added for ${people.length} demo people` : "ID copies already there");

  const pending = await prisma.ownershipTransfer.findFirst({ where: { kind: "handover", status: "InReview", property: { name: "Banilad Family House", owner: { email: { endsWith: DEMO_DOMAIN } } } }, include: { _count: { select: { files: true } } } });
  if (pending && pending._count.files === 0) {
    const response = await sendWithRetry("deed of sale", () => {
      const form = new FormData();
      form.append("documents", pdfBlob(), "deed-of-sale.pdf");
      return fetch(`${site}/api/transfers/${pending.id}/documents`, { method: "POST", headers: { Cookie: cookie }, body: form });
    });
    if (!response.ok) throw new Error(`Proof upload failed (${response.status})`);
    console.log("Deed of sale attached to the pending transfer");
  }

  const upload = async (path: string, label: string, hue: number) => {
    const response = await sendWithRetry(label, async () => {
      const form = new FormData();
      for (const [index, name] of [`${label} - living area`, `${label} - bedroom`, `${label} - kitchen`].entries()) {
        form.append("photos", new Blob([new Uint8Array(await placeholderPhoto(name, hue, index))], { type: "image/jpeg" }), `${slug(name)}.jpg`);
      }
      return fetch(`${site}/api${path}`, { method: "POST", headers: { Cookie: cookie }, body: form });
    });
    if (!response.ok) throw new Error(`Photo upload failed for ${path} (${response.status}): ${(await response.text()).slice(0, 200)}`);
  };

  for (const seed of PROPERTIES) {
    const property = await prisma.property.findFirst({ where: { name: seed.name, owner: { email: { endsWith: DEMO_DOMAIN } } }, include: { units: { include: { _count: { select: { files: true } } } }, _count: { select: { files: true } } } });
    if (!property) continue;
    let added = false;
    if (property._count.files === 0) {
      await upload(`/properties/${property.id}/photos`, seed.name, seed.hue);
      added = true;
    }
    for (const unit of property.units) {
      if (unit._count.files > 0) continue;
      await upload(`/units/${unit.id}/photos`, `${seed.name}, ${unit.unitNumber}`, seed.hue);
      added = true;
    }
    console.log(added ? `Photos added: ${seed.name}` : `Photos already there: ${seed.name}`);
  }

  // The uploads would fill "Recent activity" with photo and document lines, so leave only the approvals and decisions.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const demoPeople = await prisma.user.findMany({ where: { email: { endsWith: DEMO_DOMAIN } }, select: { id: true } });
  const demoProps = await prisma.property.findMany({ where: { owner: { email: { endsWith: DEMO_DOMAIN } } }, select: { id: true, units: { select: { id: true } } } });
  const demoTransfers = await prisma.ownershipTransfer.findMany({ where: { property: { owner: { email: { endsWith: DEMO_DOMAIN } } } }, select: { id: true } });
  const entityIds = [...demoPeople.map((item) => item.id), ...demoProps.flatMap((item) => [item.id, ...item.units.map((unit) => unit.id)]), ...demoTransfers.map((item) => item.id)];
  await prisma.auditLog.deleteMany({ where: { entityId: { in: entityIds }, OR: [{ action: { contains: "photo" } }, { action: { contains: "document" } }] } });
}

async function main() {
  if (process.argv.includes("--remove")) return removeDemo();

  const adminEmail = process.env.SEED_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  if (!adminEmail) throw new Error("Set SEED_SUPER_ADMIN_EMAIL (the super admin who approves the demo homes)");
  const admin = await prisma.user.findUnique({ where: { email: adminEmail } });
  if (!admin) throw new Error(`No account for ${adminEmail}. Run "npm run seed" first.`);
  if (process.argv.includes("--photos-only")) return uploadAssets(adminEmail);
  if (await prisma.user.findFirst({ where: { email: { endsWith: DEMO_DOMAIN } } })) {
    throw new Error('Demo data is already there. Run again with "-- --remove" first if you want to start over.');
  }

  // ── People ──
  const makeUser = async (profile: { name: string; phone: string; idType: any; idNumber: string }, extraRoles: Array<"owner" | "tenant">, cityName: string, ageDays: number) => {
    const user = await prisma.user.create({
      data: {
        email: `${slug(profile.name)}${DEMO_DOMAIN}`,
        fullName: profile.name,
        phone: profile.phone,
        passwordHash: await bcrypt.hash(crypto.randomBytes(24).toString("base64url"), 12),
        emailVerified: true,
        idType: profile.idType,
        idNumber: profile.idNumber,
        city: cityName,
        country: "Philippines",
        createdAt: daysAgo(ageDays),
        lastLoginAt: daysAgo(Math.max(0, ageDays - 3)),
        roles: { create: [{ role: "user" as const }, ...extraRoles.map((role) => ({ role }))] },
      },
    });
    return user;
  };

  const owners = {
    maria: await makeUser(OWNERS.maria, ["owner"], "Makati", 40),
    jose: await makeUser(OWNERS.jose, ["owner"], "Cebu City", 38),
    angela: await makeUser(OWNERS.angela, ["owner"], "Davao City", 35),
  };
  const tenants = {
    carlo: await makeUser(TENANTS.carlo, ["tenant"], "Makati", 30),
    bea: await makeUser(TENANTS.bea, ["tenant"], "Davao City", 26),
    ramon: await makeUser(TENANTS.ramon, [], "Baguio", 60),
  };
  const renters = {
    lea: await makeUser(RENTERS.lea, [], "Quezon City", 14),
    paolo: await makeUser(RENTERS.paolo, [], "Cebu City", 11),
  };

  // ── Homes ──
  const unitIds: Record<string, string> = {};
  const propertyIds: Record<string, string> = {};
  for (const seed of PROPERTIES) {
    const owner = owners[seed.owner];
    const approved = seed.state === "listed";
    const property = await prisma.property.create({
      data: {
        name: seed.name, propertyType: seed.propertyType, kind: seed.kind, rentMode: seed.rentMode ?? "whole", buildingName: seed.buildingName ?? null, associationDues: seed.associationDues ?? null, description: seed.description, streetAddress: seed.streetAddress, city: seed.city, province: seed.province,
        postalCode: seed.postalCode, landmark: seed.landmark, country: "Philippines", latitude: seed.latitude, longitude: seed.longitude,
        yearBuilt: seed.yearBuilt, totalFloors: seed.totalFloors, parkingSlots: seed.parkingSlots, amenities: packList(seed.amenities), ownerId: owner.id,
        approvalStatus: approved ? "Approved" : seed.state === "rejected" ? "Rejected" : "Pending",
        listingStatus: approved ? "Listed" : "Draft",
        rejectionReason: seed.state === "rejected" ? "The ownership document is hard to read. Please upload a clearer copy of the title or tax declaration." : null,
        submittedAt: daysAgo(seed.ageDays), reviewedById: approved || seed.state === "rejected" ? admin.id : null,
        reviewedAt: approved || seed.state === "rejected" ? daysAgo(seed.ageDays - 1) : null, createdAt: daysAgo(seed.ageDays + 1),
      },
    });
    propertyIds[seed.key] = property.id;
    for (const unit of seed.units) {
      const created = await prisma.unit.create({
        data: {
          propertyId: property.id, unitNumber: unit.unitNumber, floor: unit.floor, unitType: unit.unitType, commercialUse: unit.commercialUse ?? null, bedrooms: unit.bedrooms, bathrooms: unit.bathrooms,
          floorArea: unit.floorArea, furnishing: unit.furnishing, monthlyRent: unit.monthlyRent, securityDeposit: unit.securityDeposit, minLeaseMonths: 6,
          noticePeriodMonths: 1, utilities: unit.utilities, availableFrom: dateOnly(daysAgo(-7)), petsAllowed: unit.pets ?? false, smokingAllowed: false,
          features: packList(unit.features), description: unit.description, status: unit.status ?? "Vacant", createdAt: daysAgo(seed.ageDays),
        },
      });
      unitIds[unit.key] = created.id;
    }
  }

  // ── Rent requests and tenancies ──
  const note = (text: string) => text;
  const request = (userId: string, unitKey: string, status: "Pending" | "Approved" | "Rejected" | "Cancelled", message: string, ageDays: number, decisionNote?: string) =>
    prisma.rentRequest.create({
      data: {
        unitId: unitIds[unitKey], userId, message: note(message), status, createdAt: daysAgo(ageDays),
        stage: status === "Approved" ? "Completed" : status === "Pending" ? "Submitted" : "Closed", ...(status === "Approved" ? { completedAt: daysAgo(ageDays - 1) } : {}), lastActivityAt: daysAgo(ageDays),
        decidedById: status === "Approved" || status === "Rejected" ? admin.id : null,
        decidedAt: status === "Approved" || status === "Rejected" ? daysAgo(ageDays - 1) : null, decisionNote: decisionNote ?? null,
      },
    });

  await request(renters.lea.id, "ayala-18c", "Pending", "I work nearby and would like to move in next month. Can I schedule a viewing?", 2);
  await request(renters.paolo.id, "cebu-l2", "Pending", "I have a small cat. Is that fine? I can start on the 1st.", 1);
  await request(renters.paolo.id, "bgc-2210", "Rejected", "Looking for a place for my family of four.", 9, "The home is no longer available for the dates requested.");
  await request(renters.lea.id, "banilad-house", "Cancelled", "Interested in the house for a 12 month lease.", 7);
  await request(tenants.carlo.id, "ayala-20b", "Approved", "Looking for a two bedroom close to my office in Makati.", 25, "Welcome. Your move-in date is confirmed.");
  await request(tenants.bea.id, "lanang-b", "Approved", "I am relocating to Davao for work and need a place for a year.", 20, "Approved. The owner will contact you about the keys.");

  const tenancy = (tenantId: string, unitKey: string, status: "Active" | "Ended", startDays: number, endDays?: number) =>
    prisma.tenancy.create({
      data: { unitId: unitIds[unitKey], tenantId, startDate: dateOnly(daysAgo(startDays)), endDate: endDays === undefined ? null : dateOnly(daysAgo(endDays)), status, createdById: admin.id, createdAt: daysAgo(startDays) },
    });
  await tenancy(tenants.carlo.id, "ayala-20b", "Active", 22);
  await tenancy(tenants.bea.id, "lanang-b", "Active", 15);
  await tenancy(tenants.ramon.id, "baguio-2a", "Ended", 210, 30);

  // ── Ownership transfers: one waiting for review, one claim waiting for the owner, one finished.
  const handover = await prisma.ownershipTransfer.create({
    data: {
      propertyId: propertyIds["banilad"], kind: "handover", status: "InReview", initiatedById: owners.jose.id, fromOwnerId: owners.jose.id, toUserId: tenants.carlo.id,
      message: "I am selling the house to Carlo. The deed of sale is attached.", acceptsTenancies: true, respondedAt: daysAgo(2), createdAt: daysAgo(3),
    },
  });
  await prisma.ownershipTransfer.create({
    data: {
      propertyId: propertyIds["cebu-lofts"], kind: "claim", status: "AwaitingResponse", initiatedById: renters.lea.id, fromOwnerId: owners.jose.id, toUserId: renters.lea.id,
      message: "I bought the building from Jose's family and have the new title in my name.", acceptsTenancies: true, responseDeadline: daysAgo(-11), createdAt: daysAgo(3),
    },
  });
  const finished = await prisma.ownershipTransfer.create({
    data: {
      propertyId: propertyIds["baguio"], kind: "handover", status: "Completed", initiatedById: owners.maria.id, fromOwnerId: owners.maria.id, toUserId: owners.angela.id,
      message: "Sold to Angela.", acceptsTenancies: true, respondedAt: daysAgo(19), reviewedById: admin.id, reviewedAt: daysAgo(17), decisionNote: "Documents verified.", effectiveAt: daysAgo(10), completedAt: daysAgo(10), createdAt: daysAgo(21),
    },
  });
  await prisma.ownershipHistory.create({ data: { propertyId: propertyIds["baguio"], fromUserId: owners.maria.id, toUserId: owners.angela.id, transferId: finished.id, effectiveAt: daysAgo(10) } });

  // ── Notifications ──
  const notify = (userId: string, type: string, title: string, message: string, link: string | null, ageDays: number, read: boolean) =>
    prisma.notification.create({ data: { userId, type, title, message, link, createdAt: daysAgo(ageDays), readAt: read ? daysAgo(Math.max(0, ageDays - 1)) : null } });

  await notify(admin.id, "property.submitted", "New property to review", "Jose Reyes submitted Smallville Condo, Iloilo for approval.", "/admin", 2, false);
  await notify(admin.id, "rent_request.created", "New rent request", "Lea Ramos asked to rent unit 18C at Ayala Greenbelt Residences.", "/admin/rent-requests", 2, false);
  await notify(admin.id, "rent_request.created", "New rent request", "Paolo Garcia asked to rent unit L-205 at Cebu IT Park Lofts.", "/admin/rent-requests", 1, false);
  await notify(admin.id, "user.registered", "New member joined", "Paolo Garcia created an account.", "/admin/people", 11, true);
  await notify(admin.id, "transfer.review", "Ownership transfer to review", "Banilad Family House: Jose Reyes to Carlo Mendoza.", "/admin/transfers", 2, false);
  await notify(owners.jose.id, "transfer.update", "Someone claims your property", "Lea Ramos applied to take over Cebu IT Park Lofts. Open the request to respond.", `/transfers/${(await prisma.ownershipTransfer.findFirstOrThrow({ where: { propertyId: propertyIds["cebu-lofts"], kind: "claim" } })).id}`, 3, false);
  await notify(owners.maria.id, "property.approved", "Your property is listed", "Ayala Greenbelt Residences was approved and is now visible to renters.", "/owner/properties", 27, true);
  await notify(owners.maria.id, "rent_request.created", "A renter is interested", "Lea Ramos asked to rent unit 18C.", "/owner/properties", 2, false);
  await notify(owners.jose.id, "property.approved", "Your property is listed", "Cebu IT Park Lofts was approved and is now visible to renters.", "/owner/properties", 19, true);
  await notify(owners.jose.id, "rent_request.created", "A renter is interested", "Paolo Garcia asked to rent unit L-205.", "/owner/properties", 1, false);
  await notify(owners.angela.id, "property.rejected", "Your property needs changes", "Tagaytay Hillside Cabin was sent back: the ownership document is hard to read.", "/owner/properties", 5, false);
  await notify(tenants.carlo.id, "rent_request.approved", "Your rent request was approved", "Welcome to unit 20B at Ayala Greenbelt Residences.", "/my-rentals", 24, true);
  await notify(tenants.bea.id, "rent_request.approved", "Your rent request was approved", "Welcome to unit TH-B at Lanang Premier Townhomes.", "/my-rentals", 19, true);
  await notify(renters.paolo.id, "rent_request.rejected", "Your rent request was declined", "The home is no longer available for the dates requested.", "/my-rentals", 8, true);

  // ── Announcements ──
  const everyone = await prisma.user.count({ where: { status: "Active" } });
  const owningCount = await prisma.userRole.count({ where: { role: "owner" } });
  await prisma.announcement.create({ data: { title: "[Demo] Welcome to RentEasy", message: "Thanks for joining. List your property, or browse homes across the Philippines and send a request in minutes.", audience: "all", sentById: admin.id, recipientCount: everyone, createdAt: daysAgo(18) } });
  await prisma.announcement.create({ data: { title: "[Demo] Tips for a faster approval", message: "Upload clear photos and a readable copy of your ownership document to get your listing approved quickly.", audience: "owners", sentById: admin.id, recipientCount: owningCount, createdAt: daysAgo(6) } });
  for (const user of [owners.maria, owners.jose, owners.angela, tenants.carlo, tenants.bea, renters.lea, renters.paolo]) {
    await notify(user.id, "announcement", "Welcome to RentEasy", "Thanks for joining. List your property, or browse homes across the Philippines and send a request in minutes.", null, 18, true);
  }

  // ── Email log and history ──
  for (const [index, user] of [owners.maria, owners.jose, owners.angela, tenants.carlo, renters.lea].entries()) {
    await prisma.mailJob.create({
      data: { toEmail: user.email, subject: "Verify your email address", html: "<p>Welcome to RentEasy. Please verify your email.</p>", text: "Welcome to RentEasy. Please verify your email.", template: "verify_email", status: "Sent", attempts: 1, runAt: daysAgo(30 - index), sentAt: daysAgo(30 - index), createdAt: daysAgo(30 - index) },
    });
  }
  const history = [
    ["property.approve", "Property", "ayala", 27], ["property.approve", "Property", "bgc", 23], ["property.approve", "Property", "cebu-lofts", 19],
    ["property.approve", "Property", "banilad", 15], ["property.approve", "Property", "lanang", 11], ["property.approve", "Property", "baguio", 8],
    ["property.reject", "Property", "tagaytay", 5],
  ] as const;
  for (const [action, entity, key, age] of history) {
    await prisma.auditLog.create({ data: { actorId: admin.id, action, entity, entityId: propertyIds[key], ip: "203.0.113.10", createdAt: daysAgo(age), after: { demo: true } as Prisma.InputJsonValue } });
  }

  console.log("Demo data added: 3 owners, 3 tenants, 2 renters, 11 properties (9 listed, 1 waiting for review, 1 sent back; houses, flats, rooms, bedspaces, buildings and commercial), 6 rent requests, 3 tenancies, 3 ownership transfers.");

  await uploadAssets(adminEmail);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
