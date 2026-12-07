// Worker Cloudflare "spese-conti"
// Riceve le spese registrate dai ragazzi e le mette in attesa su Dropbox,
// nella cartella dell'app: /spese ragazzi/da approvare/
// Non legge né restituisce cifre dei conti: solo i nomi di categorie e capitoli
// del conto Paolo-Daniela, e le spese registrate da chi fa la richiesta.
//
// Segreti da impostare nel Worker (Impostazioni › Variabili e segreti):
//   DBX_REFRESH  chiave Dropbox creata dall'app Conti (pannello del pallino)
//   UTENTI       {"Daniela":"codice","Alessio":"codice",...}
//   NTFY_TOPIC   (facoltativo) argomento ntfy per le notifiche sul telefono
//   TG_TOKEN, TG_CHAT  (facoltativi) bot Telegram, in alternativa a ntfy

const APP_KEY = 'uhoqezmfu92s58m';
const PD_FILE = '/conti paolo-daniela dati.json';
const DIR = '/spese ragazzi';
const STATI = { 'da approvare': 'attesa', 'approvate': 'approvata', 'scartate': 'scartata' };
const APP_URL = 'https://paclandia-coder.github.io/conti/';
const ESCLUSE = new Set(['ini', 'ent', 'gir']); // categorie che i ragazzi non vedono

let tok = null, exp = 0;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
const fail = (msg, status = 400) => json({ ok: false, errore: msg }, status);
// l'intestazione Dropbox-API-Arg accetta solo ASCII
const arg = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

async function token(env) {
  if (tok && Date.now() < exp - 60000) return tok;
  const r = await fetch('https://api.dropboxapi.com/oauth2/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: env.DBX_REFRESH, client_id: APP_KEY }),
  });
  if (!r.ok) throw new Error('Dropbox non autorizza la chiave (' + r.status + ')');
  const j = await r.json();
  tok = j.access_token; exp = Date.now() + j.expires_in * 1000;
  return tok;
}
async function api(env, ep, body) {
  return fetch('https://api.dropboxapi.com/2/' + ep, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await token(env), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function down(env, path) {
  const r = await fetch('https://content.dropboxapi.com/2/files/download', {
    method: 'POST', headers: { Authorization: 'Bearer ' + await token(env), 'Dropbox-API-Arg': arg({ path }) },
  });
  return r.ok ? r.text() : null;
}
async function up(env, path, txt) {
  const r = await fetch('https://content.dropboxapi.com/2/files/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + await token(env), 'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': arg({ path, mode: { '.tag': 'add' }, autorename: true, mute: true }),
    },
    body: txt,
  });
  if (!r.ok) throw new Error('salvataggio su Dropbox non riuscito (' + r.status + ')');
}

function utente(env, b) {
  let U = {};
  try { U = JSON.parse(env.UTENTI || '{}'); } catch (e) { }
  const u = String(b.u || ''), k = String(b.k || '');
  return u && k && Object.prototype.hasOwnProperty.call(U, u) && String(U[u]) === k ? u : null;
}

// categorie e capitoli del conto Paolo-Daniela: solo i nomi, nessuna cifra
async function capitoli(env) {
  const txt = await down(env, PD_FILE);
  if (!txt) throw new Error('file del conto Paolo-Daniela non trovato');
  const d = JSON.parse(txt).dati || {};
  const groups = (d.groups || []).filter(g => !ESCLUSE.has(g[0])).map(g => [g[0], g[1]]);
  const ok = new Set(groups.map(g => g[0]));
  const cats = (d.cats || []).filter(c => ok.has(c.g) && !(c.d > 0)).map(c => ({ id: c.id, n: c.n, g: c.g, s: c.s || '' }));
  return { groups: groups.filter(g => cats.some(c => c.g === g[0])), cats };
}

const roma = () => new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Rome' }).replace(/:/g, '.');
const nomeCap = c => c ? (c.s ? c.s + ' · ' + c.n : c.n) : '';

