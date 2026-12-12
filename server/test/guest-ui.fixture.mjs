// Local-only Bevsoft redirect fixture. Never point this at a production database.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pool } from '../src/db.ts';
if (process.env.PB_GUEST_TEST_DB !== '1' || (await pool.query('SELECT current_database() AS name')).rows[0].name !== 'pb_guest_test') {
  throw new Error('Use the disposable pb_guest_test database');
}
const frontend = 'http://127.0.0.1:18001';
const sessions = new Map();
const auth = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1:18440');
  if (url.pathname === '/api/auth/get-session') {
    const token = req.headers.cookie?.split(';').map(p => p.trim()).find(p => p.startsWith('better-auth.session_token='))?.slice('better-auth.session_token='.length);
    const userId = sessions.get(token);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(userId ? { session: { userId, expiresAt: '2099-01-01T00:00:00Z' }, user: { id: userId } } : null));
  } else if (['/login', '/signup'].includes(url.pathname) && url.searchParams.get('callbackURL') === frontend + '/') {
    const token = randomUUID(); sessions.set(token, token);
    res.writeHead(302, { 'Set-Cookie': `better-auth.session_token=${token}; Path=/; HttpOnly; SameSite=Lax`, Location: frontend + '/' }); res.end();
  } else { res.writeHead(404); res.end(); }
});
await new Promise(resolve => auth.listen(18440, '127.0.0.1', resolve));
await import('../src/main.ts');
process.on('SIGTERM', () => auth.close());
