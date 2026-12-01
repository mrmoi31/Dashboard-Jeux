// Tableau de bord multi-jeux : un seul appel /api/stats par jeu et par période, rendu en HTML/SVG sans bibliothèque.
const $ = (id) => document.getElementById(id);
const KEY = 'stats_token', GAME = 'stats_game';
let token = '';
try { token = localStorage.getItem(KEY) || ''; } catch { /* stockage bloqué : jeton redemandé */ }
let last = null;

// Les valeurs viennent des appareils : toujours échappées avant d'entrer dans le HTML.
const esc = (v) => String(v ?? '—').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const int = (n) => (n == null ? '—' : Math.round(n).toLocaleString('fr-FR'));
const pct = (r) => (r == null ? '—' : `${Math.round(r * 100)} %`);
const dur = (s) => {
  if (s == null || !Number.isFinite(s)) return '—';
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  return `${Math.floor(s / 3600)} h ${String(Math.round((s % 3600) / 60)).padStart(2, '0')}`;
};
const money = (v, cur = '€') => `${v.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`;
const dayLabel = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' });

async function api(path) {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) { logout('Jeton refusé.'); throw new Error('401'); }
  if (!res.ok) throw new Error(`Erreur serveur (${res.status})`);
  return res;
}

function logout(msg = '') {
  token = '';
  try { localStorage.removeItem(KEY); } catch {}
  $('app').hidden = true;
  $('login').hidden = false;
  $('login-error').textContent = msg;
  $('token').focus();
}

// Liste des jeux (configurés côté serveur), dernier jeu consulté resélectionné
async function start() {
  $('app').hidden = false;
  try {
    const games = await (await api('/api/games')).json();
    let saved = '';
    try { saved = localStorage.getItem(GAME) || ''; } catch {}
    $('game').innerHTML = games.map((g) => `<option>${esc(g)}</option>`).join('');
    if (games.includes(saved)) $('game').value = saved;
    load();
  } catch (e) {
    if (e.message !== '401') $('status').textContent = e.message;
  }
}

async function load() {
  $('status').textContent = 'Chargement…';
  try { localStorage.setItem(GAME, $('game').value); } catch {}
  try {
    last = await (await api(`/api/stats?game=${encodeURIComponent($('game').value)}&days=${$('range').value}`)).json();
    render(last);
    $('status').textContent = `Depuis le ${dayLabel(last.from)} · jours en UTC · mis à jour à ${new Date().toLocaleTimeString('fr-FR')}`;
  } catch (e) {
    if (e.message !== '401') $('status').textContent = e.message;
  }
}

function render(s) {
  const k = s.kpi;
  const tiles = [
    ['Joueurs actifs', int(k.players)],
    ['Nouveaux joueurs', int(k.new_players)],
    ['Sessions', int(k.sessions)],
    ['Temps de jeu total', dur(k.play_s)],
    ['Temps moyen / joueur', dur(k.players ? k.play_s / k.players : null)],
    ['Journées jouées', int(k.shifts)],
    ['Durée moy. journée', dur(k.shift_avg_s)],
    ['Quota atteint', pct(k.quota_rate)],
    ['Abandons (pause)', pct(k.quit_rate)],
    ['Pubs regardées', int(k.ads)],
    ['Achats in-app', int(k.iap)],
    ['Cosmétiques achetés', int(k.cosmetics)],
    ['Améliorations achetées', int(k.upgrades)],
    ['Bloqués sans énergie', int(k.energy_blocked)],
  ];
  $('kpis').innerHTML = tiles.map(([l, v]) => `<div class="kpi"><div class="label">${l}</div><div class="value">${v}</div></div>`).join('');

  const days = fillDays(s.from, s.daily);
  chart('chart-players', 'Joueurs actifs par jour', days, (d) => d.players, int);
  chart('chart-play', 'Temps de jeu moyen par joueur et par jour', days, (d) => (d.players ? d.play_s / d.players : 0), dur, { nice: niceDur });
  chart('chart-new', 'Nouveaux joueurs par jour', days, (d) => d.new_players, int);

  // Progression : part des joueurs actifs ayant atteint au moins le jour N
  const total = s.progression.reduce((a, r) => a + r.players, 0);
  let left = total;
  const reach = s.progression.filter((r) => r.day != null).map((r) => { const row = { day: r.day, n: left }; left -= r.players; return row; });
  chart('chart-progress', 'Progression : part des joueurs ayant atteint le jour de jeu N', reach, (r) => (total ? r.n / total : 0), pct, {
    nice: () => 1, label: (r) => `J${r.day}`, tip: (r, v) => `Jour ${r.day} : ${pct(v)} (${int(r.n)} joueurs)` });
  renderRevenue();
  table('t-shifts', 'Journées par numéro de jour', s.shifts, [
    ['Jour', (r) => r.day], ['Parties', (r) => int(r.n), 1], ['Durée moy.', (r) => dur(r.avg_s), 1],
    ['Livraisons moy.', (r) => (r.deliveries ?? 0).toFixed(1), 1], ['Quota atteint', (r) => pct(r.quota_rate), 1], ['Abandons', (r) => pct(r.quit_rate), 1]]);
  const split = (id, title, rows, name) => table(id, title, rows, [[name, (r) => r.k], ['Nombre', (r) => int(r.n), 1]]);
  split('t-ads', 'Pubs par emplacement', s.ads, 'Emplacement');
  split('t-iap', 'Achats in-app', s.iap, 'Produit');
  split('t-cosmetics', 'Cosmétiques achetés', s.cosmetics, 'Objet');
  split('t-upgrades', 'Améliorations achetées', s.upgrades, 'Amélioration');
  split('t-tutorial', 'Fin du tutoriel (étape)', s.tutorial, 'Étape');
  split('t-platforms', 'Joueurs par plateforme', s.platforms, 'Plateforme');
  split('t-versions', 'Joueurs par version', s.versions, 'Version');
}

