const toLatinDigits = (s: string) =>
  s
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/**
 * Normalizes any Egyptian phone number format to E.164 (+20XXXXXXXXXX).
 * Handles: 01055330021 / 201055330021 / +201055330021 / 010 5533 0021 / Arabic digits
 */
export function normalizeEgyptianPhone(raw: string): string {
  const digits = toLatinDigits(raw).replace(/\D/g, "");
  if (digits.startsWith("00")) return "+" + digits.slice(2);
  if (digits.startsWith("20")) return "+" + digits;
  if (digits.startsWith("0")) return "+2" + digits;
  return "+20" + digits;
}

export { toLatinDigits };

/** Converts a normalized phone (+20XXXXXXXXXX) to the synthetic Supabase email. */
export function phoneToSyntheticEmail(normalizedPhone: string): string {
  return `${normalizedPhone.replace(/^\+/, "")}@users.tawseel.app`;
}

/** Returns true only for valid Egyptian mobile numbers (+201[0125]XXXXXXXX). */
export function isValidEgyptianMobile(normalizedPhone: string): boolean {
  return /^\+201[0125]\d{8}$/.test(normalizedPhone);
}
