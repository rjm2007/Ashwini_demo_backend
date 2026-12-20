export const JWT_SECRET_MIN_LENGTH = 32;

/**
 * Returns JWT_SECRET, or throws when it is missing or too short. Called at
 * bootstrap (so the API refuses to start) and wherever tokens are signed or
 * verified (so nothing ever signs with an empty key).
 */
export function requireJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < JWT_SECRET_MIN_LENGTH) {
    throw new Error(
      `JWT_SECRET is ${secret ? `only ${secret.length} characters` : "not set"}. ` +
        `Set JWT_SECRET to a random string of at least ${JWT_SECRET_MIN_LENGTH} characters ` +
        `(for example: openssl rand -hex 32) before starting the backend.`
    );
  }
  return secret;
}
