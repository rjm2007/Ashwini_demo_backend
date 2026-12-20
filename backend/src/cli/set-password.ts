/**
 * Set (or reset) a user's password. Replaces the removed hard-coded demo logins.
 *
 *   docker exec -it warranty-backend node dist/cli/set-password.js <email> [role] [name]
 *
 * The password is read from the SET_PASSWORD env var, or prompted for if unset,
 * so it never appears in shell history or `ps`. If the user does not exist it is
 * created with the given role (default: user).
 */
import * as bcrypt from "bcrypt";
import * as readline from "readline";
import { Client } from "pg";

const ROLES = new Set(["admin", "reviewer", "user"]);
const MIN_LENGTH = 10;

async function readPassword(): Promise<string> {
  if (process.env.SET_PASSWORD) return process.env.SET_PASSWORD;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question("New password: ", (answer) => {
      rl.close();
      resolve(answer);
    })
  );
}

async function main(): Promise<void> {
  const [email, role = "user", name] = process.argv.slice(2);
  // A typo such as "admin@demo.com admin" in one quoted argument must not create a user.
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !ROLES.has(role)) {
    console.error("Usage: node dist/cli/set-password.js <email> [admin|reviewer|user] [name]");
    process.exit(2);
  }
  const password = await readPassword();
  if (password.length < MIN_LENGTH) {
    console.error(`Password must be at least ${MIN_LENGTH} characters.`);
    process.exit(2);
  }
  const hash = await bcrypt.hash(password, 12);
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const updated = await db.query("UPDATE users SET password_hash = $1 WHERE LOWER(email) = LOWER($2)", [hash, email]);
    if (updated.rowCount) {
      console.log(`Password updated for ${email}.`);
    } else {
      await db.query(
        "INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4)",
        [email, hash, name || email.split("@")[0], role]
      );
      console.log(`Created ${role} ${email}.`);
    }
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