async function mie(env, u) {
  const out = [];
  for (const [cart, stato] of Object.entries(STATI)) {
    const r = await api(env, 'files/list_folder', { path: DIR + '/' + cart });
    if (!r.ok) continue;
    for (const e of (await r.json()).entries)
      if (e['.tag'] === 'file' && e.name.endsWith('.json') && e.name.includes(' ' + u + ' ')) out.push({ name: e.name, path: e.path_display, stato });
  }
  out.sort((a, b) => b.name.localeCompare(a.name));
  const res = [];
  for (const f of out.slice(0, 8)) {
    try {
      const x = JSON.parse(await down(env, f.path));
      res.push({ id: x.id, d: x.d, v: x.v, cap: x.cap || '', t: x.t || '', stato: f.stato });
    } catch (e) { }
  }
  return res;
}

async function avvisa(env, x) {
  const txt = `${x.user}: ${x.v.toFixed(2).replace('.', ',')} € · ${x.cap || 'capitolo da scegliere'}${x.t ? ' · ' + x.t : ''}`;
  const jobs = [];
  if (env.NTFY_TOPIC) jobs.push(fetch('https://ntfy.sh/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: env.NTFY_TOPIC, title: 'Nuova spesa da approvare', message: txt, tags: ['credit_card'], click: APP_URL }),
  }));
  if (env.TG_TOKEN && env.TG_CHAT) jobs.push(fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TG_CHAT, text: 'Nuova spesa da approvare\n' + txt }),
  }));
  await Promise.allSettled(jobs);
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    const path = new URL(req.url).pathname.replace(/\/+$/, '');
    if (req.method !== 'POST') return json({ ok: true, servizio: 'spese-conti' });
    let b = {};
    try { b = await req.json(); } catch (e) { return fail('richiesta non valida'); }
    const u = utente(env, b);
    if (!u) return fail('Codice personale non valido: riapri il link che ti ha mandato Paolo', 401);
    try {
      if (path === '/info') {
        const { groups, cats } = await capitoli(env);
        return json({ ok: true, user: u, groups, cats, mie: await mie(env, u) });
      }
      if (path === '/spesa') {
        const v = Math.round(Number(b.v) * 100) / 100, d = String(b.d || ''), t = String(b.t || '').trim().slice(0, 140);
        if (!(v > 0 && v <= 5000)) return fail('Importo non valido');
        if (!/^\d{4}-\d\d-\d\d$/.test(d) || Math.abs(Date.parse(d) - Date.now()) > 400 * 864e5) return fail('Data non valida');
        let cap = '', catId = '', g = '';
        if (b.cat) {
          const { cats } = await capitoli(env);
          const c = cats.find(x => x.id === String(b.cat));
          if (!c) return fail('Capitolo non trovato: ricarica la pagina');
          catId = c.id; cap = nomeCap(c); g = c.g;
        }
        const id = `${roma()} ${u} ${Math.random().toString(36).slice(2, 6)}`;
        const x = { id, user: u, conto: 'pd', pm: 'Bancomat', cat: catId, g, cap, d, v, t, registrata: new Date().toISOString() };
        await up(env, `${DIR}/da approvare/${id}.json`, JSON.stringify(x, null, 1));
        ctx.waitUntil(avvisa(env, x));
        return json({ ok: true, id });
      }
      if (path === '/annulla') {
        const id = String(b.id || '');
        if (!id.includes(' ' + u + ' ') || /[\/\\]/.test(id)) return fail('Spesa non trovata');
        const r = await api(env, 'files/delete_v2', { path: `${DIR}/da approvare/${id}.json` });
        if (!r.ok) return fail('Spesa già approvata o scartata da Paolo');
        return json({ ok: true });
      }
      return fail('indirizzo sconosciuto', 404);
    } catch (e) {
      return fail(e.message || 'errore', 500);
    }
  },
};
