import { invalidateSessions, issueLoginCode } from './auth.ts';
import { createContext } from './context.ts';
import { createUser, normalizeEmail } from './users.ts';

const args = process.argv.slice(2);
const address = args[0];
const flags = new Set(args.slice(1));
const email = normalizeEmail(address);
const allowed = new Set(['--admin', '--reset-mfa']);
if (!email || /@(accounts|operator|deleted)\.invalid$/.test(email) || [...flags].some(f => !allowed.has(f))) {
  console.error('Usage: npm run account -- EMAIL [--admin] [--reset-mfa]');
  process.exit(1);
}
process.umask(0o077);
const ctx = createContext(process.env);
try {
  const row = ctx.db.prepare('SELECT id,enabled,admin,deleted_at FROM users WHERE email=?').get(email);
  if (row && (!row.enabled || row.deleted_at != null)) throw new Error('Account disabled or deleted. Enable it in the console first.');
  const id = row ? String(row.id) : createUser(ctx, email, flags.has('--admin'), true).id;
  if (row && flags.has('--admin') && !row.admin) {
    ctx.db.prepare('UPDATE users SET admin=1 WHERE id=?').run(id);
  }
  if (flags.has('--reset-mfa')) {
    ctx.db.prepare('DELETE FROM user_mfa WHERE user_id=?').run(id);
    ctx.db.prepare('DELETE FROM mfa_recovery_codes WHERE user_id=?').run(id);
    invalidateSessions(ctx, id);
    console.log('MFA reset for ' + email + '. Administrators must enroll MFA again after signing in.');
  }
  console.log('Open ' + ctx.origin + '/login and enter this one-time code within 15 minutes:');
  console.log(issueLoginCode(ctx, id));
} finally {
  ctx.db.close();
}
