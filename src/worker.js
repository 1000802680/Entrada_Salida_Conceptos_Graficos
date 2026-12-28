const SHEETS = {
  Users: ['id','entityId','entityName','name','email','passwordHash','salt','role','createdAt','active','cedula','canScan','resetRequestedAt','resetRequestStatus'],
  Workers: ['id','entityId','name','cedula','qrToken','createdAt','active'],
  Events: ['id','entityId','workerId','workerName','cedula','type','occurredAt','operatorId','operatorName','localDate'],
  Entities: ['id','name','createdAt','startTime','mondayEndTime','weekdayEndTime','saturdayEnabled','saturdayStartTime','saturdayEndTime','remindersEnabled','reminderDelayMinutes']
};

function privateKeyBytes(value) {
  const text = String(value || '').trim().replace(/\\r?\\n/g, '\n');
  const match = text.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  if (!match) throw new Error('GOOGLE_PRIVATE_KEY debe contener un bloque PEM completo de Google.');
  const encoded = match[1].replace(/[^A-Za-z0-9+/=]/g, '');
  if (!encoded || encoded.length % 4 === 1) throw new Error('GOOGLE_PRIVATE_KEY está incompleta o tiene un formato inválido.');
  try { return Uint8Array.from(atob(encoded), c => c.charCodeAt(0)); }
  catch { throw new Error('GOOGLE_PRIVATE_KEY no contiene una clave PEM válida. Copia el valor private_key completo del JSON.'); }
}

let tokenCache;
const rowCache = new Map();
const ROW_CACHE_TTL_MS = 10_000;
const scanLocks = new Map();
const MIN_EXIT_DELAY_MS = 60 * 60 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}
function fail(message, status = 400) { return json({ error: message }, status); }
function id() { return crypto.randomUUID(); }
function b64(bytes) { return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function utf8(value) { return new TextEncoder().encode(value); }
function localDate(date = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Bogota', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
function attendanceReport(activeWorkers, ownEvents) {
  const grouped = new Map();
  for (const event of ownEvents) {
    const key = `${event.workerId}|${event.localDate}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(event);
  }
  const report = [...grouped.values()].map(group => {
    group.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const first = group[0], last = group[group.length - 1];
    return { workerId: first.workerId, name: first.workerName, cedula: first.cedula, date: first.localDate, entry: first.type === 'entrada' ? first.occurredAt : '', exit: last.type === 'salida' ? last.occurredAt : '', hours: group.length === 2 && first.type === 'entrada' && last.type === 'salida' ? (Date.parse(last.occurredAt) - Date.parse(first.occurredAt)) / 3600000 : '', status: group.length === 2 && first.type === 'entrada' && last.type === 'salida' ? 'Completo' : 'Incompleto' };
  });
  return report.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name));
}
function personalAttendance(events, worker) {
  const cedula = normalizeCedula(worker.cedula);
  const grouped = new Map();
  for (const event of events.filter(item => item.workerId === worker.id || (cedula && normalizeCedula(item.cedula) === cedula))) {
    if (!grouped.has(event.localDate)) grouped.set(event.localDate, []);
    grouped.get(event.localDate).push(event);
  }
  return [...grouped.entries()].map(([date, group]) => {
    group.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    const entry = group.find(item => item.type === 'entrada')?.occurredAt || '';
    const exit = group.find(item => item.type === 'salida')?.occurredAt || '';
    return { date, entry, exit, status: exit ? 'Completo' : entry ? 'Pendiente de salida' : 'Sin registro' };
  }).sort((a, b) => b.date.localeCompare(a.date));
}
async function withScanLock(key, action) {
  const previous = scanLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  scanLocks.set(key, current);
  await previous.catch(() => {});
  try { return await action(); }
  finally {
    release();
    if (scanLocks.get(key) === current) scanLocks.delete(key);
  }
}

async function digestPassword(password, salt) {
  const material = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
  // Cloudflare Workers rejects PBKDF2 iteration counts above 100,000.
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: utf8(salt), iterations: 100000, hash: 'SHA-256' }, material, 256);
  return b64(bits);
}
async function hmacKey(secret) { return crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']); }

async function accessToken(env) {
  if (tokenCache && tokenCache.expires > Date.now() + 60_000) return tokenCache.value;
  const now = Math.floor(Date.now() / 1000);
  const header = b64(utf8(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64(utf8(JSON.stringify({ iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL, scope: 'https://www.googleapis.com/auth/spreadsheets', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })));
  const unsigned = `${header}.${claim}`;
  const binary = privateKeyBytes(env.GOOGLE_PRIVATE_KEY);
  const key = await crypto.subtle.importKey('pkcs8', binary, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8(unsigned)));
  const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  const result = await response.json();
  if (!response.ok) throw new Error(`Google OAuth: ${result.error_description || result.error || response.status}`);
  tokenCache = { value: result.access_token, expires: Date.now() + result.expires_in * 1000 };
  return tokenCache.value;
}

async function sheets(env, path, init = {}) {
  const token = await accessToken(env);
  const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.GOOGLE_SHEET_ID}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) } });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Google Sheets: ${result.error?.message || response.status}`);
  return result;
}
async function rows(env, tab, forceRefresh = false) {
  const cached = rowCache.get(tab);
  if (!forceRefresh && cached?.value && cached.expires > Date.now()) return cached.value;
  if (!forceRefresh && cached?.pending) return cached.pending;
  const pending = (async () => {
    const result = await sheets(env, `/values/${encodeURIComponent(`${tab}!A1:Z`)}`);
    const values = result.values || [];
    return values.slice(1).map(row => Object.fromEntries(SHEETS[tab].map((key, i) => [key, row[i] ?? ''])));
  })();
  if (!forceRefresh) rowCache.set(tab, { pending });
  try {
    const value = await pending;
    if (!forceRefresh) rowCache.set(tab, { value, expires: Date.now() + ROW_CACHE_TTL_MS });
    return value;
  } catch (error) {
    rowCache.delete(tab);
    throw error;
  }
}
async function verifyAdminPassword(env, user, password) {
  if (user.role !== 'admin' || !password) return false;
  const account = (await rows(env, 'Users')).find(item => item.id === user.sub && item.entityId === user.entityId && item.active !== 'false');
  return Boolean(account && await digestPassword(String(password), account.salt) === account.passwordHash);
}
async function append(env, tab, record) {
  const row = SHEETS[tab].map(key => record[key] ?? '');
  const result = await sheets(env, `/values/${encodeURIComponent(`${tab}!A:Z`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, { method: 'POST', body: JSON.stringify({ values: [row] }) });
  rowCache.delete(tab);
  return result;
}
async function updateUserPassword(env, targetId, password) {
  const result = await sheets(env, `/values/${encodeURIComponent('Users!A1:N')}`);
  const values = result.values || [];
  const rowIndex = values.findIndex((row, index) => index > 0 && row[0] === targetId);
  if (rowIndex < 1) return false;
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const passwordHash = await digestPassword(password, salt);
  await sheets(env, `/values/${encodeURIComponent(`Users!F${rowIndex + 1}:G${rowIndex + 1}`)}?valueInputOption=RAW`, {
    method: 'PUT', body: JSON.stringify({ values: [[passwordHash, salt]] })
  });
  await sheets(env, `/values/${encodeURIComponent(`Users!N${rowIndex + 1}:N${rowIndex + 1}`)}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['resolved']] }) });
  rowCache.delete('Users');
  return true;
}

