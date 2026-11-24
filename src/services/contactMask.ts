// Renters and owners deal through RentEasy, so contact details typed into a conversation are hidden from the other side.
// The team's own messages are never changed.
const HIDDEN = "[contact details hidden]";

const EMAIL = /[a-z0-9._%+-]+\s?(?:@|\(at\)|\[at\])\s?[a-z0-9.-]+\s?(?:\.|\(dot\)|\[dot\])\s?[a-z]{2,}/gi;
const LINK = /\b(?:https?:\/\/|www\.)\S+|\b(?:fb\.com|facebook\.com|m\.me|wa\.me|t\.me|bit\.ly|instagram\.com|tiktok\.com)\/?\S*/gi;
// Nine or more digits, possibly spaced or dashed (+63 917 123 4567, 0917-123-4567). Amounts with commas are not touched.
const PHONE = /(?:\+?\d[\s.\-()]*){9,}/g;

export function maskContacts(text: string): { text: string; masked: boolean } {
  let masked = false;
  const swap = (pattern: RegExp) => {
    text = text.replace(pattern, (match) => {
      // A run of digits only counts as a phone number when it really has 9 or more digits.
      if (pattern === PHONE && match.replace(/\D/g, "").length < 9) return match;
      masked = true;
      return `${HIDDEN} `.trimEnd() + (/\s$/.test(match) ? " " : "");
    });
  };
  swap(EMAIL);
  swap(LINK);
  swap(PHONE);
  return { text, masked };
}
