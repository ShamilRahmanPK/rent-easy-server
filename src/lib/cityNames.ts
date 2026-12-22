// One spelling for each city, so "Makati", "Makati City" and "City of Makati" are the same place everywhere
// (the search filter, the "Browse by city" tiles and the owner's listing).
export const CITY_NAMES = [
  "Makati", "Taguig", "Quezon City", "Manila", "Pasig", "Mandaluyong", "Parañaque", "Pasay", "Las Piñas", "Muntinlupa",
  "Marikina", "San Juan", "Caloocan", "Valenzuela", "Malabon", "Navotas", "Antipolo", "Cainta", "Bacoor", "Imus",
  "Dasmariñas", "Tagaytay", "Santa Rosa", "Calamba", "Biñan", "Lipa", "Batangas City", "Angeles", "San Fernando", "Baguio",
  "Olongapo", "Naga", "Legazpi", "Cebu City", "Mandaue", "Lapu-Lapu", "Iloilo City", "Bacolod", "Dumaguete", "Tacloban",
  "Tagbilaran", "Davao City", "Cagayan de Oro", "General Santos", "Zamboanga City", "Butuan", "Iligan", "Puerto Princesa",
] as const;

// Lower case, no accents, no "city of", no trailing "city", no dots or dashes.
function fold(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\./g, " ")
    .replace(/\bsta\b/g, "santa")
    .replace(/\b(city of|municipality of|municipal of)\b/g, " ")
    .replace(/\bcity\b/g, " ")
    .replace(/[-\s]+/g, " ")
    .trim();
}

const KNOWN = new Map<string, string>(CITY_NAMES.map((name) => [fold(name), name]));
// A few spellings people really use.
KNOWN.set("cdo", "Cagayan de Oro");
KNOWN.set("gensan", "General Santos");
KNOWN.set("quezon", "Quezon City");
KNOWN.set("zamboanga", "Zamboanga City");

const SMALL_WORDS = new Set(["de", "del", "of", "la", "los", "las", "y"]);

// The standard spelling for a known city; any other town is only tidied (spaces and capital letters).
export function normalizeCity(input: string): string {
  const cleaned = input.trim().replace(/\s+/g, " ");
  if (!cleaned) return cleaned;
  const known = KNOWN.get(fold(cleaned));
  if (known) return known;
  return cleaned
    .split(" ")
    .map((word, index) => (index > 0 && SMALL_WORDS.has(word.toLowerCase()) ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()))
    .join(" ");
}
