// drizzle-kit reads this to generate SQL migrations from src/db/schema.js (`npm run db:generate`).
// Applying them is done by src/db/migrate.js, which works with both Neon and local PGlite.
export default {
  dialect: "postgresql",
  schema: "./src/db/schema.js",
  out: "./drizzle",
};
