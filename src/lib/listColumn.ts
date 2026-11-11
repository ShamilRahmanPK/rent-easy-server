// Amenities and features are stored as one text column like ",gym,security," so any MySQL or MariaDB can search them.
export const packList = (items: readonly string[] | undefined): string => (items && items.length > 0 ? `,${items.join(",")},` : "");
export const unpackList = (value: string | null | undefined): string[] => (value ?? "").split(",").filter(Boolean);
export const containsAllItems = (items: readonly string[]) => items.map((item) => ({ contains: `,${item},` }));
