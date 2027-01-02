import dotenv from 'dotenv';
import { runDatabaseBackup } from '../server/services/backupService.js';

dotenv.config({ override: true });

runDatabaseBackup()
  .then((res) => {
    console.log('[Backup CLI] Done:', JSON.stringify(res));
    process.exit(0);
  })
  .catch((err) => {
    console.error('[Backup CLI] Failed:', err);
    process.exit(1);
  });
