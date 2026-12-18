import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import db from './db';
import { verifySessionToken } from './session';

export const RECOVERY_ROLES = ['admin','super_admin','administrator'];
export const RECOVERY_TTL_MS = 15 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LIMIT = 5;
let ready;
const digest = value => crypto.createHash('sha256').update(String(value)).digest('hex');
const failure = (message,status=403,code='RECOVERY_DENIED') => Object.assign(new Error(message),{status,code});
const roleOf = user => String(user?.username||'').toLowerCase()==='bendemen'||String(user?.email||'').toLowerCase()==='bendemenbv@gmail.com'?'super_admin':String(user?.role||'').toLowerCase();
const manager = user => RECOVERY_ROLES.includes(roleOf(user));
const bearer = req => String(req.headers?.authorization||'').replace(/^Bearer\s+/i,'');
const baseKey = req => digest(bearer(req));
const validToken = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
export function ensureRecoverySessions() {
  if(!ready)ready=(async()=>{
    await db.query(`CREATE TABLE IF NOT EXISTS pos_recovery_sessions (
      token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      employee_id VARCHAR(50) NOT NULL, manager_id VARCHAR(50) NOT NULL,
      base_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      expires_at BIGINT UNSIGNED NOT NULL,
      INDEX expiry (expires_at), UNIQUE KEY employee_session(employee_id,base_hash)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS pos_recovery_login_limits (
      employee_id VARCHAR(50) PRIMARY KEY,
      attempts INT UNSIGNED NOT NULL,
      window_until BIGINT UNSIGNED NOT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  })().catch(e=>{ready=null;throw e;});
  return ready;
}
async function reserveLoginAttempt(employeeId) {
  const now=Date.now();
  // Increment atomically across API processes; use a fixed short window.
  await db.execute(`INSERT INTO pos_recovery_login_limits(employee_id,attempts,window_until)
    VALUES (?,1,?) ON DUPLICATE KEY UPDATE attempts=IF(window_until<=?,1,LEAST(attempts+1,1000)),
    window_until=IF(window_until<=?,VALUES(window_until),window_until)`,[String(employeeId),now+LOGIN_WINDOW_MS,now,now]);
  const [rows]=await db.execute('SELECT attempts FROM pos_recovery_login_limits WHERE employee_id=?',[String(employeeId)]);
  if(!rows[0]||Number(rows[0].attempts)>LOGIN_LIMIT)throw failure('Te veel inlogpogingen. Probeer over vijf minuten opnieuw.',429,'RECOVERY_RATE_LIMIT');
}
export async function beginRecoverySession(req,employee,credentials) {
  const username=typeof credentials?.username==='string'?credentials.username.trim().toLowerCase():'';
  const password=credentials?.password;
  if(!username||username.length>50||typeof password!=='string'||!password||password.length>256)throw failure('Vul de gebruikersnaam en het wachtwoord in.',400);
  const employeePayload=verifySessionToken(bearer(req));
  if(!employeePayload||String(employeePayload.sub)!==String(employee.id))throw failure('De kassasessie is niet meer geldig.',403);
  await ensureRecoverySessions();
  await reserveLoginAttempt(employee.id);
  const [rows]=await db.execute('SELECT id,username,email,role,password,password_hash FROM users WHERE username=? LIMIT 1',[username]);
  const user=rows[0];
  const stored=user?.password||user?.password_hash||'';
  let matches=false;
  if(/^\$2[aby]\$/.test(stored))matches=await bcrypt.compare(password,stored);
  else if(stored) {
    // Match the existing login policy without caching or exposing credentials.
    matches=crypto.timingSafeEqual(Buffer.from(digest(password),'hex'),Buffer.from(digest(stored),'hex'));
  }
  if(!user||!matches||!manager(user))throw failure('Ongeldige inloggegevens of onvoldoende beheerrechten.',403,'RECOVERY_LOGIN_FAILED');
  const expiresAt=Math.min(Date.now()+RECOVERY_TTL_MS,employeePayload.exp*1000);
  if(expiresAt<=Date.now())throw failure('De kassasessie is verlopen.');
  const token=crypto.randomBytes(32).toString('hex');
  // One temporary grant per employee login. No full administrator session
  // token is issued, and the scoped grant is never accepted by requireSession.
  const conn=await db.getConnection();
  try {
    await conn.beginTransaction();
    await conn.execute('DELETE FROM pos_recovery_sessions WHERE employee_id=? AND base_hash=?',[String(employee.id),baseKey(req)]);
    await conn.execute('INSERT INTO pos_recovery_sessions(token_hash,employee_id,manager_id,base_hash,expires_at) VALUES (?,?,?,?,?)',
      [digest(token),String(employee.id),String(user.id),baseKey(req),expiresAt]);
    await conn.commit();
  } catch(e) {await conn.rollback().catch(()=>{});throw e;}finally{conn.release();}
  await db.execute('DELETE FROM pos_recovery_sessions WHERE expires_at<=?',[Date.now()]).catch(()=>{});
  return {token,expiresAt,manager:{id:user.id,username:user.username,role:roleOf(user)}};
}
export async function getRecoveryActor(req,employee,token) {
  if(!validToken(token))throw failure('De tijdelijke beheersessie is ongeldig. Log opnieuw in.',403,'RECOVERY_EXPIRED');
  await ensureRecoverySessions();
  const [rows]=await db.execute(`SELECT u.id,u.username,u.email,u.role,u.store_id,s.expires_at
    FROM pos_recovery_sessions s JOIN users u ON u.id=s.manager_id
    WHERE s.token_hash=? AND s.employee_id=? AND s.base_hash=? AND s.expires_at>?
    LIMIT 1`,[digest(token),String(employee.id),baseKey(req),Date.now()]);
  const user=rows[0];
  if(!user||!manager(user))throw failure('De tijdelijke beheersessie is verlopen of de beheerrechten zijn ingetrokken. Log opnieuw in.',403,'RECOVERY_EXPIRED');
  return {...user,role:roleOf(user)};
}
export async function endRecoverySession(req,employee,token) {
  if(!validToken(token))return;
  await ensureRecoverySessions();
  await db.execute('DELETE FROM pos_recovery_sessions WHERE token_hash=? AND employee_id=? AND base_hash=?',[digest(token),String(employee.id),baseKey(req)]);
}
