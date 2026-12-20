/**
 * Local Phase 1 server entry point.
 * Starts EasezPMS on http://localhost:3000 with synthetic dual-tenant seed data.
 */

import { generateTotpCode } from '../modules/identity/crypto.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, DEMO_OWNER_MFA_SECRET, DEMO_USERS } from '../store/seed.ts';
import { createApp } from './app.ts';

const port = Number(process.env.PORT ?? '3000');
const store = createSeededStore();
const { server } = createApp(store);

server.listen(port, '127.0.0.1', () => {
  console.log(`\n  EASEZ TECH — EasezPMS Phase 1 Server`);
  console.log(`  URL: http://localhost:${port}`);
  console.log(`  API: http://localhost:${port}/api/v1`);
  console.log(`  Dev password (synthetic seed): ${DEMO_DEV_PASSWORD}`);
  console.log(`  Current owner TOTP code (dev MFA): ${generateTotpCode(DEMO_OWNER_MFA_SECRET)}`);
  console.log(`  Demo accounts:`);
  for (const u of DEMO_USERS) {
    console.log(`    - ${u.email.padEnd(28)} (${u.role}${u.mfa ? ', MFA' : ''}) — ${u.property}`);
  }
  console.log('');
});
