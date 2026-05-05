// One-time codes for linking a web account and for bot-first web login.
//
// Crockford base32 (no I, L, O or U) so a mistyped character is obvious and
// the alphabet is unambiguous to type. 10 random bytes -> 16 characters -> 80
// bits of entropy.
//
// The 80 bits matter: the codes are stored as a SHA-256 hash, which only
// helps if the preimage space is too large to brute-force. The old 8 hex
// character codes were only 32 bits, i.e. exhaustible in seconds, so their
// hash was reversible in practice.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_BYTES = 10; // 80 bits
const CODE_LENGTH = 16; // ceil(80 / 5)

const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{16}$/;

/** A fresh, human-transcribable one-time code. */
export function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_BYTES));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Canonical form of a code typed by a human: upper-cased, without spaces or
 * dashes, with the two Crockford aliases folded in (O -> 0, I/L -> 1).
 *
 * The same normalisation runs on both sides of the wire, so the browser and
 * the bot hash byte-identical strings.
 */
export function normalizeCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** True when the (already normalised) code has the right shape. */
export function isValidCode(code: string): boolean {
  return CODE_RE.test(code);
}
