// THE PROJECT-SPECIFIC DATA DEFINITION for seed and cleanup (PostgreSQL or MongoDB only).
// It is DECLARATIVE: values only, no code. Onboarding proposes it, `node scripts/aidev.js helpers-render` validates and writes it,
// a human reviews it with the onboarding approval, and it is protected from agents afterwards.
// Leave `engine: null` when the project has no database the tests need to seed or clean.
export const DATA = {
  engine: null,                 // 'postgres' | 'mongo'
  database: null,               // the database name the app uses on the TASK'S OWN server (never a host or a URL)
  collection: null,             // the table (postgres) or collection (mongo) that holds the synthetic users
  keyField: null,               // the column/field that carries the synthetic marker (usually the email)
  markers: [],                  // what marks a row as synthetic: 'aidev-%' | '%@example.test' | '%@test.test' (cleanup deletes ONLY these)
  seed: [],                     // synthetic rows to insert, e.g. [{ email: 'aidev-seed-1@example.test', name: 'Seed One' }]
};
