import PDFDocument from "pdfkit";
import type { Lease } from "@prisma/client";

// The lease agreement as a PDF. The wording is plain on purpose and is a template, not legal advice (it says so at the end).
const GREEN = "#123b2e", INK = "#16231d", MUTED = "#66706a";

const money = (value: unknown) => `PHP ${Number(value).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (date: Date | null | undefined) => (date ? date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }) : "");
const stamp = (date: Date | null | undefined) => (date ? `${date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Manila" })}, ${date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Manila" })} (Philippine time)` : "");
const ordinal = (n: number) => `${n}${[11, 12, 13].includes(n % 100) ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const UTILITIES: Record<string, string> = {
  NotIncluded: "The Tenant pays for electricity, water, internet and any other utilities used in the home.",
  Partly: "Some utilities are included in the rent and the rest are paid by the Tenant. The Owner and the Tenant agree which ones in the additional terms below, or in writing.",
  AllIncluded: "The utilities are included in the monthly rent.",
};

export function buildLeasePdf(lease: Lease): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margins: { top: 64, bottom: 64, left: 64, right: 64 }, info: { Title: "Lease agreement", Author: "RentEasy" }, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const signed = lease.status === "Signed";
    const heading = (text: string) => doc.moveDown(0.9).font("Helvetica-Bold").fontSize(12).fillColor(GREEN).text(text).moveDown(0.25);
    const body = (text: string) => doc.font("Helvetica").fontSize(10.5).fillColor(INK).text(text, { lineGap: 2.5 }).moveDown(0.3);
    const label = (name: string, value: string) => doc.font("Helvetica-Bold").fontSize(10.5).fillColor(INK).text(`${name}: `, { continued: true }).font("Helvetica").text(value, { lineGap: 2.5 });

    // Title
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#a47f3a").text("RENTEASY", { characterSpacing: 2 });
    doc.font("Times-Bold").fontSize(26).fillColor(GREEN).text("Lease agreement").moveDown(0.1);
    doc.font("Helvetica").fontSize(9.5).fillColor(MUTED).text(`Agreement no. ${lease.id.slice(-8).toUpperCase()}${signed ? "" : "  ·  DRAFT, NOT YET SIGNED BY BOTH SIDES"}`);
    doc.moveTo(64, doc.y + 8).lineTo(531, doc.y + 8).strokeColor("#a47f3a").lineWidth(1.2).stroke();
    doc.moveDown(1.2);

    heading("1. The people");
    body(`This agreement is between ${lease.landlordName} (the “Owner”) and ${lease.tenantName} (the “Tenant”).`);

    heading("2. The home");
    body(`The Owner rents to the Tenant: ${lease.premises}.`);

    heading("3. How long");
    label("Starts", day(lease.startDate));
    label("Ends", lease.endDate ? day(lease.endDate) : "No fixed end date. It continues month to month until one side ends it.");
    label("Notice to end", `${plural(lease.noticePeriodMonths, "month")} in writing, from either side.`);

    heading("4. Rent and deposit");
    label("Monthly rent", money(lease.monthlyRent));
    label("Due", `On the ${ordinal(lease.dueDay)} day of every month.`);
    label("Advance rent", `${plural(lease.advanceMonths, "month")} paid before moving in (${money(Number(lease.monthlyRent) * lease.advanceMonths)}).`);
    label("Security deposit", lease.securityDeposit !== null ? money(lease.securityDeposit) : "None.");
    body("The deposit is kept for any damage or unpaid bills. When the Tenant moves out, the Owner returns what is left within 30 days and explains any amount kept. RentEasy does not hold or handle any money.");

    heading("5. Utilities");
    body(UTILITIES[lease.utilities] ?? UTILITIES.NotIncluded);

    heading("6. House rules");
    label("Pets", lease.petsAllowed ? "Allowed." : "Not allowed.");
    label("Smoking", lease.smokingAllowed ? "Allowed." : "Not allowed.");
    if (lease.houseRules) body(lease.houseRules);

    heading("7. Looking after the home");
    body("The Tenant keeps the home clean and in good order, uses it only as agreed, and does not sublet it or let others live there without the Owner’s written consent. The Tenant reports any problem through RentEasy as soon as it is noticed. The Owner keeps the structure and the main systems (such as plumbing and electricity) in working order and may enter the home with reasonable notice, at least 24 hours, except in an emergency.");

    heading("8. Ending the agreement");
    body("When the agreement ends, the Tenant returns the home and the keys in the same condition as received, apart from normal wear. Rent is paid up to the day the Tenant leaves.");

    if (lease.additionalTerms) {
      heading("9. Additional terms");
      body(lease.additionalTerms);
    }

    heading(`${lease.additionalTerms ? "10" : "9"}. General`);
    body("This agreement follows the laws of the Republic of the Philippines. The Owner and the Tenant agree that their typed names and the date and time recorded by RentEasy are their electronic signatures on this agreement. RentEasy is not a party to this agreement. This is a standard template provided for convenience and is not legal advice. Each side may ask a lawyer to review it before signing.");

    // Signatures (kept together on one page)
    if (doc.y > 600) doc.addPage();
    heading("Signatures");
    const top = doc.y;
    const column = (x: number, title: string, name: string, name2: string | null, at: Date | null) => {
      doc.font("Helvetica-Bold").fontSize(10).fillColor(MUTED).text(title.toUpperCase(), x, top, { width: 215 });
      doc.font("Times-Italic").fontSize(17).fillColor(at ? INK : "#b9b4a6").text(at ? (name2 ?? name) : "Not yet signed", x, top + 18, { width: 215 });
      doc.moveTo(x, top + 46).lineTo(x + 215, top + 46).strokeColor("#d9d5c9").lineWidth(1).stroke();
      doc.font("Helvetica").fontSize(9.5).fillColor(MUTED).text(name, x, top + 52, { width: 215 });
      if (at) doc.text(`Signed ${stamp(at)}`, x, top + 66, { width: 215 });
    };
    column(64, "Owner", lease.landlordName, lease.landlordSignedName, lease.landlordSignedAt);
    column(316, "Tenant", lease.tenantName, lease.tenantSignedName, lease.tenantSignedAt);
    doc.y = top + 100;

    // Page numbers
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i += 1) {
      doc.switchToPage(i);
      doc.font("Helvetica").fontSize(8.5).fillColor(MUTED).text(`RentEasy lease agreement · ${lease.id.slice(-8).toUpperCase()} · Page ${i + 1} of ${range.count}`, 64, 800, { align: "center", width: 467, lineBreak: false });
    }
    doc.end();
  });
}