async function requestPasswordReset(env, targetId) {
  await ensureUserColumns(env);
  const result = await sheets(env, `/values/${encodeURIComponent('Users!A1:N')}`);
  const values = result.values || [];
  const rowIndex = values.findIndex((row, index) => index > 0 && row[0] === targetId);
  if (rowIndex < 1) return false;
  const requestedAt = new Date().toISOString();
  await sheets(env, `/values/${encodeURIComponent(`Users!M${rowIndex + 1}:N${rowIndex + 1}`)}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [[requestedAt, 'pending']] }) });
  rowCache.delete('Users');
  return true;
}

function defaultReminderSettings() {
  return { startTime: '07:00', mondayEndTime: '16:00', weekdayEndTime: '16:30', saturdayEnabled: false, saturdayStartTime: '07:00', saturdayEndTime: '12:00', remindersEnabled: true, reminderDelayMinutes: 15 };
}
function normalizeReminderSettings(entity) {
  const defaults = defaultReminderSettings();
  return {
    startTime: entity.startTime || defaults.startTime,
    mondayEndTime: entity.mondayEndTime || defaults.mondayEndTime,
    weekdayEndTime: entity.weekdayEndTime || defaults.weekdayEndTime,
    saturdayEnabled: entity.saturdayEnabled === 'true',
    saturdayStartTime: entity.saturdayStartTime || defaults.saturdayStartTime,
    saturdayEndTime: entity.saturdayEndTime || defaults.saturdayEndTime,
    remindersEnabled: entity.remindersEnabled !== 'false',
    reminderDelayMinutes: 15
  };
}
async function ensureEntityScheduleColumns(env) {
  const headers = ['startTime','mondayEndTime','weekdayEndTime','saturdayEnabled','saturdayStartTime','saturdayEndTime','remindersEnabled','reminderDelayMinutes'];
  await sheets(env, `/values/${encodeURIComponent('Entities!D1:K1')}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [headers] }) });
}
async function getEntityReminderSettings(env, entityId) {
  const entity = (await rows(env, 'Entities')).find(item => item.id === entityId);
  return normalizeReminderSettings(entity || {});
}
async function saveEntityReminderSettings(env, entityId, settings) {
  await ensureEntityScheduleColumns(env);
  const result = await sheets(env, `/values/${encodeURIComponent('Entities!A1:K')}`);
  const values = result.values || [];
  const rowIndex = values.findIndex((row, index) => index > 0 && row[0] === entityId);
  if (rowIndex < 1) return false;
  const row = rowIndex + 1;
  await sheets(env, `/values/${encodeURIComponent(`Entities!D${row}:K${row}`)}?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [[settings.startTime, settings.mondayEndTime, settings.weekdayEndTime, settings.saturdayEnabled ? 'true' : 'false', settings.saturdayStartTime, settings.saturdayEndTime, settings.remindersEnabled ? 'true' : 'false', '15']] })
  });
  rowCache.delete('Entities');
  return true;
}

async function requireSheets(env) {
  const required = ['GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_PRIVATE_KEY', 'GOOGLE_SHEET_ID', 'SESSION_SECRET'];
  const missing = required.filter(name => !env[name]);
  if (missing.length) throw new Error(`Faltan variables de producción en Cloudflare: ${missing.join(', ')}.`);
}
async function ensureUserColumns(env) {
  await sheets(env, `/values/${encodeURIComponent('Users!K1:N1')}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [['cedula', 'canScan', 'resetRequestedAt', 'resetRequestStatus']] }) });
}

