// Serveur statistiques multi-jeux, sans dépendance (Node 24 : node:http + node:sqlite).
//   GET  /            tableau de bord (fichiers de WEB_DIR)
//   POST /batch/      lots envoyés par un jeu : {"api_key", "batch":[{event, timestamp, properties}]}
//                     la clé désigne le jeu (INGEST_KEYS="ubear:clé1,autrejeu:clé2")
//   GET  /api/games   liste des jeux configurés                      } jeton = DASHBOARD_TOKEN
//   GET  /api/stats   agrégats d'un jeu (?game=ubear&days=30)        }
//   GET  /api/export  événements d'un jeu sur la période, en CSV     }
import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const { INGEST_KEYS = '', DASHBOARD_TOKEN = '', DB_PATH = '/home/node/stats.db', PORT = '8080', WEB_DIR = '/web' } = process.env;

// "jeu:clé" séparés par des virgules -> [[clé, jeu], ...]
const KEYS = INGEST_KEYS.split(',').map((s) => s.trim()).filter(Boolean).map((pair) => {
  const i = pair.indexOf(':');
  return [pair.slice(i + 1).trim(), pair.slice(0, i).trim()];
});
const GAMES = [...new Set(KEYS.map(([, g]) => g))];
const bad = KEYS.find(([k, g]) => !/^[a-z0-9_-]{1,32}$/.test(g) || k.length < 16);
if (!KEYS.length || bad || new Set(KEYS.map(([k]) => k)).size !== KEYS.length || DASHBOARD_TOKEN.length < 16) {
  console.error('INGEST_KEYS="jeu:clé,..." (jeu en a-z 0-9 _ -, clés uniques de 16 caractères min.) et DASHBOARD_TOKEN (16 min.) requis');
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS events (
    id       INTEGER PRIMARY KEY,
    game     TEXT NOT NULL,          -- déduit de la clé d'envoi, jamais du contenu du lot
    uid      TEXT NOT NULL UNIQUE,   -- empreinte de l'événement : un lot renvoyé n'est pas compté deux fois
    ts       TEXT NOT NULL,          -- horodatage de l'appareil (ISO, UTC)
    day      TEXT NOT NULL,          -- AAAA-MM-JJ (UTC)
    event    TEXT NOT NULL,
    install  TEXT NOT NULL,          -- identifiant anonyme de l'installation
    session  TEXT,
    platform TEXT,
    version  TEXT,
    props    TEXT NOT NULL           -- toutes les propriétés (JSON)
  );
  CREATE INDEX IF NOT EXISTS events_day ON events(game, day, event);
  CREATE INDEX IF NOT EXISTS events_event ON events(game, event, day);
  CREATE INDEX IF NOT EXISTS events_install ON events(game, install, day);   -- premier jour de chaque joueur
`);

const insert = db.prepare(`INSERT OR IGNORE INTO events (game, uid, ts, day, event, install, session, platform, version, props)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

const same = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
// Parcourt toutes les clés (temps constant par clé) : la réponse ne révèle pas quelle clé ressemble le plus.
const gameOf = (key) => KEYS.reduce((found, [k, g]) => (same(key, k) ? g : found), null);
const str = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : null);

