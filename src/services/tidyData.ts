import { prisma } from "../lib/prisma.js";
import { normalizeCity } from "../lib/cityNames.js";

// Brings the city names already saved to the standard spelling, once per start. Safe to run again.
export async function tidyCityNames(): Promise<void> {
  const rows = await prisma.property.groupBy({ by: ["city"] });
  let changed = 0;
  for (const row of rows) {
    const standard = normalizeCity(row.city);
    if (standard && standard !== row.city) {
      const result = await prisma.property.updateMany({ where: { city: row.city }, data: { city: standard } });
      changed += result.count;
    }
  }
  if (changed > 0) console.log(`[jobs] tidied the city name on ${changed} properties`);
}
