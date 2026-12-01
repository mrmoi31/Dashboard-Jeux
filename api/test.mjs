// Vérification rapide : node test.mjs (base temporaire en mémoire)
process.env.INGEST_KEYS = 'ubear:cle-ingest-ubear-1234, autre:cle-ingest-autre-5678';
process.env.DASHBOARD_TOKEN = 'jeton-dashboard-de-test';
process.env.DB_PATH = ':memory:';
const assert = (await import('node:assert')).default;   // non strict : les lignes SQLite n'ont pas de prototype
const { ingest, stats } = await import('./server.mjs');

const now = new Date().toISOString();
const ev = (event, install, props = {}) => ({
  event, timestamp: now,
  properties: { distinct_id: install, session_id: 's-' + install, platform: 'android', app_version: '1.0.0', player_day: 2, ...props },
});
const batch = (events, key) => JSON.stringify({ api_key: key, batch: events });

const events = [
  ev('session_start', 'a'), ev('session_end', 'a', { duration_s: 300 }),
  ev('session_start', 'b'), ev('session_end', 'b', { duration_s: 100 }),
  ev('shift_end', 'a', { day: 1, duration_s: 80, quit: false, quota_met: true, deliveries: 9 }),
  ev('shift_end', 'b', { day: 1, duration_s: 40, quit: true, quota_met: false, deliveries: 2 }),
  ev('ad_watched', 'a', { placement: 'end_shift' }),
  ev('purchase_cosmetic', 'a', { item: 'skin_panda', text: 'guillemet" é' }),
  { event: '', properties: {} },                          // abîmé : ignoré
];

assert.strictEqual(ingest(batch(events, 'mauvaise-cle')), 401);
assert.strictEqual(ingest('pas du json'), 400);
assert.strictEqual(ingest(batch(events, 'cle-ingest-ubear-1234')), 200);
assert.strictEqual(ingest(batch(events, 'cle-ingest-ubear-1234')), 200);   // lot renvoyé : pas de doublon
assert.strictEqual(ingest(batch([ev('session_start', 'z')], 'cle-ingest-autre-5678')), 200);

const s = stats('ubear', 30);
assert.strictEqual(s.kpi.players, 2);                    // le joueur de "autre" n'est pas compté
assert.strictEqual(s.kpi.new_players, 2);
assert.strictEqual(s.kpi.sessions, 2);
assert.strictEqual(s.kpi.play_s, 400);
assert.strictEqual(s.kpi.shifts, 2);
assert.strictEqual(s.kpi.quit_rate, 0.5);
assert.strictEqual(s.kpi.ads, 1);
assert.deepEqual(s.cosmetics, [{ k: 'skin_panda', n: 1 }]);
assert.strictEqual(s.daily.length, 1);
assert.strictEqual(s.daily[0].play_s, 400);
assert.deepEqual(s.progression, [{ day: 2, players: 2 }]);
assert.strictEqual(s.shifts[0].n, 2);

const o = stats('autre', 30);
assert.strictEqual(o.kpi.players, 1);
assert.strictEqual(o.kpi.sessions, 1);
assert.strictEqual(o.kpi.ads, 0);
const { revenue } = await import('./server.mjs');
assert.deepEqual(revenue([{ k: '0,99 €', n: 3 }, { k: '2,99 €', n: 1 }, { k: '$1.99', n: 2 }, { k: null, n: 5 }]),
  [{ currency: '€', gross: 5.96, n: 4 }, { currency: '$', gross: 3.98, n: 2 }]);
console.log('OK');