// Pubs imposées en fin de partie = interstitielles ; tous les autres emplacements = récompensées.
const INTERSTITIAL = ['end_shift'];
const RATES = ['ecpm-inter', 'ecpm-reward', 'store-fee'];

function renderRevenue() {
  if (!last) return;
  const [inter, reward, fee] = RATES.map((id) => Math.max(+$(id).value || 0, 0));
  const views = (isInter) => last.ads.filter((a) => INTERSTITIAL.includes(a.k) === isInter).reduce((t, a) => t + a.n, 0);
  const nInter = views(true), nReward = views(false);
  const keep = 1 - Math.min(fee, 100) / 100;
  const rows = [];
  let total = 0;
  for (const r of last.revenue) {
    rows.push([`Achats in-app (${int(r.n)}), brut`, money(r.gross, r.currency)]);
    rows.push([`Achats in-app, net après commission de ${fee} %`, money(r.gross * keep, r.currency)]);
    if (r.currency === '€') total += r.gross * keep;
  }
  const adInter = (nInter * inter) / 1000, adReward = (nReward * reward) / 1000;
  rows.push([`Pubs interstitielles (${int(nInter)} vues)`, money(adInter)], [`Pubs récompensées (${int(nReward)} vues)`, money(adReward)]);
  total += adInter + adReward;
  const other = last.revenue.some((r) => r.currency !== '€');
  $('revenue').innerHTML = `<div class="table-wrap"><table><tbody>
    ${rows.map(([l, v]) => `<tr><td>${esc(l)}</td><td class="n">${esc(v)}</td></tr>`).join('')}
    <tr class="total"><td>Total estimé${other ? ' (en €, hors autres devises)' : ''}</td><td class="n">${esc(money(total))}</td></tr>
    </tbody></table></div>
    <p class="note">Estimation : pubs = vues × eCPM / 1000 (à ajuster selon ta régie) ; achats = prix affiché par le store, taxes comprises.</p>`;
  try { localStorage.setItem('stats_rates', JSON.stringify(RATES.map((id) => $(id).value))); } catch {}
}

// Jours sans activité affichés à zéro
function fillDays(from, rows) {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  const end = new Date().toISOString().slice(0, 10);
  for (let t = Date.parse(from + 'T00:00:00Z'); ; t += 86400e3) {
    const d = new Date(t).toISOString().slice(0, 10);
    out.push(byDay.get(d) || { day: d, players: 0, sessions: 0, play_s: 0, new_players: 0 });
    if (d >= end) break;
  }
  return out;
}