function normalizeCedula(value) { return String(value || '').trim().replace(/\s+/g, ''); }

async function updateUserAccess(env, targetId, cedula, canScan) {
  await ensureUserColumns(env);
  const result = await sheets(env, `/values/${encodeURIComponent('Users!A1:L')}`);
  const values = result.values || [];
  const rowIndex = values.findIndex((row, index) => index > 0 && row[0] === targetId);
  if (rowIndex < 1) return false;
  await sheets(env, `/values/${encodeURIComponent(`Users!K${rowIndex + 1}:L${rowIndex + 1}`)}?valueInputOption=RAW`, {
    method: 'PUT', body: JSON.stringify({ values: [[cedula, canScan ? 'true' : 'false']] })
  });
  rowCache.delete('Users');
  return true;
}

async function setWorkerActive(env, workerId, active) {
  const [workerResult, userResult] = await Promise.all([
    sheets(env, `/values/${encodeURIComponent('Workers!A1:G')}`),
    sheets(env, `/values/${encodeURIComponent('Users!A1:N')}`)
  ]);
  const workerRows = workerResult.values || [], userRows = userResult.values || [];
  const workerIndex = workerRows.findIndex((row, index) => index > 0 && row[0] === workerId);
  if (workerIndex < 1) return false;
  const workerSheetRow = workerIndex + 1, flag = active ? 'true' : 'false';
  await sheets(env, `/values/${encodeURIComponent(`Workers!G${workerSheetRow}:G${workerSheetRow}`)}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [[flag]] }) });
  const userIndex = userRows.findIndex((row, index) => index > 0 && row[0] === workerId);
  if (userIndex > 0) {
    const userSheetRow = userIndex + 1;
    await sheets(env, `/values/${encodeURIComponent(`Users!J${userSheetRow}:J${userSheetRow}`)}?valueInputOption=RAW`, { method: 'PUT', body: JSON.stringify({ values: [[flag]] }) });
  }
  rowCache.delete('Workers'); rowCache.delete('Users');
  return true;
}

async function makeSession(user, env) {
  const payload = b64(utf8(JSON.stringify({ sub: user.id, entityId: user.entityId, name: user.name, email: user.email, cedula: user.cedula, role: user.role, canScan: user.role === 'admin' || user.canScan === 'true', exp: Date.now() + 12 * 60 * 60 * 1000 })));
  const key = await hmacKey(env.SESSION_SECRET);
  return `${payload}.${b64(await crypto.subtle.sign('HMAC', key, utf8(payload)))}`;
}
async function currentUser(request, env) {
  const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const key = await hmacKey(env.SESSION_SECRET);
  const sigBytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - signature.length % 4) % 4)), c => c.charCodeAt(0));
  const valid = await crypto.subtle.verify('HMAC', key, sigBytes, utf8(payload));
  if (!valid) return null;
  const normalized = payload.replace(/-/g, '+').replace(/_/g, '/');
  const parsed = JSON.parse(atob(normalized + '='.repeat((4 - normalized.length % 4) % 4)));
  return parsed.exp > Date.now() ? parsed : null;
}
function decodeB64(value) { const v = value.replace(/-/g, '+').replace(/_/g, '/'); return JSON.parse(atob(v + '='.repeat((4 - v.length % 4) % 4))); }

async function api(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  try {
    await requireSheets(env);
    if (request.method === 'GET' && path === 'health') {
      const users = await rows(env, 'Users');
      const entities = await rows(env, 'Entities');
      const activeUsers = users.filter(u => u.active !== 'false');
      const activeEntities = entities.filter(entity => entity.id && entity.name);
      return json({ ok: true, setupAvailable: activeUsers.length === 0, registrationAvailable: activeUsers.length > 0 && activeEntities.length === 1 });
    }
    if (request.method === 'POST' && path === 'setup') {
      if (!env.BOOTSTRAP_SETUP_KEY) return fail('Falta configurar BOOTSTRAP_SETUP_KEY en Cloudflare.', 500);
      const [users, body] = await Promise.all([rows(env, 'Users'), request.json()]);
      if (users.some(u => u.active !== 'false')) return fail('La configuración inicial ya fue completada.', 409);
      if (String(body.setupKey || '') !== env.BOOTSTRAP_SETUP_KEY) return fail('La clave inicial no es correcta.', 403);
      const name = String(body.name || '').trim();
      const entityName = String(body.entityName || '').trim();
      const cedula = normalizeCedula(body.cedula);
      const password = String(body.password || '');
      if (!name || !entityName || !cedula || password.length < 10) return fail('Completa los datos. La contraseña debe tener al menos 10 caracteres.');
      await ensureUserColumns(env);
      const entityId = id();
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const user = { id: id(), entityId, entityName, name, email: '', passwordHash: await digestPassword(password, salt), salt, role: 'admin', createdAt: new Date().toISOString(), active: 'true', cedula, canScan: 'true' };
      await ensureEntityScheduleColumns(env);
      await append(env, 'Entities', { id: entityId, name: entityName, createdAt: new Date().toISOString(), ...defaultReminderSettings() });
      await append(env, 'Users', user);
      return json({ token: await makeSession(user, env), user: { name, email: '', cedula, role: 'admin', canScan: true, entityName } }, 201);
    }
    if (request.method === 'POST' && path === 'password-reset-requests') {
      const body = await request.json();
      const cedula = normalizeCedula(body.cedula);
      if (!cedula) return fail('Escribe tu número de cédula.');
      const account = (await rows(env, 'Users')).find(item => item.active !== 'false' && normalizeCedula(item.cedula) === cedula);
      if (account && account.resetRequestStatus !== 'pending') await requestPasswordReset(env, account.id);
      return json({ ok: true, message: 'Si encontramos una cuenta con esa cédula, se envió la solicitud al administrador.' });
    }
    if (request.method === 'POST' && path === 'recover-admin-password') {
      const body = await request.json();
      if (!env.BOOTSTRAP_SETUP_KEY) return fail('La recuperación del administrador no está configurada en Cloudflare.', 500);
      if (String(body.recoveryKey || '') !== env.BOOTSTRAP_SETUP_KEY) return fail('La clave inicial de recuperación no es correcta.', 403);
      const cedula = normalizeCedula(body.cedula);
      const password = String(body.password || '');
      if (!cedula || password.length < 10) return fail('Escribe la cédula administrativa y una contraseña de al menos 10 caracteres.');
      const admin = (await rows(env, 'Users')).find(item => item.active !== 'false' && item.role === 'admin' && normalizeCedula(item.cedula) === cedula);
      if (!admin) return fail('No encontramos una cuenta administradora activa con esa cédula.', 404);
      if (!await updateUserPassword(env, admin.id, password)) return fail('No se pudo actualizar la contraseña.', 500);
      return json({ ok: true });
    }
    if (request.method === 'POST' && path === 'register') {
      const body = await request.json();
      const name = String(body.name || '').trim();
      const cedula = normalizeCedula(body.cedula);
      const password = String(body.password || '');
      if (!name || !cedula || password.length < 10) return fail('Completa los datos. La contraseña debe tener al menos 10 caracteres.');
      const [users, workers, entities] = await Promise.all([rows(env, 'Users'), rows(env, 'Workers'), rows(env, 'Entities')]);
      const activeEntities = entities.filter(item => item.id && item.name);
      if (activeEntities.length !== 1) return fail('La entidad debe estar configurada antes de permitir el registro. Contacta al administrador.', 409);
      const entity = activeEntities[0];
      await ensureUserColumns(env);
      if (users.some(item => normalizeCedula(item.cedula) === cedula && item.active !== 'false')) return fail('Ya existe una cuenta con esa cédula.', 409);
      const existingWorker = workers.find(item => item.entityId === entity.id && item.cedula === cedula && item.active !== 'false');
      if (existingWorker && users.some(item => item.id === existingWorker.id && item.active !== 'false')) return fail('Ya existe una cuenta activa con esa cédula.', 409);
      const userId = existingWorker?.id || id();
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const worker = existingWorker || { id: userId, entityId: entity.id, name, cedula, qrToken: id(), createdAt: new Date().toISOString(), active: 'true' };
      const user = { id: userId, entityId: entity.id, entityName: entity.name, name: worker.name, email: '', passwordHash: await digestPassword(password, salt), salt, role: 'worker', createdAt: new Date().toISOString(), active: 'true', cedula, canScan: 'false' };
      if (!existingWorker) await append(env, 'Workers', worker);
      await append(env, 'Users', user);
      return json({ token: await makeSession(user, env), user: { name: user.name, email: '', cedula, role: 'worker', canScan: false, entityName: entity.name } }, 201);
    }
    if (request.method === 'POST' && path === 'login') {
      const body = await request.json();
      const identifier = String(body.cedula || body.identifier || '').trim();
      const cedula = normalizeCedula(identifier);
      if (!cedula) return fail('Escribe tu número de cédula.', 400);
      const [users, workers] = await Promise.all([rows(env, 'Users'), rows(env, 'Workers')]);
      const user = users.find(item => item.active !== 'false' && (
        normalizeCedula(item.cedula) === cedula ||
        (!item.cedula && workers.some(worker => worker.id === item.id && normalizeCedula(worker.cedula) === cedula)) ||
        (!item.cedula && identifier.includes('@') && String(item.email || '').toLowerCase() === identifier.toLowerCase())
      ));
      if (!user || await digestPassword(String(body.password || ''), user.salt) !== user.passwordHash) return fail('Cédula o contraseña incorrectas.', 401);
      const worker = user.role === 'worker' ? workers.find(item => item.id === user.id) : null;
      const signedUser = worker && !user.cedula ? { ...user, cedula: worker.cedula } : user;
      return json({ token: await makeSession(signedUser, env), user: { name: user.name, email: user.email, cedula: signedUser.cedula || '', role: user.role, canScan: user.role === 'admin' || user.canScan === 'true', entityName: user.entityName } });
    }
    const session = await currentUser(request, env);
    if (!session) return fail('Inicia sesión para continuar.', 401);
    const account = (await rows(env, 'Users')).find(item => item.id === session.sub && item.entityId === session.entityId && item.active !== 'false');
    if (!account) return fail('La cuenta ya no está activa. Inicia sesión nuevamente.', 401);
    const user = { ...session, name: account.name, email: account.email, cedula: account.cedula || session.cedula || '', role: account.role, canScan: account.role === 'admin' || account.canScan === 'true', entityName: account.entityName };
    if (request.method === 'GET' && path === 'me') return json({ id: user.sub, name: user.name, email: user.email, cedula: user.cedula, role: user.role, canScan: user.canScan, entityName: user.entityName });
    if (request.method === 'GET' && path === 'my-qr') {
      if (user.role === 'worker' && user.canScan) return fail('Esta cuenta está configurada para escanear y no tiene acceso a Mi QR ni a Mis registros.', 403);
      const worker = (await rows(env, 'Workers')).find(item => item.entityId === user.entityId && item.active !== 'false' && (item.id === user.sub || (user.cedula && normalizeCedula(item.cedula) === normalizeCedula(user.cedula))));
      if (!worker) return fail('No encontramos un QR asociado a tu cuenta.', 404);
      const events = (await rows(env, 'Events')).filter(item => item.entityId === user.entityId);
      const workerEvents = events.filter(item => item.workerId === worker.id || normalizeCedula(item.cedula) === normalizeCedula(worker.cedula)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
      const latest = workerEvents.at(-1);
      return json({ token: worker.qrToken, name: worker.name, cedula: worker.cedula, attendance: personalAttendance(events, worker), latestEvent: latest ? { id: latest.id || `${latest.type}:${latest.occurredAt}`, type: latest.type, occurredAt: latest.occurredAt } : null, reminderSettings: await getEntityReminderSettings(env, user.entityId) });
    }
    if (request.method === 'GET' && path === 'scanner/activity' && user.role === 'worker' && user.canScan) {
      const events = (await rows(env, 'Events')).filter(event => event.entityId === user.entityId)
        .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        .slice(0, 12)
        .map(({ workerName, cedula, type, occurredAt, operatorName }) => ({ workerName, cedula, type, occurredAt, operatorName }));
      return json({ events });
    }
    if (user.role !== 'admin' && path !== 'my-qr' && path !== 'me' && !(user.canScan && request.method === 'POST' && path === 'scan')) return fail('Tu cuenta solo permite consultar su QR personal.', 403);
    if (user.role !== 'admin' && (path === 'users' || path.startsWith('users/') || path === 'workers' || path.startsWith('workers/') || path === 'events' || path === 'export')) return fail('Solo el administrador puede consultar o cambiar esta información.', 403);

    if (request.method === 'GET' && path === 'password-reset-requests' && user.role === 'admin') {
      const requests = (await rows(env, 'Users')).filter(item => item.entityId === user.entityId && item.active !== 'false' && item.resetRequestStatus === 'pending').map(item => ({ id: item.id, name: item.name, cedula: item.cedula || '', requestedAt: item.resetRequestedAt || '' })).sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
      return json({ requests });
    }
    if (request.method === 'GET' && path === 'reminder-settings' && user.role === 'admin') {
      return json(await getEntityReminderSettings(env, user.entityId));
    }
    if (request.method === 'PUT' && path === 'reminder-settings' && user.role === 'admin') {
      const body = await request.json();
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para cambiar el horario.', 403);
      const settings = {
        startTime: String(body.startTime || ''),
        mondayEndTime: String(body.mondayEndTime || ''),
        weekdayEndTime: String(body.weekdayEndTime || ''),
        saturdayEnabled: body.saturdayEnabled === true,
        saturdayStartTime: String(body.saturdayStartTime || ''),
        saturdayEndTime: String(body.saturdayEndTime || ''),
        remindersEnabled: body.remindersEnabled === true,
        reminderDelayMinutes: 15
      };
      const validTime = value => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (![settings.startTime, settings.mondayEndTime, settings.weekdayEndTime, settings.saturdayStartTime, settings.saturdayEndTime].every(validTime)) return fail('Completa todas las horas en formato válido.');
      if (settings.mondayEndTime <= settings.startTime || settings.weekdayEndTime <= settings.startTime || (settings.saturdayEnabled && settings.saturdayEndTime <= settings.saturdayStartTime)) return fail('La hora final debe ser posterior a la hora inicial.');
      if (!await saveEntityReminderSettings(env, user.entityId, settings)) return fail('No se pudo guardar el horario de la empresa.', 500);
      return json(settings);
    }
    if (request.method === 'GET' && path === 'dashboard' && user.role === 'admin') {
      const [workers, events, users] = await Promise.all([rows(env, 'Workers'), rows(env, 'Events'), rows(env, 'Users')]);
      const activeUsers = users.filter(item => item.entityId === user.entityId && item.active !== 'false');
      const admins = activeUsers.filter(item => item.role === 'admin');
      const isAdminWorker = item => admins.some(admin => admin.id === item.id || (admin.cedula && normalizeCedula(admin.cedula) === normalizeCedula(item.cedula)));
      const allWorkers = workers.filter(item => item.entityId === user.entityId && !isAdminWorker(item));
      const activeWorkers = allWorkers.filter(item => item.active !== 'false');
      const adminWorkerIds = new Set(workers.filter(isAdminWorker).map(item => item.id));
      const ownEvents = events.filter(item => item.entityId === user.entityId && !adminWorkerIds.has(item.workerId));
      const scannerWorkerIds = new Set(activeUsers.filter(account => account.role === 'worker' && account.canScan === 'true').map(account => account.id));
      const attendanceWorkers = activeWorkers.filter(worker => !scannerWorkerIds.has(worker.id));
      const attendanceEvents = ownEvents.filter(event => !scannerWorkerIds.has(event.workerId));
      const adminIds = new Set(admins.map(item => item.id));
      const displayEvents = ownEvents.map(item => adminIds.has(item.operatorId) ? { ...item, operatorName: 'Administrador' } : item);
      return json({
        workers: allWorkers.map(({ qrToken, ...worker }) => ({ ...worker, hasAccount: users.some(account => account.id === worker.id) })),
        events: displayEvents.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)),
        report: attendanceReport(attendanceWorkers, attendanceEvents),
        users: activeUsers.map(({ id, name, role, createdAt, cedula, canScan, resetRequestedAt, resetRequestStatus }) => ({ id, name, role, createdAt, cedula: cedula || '', canScan: role === 'admin' || canScan === 'true', resetRequestedAt: resetRequestedAt || '', resetRequestStatus: resetRequestStatus || '' }))
      });
    }

    if (request.method === 'DELETE' && path.startsWith('attendance/') && user.role === 'admin') {
      const [, workerId, date] = path.split('/');
      if (!workerId || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return fail('El trabajador o la fecha no son válidos.');
      const body = await request.json().catch(() => ({}));
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para eliminar el registro.', 403);
      const worker = (await rows(env, 'Workers')).find(item => item.id === workerId && item.entityId === user.entityId);
      if (!worker) return fail('No se encontró el trabajador.', 404);
      const sheet = await sheets(env, `/values/${encodeURIComponent('Events!A1:J')}`);
      const values = sheet.values || [];
      const indexes = [];
      for (let index = 1; index < values.length; index++) {
        const row = values[index] || [];
        const rowDate = row[9] || (row[7] ? localDate(new Date(row[7])) : '');
        if (row[0] && row[1] === user.entityId && row[2] === workerId && rowDate === date) indexes.push(index + 1);
      }
      if (!indexes.length) return fail('No hay registros para eliminar en esa fecha.', 404);
      for (const rowNumber of indexes) {
        await sheets(env, `/values/${encodeURIComponent(`Events!A${rowNumber}:J${rowNumber}`)}:clear`, { method: 'POST', body: '{}' });
      }
      rowCache.delete('Events');
      return json({ ok: true, deleted: indexes.length });
    }
    if (request.method === 'GET' && path === 'workers') {
      const [list, users] = await Promise.all([rows(env, 'Workers'), rows(env, 'Users')]);
      const admins = users.filter(item => item.entityId === user.entityId && item.active !== 'false' && item.role === 'admin');
      return json(list.filter(w => w.entityId === user.entityId && w.active !== 'false' && !admins.some(admin => admin.id === w.id || (admin.cedula && normalizeCedula(admin.cedula) === normalizeCedula(w.cedula)))).map(({ qrToken, ...worker }) => worker));
    }
    if (request.method === 'POST' && path === 'workers') {
      const body = await request.json();
      const name = String(body.name || '').trim(), cedula = normalizeCedula(body.cedula), password = String(body.password || '');
      if (!name || !cedula || password.length < 10) return fail('Completa nombre y cédula. La contraseña del usuario debe tener al menos 10 caracteres.');
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para agregar trabajadores.', 403);
      const [list, users] = await Promise.all([rows(env, 'Workers'), rows(env, 'Users')]);
      if (list.some(w => w.entityId === user.entityId && normalizeCedula(w.cedula) === cedula && w.active !== 'false') || users.some(account => account.entityId === user.entityId && normalizeCedula(account.cedula) === cedula && account.active !== 'false')) return fail('Ya existe una cuenta activa con esa cédula.', 409);
      const workerId = id(), salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const worker = { id: workerId, entityId: user.entityId, name, cedula, qrToken: id(), createdAt: new Date().toISOString(), active: 'true' };
      const account = { id: workerId, entityId: user.entityId, entityName: user.entityName, name, email: '', passwordHash: await digestPassword(password, salt), salt, role: 'worker', createdAt: new Date().toISOString(), active: 'true', cedula, canScan: 'false', resetRequestedAt: '', resetRequestStatus: '' };
      await append(env, 'Workers', worker);
      await append(env, 'Users', account);
      return json({ id: worker.id, name, cedula, active: true, qrToken: worker.qrToken }, 201);
    }
    if (request.method === 'POST' && path.startsWith('workers/') && path.endsWith('/account') && user.role === 'admin') {
      const workerId = path.split('/')[1], body = await request.json();
      const password = String(body.password || '');
      if (password.length < 10) return fail('La contraseña inicial debe tener al menos 10 caracteres.');
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para crear el acceso.', 403);
      const worker = (await rows(env, 'Workers')).find(item => item.id === workerId && item.entityId === user.entityId && item.active !== 'false');
      if (!worker) return fail('Solo puedes crear acceso para un trabajador activo.', 404);
      if ((await rows(env, 'Users')).some(account => account.id === workerId)) return fail('Este trabajador ya tiene una cuenta. Usa la opción de restablecer contraseña.', 409);
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const account = { id: worker.id, entityId: worker.entityId, entityName: user.entityName, name: worker.name, email: '', passwordHash: await digestPassword(password, salt), salt, role: 'worker', createdAt: new Date().toISOString(), active: 'true', cedula: worker.cedula, canScan: 'false', resetRequestedAt: '', resetRequestStatus: '' };
      await append(env, 'Users', account);
      rowCache.delete('Users');
      return json({ id: worker.id, hasAccount: true }, 201);
    }
    if (request.method === 'PUT' && path.startsWith('workers/') && path.endsWith('/status') && user.role === 'admin') {
      const workerId = path.split('/')[1];
      const body = await request.json();
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para cambiar el estado.', 403);
      if (typeof body.active !== 'boolean') return fail('Indica si la cuenta debe quedar activa o inactiva.');
      const worker = (await rows(env, 'Workers')).find(item => item.id === workerId && item.entityId === user.entityId);
      if (!worker) return fail('No se encontró el trabajador.', 404);
      const changed = await setWorkerActive(env, workerId, body.active);
      return changed ? json({ id: workerId, active: body.active }) : fail('No se pudo actualizar el estado del trabajador.', 500);
    }
    if (request.method === 'GET' && path.startsWith('workers/') && path.endsWith('/qr')) {
      const workerId = path.split('/')[1];
      const worker = (await rows(env, 'Workers')).find(w => w.id === workerId && w.entityId === user.entityId && w.active !== 'false');
      return worker ? json({ token: worker.qrToken, name: worker.name, cedula: worker.cedula }) : fail('No se encontró la persona.', 404);
    }
    if (request.method === 'DELETE' && path.startsWith('users/') && path.endsWith('/account') && user.role === 'admin') {
      const targetId = path.split('/')[1], body = await request.json().catch(() => ({}));
      if (!targetId || targetId === user.sub) return fail('No puedes eliminar tu propia cuenta de administrador.', 403);
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para eliminar la cuenta.', 403);
      const accounts = await rows(env, 'Users');
      const target = accounts.find(item => item.id === targetId && item.entityId === user.entityId && item.active !== 'false');
      if (!target) return fail('No encontramos esa cuenta activa.', 404);
      if (target.role !== 'worker') return fail('Solo se pueden eliminar cuentas de trabajadores desde aquí.', 403);
      await setWorkerActive(env, targetId, false);
      const sheet = await sheets(env, `/values/${encodeURIComponent('Users!A1:N')}`);
      const values = sheet.values || [];
      const rowIndex = values.findIndex((row, index) => index > 0 && row[0] === targetId);
      if (rowIndex > 0) await sheets(env, `/values/${encodeURIComponent(`Users!A${rowIndex + 1}:N${rowIndex + 1}`)}:clear`, { method: 'POST', body: '{}' });
      rowCache.delete('Users'); rowCache.delete('Workers');
      return json({ ok: true, id: targetId });
    }
    if (request.method === 'GET' && path === 'users') {
      return json((await rows(env, 'Users')).filter(u => u.entityId === user.entityId && u.active !== 'false').map(({ id, name, role, createdAt, cedula, canScan, resetRequestedAt, resetRequestStatus }) => ({ id, name, role, createdAt, cedula: cedula || '', canScan: role === 'admin' || canScan === 'true', resetRequestedAt: resetRequestedAt || '', resetRequestStatus: resetRequestStatus || '' })));
    }
    if (request.method === 'PUT' && path.startsWith('users/') && path.endsWith('/access')) {
      const targetId = path.split('/')[1];
      const body = await request.json();
      const cedula = normalizeCedula(body.cedula);
      const canScan = body.canScan === true;
      if (!cedula) return fail('La cédula es obligatoria.');
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña del administrador para cambiar estos permisos.', 403);
      const users = await rows(env, 'Users');
      const target = users.find(item => item.id === targetId && item.entityId === user.entityId && item.active !== 'false');
      if (!target) return fail('No encontramos ese usuario activo.', 404);
      if (users.some(item => item.id !== targetId && item.entityId === user.entityId && item.active !== 'false' && normalizeCedula(item.cedula) === cedula)) return fail('Esa cédula ya está asignada a otra cuenta.', 409);
      if (!await updateUserAccess(env, targetId, cedula, target.role === 'admin' || canScan)) return fail('No se pudo guardar el acceso del usuario.', 500);
      return json({ ok: true, cedula, canScan: target.role === 'admin' || canScan });
    }
    if (request.method === 'PUT' && path.startsWith('users/') && path.endsWith('/password')) {
      const targetId = path.split('/')[1];
      const body = await request.json();
      const password = String(body.newPassword || '');
      if (password.length < 10) return fail('La nueva contraseña debe tener al menos 10 caracteres.');
      if (!await verifyAdminPassword(env, user, body.adminPassword)) return fail('Confirma la contraseña actual del administrador.', 403);
      const target = (await rows(env, 'Users')).find(item => item.id === targetId && item.entityId === user.entityId && item.active !== 'false');
      if (!target) return fail('No encontramos esa cuenta activa.', 404);
      if (!await updateUserPassword(env, targetId, password)) return fail('No se pudo cambiar la contraseña.', 500);
      return json({ ok: true });
    }
    if (request.method === 'POST' && path === 'users') {
      return fail('Las personas crean su propia cuenta desde “Crear mi cuenta de trabajador”.', 410);
    }
    if (request.method === 'GET' && path === 'events') {
      const [list, workers, users] = await Promise.all([rows(env, 'Events'), rows(env, 'Workers'), rows(env, 'Users')]);
      const admins = users.filter(item => item.entityId === user.entityId && item.active !== 'false' && item.role === 'admin');
      const adminIds = new Set(admins.map(item => item.id));
      const adminWorkerIds = new Set(workers.filter(item => item.entityId === user.entityId && admins.some(admin => admin.id === item.id || (admin.cedula && normalizeCedula(admin.cedula) === normalizeCedula(item.cedula)))).map(item => item.id));
      return json(list.filter(e => e.entityId === user.entityId && !adminWorkerIds.has(e.workerId)).map(e => adminIds.has(e.operatorId) ? { ...e, operatorName: 'Administrador' } : e).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)));
    }
    if (request.method === 'POST' && path === 'scan') {
      const body = await request.json(), qrToken = String(body.token || '').trim();
      if (!qrToken) return fail('Escanea un QR válido.');
      const worker = (await rows(env, 'Workers')).find(w => w.entityId === user.entityId && w.qrToken === qrToken && w.active !== 'false');
      if (!worker) return fail('El QR no pertenece a una persona activa de esta entidad.', 404);
      const date = localDate();
      return withScanLock(`${user.entityId}|${worker.id}|${date}`, async () => {
        const today = (await rows(env, 'Events', true)).filter(event => event.entityId === user.entityId && event.workerId === worker.id && event.localDate === date).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
        if (today.length >= 2) return fail('Esta persona ya tiene entrada y salida registradas hoy.', 409);
        let type;
        if (today.length === 0) type = 'entrada';
        else if (today.length === 1 && today[0].type === 'entrada') {
          const elapsed = Date.now() - Date.parse(today[0].occurredAt);
          if (elapsed < MIN_EXIT_DELAY_MS) {
            const remainingMinutes = Math.ceil((MIN_EXIT_DELAY_MS - elapsed) / 60_000);
            return fail(`La salida se habilita después de 1 hora. Faltan aproximadamente ${remainingMinutes} minutos.`, 409);
          }
          type = 'salida';
        } else return fail('Ya existe un registro de entrada para hoy; no se puede guardar otra entrada.', 409);
        const event = { id: id(), entityId: user.entityId, workerId: worker.id, workerName: worker.name, cedula: worker.cedula, type, occurredAt: new Date().toISOString(), operatorId: user.sub, operatorName: user.role === 'admin' ? 'Administrador' : user.name, localDate: date };
        await append(env, 'Events', event);
        return json(event, 201);
      });
    }
    if (request.method === 'GET' && path === 'export') {
      const [workers, events] = await Promise.all([rows(env, 'Workers'), rows(env, 'Events')]);
      const admins = (await rows(env, 'Users')).filter(item => item.entityId === user.entityId && item.active !== 'false' && item.role === 'admin');
      const isAdminWorker = item => admins.some(admin => admin.id === item.id || (admin.cedula && normalizeCedula(admin.cedula) === normalizeCedula(item.cedula)));
      const activeWorkers = workers.filter(w => w.entityId === user.entityId && w.active !== 'false' && !isAdminWorker(w));
      const adminWorkerIds = new Set(workers.filter(isAdminWorker).map(item => item.id));
      const ownEvents = events.filter(e => e.entityId === user.entityId && !adminWorkerIds.has(e.workerId));
      return json(attendanceReport(activeWorkers, ownEvents));
    }
    return fail('Ruta no encontrada.', 404);
  } catch (error) {
    return fail(error.message || 'Ocurrió un error inesperado.', 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return api(request, env);
    return env.ASSETS.fetch(request);
  }
};