// Renvoie le code HTTP. 4xx : le jeu jette le lot ; 5xx / réseau : il le renverra.
export function ingest(body) {
  let data;
  try { data = JSON.parse(body); } catch { return 400; }
  const game = data && gameOf(data.api_key ?? '');
  if (!game) return 401;
  if (!Array.isArray(data.batch)) return 400;
  const now = Date.now();
  db.exec('BEGIN');
  try {
    for (const e of data.batch) {
      const p = e?.properties;
      const event = str(e?.event, 64), install = str(p?.distinct_id, 64);
      if (!event || !install || typeof p !== 'object') continue;   // événement abîmé : ignoré, le reste du lot passe
      let t = Date.parse(e.timestamp);
      if (!Number.isFinite(t) || t > now + 86400e3) t = now;        // horloge de l'appareil fausse
      const ts = new Date(t).toISOString();
      const props = JSON.stringify(p);
      const uid = createHash('sha1').update(game + event + ts + props).digest('base64url');
      insert.run(game, uid, ts, ts.slice(0, 10), event, install, str(p.session_id, 64), str(p.platform, 16), str(p.app_version, 32), props);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return 200;
}

const all = (sql, params) => db.prepare(sql).all(params);
const prop = (k) => `json_extract(props, '$.${k}')`;
const fromDay = (days) => new Date(Date.now() - (days - 1) * 86400e3).toISOString().slice(0, 10);
const scope = `game = :game AND day >= :from`;
// Répartition d'un événement selon une propriété (pubs par emplacement, cosmétiques...)
const split = (event, key, p) =>
  all(`SELECT ${prop(key)} AS k, COUNT(*) AS n FROM events WHERE ${scope} AND event = '${event}' GROUP BY k ORDER BY n DESC LIMIT 25`, p);

// Prix affichés par le store ("0,99 €", "$1.99") -> montant brut par devise.
// Les devises ne sont jamais additionnées entre elles.
export function revenue(rows) {
  const byCur = new Map();
  for (const { k, n } of rows) {
    const text = String(k ?? '');
    const amount = parseFloat(text.replace(/[^\d,.]/g, '').replace(',', '.'));
    if (!Number.isFinite(amount)) continue;
    const currency = text.replace(/[\d\s,.  ]/g, '') || '?';
    const r = byCur.get(currency) ?? { currency, gross: 0, n: 0 };
    r.gross += amount * n;
    r.n += n;
    byCur.set(currency, r);
  }
  return [...byCur.values()].map((r) => ({ ...r, gross: Math.round(r.gross * 100) / 100 })).sort((a, b) => b.gross - a.gross);
}

export function stats(game, days) {
  const p = { game, from: fromDay(days) };
  // Nouveaux joueurs par jour, calculé une seule fois (une sous-requête par jour coûtait plusieurs secondes)
  const fresh = all(`SELECT d AS day, COUNT(*) AS n FROM (SELECT MIN(day) AS d FROM events WHERE game = :game GROUP BY install)
                     WHERE d >= :from GROUP BY d`, p);
  const freshBy = new Map(fresh.map((r) => [r.day, r.n]));
  const daily = all(`
      SELECT day, COUNT(DISTINCT install) AS players,
             SUM(event = 'session_start') AS sessions,
             COALESCE(SUM(CASE WHEN event = 'session_end' THEN ${prop('duration_s')} END), 0) AS play_s
      FROM events WHERE ${scope} GROUP BY day ORDER BY day`, p);
  for (const d of daily) d.new_players = freshBy.get(d.day) ?? 0;
  return {
    game,
    from: p.from,
    kpi: db.prepare(`
      SELECT COUNT(DISTINCT install) AS players,
             SUM(event = 'session_start') AS sessions,
             SUM(CASE WHEN event = 'session_end' THEN ${prop('duration_s')} END) AS play_s,
             SUM(event = 'shift_end') AS shifts,
             AVG(CASE WHEN event = 'shift_end' THEN ${prop('duration_s')} END) AS shift_avg_s,
             AVG(CASE WHEN event = 'shift_end' THEN ${prop('quit')} END) AS quit_rate,
             AVG(CASE WHEN event = 'shift_end' THEN ${prop('quota_met')} END) AS quota_rate,
             SUM(event = 'ad_watched') AS ads,
             SUM(event = 'iap_purchase') AS iap,
             SUM(event = 'purchase_cosmetic') AS cosmetics,
             SUM(event = 'purchase_upgrade') AS upgrades,
             SUM(event = 'energy_blocked') AS energy_blocked,
             ${fresh.reduce((t, r) => t + r.n, 0)} AS new_players
      FROM events WHERE ${scope}`).get(p),
    daily,
    // Jour de jeu le plus loin atteint par chaque joueur actif sur la période
    progression: all(`
      SELECT d AS day, COUNT(*) AS players FROM
        (SELECT install, MAX(${prop('player_day')}) AS d FROM events WHERE ${scope} GROUP BY install)
      GROUP BY d ORDER BY d`, p),
    shifts: all(`
      SELECT ${prop('day')} AS day, COUNT(*) AS n, AVG(${prop('duration_s')}) AS avg_s,
             AVG(${prop('deliveries')}) AS deliveries, AVG(${prop('quota_met')}) AS quota_rate, AVG(${prop('quit')}) AS quit_rate
      FROM events WHERE ${scope} AND event = 'shift_end' GROUP BY 1 ORDER BY 1 LIMIT 60`, p),
    ads: split('ad_watched', 'placement', p),
    cosmetics: split('purchase_cosmetic', 'item', p),
    upgrades: split('purchase_upgrade', 'upgrade', p),
    iap: split('iap_purchase', 'sku', p),
    revenue: revenue(split('iap_purchase', 'price', p)),
    tutorial: split('tutorial_done', 'step', p),
    platforms: all(`SELECT platform AS k, COUNT(DISTINCT install) AS n FROM events WHERE ${scope} AND platform IS NOT NULL GROUP BY k ORDER BY n DESC`, p),
    versions: all(`SELECT version AS k, COUNT(DISTINCT install) AS n FROM events WHERE ${scope} AND version IS NOT NULL GROUP BY k ORDER BY n DESC`, p),
  };
}

const csv = (v) => (v == null ? '' : /[",\n\r]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

function exportCsv(res, game, days) {
  const from = fromDay(days);
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${game}-${from}.csv"` });
  res.write('﻿ts,event,install,session,platform,version,props\n');   // BOM : accents corrects dans Excel
  for (const r of db.prepare(`SELECT ts, event, install, session, platform, version, props FROM events WHERE ${scope} ORDER BY id`).iterate({ game, from }))
    res.write([r.ts, r.event, r.install, r.session, r.platform, r.version, r.props].map(csv).join(',') + '\n');
  res.end();
}

const FRONT = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST' && (url.pathname === '/batch/' || url.pathname === '/batch')) {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1 << 20) { json(res, 413, { error: 'too large' }); req.destroy(); }   // 1 Mo : un lot du jeu fait quelques Ko
      else chunks.push(c);
    });
    req.on('end', () => {
      if (res.headersSent) return;
      try {
        const code = ingest(Buffer.concat(chunks).toString('utf8'));
        json(res, code, code === 200 ? { status: 1 } : { error: code });
      } catch (err) {
        console.error(err);
        json(res, 500, { error: 'db' });
      }
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true });
  if (req.method === 'GET' && url.pathname.startsWith('/api/')) {
    if (!same((req.headers.authorization ?? '').replace(/^Bearer /, ''), DASHBOARD_TOKEN)) return json(res, 401, { error: 'token' });
    if (url.pathname === '/api/games') return json(res, 200, GAMES);
    const game = url.searchParams.get('game');
    if (!GAMES.includes(game)) return json(res, 404, { error: 'game' });
    const days = Math.min(Math.max(parseInt(url.searchParams.get('days'), 10) || 30, 1), 3650);
    try {
      if (url.pathname === '/api/stats') return json(res, 200, stats(game, days));
      if (url.pathname === '/api/export') return exportCsv(res, game, days);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) return json(res, 500, { error: 'db' });
      return res.end();
    }
  }
  // Front : liste fermée de fichiers (aucun chemin construit depuis l'URL), relus à chaque requête
  const file = req.method === 'GET' && FRONT[url.pathname];
  if (file) {
    return readFile(path.join(WEB_DIR, file[0]), (err, data) => {
      if (err) return json(res, 404, { error: 'not found' });
      res.writeHead(200, {
        'Content-Type': file[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'",
      });
      res.end(data);
    });
  }
  json(res, 404, { error: 'not found' });
});

if (process.argv[1]?.endsWith('server.mjs')) {
  server.listen(+PORT, () => console.log(`API stats sur :${PORT} (${GAMES.join(', ')})`));
  process.on('SIGTERM', () => server.close(() => { db.close(); process.exit(0); }));
}