function table(id, title, rows, cols) {
  const head = cols.map(([l, , n]) => `<th${n ? ' class="n"' : ''}>${esc(l)}</th>`).join('');
  const body = rows.length
    ? rows.map((r) => `<tr>${cols.map(([, f, n]) => `<td${n ? ' class="n"' : ''}>${esc(f(r))}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${cols.length}" class="empty">Aucune donnée</td></tr>`;
  $(id).innerHTML = `<h2>${esc(title)}</h2><div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

// Barres verticales, une seule série : pas de légende, le titre la nomme. Table de données en dessous.
// opt.label : étiquette d'une barre (date par défaut) ; opt.nice : haut de l'axe ; opt.tip : texte au survol.
function chart(id, title, rows, get, fmt, opt = {}) {
  const el = $(id);
  const label = opt.label ?? ((r) => dayLabel(r.day));
  const tipText = opt.tip ?? ((r, v) => `${label(r)} : ${fmt(v)}`);
  if (!rows.length) { el.innerHTML = `<h2>${esc(title)}</h2><p class="empty">Aucune donnée</p>`; return; }
  const W = Math.max(el.clientWidth - 28, 280), H = 200, L = 52, B = 22, T = 8;
  const vals = rows.map(get);
  const max = (opt.nice ?? niceCount)(Math.max(...vals, 0));
  const step = (W - L) / rows.length, gap = rows.length > 1 ? Math.min(2, step / 3) : 0, bw = Math.max(step - gap, 1);
  const y = (v) => T + (H - T - B) * (1 - v / max);
  let svg = '';
  for (const g of [0, 0.5, 1]) {
    svg += `<line class="grid-line" x1="${L}" x2="${W}" y1="${y(max * g)}" y2="${y(max * g)}"/>`;
    svg += `<text x="${L - 6}" y="${y(max * g) + 4}" text-anchor="end">${esc(fmt(max * g))}</text>`;
  }
  rows.forEach((r, i) => {
    const x = L + i * step, v = vals[i], top = y(v), h = H - B - top;
    svg += `<rect class="hit" x="${x}" y="${T}" width="${step}" height="${H - B - T}" data-i="${i}"/>`;
    if (h > 0) svg += `<path class="bar" d="${barPath(x, top, bw, h)}"/>`;
  });
  const ticks = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];
  for (const i of ticks)
    svg += `<text x="${L + i * step + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(label(rows[i]))}</text>`;

  const data = rows.map((r, i) => `<tr><td>${esc(label(r))}</td><td class="n">${esc(tipText(r, vals[i]))}</td></tr>`).join('');
  el.innerHTML = `<h2>${esc(title)}</h2>
    <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">${svg}</svg>
    <details><summary>Voir les données</summary><div class="table-wrap"><table><tbody>${data}</tbody></table></div></details>`;

  const tip = $('tip');
  el.querySelectorAll('.hit').forEach((hit) => {
    hit.addEventListener('mousemove', (e) => {
      const i = +hit.dataset.i;
      tip.textContent = tipText(rows[i], vals[i]);
      tip.hidden = false;
      tip.style.left = `${Math.min(e.clientX + 12, innerWidth - tip.offsetWidth - 8)}px`;
      tip.style.top = `${e.clientY - 34}px`;
    });
    hit.addEventListener('mouseleave', () => { tip.hidden = true; });
  });
}

// Coins arrondis en haut seulement : la barre reste posée sur la ligne de base
function barPath(x, y, w, h) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// Haut d'axe dont la moitié (ligne du milieu) reste un nombre rond : 2, 4, 10, 20, 40, 100...
function niceCount(v) {
  for (let p = 1; ; p *= 10) for (const m of [2, 4, 10]) if (m * p >= v) return m * p;
}

// Même principe en durées : 1 min, 2 min, 4 min, 10 min, 20 min, 30 min, 40 min, 1 h, 2 h, 4 h...
function niceDur(v) {
  const steps = [60, 120, 240, 600, 1200, 1800, 2400, 3600, 7200, 14400, 28800, 86400];
  return steps.find((s) => s >= v) ?? Math.ceil(v / 86400) * 86400;
}

$('login').addEventListener('submit', (e) => {
  e.preventDefault();
  token = $('token').value.trim();
  try { localStorage.setItem(KEY, token); } catch {}
  $('login').hidden = true;
  start();
});
$('logout').addEventListener('click', () => logout());
$('range').addEventListener('change', load);
$('game').addEventListener('change', load);
try { (JSON.parse(localStorage.getItem('stats_rates')) || []).forEach((v, i) => { $(RATES[i]).value = v; }); } catch {}
RATES.forEach((id) => $(id).addEventListener('input', renderRevenue));
$('export').addEventListener('click', async () => {
  try {
    const game = $('game').value;
    const blob = await (await api(`/api/export?game=${encodeURIComponent(game)}&days=${$('range').value}`)).blob();
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `${game}-${$('range').value}j.csv` });
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) {
    if (e.message !== '401') $('status').textContent = e.message;
  }
});
let resizeTimer;
addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => last && render(last), 150); });

if (token) start(); else logout();
