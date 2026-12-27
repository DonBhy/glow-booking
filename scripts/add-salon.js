// Adds a complete new salon from a file, without opening the onboarding page.
//   npm run add-salon -- scripts/salon-example.json
// Copy scripts/salon-example.json, fill it in, and run the command above.
import fs from 'node:fs';
import { initDb, closeDb } from '../src/db.js';
import { onboardSalon } from '../src/salons.js';

const file = process.argv[2];
if (!file) {
  console.error('Please give the file with the salon details. Example: npm run add-salon -- scripts/salon-example.json');
  process.exit(1);
}
await initDb();
try {
  const out = await onboardSalon(JSON.parse(fs.readFileSync(file, 'utf8')));
  console.log(`Salon added: ${out.salon.name}`);
  console.log(`Owner's dashboard login: ${out.email}`);
  console.log(`Password: ${out.password}`);
  console.log('Give these to the owner. The password is not shown again.');
} catch (e) {
  console.error(`Could not add the salon: ${e.message}`);
  process.exitCode = 1;
} finally {
  await closeDb();
}
