import { Buffer } from 'node:buffer';

/**
 * Cloudflare Worker – OPL Gen4 REST API
 *
 * D1 database binding: DB
 * Routes:
 *   POST   /api/login            → Anmeldung (setzt Cookie)
 *   GET    /api/auth              → Auth-Status prüfen
 *   GET    /api/logout            → Abmelden (löscht Cookie)
 *   GET    /api/health            → Erreichbarkeit (kein Auth, keine Daten)
 *   GET    /api/entries           → alle Einträge (Sitzung ODER Bearer READ_TOKEN); ?seit=<ISO> nur geänderte
 *   GET    /api/stand             → Aenderungsstand (kleiner Fingerabdruck fuers Polling)
 *   GET    /api/entries/:nr       → ein Eintrag
 *   GET    /api/bild/:nr/:i       → einzelnes Bild als Binaerdatei
 *
 * Listen enthalten Bilder nur als Verweis (src = /api/bild/...), nicht als
 * Base64-Daten – sonst waere jede Abfrage so gross wie alle Bilder zusammen.
 * Beim Schreiben werden solche Verweise wieder durch die gespeicherten Daten
 * ersetzt (bilderAufloesen).
 *   POST   /api/entries           → neuen Eintrag anlegen
 *   PUT    /api/entries/:nr       → Eintrag aktualisieren (Patch)
 *   DELETE /api/entries/:nr       → Eintrag löschen
 *   POST   /api/import            → Bulk-Import (ersetzen / zusammenführen)
 *   POST   /api/reset             → auf Seed-Stand zurücksetzen
 *   GET    /api/log               → Änderungsprotokoll (neueste zuerst, max 500; Sitzung ODER Bearer READ_TOKEN);
 *                                    ?nach_id=<id>&limit=<n> aufsteigend ab id (inkrementelles Abholen)
 *   GET    /api/admin/emails      → Freigabeliste mit Rollen lesen (nur Admin)
 *   POST   /api/admin/emails      → E-Mail(s) freischalten bzw. Rolle setzen { email | emails, rolle } (nur Admin)
 *   DELETE /api/admin/emails/:e   → E-Mail von der Freigabeliste entfernen (nur Admin)
 *   GET    /api/admin/umzug       → Datenpaket Umzug: alle Tabellen als Rohdaten + Schema, Bilder als Verweis (nur Admin)
 *   POST   /api/translate         → Texte DE→EN maschinell uebersetzen (Workers AI, Cache in D1)
 *   GET    /api/releases          → Releases fuer die Roadmap (Name, Zieltermin, Status, Beschreibung)
 *   POST   /api/releases          → Release anlegen/aendern { name, ziel, status, beschreibung }
 *   DELETE /api/releases/:name    → Release loeschen (zugeordnete Punkte werden wieder "nicht eingeplant")
 *   GET    /api/ziele             → Lastenheft: Anforderung/Ziel je Kategorie bzw. Unterthema
 *   PUT    /api/ziele             → { schluessel, anforderung, ziel } setzen (leer = loeschen)
 *
 * Die Zuordnung Punkt → Release steht als Feld "release" am Eintrag
 * (PUT /api/entries/:nr { release: '4.0.2' }) und landet im Aenderungsprotokoll.
 *
 * Freigegebene E-Mail-Adressen liegen in der D1-Tabelle "allowed_emails"
 * (Migration: siehe migrations/002_allowed_emails.sql) mit einer Rolle je Adresse:
 *   lesen      → nur ansehen und exportieren
 *   bearbeiten → Punkte anlegen/aendern, Excel zusammenfuehren, Releases pflegen
 *   admin      → zusaetzlich loeschen, Import "ersetzen", Zuruecksetzen, Zugriff verwalten
 * Die Rechte prueft der Worker bei jeder Anfrage; die Oberflaeche blendet nur aus.
 */

const ADMIN_EMAIL = 'david.rybinski@neura-robotics.com';

/* ---------------------------------------------------------- Anmeldung */

// Jede Person bekommt eine eigene, signierte Sitzung (HMAC-SHA256):
//   opl_session = base64url({"e": email, "x": ablauf_ms}) + "." + base64url(signatur)
// Der Schluessel kommt aus dem Secret SESSION_SECRET oder wird beim ersten
// Login zufaellig erzeugt und nur in D1 (Tabelle settings) abgelegt – er steht
// nie im Quelltext. Bei jeder Anfrage wird zusaetzlich die Freigabeliste
// geprueft: wer entfernt wird, verliert den Zugang sofort.
const SESSION_COOKIE = 'opl_session';
const SESSION_TAGE = 30;
// Alte Cookies aus der Zeit vor den signierten Sitzungen (werden beim Login/Logout geloescht)
const ALTE_COOKIES = ['opl_auth', 'opl_user', 'opl_email'];
const ROLLEN = ['lesen', 'bearbeiten', 'admin'];
const LOGIN_MAX_FEHLVERSUCHE = 10;
const LOGIN_SPERRE_MIN = 15;

function getPassword(env) {
  // Kein Standardwert: ohne Secret OPL_PASSWORD ist kein Login moeglich
  return env.OPL_PASSWORD || '';
}

function nameFromEmail(email) {
  if (!email) return '';
  const local = email.split('@')[0] || '';
  return local.split('.').map(p => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase()).join(' ');
}

function b64url(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlBytes(text) {
  return new Uint8Array(Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

let sessionKey = null;
async function sitzungsSchluessel(env) {
  if (sessionKey) return sessionKey;
  let geheim = env.SESSION_SECRET || '';
  if (!geheim) {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    // INSERT OR IGNORE: laufen zwei Isolates gleichzeitig los, gewinnt der erste Wert
    await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)")
      .bind(b64url(crypto.getRandomValues(new Uint8Array(32)))).run();
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first();
    geheim = row.value;
  }
  sessionKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(geheim),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  return sessionKey;
}

async function sitzungErstellen(env, email) {
  const daten = new TextEncoder().encode(JSON.stringify({ e: email, x: Date.now() + SESSION_TAGE * 864e5 }));
  const sig = await crypto.subtle.sign('HMAC', await sitzungsSchluessel(env), daten);
  return b64url(daten) + '.' + b64url(new Uint8Array(sig));
}

function cookieWert(request, name) {
  const cookie = request.headers.get('cookie') || '';
  for (const c of cookie.split(';')) {
    const t = c.trim();
    if (t.startsWith(name + '=')) return t.slice(name.length + 1);
  }
  return '';
}

// Liefert { email, name, rolle } oder null. Prueft Signatur (crypto.subtle.verify
// vergleicht in konstanter Zeit), Ablauf und die aktuelle Freigabeliste.
async function sitzungPruefen(request, env) {
  const wert = cookieWert(request, SESSION_COOKIE);
  const teile = wert.split('.');
  if (teile.length !== 2 || !teile[0] || !teile[1]) return null;
  let daten, sig, inhalt;
  try {
    daten = b64urlBytes(teile[0]);
    sig = b64urlBytes(teile[1]);
  } catch { return null; }
  const ok = await crypto.subtle.verify('HMAC', await sitzungsSchluessel(env), sig, daten);
  if (!ok) return null;
  try { inhalt = JSON.parse(new TextDecoder().decode(daten)); } catch { return null; }
  if (!inhalt || typeof inhalt.e !== 'string' || !(inhalt.x > Date.now())) return null;
  const rolle = await rolleVon(env.DB, inhalt.e);
  if (!rolle) return null;
  return { email: inhalt.e, name: nameFromEmail(inhalt.e), rolle };
}

async function rolleVon(db, email) {
  const row = await db.prepare('SELECT rolle FROM allowed_emails WHERE email = ?').bind(email).first();
  if (!row) return null;
  if (email === ADMIN_EMAIL) return 'admin';
  return ROLLEN.includes(row.rolle) ? row.rolle : 'bearbeiten';
}

const RANG = { lesen: 0, bearbeiten: 1, admin: 2 };
function darf(sitzung, mindestens) {
  return RANG[sitzung.rolle] >= RANG[mindestens];
}

function keinRecht(mindestens) {
  const text = mindestens === 'admin'
    ? 'Nur für Admins erlaubt'
    : 'Nur Lesezugriff – Bearbeiten ist für diesen Zugang nicht freigeschaltet';
  return json({ error: text }, 403);
}

// "Secure" laesst der Browser nur ueber HTTPS zu. Nur im lokalen Testbetrieb
// (wrangler dev ueber http://server:port, Variable HTTP_TESTBETRIEB=1 in
// .dev.vars) entfaellt es; in Cloudflare ist die Variable nie gesetzt.
const cookieSicher = env => (env.HTTP_TESTBETRIEB === '1' ? '' : ' Secure;');

function cookiesLoeschen(headers, env) {
  for (const n of [SESSION_COOKIE, ...ALTE_COOKIES]) {
    headers.append('set-cookie', `${n}=; Path=/; HttpOnly;${cookieSicher(env)} SameSite=Strict; Max-Age=0`);
  }
}

// Spalte "rolle" und Tabelle fuer Fehlversuche anlegen (einmal je Isolate)
let authSchemaOk = false;
async function authSchemaSicherstellen(db) {
  if (authSchemaOk) return;
  try {
    await db.prepare("ALTER TABLE allowed_emails ADD COLUMN rolle TEXT DEFAULT 'bearbeiten'").run();
  } catch (err) {
    if (!/duplicate column/i.test(String(err && err.message))) throw err;
  }
  await db.prepare('CREATE TABLE IF NOT EXISTS login_fehler (email TEXT NOT NULL, wann TEXT NOT NULL)').run();
  authSchemaOk = true;
}

// Read-only Zugang fuer GET /api/entries und GET /api/log per Bearer-Token
// (fuer maschinelle Konsumenten wie den Planner und den Datenspiegel auf dem
// internen Server). Nie fuer schreibende Routen. Konstante Zeit, damit die Antwortzeit nicht
// Stueck fuer Stueck den richtigen Wert verraet. Greift NICHT, wenn
// READ_TOKEN nicht gesetzt ist.
function tokenGueltig(request, env) {
  const kopf = request.headers.get('Authorization') || '';
  const ist = kopf.startsWith('Bearer ') ? kopf.slice(7) : '';
  const soll = env.READ_TOKEN || '';
  if (!soll || ist.length !== soll.length) return false;
  let abweichung = 0;
  for (let i = 0; i < soll.length; i++) {
    abweichung |= ist.charCodeAt(i) ^ soll.charCodeAt(i);
  }
  return abweichung === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

    // CORS preflight
    if (method === 'OPTIONS') return corsResponse(new Response(null, { status: 204 }));

    // --- Nur API-Routen laufen durch den Worker ---
    if (!url.pathname.startsWith('/api/')) {
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return new Response('Not found', { status: 404 });
    }

    // Nach dem Umzug auf den Pre-Series Development Server: nur noch lesen
    // (Admin-Archiv, Datenspiegel); jede Aenderung wird mit Hinweis auf die
    // neue Adresse abgelehnt.
    if (OPL_GESPERRT && method !== 'GET' && !['/api/login', '/api/logout'].includes(url.pathname)) {
      return corsResponse(json({
        error: `Die OPL ist umgezogen und hier gesperrt – bitte ${OPL_NEUE_ADRESSE} verwenden. / The OPL has moved – please use ${OPL_NEUE_ADRESSE}.`,
        umgezogen: OPL_NEUE_ADRESSE
      }, 423));
    }

    try {
      const res = await handleAPI(url, method, request, env);
      // Jede erfolgreiche Schreibanfrage erhoeht den Aenderungsstand, den die
      // Browser alle 30 s abfragen (eine einzige Zeile statt Tabellen-Scans).
      if (method !== 'GET' && res.ok && STAND_RELEVANT.test(url.pathname)) {
        try { await standErhoehen(env.DB, STAND_VOLL.test(url.pathname) || method === 'DELETE'); } catch (e) { /* Stand ist nur ein Hinweis */ }
      }
      return corsResponse(res);
    } catch (err) {
      return corsResponse(json({ error: err.message }, 500));
    }
  }
};

/* ------------------------------------------------------------------ API */

async function handleAPI(url, method, request, env) {
  const path = url.pathname.replace(/\/+$/, '');

  // POST /api/login (kein Auth noetig)
  if (path === '/api/login' && method === 'POST') {
    await authSchemaSicherstellen(env.DB);
    const data = await request.json();
    const email = (data.email || '').trim().toLowerCase();
    const seit = new Date(Date.now() - LOGIN_SPERRE_MIN * 60e3).toISOString();
    const fehler = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_fehler WHERE email = ? AND wann > ?')
      .bind(email, seit).first();
    if (fehler.n >= LOGIN_MAX_FEHLVERSUCHE) {
      return json({ error: `Zu viele Fehlversuche – bitte in ${LOGIN_SPERRE_MIN} Minuten erneut versuchen` }, 429);
    }
    const rolle = await rolleVon(env.DB, email);
    const passwort = getPassword(env);
    // Passwort in konstanter Zeit vergleichen (ueber die Hashes, damit auch die Laenge nichts verraet)
    const [ist, soll] = await Promise.all([String(data.password || ''), passwort].map(t =>
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))));
    const passwortOk = !!passwort && crypto.subtle.timingSafeEqual(ist, soll);
    if (!rolle || !passwortOk) {
      await env.DB.batch([
        env.DB.prepare('INSERT INTO login_fehler (email, wann) VALUES (?, ?)').bind(email, new Date().toISOString()),
        env.DB.prepare('DELETE FROM login_fehler WHERE wann < ?').bind(new Date(Date.now() - 864e5).toISOString())
      ]);
      // Einheitliche Meldung: verraet nicht, ob die Adresse freigeschaltet ist
      return json({ error: 'E-Mail-Adresse oder Passwort falsch' }, 401);
    }
    await env.DB.prepare('DELETE FROM login_fehler WHERE email = ?').bind(email).run();
    const headers = new Headers({ 'content-type': 'application/json' });
    cookiesLoeschen(headers, env);
    headers.append('set-cookie', `${SESSION_COOKIE}=${await sitzungErstellen(env, email)}; Path=/; HttpOnly;${cookieSicher(env)} SameSite=Strict; Max-Age=${SESSION_TAGE * 86400}`);
    return new Response(JSON.stringify({ ok: true, user: nameFromEmail(email), rolle, isAdmin: rolle === 'admin' }), { status: 200, headers });
  }

  // GET /api/logout
  if (path === '/api/logout') {
    const headers = new Headers({ 'content-type': 'application/json' });
    cookiesLoeschen(headers, env);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }

  // GET /api/health (kein Auth noetig – keine Daten, nur Erreichbarkeit)
  if (path === '/api/health' && method === 'GET') {
    return json({ ok: true });
  }

  // GET /api/entries und GET /api/log per Bearer-Token (read-only, fuer
  // maschinelle Konsumenten wie den Datenspiegel auf dem internen Server).
  // Gilt ausschliesslich fuer diese zwei Routen mit GET und ersetzt die
  // Cookie-Pruefung nicht, sondern ergaenzt sie nur als Alternative.
  if (method === 'GET' && (path === '/api/entries' || path === '/api/log') && tokenGueltig(request, env)) {
    await schemaSicherstellen(env.DB);
    if (path === '/api/log') return json(await protokollLesen(env.DB, url));
    return json(await listeEintraege(env.DB, seitParam(url)));
  }

  // --- Ab hier: gueltige Sitzung erforderlich ---
  await authSchemaSicherstellen(env.DB);
  const sitzung = await sitzungPruefen(request, env);

  // GET /api/auth – Status der eigenen Sitzung
  if (path === '/api/auth' && method === 'GET') {
    if (!sitzung) return json({ authenticated: false }, 401);
    return json({ authenticated: true, user: sitzung.name, rolle: sitzung.rolle, isAdmin: sitzung.rolle === 'admin' });
  }

  if (!sitzung) {
    return json({ error: 'Nicht angemeldet' }, 401);
  }

  // Nach dem Umzug: alte OPL nur noch fuer Admins lesbar (Archiv)
  if (OPL_GESPERRT && sitzung.rolle !== 'admin' && path !== '/api/logout') {
    return json({ error: `Die OPL ist umgezogen – bitte ${OPL_NEUE_ADRESSE} verwenden. / The OPL has moved – please use ${OPL_NEUE_ADRESSE}.`, umgezogen: OPL_NEUE_ADRESSE }, 423);
  }

  // --- Admin-Routen: Freigabeliste und Rollen verwalten ---
  if (path.startsWith('/api/admin/')) {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    return handleAdmin(path, method, request, env, sitzung);
  }

  // POST /api/translate { texts: [...] } → { translations: [...] }
  if (path === '/api/translate' && method === 'POST') {
    return handleTranslate(request, env);
  }

  const db = env.DB;
  await schemaSicherstellen(db);
  // Regeln und Kategorien nur fuer Routen, die sie brauchen (nicht fuer die 30-s-Abfrage /api/stand oder Bilder)
  if (path !== '/api/stand' && !path.startsWith('/api/bild/')) await einstellungenLaden(db);

  // Kategorien (Bereiche, Themen, Unterthemen): lesen alle, ergaenzen nur Admins
  if (path === '/api/kategorien' && method === 'GET') {
    return json({ bereiche: BEREICHE_EFF, themen: Object.keys(UNTERTHEMEN), unterthemen: UNTERTHEMEN, extra: kategorienExtra });
  }
  if (path === '/api/kategorien' && method === 'PUT') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const { kategorien, fehler } = kategorienPruefen(await request.json());
    if (fehler.length) return json({ error: fehler.join('; ') }, 400);
    // Entfernen nur, wenn kein Punkt die Kategorie noch nutzt
    const weg = [];
    for (const b of kategorienExtra.bereiche) if (!kategorien.bereiche.includes(b)) weg.push(['bereich', b, null]);
    for (const t of kategorienExtra.themen) if (!kategorien.themen.includes(t)) weg.push(['thema', t, null]);
    for (const [t, l] of Object.entries(kategorienExtra.unterthemen)) for (const u of l) if (!(kategorien.unterthemen[t] || []).includes(u)) weg.push(['unterthema', u, t]);
    for (const [feld, wert, thema] of weg) {
      const r = await db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE ${feld} = ?${thema ? ' AND thema = ?' : ''}`).bind(...(thema ? [wert, thema] : [wert])).first();
      if (r.n) return json({ error: `"${wert}" wird noch von ${r.n} Punkt(en) genutzt und kann nicht entfernt werden.` }, 400);
    }
    const jetzt = new Date().toISOString();
    const text = 'Kategorien geändert: Bereiche +[' + kategorien.bereiche.join(', ') + '] · Themen +[' + kategorien.themen.join(', ') + '] · Unterthemen ' +
      Object.entries(kategorien.unterthemen).map(([t, l]) => `${t}: +[${l.join(', ')}]`).join('; ');
    await db.batch([
      db.prepare("INSERT INTO settings (key, value) VALUES ('kategorien', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(kategorien)),
      db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)').bind(text, jetzt, sitzung.name)
    ]);
    kategorienSetzen(kategorien);
    await standErhoehen(db, false);
    return json({ bereiche: BEREICHE_EFF, themen: Object.keys(UNTERTHEMEN), unterthemen: UNTERTHEMEN, extra: kategorienExtra });
  }

  // Regeln fuer Standardwerte: lesen alle, aendern nur Admins
  if (path === '/api/regeln' && method === 'GET') {
    return json(aktuelleRegeln);
  }
  if (path === '/api/regeln' && method === 'PUT') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const { regeln, fehler } = regelnPruefen(await request.json());
    if (fehler.length) return json({ error: fehler.join('; ') }, 400);
    const jetzt = new Date().toISOString();
    const text = 'Regeln geändert: ' + regeln.personen.map(x => `${x.baugruppe}${x.feld ? ' + ' + x.wert : ''} → ${x.person}`).join(', ') +
      ` · Ziel-Release neu: ${regeln.zielRelease || '–'} · Seite Arm/Beine: ${regeln.seite || '–'}`;
    await db.batch([
      db.prepare("INSERT INTO settings (key, value) VALUES ('regeln', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(regeln)),
      db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)').bind(text, jetzt, sitzung.name)
    ]);
    aktuelleRegeln = regeln;
    await standErhoehen(db, false);
    return json(regeln);
  }
  if (path === '/api/regeln/anwenden' && method === 'POST') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const n = await regelnAnwenden(db, aktuelleRegeln, sitzung.name + ' (Regeln angewendet)');
    await db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)')
      .bind(`Regeln auf bestehende Punkte angewendet: ${n} Punkte geändert`, new Date().toISOString(), sitzung.name).run();
    if (n) await standErhoehen(db, true);
    return json({ ok: true, geaendert: n });
  }

  // GET /api/stand – das Frontend fragt hier alle paar Sekunden nach, ob sich
  // etwas geaendert hat, und laedt die volle Liste nur bei Bedarf. Das haelt
  // die CPU-Zeit pro Abfrage weit unter dem Free-Tier-Limit von 10 ms.
  if (path === '/api/stand' && method === 'GET') {
    return json({ stand: await aenderungsStand(db) });
  }

  // GET /api/entries – volle Liste; mit ?seit=<geaendert_am> nur die seitdem
  // geaenderten Punkte (Index auf geaendert_am, liest also nur diese Zeilen;
  // ohne ORDER BY, sonst waehlt SQLite den Scan ueber nr – sortiert wird im Browser)
  if (path === '/api/entries' && method === 'GET') {
    return json(await listeEintraege(db, seitParam(url)));
  }

  if (path === '/api/releases' || path.startsWith('/api/releases/')) {
    return handleReleases(path, method, request, db, sitzung);
  }

  if (path === '/api/ziele') {
    return handleZiele(method, request, db, sitzung);
  }

  if (path === '/api/forderungen' || path.startsWith('/api/forderungen/')) {
    return handleForderungen(path, method, request, db, sitzung);
  }

  // GET /api/bild/:nr/:i
  const matchBild = path.match(/^\/api\/bild\/(\d+)\/(\d+)$/);
  if (matchBild && method === 'GET') {
    return bildAusliefern(db, +matchBild[1], +matchBild[2], url);
  }

  // GET /api/entries/:nr
  const matchOne = path.match(/^\/api\/entries\/(\d+)$/);
  if (matchOne && method === 'GET') {
    const row = await db.prepare('SELECT * FROM entries WHERE nr = ?').bind(+matchOne[1]).first();
    if (!row) return json({ error: 'Nicht gefunden' }, 404);
    return json(mitBildVerweisen(dbToEntry(row)));
  }

  // POST /api/entries  (neuer Eintrag)
  if (path === '/api/entries' && method === 'POST') {
    if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
    const data = await request.json();
    data.bilder = await bilderAufloesen(db, data.bilder);
    const maxRow = await db.prepare('SELECT MAX(nr) AS m FROM entries').first();
    const nr = (maxRow?.m || 0) + 1;
    const now = new Date().toISOString();
    const e = normalize({ ...data, nr, erstelltAm: now.slice(0, 10), erstelltVon: sitzung.name, geaendertAm: now, geaendertVon: sitzung.name });
    await insertEntry(db, e);
    await logChange(db, nr, 'angelegt', e.geaendertVon);
    return json(mitBildVerweisen(e), 201);
  }

  // PUT /api/entries/:nr  (Patch)
  if (matchOne && method === 'PUT') {
    if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
    const nr = +matchOne[1];
    const row = await db.prepare('SELECT * FROM entries WHERE nr = ?').bind(nr).first();
    if (!row) return json({ error: 'Nicht gefunden' }, 404);
    const old = dbToEntry(row);
    const patch = await request.json();

    // Konfliktschutz: "vorher" enthaelt den Stand, den der Client beim Bearbeiten
    // gesehen hat (nur fuer die geaenderten Felder). Hat jemand anderes eines
    // dieser Felder inzwischen geaendert, wird nichts gespeichert (409).
    // Mit "erzwingen: true" ueberschreibt der Client bewusst.
    if (patch.vorher && typeof patch.vorher === 'object' && !patch.erzwingen) {
      const konflikte = [];
      for (const [k, v] of Object.entries(patch.vorher)) {
        const aktuell = k === 'bilder' ? bildSignatur(old.bilder) : old[k];
        const neu = k === 'bilder' ? null : patch[k];
        if (aktuell !== undefined && aktuell !== v && aktuell !== neu) konflikte.push(k);
      }
      if (konflikte.length) {
        return json({ error: 'Konflikt', konflikt: konflikte, wer: old.geaendertVon || '', wann: old.geaendertAm || '',
          eintrag: mitBildVerweisen(old) }, 409);
      }
    }
    delete patch.vorher;
    delete patch.erzwingen;

    if (patch.bilder !== undefined) patch.bilder = await bilderAufloesen(db, patch.bilder);
    const now = new Date().toISOString();

    const changes = [];
    for (const k of ['bereich','thema','prio','verantwortlicher','verantwortlichkeit','baugruppe','seite','nacharbeit','zielRelease','unterthema','komponenten','release','faellig','status','todo','notiz','lhTitel','anforderung']) {
      if (patch[k] !== undefined && patch[k] !== old[k]) {
        // Lastenheft-Text kann lang sein: im Protokoll nur vermerken, nicht wiederholen
        if (k === 'anforderung') changes.push(old[k] ? 'anforderung: geändert' : 'anforderung: neu formuliert');
        else changes.push(`${k}: "${old[k] || '–'}" → "${patch[k] || '–'}"`);
      }
    }

    const updated = normalize({
      ...old,
      ...patch,
      nr,
      geaendertAm: now,
      geaendertVon: sitzung.name
    });
    // Automatisch gesetztes Ziel-Release (Closed → 4.1.1) ebenfalls protokollieren
    if (patch.zielRelease === undefined && updated.zielRelease !== old.zielRelease) {
      changes.push(`zielRelease: "${old.zielRelease || '–'}" → "${updated.zielRelease}" (automatisch, erledigt)`);
    }
    await updateEntry(db, updated);
    for (const c of changes) await logChange(db, nr, c, updated.geaendertVon);
    return json(mitBildVerweisen(updated));
  }

  // DELETE /api/entries/:nr
  if (matchOne && method === 'DELETE') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const nr = +matchOne[1];
    const existing = await db.prepare('SELECT nr FROM entries WHERE nr = ?').bind(nr).first();
    if (!existing) return json({ error: 'Nicht gefunden' }, 404);
    await db.prepare('DELETE FROM entries WHERE nr = ?').bind(nr).run();
    await logChange(db, nr, 'gelöscht', sitzung.name);
    return json({ ok: true });
  }

  // POST /api/import
  if (path === '/api/import' && method === 'POST') {
    if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
    const { entries, modus } = await request.json();
    if (modus === 'ersetzen' && !darf(sitzung, 'admin')) return keinRecht('admin');
    const user = sitzung.name;
    const now = new Date().toISOString();
    // Bild-Verweise aufloesen, solange die alten Daten noch in der DB stehen
    for (const raw of entries) raw.bilder = await bilderAufloesen(db, raw.bilder);
    // D1 erlaubt max. 2 MB je Zeile: zu grosse Bilder vorher klar melden, statt
    // den ganzen Import an einer Zeile scheitern zu lassen
    const zuGross = entries.filter(raw => JSON.stringify(raw.bilder || []).length > 1900000).map(raw => '#' + raw.nr);
    if (zuGross.length) {
      return json({ error: `Bilder zu groß bei ${zuGross.join(', ')} – bitte weniger oder kleinere Bilder je Punkt (max. ca. 1,9 MB).` }, 413);
    }

    if (modus === 'ersetzen') {
      // Die Excel kennt weder Release noch Seite: bisherige Werte je Nr behalten
      // (Nacharbeit und Ziel-Release ebenso, wenn die Spalte in der Datei leer ist)
      // Lastenheft-Titel und -Anforderung stehen nicht in der OPL-Excel: ebenfalls behalten
      const { results: alt } = await db.prepare("SELECT nr, release, seite, nacharbeit, ziel_release, unterthema, komponenten, lh_titel, anforderung, erstellt_von FROM entries WHERE release <> '' OR seite <> '' OR nacharbeit <> '' OR ziel_release <> '' OR unterthema <> '' OR komponenten <> '' OR lh_titel <> '' OR anforderung <> '' OR COALESCE(erstellt_von, '') <> ''").all();
      const altJeNr = new Map(alt.map(r => [r.nr, r]));
      await db.prepare('DELETE FROM entries').run();
      const stmts = entries.map(raw => {
        const e = normalize({ ...raw, release: raw.release || altJeNr.get(raw.nr)?.release, seite: raw.seite || altJeNr.get(raw.nr)?.seite, nacharbeit: raw.nacharbeit || altJeNr.get(raw.nr)?.nacharbeit, zielRelease: raw.zielRelease || altJeNr.get(raw.nr)?.ziel_release, unterthema: raw.unterthema || altJeNr.get(raw.nr)?.unterthema, komponenten: raw.komponenten || altJeNr.get(raw.nr)?.komponenten, lhTitel: raw.lhTitel || altJeNr.get(raw.nr)?.lh_titel, anforderung: raw.anforderung || altJeNr.get(raw.nr)?.anforderung, erstelltVon: altJeNr.get(raw.nr)?.erstellt_von || '', geaendertAm: now, geaendertVon: user || 'Excel-Import' });
        return insertStmt(db, e);
      });
      await db.batch(stmts);
      await logChange(db, 0, `Excel-Import (ersetzen): ${entries.length} Einträge`, user || 'Excel-Import');
      return json({ neu: entries.length, aktualisiert: 0 });
    }

    let neu = 0, aktualisiert = 0;
    const stmts = [];
    for (const raw of entries) {
      const existing = await db.prepare('SELECT nr, release, seite, nacharbeit, ziel_release, unterthema, komponenten, lh_titel, anforderung FROM entries WHERE nr = ?').bind(raw.nr).first();
      // Die Excel kennt weder Release noch Seite: bestehende Werte behalten
      const e = normalize({ ...raw, release: raw.release || existing?.release, seite: raw.seite || existing?.seite, nacharbeit: raw.nacharbeit || existing?.nacharbeit, zielRelease: raw.zielRelease || existing?.ziel_release, unterthema: raw.unterthema || existing?.unterthema, komponenten: raw.komponenten || existing?.komponenten, lhTitel: raw.lhTitel || existing?.lh_titel, anforderung: raw.anforderung || existing?.anforderung, geaendertAm: now, geaendertVon: user || 'Excel-Import' });
      if (existing) {
        stmts.push(updateStmt(db, e));
        aktualisiert++;
      } else {
        // Neuer Punkt: Ersteller ist, wer importiert; im Protokoll als angelegt vermerken
        e.erstelltVon = user || 'Excel-Import';
        stmts.push(insertStmt(db, e));
        stmts.push(db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (?, ?, ?, ?)')
          .bind(e.nr, 'angelegt (Excel-Import)', now, user || 'Excel-Import'));
        neu++;
      }
    }
    if (stmts.length) await db.batch(stmts);
    await logChange(db, 0, `Excel-Import (zusammenführen): ${aktualisiert} aktualisiert, ${neu} neu`, user || 'Excel-Import');
    return json({ neu, aktualisiert });
  }

  // POST /api/reset
  if (path === '/api/reset' && method === 'POST') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const seed = (await import('./seed.json', { with: { type: 'json' } })).default;
    await db.prepare('DELETE FROM entries').run();
    await db.prepare('DELETE FROM changelog').run();
    const stmts = seed.map(raw => insertStmt(db, normalize(raw)));
    await db.batch(stmts);
    return json({ ok: true, count: seed.length });
  }

  // GET /api/log
  if (path === '/api/log' && method === 'GET') {
    return json(await protokollLesen(db, url));
  }

  // GET /api/abschluss: Datum der letzten Statusaenderung nach Closed/Canceled je Punkt
  // (fuer das Burn-down-Diagramm; aeltere Abschluesse ohne Protokoll fehlen hier)
  if (path === '/api/abschluss' && method === 'GET') {
    const { results } = await db.prepare(
      `SELECT nr, MAX(wann) AS wann FROM changelog
        WHERE nr > 0 AND text LIKE 'status:%'
          AND (text LIKE '%→ "Closed"%' OR text LIKE '%→ "Canceled"%' OR text LIKE '%→ "erledigt"%'
               OR text LIKE '%→ "cancelled"%' OR text LIKE '%→ "done"%')
        GROUP BY nr`).all();
    return json(results);
  }

  return json({ error: 'Route nicht gefunden' }, 404);
}

/* -------------------------------------------------------------- Stand */

// Jede Schreib-Route aendert mindestens einen dieser Werte: Anlegen/Loeschen
// die Anzahl, Bearbeiten (auch nur Bilder) geaendert_am, Import/Reset das
// Protokoll bzw. die Anzahl.
// Schreibrouten, nach denen sich der Stand aendert; nach Import, Reset und
// Release-Aenderungen laden die Browser die volle Liste (STAND_VOLL), sonst
// nur die geaenderten Punkte.
// Umzug auf den Pre-Series Development Server: true = Schreibsperre fuer alle, Lesen nur Admin (Hinweis im Browser: js/umzug-hinweis.js)
const OPL_GESPERRT = false; // muss zu AKTIV in public/js/umzug-hinweis.js passen
const OPL_NEUE_ADRESSE = 'http://100.64.0.52:8000/#/opl';

const STAND_RELEVANT = /^\/api\/(entries|import|reset|releases|forderungen|ziele)/;
const STAND_VOLL = /^\/api\/(import|reset|releases)/;

// Stand = "<version>|<anzahl punkte>|<version der letzten Vollaenderung>"
async function standErhoehen(db, voll) {
  const alt = await db.prepare("SELECT value FROM settings WHERE key = 'stand'").first();
  const [, , altVoll] = String(alt?.value || '').split('|');
  const version = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const anzahl = (await db.prepare('SELECT COUNT(*) AS n FROM entries').first()).n;
  const wert = [version, anzahl, voll || !altVoll ? version : altVoll].join('|');
  await db.prepare("INSERT INTO settings (key, value) VALUES ('stand', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(wert).run();
  return wert;
}

async function aenderungsStand(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'stand'").first();
  return row ? row.value : standErhoehen(db, true);
}

/* ------------------------------------------------------ Lastenheft-Ziele */

// Zusammenfassung je Kategorie bzw. Unterthema: "Anforderung" (was muss erfuellt
// sein) und "Ziel" (woran erkennen wir, dass es erreicht ist).
// Schluessel: "<Kategorie>" oder "<Kategorie> › <Unterthema>".
const ZIEL_TRENNER = ' › ';

function zielSchluesselGueltig(k) {
  const [thema, unter, rest] = String(k || '').split(ZIEL_TRENNER);
  if (rest !== undefined || !UNTERTHEMEN[thema]) return false;
  return unter === undefined || UNTERTHEMEN[thema].includes(unter);
}

async function handleZiele(method, request, db, sitzung) {
  if (method === 'GET') {
    const { results } = await db.prepare(
      'SELECT schluessel, anforderung, ziel, geaendert_am AS geaendertAm, geaendert_von AS geaendertVon FROM lastenheft_ziele'
    ).all();
    return json(results);
  }
  if (method === 'PUT') {
    if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
    const d = await request.json();
    if (!zielSchluesselGueltig(d.schluessel)) return json({ error: 'Unbekannte Kategorie bzw. Unterthema' }, 400);
    const anforderung = String(d.anforderung || '').trim().slice(0, 2000);
    const ziel = String(d.ziel || '').trim().slice(0, 2000);
    if (!anforderung && !ziel) {
      await db.prepare('DELETE FROM lastenheft_ziele WHERE schluessel = ?').bind(d.schluessel).run();
    } else {
      await db.prepare(
        `INSERT INTO lastenheft_ziele (schluessel, anforderung, ziel, geaendert_am, geaendert_von) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(schluessel) DO UPDATE SET anforderung = excluded.anforderung, ziel = excluded.ziel,
           geaendert_am = excluded.geaendert_am, geaendert_von = excluded.geaendert_von`
      ).bind(d.schluessel, anforderung, ziel, new Date().toISOString(), sitzung.name).run();
    }
    await logChange(db, 0, `Lastenheft: Anforderung/Ziel „${d.schluessel}“ geändert`, sitzung.name);
    return json({ ok: true });
  }
  return json({ error: 'Route nicht gefunden' }, 404);
}

/* ---------------------------------------------- Management-Forderungen */

// Je Kategorie wenige konkrete Forderungen an die Fachleute ("Was brauchen wir
// von den Kabelexperten?"), jeweils mit aktuellen OPL-Punkten als Beispiel.
// beispiele: OPL-Nummern, kommagetrennt gespeichert.
function forderungNormalisieren(d) {
  const nrs = (Array.isArray(d.beispiele) ? d.beispiele : String(d.beispiele || '').split(/[^\d]+/))
    .map(Number).filter(n => Number.isInteger(n) && n > 0);
  return {
    kategorie: String(d.kategorie || '').trim(),
    text: String(d.text || '').trim().slice(0, 300),
    detail: String(d.detail || '').trim().slice(0, 2000),
    beispiele: [...new Set(nrs)].slice(0, 50).join(',')
  };
}

const FORDERUNG_SPALTEN = 'id, kategorie, text, detail, beispiele, pos, geaendert_am AS geaendertAm, geaendert_von AS geaendertVon';

async function handleForderungen(path, method, request, db, sitzung) {
  // Fokus-Kategorien (z. B. aktuell Kabel & Steckverbinder): fuer alle sichtbar oben
  if (path === '/api/forderungen/fokus') {
    await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
    if (method === 'GET') {
      const row = await db.prepare("SELECT value FROM settings WHERE key = 'lh_fokus'").first();
      let liste = [];
      try { liste = JSON.parse(row ? row.value : '[]'); } catch { liste = []; }
      return json(Array.isArray(liste) ? liste.filter(k => UNTERTHEMEN[k]) : []);
    }
    if (method === 'PUT') {
      if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
      const d = await request.json();
      const liste = [...new Set((Array.isArray(d.kategorien) ? d.kategorien : []).map(String))].filter(k => UNTERTHEMEN[k]);
      await db.prepare("INSERT INTO settings (key, value) VALUES ('lh_fokus', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .bind(JSON.stringify(liste)).run();
      await logChange(db, 0, `Lastenheft-Fokus: ${liste.length ? liste.join(', ') : 'keiner'}`, sitzung.name);
      return json({ ok: true, kategorien: liste });
    }
    return json({ error: 'Route nicht gefunden' }, 404);
  }
  if (path === '/api/forderungen' && method === 'GET') {
    const { results } = await db.prepare(`SELECT ${FORDERUNG_SPALTEN} FROM forderungen ORDER BY kategorie, pos, id`).all();
    return json(results);
  }
  if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
  const jetzt = new Date().toISOString();

  // POST /api/forderungen/import { liste: [{kategorie, text, detail, beispiele}] }
  // ergaenzt: neue Forderungen werden angehaengt; gibt es in der Kategorie schon eine
  // mit gleichem Text, kommen neue Beispiele dazu und ein Detail aus der Datei ersetzt
  // das bisherige. Es wird nichts geloescht.
  if (path === '/api/forderungen/import' && method === 'POST') {
    const d = await request.json();
    const liste = (Array.isArray(d.liste) ? d.liste : []).map(forderungNormalisieren).filter(f => f.text);
    if (!liste.length) return json({ error: 'Keine Forderungen in der Datei' }, 400);
    const falsch = liste.find(f => !UNTERTHEMEN[f.kategorie]);
    if (falsch) return json({ error: `Unbekannte Kategorie „${falsch.kategorie}“` }, 400);
    const { results: alt } = await db.prepare('SELECT id, kategorie, text, detail, beispiele, pos FROM forderungen').all();
    const schluessel = (k, t) => k + '\u0000' + t.toLowerCase().replace(/\s+/g, ' ');
    const vorhanden = new Map(alt.map(f => [schluessel(f.kategorie, f.text), f]));
    const pos = {};
    alt.forEach(f => { pos[f.kategorie] = Math.max(pos[f.kategorie] || 0, f.pos); });
    const stmts = [], neue = [];
    let aktualisiert = 0, gleich = 0;
    for (const f of liste) {
      const key = schluessel(f.kategorie, f.text);
      const v = vorhanden.get(key);
      if (!v) {
        const eintrag = { ...f, id: null, pos: pos[f.kategorie] = (pos[f.kategorie] || 0) + 1 };
        vorhanden.set(key, eintrag);
        neue.push(eintrag);
        continue;
      }
      const nrs = [...new Set([...String(v.beispiele || '').split(','), ...f.beispiele.split(',')].filter(Boolean))].slice(0, 50).join(',');
      const detail = f.detail || v.detail || '';
      if (nrs === (v.beispiele || '') && detail === (v.detail || '')) { gleich++; continue; }
      v.beispiele = nrs; v.detail = detail;
      if (v.id == null) continue; // doppelt in der Datei: wird unten mit angelegt
      stmts.push(db.prepare('UPDATE forderungen SET detail = ?, beispiele = ?, geaendert_am = ?, geaendert_von = ? WHERE id = ?')
        .bind(detail, nrs, jetzt, sitzung.name, v.id));
      aktualisiert++;
    }
    neue.forEach(f => stmts.push(db.prepare(
      'INSERT INTO forderungen (kategorie, text, detail, beispiele, pos, geaendert_am, geaendert_von) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(f.kategorie, f.text, f.detail, f.beispiele, f.pos, jetzt, sitzung.name)));
    if (stmts.length) await db.batch(stmts);
    await logChange(db, 0, `Forderungen aus Excel ergänzt: ${neue.length} neu, ${aktualisiert} aktualisiert`, sitzung.name);
    return json({ ok: true, neu: neue.length, aktualisiert, gleich });
  }

  if (path === '/api/forderungen' && method === 'POST') {
    const f = forderungNormalisieren(await request.json());
    if (!UNTERTHEMEN[f.kategorie]) return json({ error: 'Unbekannte Kategorie' }, 400);
    if (!f.text) return json({ error: 'Forderung fehlt' }, 400);
    const max = await db.prepare('SELECT COALESCE(MAX(pos), 0) AS p FROM forderungen WHERE kategorie = ?').bind(f.kategorie).first();
    const r = await db.prepare(
      'INSERT INTO forderungen (kategorie, text, detail, beispiele, pos, geaendert_am, geaendert_von) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(f.kategorie, f.text, f.detail, f.beispiele, max.p + 1, jetzt, sitzung.name).run();
    await logChange(db, 0, `Forderung „${f.text}“ (${f.kategorie}) angelegt`, sitzung.name);
    return json({ ok: true, id: r.meta.last_row_id }, 201);
  }

  const m = path.match(/^\/api\/forderungen\/(\d+)$/);
  if (!m) return json({ error: 'Route nicht gefunden' }, 404);
  const alt = await db.prepare('SELECT kategorie, text FROM forderungen WHERE id = ?').bind(+m[1]).first();
  if (!alt) return json({ error: 'Forderung nicht gefunden' }, 404);
  if (method === 'PUT') {
    const f = forderungNormalisieren({ kategorie: alt.kategorie, ...(await request.json()) });
    if (!UNTERTHEMEN[f.kategorie]) return json({ error: 'Unbekannte Kategorie' }, 400);
    if (!f.text) return json({ error: 'Forderung fehlt' }, 400);
    await db.prepare(
      'UPDATE forderungen SET kategorie = ?, text = ?, detail = ?, beispiele = ?, geaendert_am = ?, geaendert_von = ? WHERE id = ?'
    ).bind(f.kategorie, f.text, f.detail, f.beispiele, jetzt, sitzung.name, +m[1]).run();
    await logChange(db, 0, `Forderung „${f.text}“ (${f.kategorie}) geändert`, sitzung.name);
    return json({ ok: true });
  }
  if (method === 'DELETE') {
    await db.prepare('DELETE FROM forderungen WHERE id = ?').bind(+m[1]).run();
    await logChange(db, 0, `Forderung „${alt.text}“ (${alt.kategorie}) gelöscht`, sitzung.name);
    return json({ ok: true });
  }
  return json({ error: 'Route nicht gefunden' }, 404);
}

/* ------------------------------------------------------------ Releases */

const RELEASE_NAME = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const RELEASE_STATI = ['Geplant', 'In Arbeit', 'Freigegeben'];

function releaseName(v) {
  const s = String(v == null ? '' : v).trim();
  return RELEASE_NAME.test(s) ? s : '';
}

async function listeReleases(db) {
  const { results } = await db.prepare(
    'SELECT name, ziel, status, beschreibung, geaendert_am AS geaendertAm FROM releases'
  ).all();
  return results;
}

async function handleReleases(path, method, request, db, sitzung) {
  if (path === '/api/releases' && method === 'GET') {
    return json(await listeReleases(db));
  }

  // POST /api/releases { name, ziel, status, beschreibung, user } – anlegen oder aendern
  if (path === '/api/releases' && method === 'POST') {
    if (!darf(sitzung, 'bearbeiten')) return keinRecht('bearbeiten');
    const d = await request.json();
    const name = releaseName(d.name);
    if (!name) return json({ error: 'Release-Name im Format 4.0.1 angeben' }, 400);
    const ziel = /^\d{4}-\d{2}-\d{2}$/.test(d.ziel || '') ? d.ziel : '';
    const status = RELEASE_STATI.includes(d.status) ? d.status : 'Geplant';
    const beschreibung = String(d.beschreibung || '').slice(0, 2000);
    const vorher = await db.prepare('SELECT name FROM releases WHERE name = ?').bind(name).first();
    await db.prepare(
      `INSERT INTO releases (name, ziel, status, beschreibung, geaendert_am) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET ziel = excluded.ziel, status = excluded.status,
         beschreibung = excluded.beschreibung, geaendert_am = excluded.geaendert_am`
    ).bind(name, ziel, status, beschreibung, new Date().toISOString()).run();
    await logChange(db, 0, `Release ${name} ${vorher ? 'geändert' : 'angelegt'} (${status}${ziel ? ', Ziel ' + ziel : ''})`, sitzung.name);
    return json(await listeReleases(db));
  }

  // DELETE /api/releases/:name – zugeordnete Punkte fallen zurueck in "nicht eingeplant"
  const m = path.match(/^\/api\/releases\/([^/]+)$/);
  if (m && method === 'DELETE') {
    if (!darf(sitzung, 'admin')) return keinRecht('admin');
    const name = releaseName(decodeURIComponent(m[1]));
    if (!name) return json({ error: 'Unbekanntes Release' }, 404);
    const now = new Date().toISOString();
    const { meta } = await db.prepare(
      "UPDATE entries SET release = '', geaendert_am = ? WHERE release = ?"
    ).bind(now, name).run();
    await db.prepare('DELETE FROM releases WHERE name = ?').bind(name).run();
    await logChange(db, 0, `Release ${name} gelöscht (${meta.changes || 0} Punkte wieder nicht eingeplant)`, sitzung.name);
    return json(await listeReleases(db));
  }

  return json({ error: 'Route nicht gefunden' }, 404);
}

/* -------------------------------------------------------------- Admin */

async function listeEmails(db) {
  const { results } = await db.prepare('SELECT email, rolle FROM allowed_emails ORDER BY email').all();
  return results.map(r => ({
    email: r.email,
    rolle: r.email === ADMIN_EMAIL ? 'admin' : (ROLLEN.includes(r.rolle) ? r.rolle : 'bearbeiten'),
    extern: !istIntern(r.email)
  }));
}

// Gueltige Adresse ueberhaupt; NEURA-Adressen gehen direkt, externe (z. B.
// Berater) nur, wenn der Admin sie ausdruecklich bestaetigt (extern: true)
const EMAIL_MUSTER = /^[^@\s]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const istIntern = e => /@neura-robotics\.com$/.test(e);

async function handleAdmin(path, method, request, env, sitzung) {
  const db = env.DB;

  // GET /api/admin/emails → [{ email, rolle }]
  if (path === '/api/admin/emails' && method === 'GET') {
    return json(await listeEmails(db));
  }

  // POST /api/admin/emails { email | emails: [...], rolle }
  // Legt Adressen an oder setzt die Rolle bestehender Adressen.
  if (path === '/api/admin/emails' && method === 'POST') {
    const data = await request.json();
    const rolle = ROLLEN.includes(data.rolle) ? data.rolle : 'bearbeiten';
    const roh = Array.isArray(data.emails) ? data.emails : [data.email];
    const emails = [...new Set(roh.map(e => String(e || '').trim().toLowerCase()).filter(Boolean))];
    const ungueltig = emails.filter(e => !EMAIL_MUSTER.test(e));
    if (!emails.length || ungueltig.length) {
      return json({ error: 'Ungültige E-Mail-Adresse', ungueltig }, 400);
    }
    if (emails.length > 200) return json({ error: 'Höchstens 200 Adressen auf einmal' }, 400);
    const extern = emails.filter(e => !istIntern(e));
    if (extern.length && data.extern !== true) {
      return json({ error: 'Externe Adresse – bitte ausdrücklich bestätigen', extern }, 409);
    }
    const stmts = emails.filter(e => e !== ADMIN_EMAIL).map(e => db.prepare(
      'INSERT INTO allowed_emails (email, rolle) VALUES (?, ?) ON CONFLICT(email) DO UPDATE SET rolle = excluded.rolle'
    ).bind(e, rolle));
    if (stmts.length) await db.batch(stmts);
    await logChange(db, 0, `Zugriff: ${stmts.length} Adresse(n) mit Rolle "${rolle}"` +
      (extern.length ? ` (davon ${extern.length} extern)` : ''), sitzung.name);
    return json(await listeEmails(db));
  }

  // DELETE /api/admin/emails/:email
  const matchEmail = path.match(/^\/api\/admin\/emails\/(.+)$/);
  if (matchEmail && method === 'DELETE') {
    const email = decodeURIComponent(matchEmail[1]).trim().toLowerCase();
    if (email === ADMIN_EMAIL) {
      return json({ error: 'Der Admin-Zugang kann nicht entfernt werden' }, 400);
    }
    await db.prepare('DELETE FROM allowed_emails WHERE email = ?').bind(email).run();
    await logChange(db, 0, 'Zugriff entzogen: 1 Adresse', sitzung.name);
    return json(await listeEmails(db));
  }

  // GET /api/admin/umzug → alle Nutzdaten fuer einen Umzug (ohne Bilddaten)
  if (path === '/api/admin/umzug' && method === 'GET') {
    return json(await umzugsDaten(db));
  }

  return json({ error: 'Route nicht gefunden' }, 404);
}

// Datenpaket Umzug: alle Tabellen mit Nutzdaten als Rohzeilen plus deren
// CREATE-Anweisungen. Bewusst NICHT enthalten: Sitzungsschluessel und
// Aenderungszaehler (settings), Login-Fehlversuche, Uebersetzungs-Cache und
// Secrets (Passwort, Lese-Token). Bilddaten laedt der Browser einzeln ueber
// /api/bild/..., damit die Antwort klein bleibt.
const UMZUG_TABELLEN = ['entries', 'changelog', 'forderungen', 'lastenheft_ziele', 'releases', 'allowed_emails', 'settings'];
const UMZUG_EINSTELLUNGEN = ['lh_fokus'];

async function umzugsDaten(db) {
  await schemaSicherstellen(db);
  const platzhalter = UMZUG_TABELLEN.map(() => '?').join(',');
  const { results: schema } = await db.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master
      WHERE tbl_name IN (${platzhalter}) AND sql IS NOT NULL AND type IN ('table', 'index')
      ORDER BY type = 'index', name`
  ).bind(...UMZUG_TABELLEN).all();

  // entries ohne die (grosse) Bildspalte; stattdessen Name/Laenge je Bild
  const { results: spalten } = await db.prepare('PRAGMA table_info(entries)').all();
  const ohneBilder = spalten.map(s => s.name).filter(n => n !== 'bilder')
    .map(n => '"' + String(n).replace(/"/g, '""') + '"').join(', ');
  const { results: entries } = await db.prepare(
    `SELECT ${ohneBilder},
            (SELECT json_group_array(json_object(
                       'i', CAST(j.key AS INTEGER),
                       'name', json_extract(j.value, '$.name'),
                       'len', length(json_extract(j.value, '$.src'))))
               FROM json_each(CASE WHEN json_valid(entries.bilder) THEN entries.bilder ELSE '[]' END) AS j
            ) AS bilder_meta
       FROM entries ORDER BY nr`
  ).all();
  const eintraege = entries.map(row => {
    let meta = [];
    try { meta = JSON.parse(row.bilder_meta || '[]'); } catch { meta = []; }
    const { bilder_meta, ...rest } = row;
    return {
      ...rest,
      bilder: meta.filter(m => m && m.len > 0).sort((a, b) => a.i - b.i)
        .map(m => ({ i: m.i, name: m.name || '', src: bildUrl(row.nr, m.i, m.len) }))
    };
  });

  const alle = async sql => (await db.prepare(sql).all()).results;
  const [changelog, forderungen, ziele, releases, emails, settings] = await Promise.all([
    alle('SELECT * FROM changelog ORDER BY id'),
    alle('SELECT * FROM forderungen ORDER BY kategorie, pos, id'),
    alle('SELECT * FROM lastenheft_ziele ORDER BY schluessel'),
    alle('SELECT * FROM releases ORDER BY name'),
    alle('SELECT * FROM allowed_emails ORDER BY email'),
    db.prepare(`SELECT key, value FROM settings WHERE key IN (${UMZUG_EINSTELLUNGEN.map(() => '?').join(',')})`)
      .bind(...UMZUG_EINSTELLUNGEN).all().then(r => r.results)
  ]);

  return {
    format: 'opl-umzug',
    version: 1,
    exportiert_am: new Date().toISOString(),
    admin_email: ADMIN_EMAIL,
    rollen: ROLLEN,
    schema,
    tabellen: {
      entries: eintraege,
      changelog,
      forderungen,
      lastenheft_ziele: ziele,
      releases,
      allowed_emails: emails,
      settings
    }
  };
}

/* -------------------------------------------------------- Uebersetzung */

// Workers AI laeuft ueber das AI-Binding im eigenen Cloudflare-Konto, ohne
// separaten API-Schluessel. Ergebnisse werden in D1 zwischengespeichert,
// damit jeder Text nur einmal uebersetzt wird.
const TR_MODEL = '@cf/meta/m2m100-1.2b';
const TR_MAX_TEXTE = 25;
const TR_MAX_ZEICHEN = 4000;

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function uebersetzeZeile(env, zeile) {
  if (!zeile.trim()) return zeile;
  const res = await env.AI.run(TR_MODEL, { text: zeile, source_lang: 'german', target_lang: 'english' });
  return (res && res.translated_text) ? res.translated_text : null;
}

async function uebersetzeText(env, db, text) {
  const hash = await sha256Hex('de>en|' + text);
  const cached = await db.prepare('SELECT text FROM translations WHERE hash = ?').bind(hash).first();
  if (cached) return cached.text;
  // Zeilenweise, damit Zeilenumbrueche im To Do erhalten bleiben
  const zeilen = text.split('\n');
  const ergebnis = [];
  for (const z of zeilen) {
    const en = await uebersetzeZeile(env, z);
    if (en == null) return null;
    ergebnis.push(en);
  }
  const en = ergebnis.join('\n');
  await db.prepare('INSERT OR REPLACE INTO translations (hash, text) VALUES (?, ?)').bind(hash, en).run();
  return en;
}

async function handleTranslate(request, env) {
  if (!env.AI) return json({ error: 'Übersetzung nicht verfügbar' }, 501);
  const data = await request.json();
  const texte = (Array.isArray(data.texts) ? data.texts : [])
    .slice(0, TR_MAX_TEXTE)
    .map(t => String(t == null ? '' : t).slice(0, TR_MAX_ZEICHEN));
  const db = env.DB;
  await db.prepare('CREATE TABLE IF NOT EXISTS translations (hash TEXT PRIMARY KEY, text TEXT NOT NULL)').run();

  const out = new Array(texte.length).fill(null);
  let fehler = 0;
  let next = 0;
  async function worker() {
    while (next < texte.length) {
      const i = next++;
      if (!texte[i].trim()) { out[i] = texte[i]; continue; }
      try {
        out[i] = await uebersetzeText(env, db, texte[i]);
      } catch (err) {
        fehler++;
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (texte.length && fehler === texte.length) {
    return json({ error: 'Übersetzung fehlgeschlagen' }, 502);
  }
  return json({ translations: out, fehler });
}

/* -------------------------------------------------------------- Bilder */

const BILD_VERWEIS = /^\/api\/bild\/(\d+)\/(\d+)(?:\?.*)?$/;

function bildUrl(nr, i, laenge) {
  return `/api/bild/${nr}/${i}?v=${laenge}`;
}

// Kurzer Fingerabdruck der Bildliste fuer den Konfliktschutz (Anzahl und Namen)
function bildSignatur(bilder) {
  const l = (bilder || []).filter(b => b && b.src);
  return l.map(b => b.name || '').join('|') + '#' + l.length;
}

function mitBildVerweisen(e) {
  return {
    ...e,
    bilder: (e.bilder || []).map((b, i) => ({
      name: b.name || '',
      src: BILD_VERWEIS.test(b.src || '') ? b.src : bildUrl(e.nr, i, (b.src || '').length)
    }))
  };
}

// Kartenliste ohne Base64-Bilddaten. Die Bild-Metadaten (Name, Laenge) ermittelt
// D1 per JSON-Funktionen, damit der Worker die grossen Daten nie parsen muss.
// ?seit=<ISO-Zeitpunkt> fuer "nur geaenderte Punkte"; alles andere wird ignoriert
function seitParam(url) {
  const seit = url.searchParams.get('seit');
  return seit && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(seit) ? seit : null;
}

// Protokoll: ohne Parameter die neuesten 500 (Anzeige im Board); mit
// ?nach_id=<id> aufsteigend ab dieser id (Primaerschluessel, liest nur neue Zeilen)
async function protokollLesen(db, url) {
  // ?nr=<Nr>: Verlauf eines Punkts (aelteste zuerst; Index auf changelog.nr)
  const nr = parseInt(url.searchParams.get('nr'), 10);
  if (nr > 0) {
    const { results } = await db.prepare('SELECT * FROM changelog WHERE nr = ? ORDER BY id LIMIT 2000').bind(nr).all();
    return results;
  }
  const nachId = url.searchParams.get('nach_id');
  if (nachId == null) {
    const { results } = await db.prepare('SELECT * FROM changelog ORDER BY id DESC LIMIT 500').all();
    return results;
  }
  const limit = Math.min(5000, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 1000));
  const { results } = await db.prepare('SELECT * FROM changelog WHERE id > ? ORDER BY id LIMIT ?')
    .bind(Math.max(0, parseInt(nachId, 10) || 0), limit).all();
  return results;
}

async function listeEintraege(db, seit) {
  const { results } = await db.prepare(
    `SELECT nr, bereich, thema, prio, verantwortlicher, verantwortlichkeit, baugruppe, seite, nacharbeit, ziel_release, unterthema, komponenten, lh_titel, anforderung, release, faellig, status, todo, notiz,
            erstellt_am, erstellt_von, geaendert_am, geaendert_von,
            (SELECT json_group_array(json_object(
                       'i', CAST(j.key AS INTEGER),
                       'name', json_extract(j.value, '$.name'),
                       'len', length(json_extract(j.value, '$.src'))))
               FROM json_each(CASE WHEN json_valid(entries.bilder) THEN entries.bilder ELSE '[]' END) AS j
            ) AS bilder_meta
       FROM entries ${seit ? 'WHERE geaendert_am >= ?' : 'ORDER BY nr'}`
  ).bind(...(seit ? [seit] : [])).all();
  return results.map(row => {
    let meta = [];
    try { meta = JSON.parse(row.bilder_meta || '[]'); } catch { meta = []; }
    const bilder = meta
      .filter(m => m && m.len > 0)
      .sort((a, b) => a.i - b.i)
      .map(m => ({ name: m.name || '', src: bildUrl(row.nr, m.i, m.len) }));
    return { ...dbToEntry({ ...row, bilder: '[]' }), bilder };
  });
}

// Bilder aus dem urspruenglichen Startstand sind als Pfad auf eine statische
// Datei gespeichert (z. B. assets/img/fig01-....png), nicht als Bilddaten.
const ASSET_PFAD = /^\/?assets\/[A-Za-z0-9._\/-]+$/;

async function bildAusliefern(db, nr, i, url) {
  const row = await db.prepare(
    "SELECT json_extract(bilder, ?) AS src FROM entries WHERE nr = ? AND json_valid(bilder)"
  ).bind(`$[${Math.trunc(i)}].src`, nr).first();
  if (row && typeof row.src === 'string' && ASSET_PFAD.test(row.src) && !row.src.includes('..')) {
    return Response.redirect(new URL('/' + row.src.replace(/^\//, ''), url).toString(), 302);
  }
  const m = row && typeof row.src === 'string' ? /^data:([^;,]+);base64,/.exec(row.src) : null;
  if (!m) return json({ error: 'Bild nicht gefunden' }, 404);
  const bytes = Buffer.from(row.src.slice(m[0].length), 'base64');
  return new Response(bytes, {
    headers: {
      'content-type': m[1],
      // Die URL enthaelt ?v=<Laenge>; aendert sich das Bild, aendert sich die URL.
      'cache-control': 'private, max-age=31536000, immutable'
    }
  });
}

// Ersetzt Verweise (/api/bild/nr/i) durch die in der DB gespeicherten Bilddaten.
// Neue Bilder (data:-URLs) bleiben unveraendert; nicht aufloesbare fallen weg.
async function bilderAufloesen(db, bilder) {
  if (!Array.isArray(bilder)) return [];
  const out = [];
  for (const b of bilder) {
    if (!b || typeof b.src !== 'string') continue;
    const m = BILD_VERWEIS.exec(b.src);
    if (!m) { out.push({ name: b.name || '', src: b.src }); continue; }
    const row = await db.prepare(
      "SELECT json_extract(bilder, ?) AS src FROM entries WHERE nr = ? AND json_valid(bilder)"
    ).bind(`$[${+m[2]}].src`, +m[1]).first();
    // Gespeicherten Wert unveraendert uebernehmen – Bilddaten wie auch
    // Pfade auf statische Dateien (Startstand), sonst gingen diese verloren.
    if (row && typeof row.src === 'string' && row.src) {
      out.push({ name: b.name || '', src: row.src });
    }
  }
  return out;
}

/* -------------------------------------------------------- DB helpers */

// Neue Spalten legt der Worker selbst an (einmal je Isolate), damit ein Deploy
// nicht auf eine manuell ausgefuehrte Migration warten muss.
let schemaOk = false;
async function schemaSicherstellen(db) {
  if (schemaOk) return;
  try {
    await db.prepare("ALTER TABLE entries ADD COLUMN baugruppe TEXT DEFAULT ''").run();
  } catch (err) {
    if (!/duplicate column/i.test(String(err && err.message))) throw err;
  }
  for (const spalte of ['release', 'seite', 'nacharbeit', 'unterthema', 'lh_titel', 'anforderung', 'komponenten', 'erstellt_von']) {
    try {
      await db.prepare(`ALTER TABLE entries ADD COLUMN ${spalte} TEXT DEFAULT ''`).run();
    } catch (err) {
      if (!/duplicate column/i.test(String(err && err.message))) throw err;
    }
  }
  // Ziel-Release: beim erstmaligen Anlegen der Spalte bekommen alle schon
  // erledigten Punkte 4.1.1 (danach erledigt das normalize() bei jedem Speichern)
  let zielNeu = false;
  try {
    await db.prepare("ALTER TABLE entries ADD COLUMN ziel_release TEXT DEFAULT ''").run();
    zielNeu = true;
  } catch (err) {
    if (!/duplicate column/i.test(String(err && err.message))) throw err;
  }
  if (zielNeu) {
    const jetzt = new Date().toISOString();
    await db.batch([
      db.prepare(`INSERT INTO changelog (nr, text, wann, wer)
        SELECT nr, 'zielRelease: "–" → "${ZIEL_RELEASE_ERLEDIGT}" (automatisch, erledigt)', ?, 'Automatik'
        FROM entries WHERE status IN ('Erledigt', 'Closed') AND COALESCE(ziel_release, '') = ''`).bind(jetzt),
      db.prepare("UPDATE entries SET ziel_release = ? WHERE status IN ('Erledigt', 'Closed') AND COALESCE(ziel_release, '') = ''")
        .bind(ZIEL_RELEASE_ERLEDIGT)
    ]);
  }
  await db.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_entries_geaendert ON entries (geaendert_am)').run();
  // Einmalig: Status auf den neuen Workflow umstellen (Offen → Open,
  // In Arbeit → In Progress, Erledigt → Closed). Merker in settings, damit
  // nicht jede neue Worker-Instanz die Tabelle durchsucht.
  const statusV2 = await db.prepare("SELECT value FROM settings WHERE key = 'status_v2'").first();
  if (!statusV2) {
    const res = await db.prepare(`UPDATE entries SET status = CASE status
        WHEN 'Offen' THEN 'Open' WHEN 'In Arbeit' THEN 'In Progress' WHEN 'Erledigt' THEN 'Closed' END
      WHERE status IN ('Offen', 'In Arbeit', 'Erledigt')`).run();
    const n = (res && res.meta && res.meta.changes) || 0;
    const jetzt = new Date().toISOString();
    await db.batch([
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('status_v2', ?)").bind(jetzt),
      ...(n ? [db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)')
        .bind(`Status-Umstellung auf Open/Assigned/In Progress/In Review/Closed/Canceled: ${n} Punkte (Offen → Open, In Arbeit → In Progress, Erledigt → Closed)`, jetzt, 'Automatik')] : [])
    ]);
    // Offene Browser laden die volle Liste neu
    if (n) { try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ } }
  }
  // Einmalig: Ersteller aus dem Protokoll nachtragen (erster Eintrag "angelegt"
  // je Punkt). Punkte ohne solchen Eintrag (Excel-Startstand, alte Importe)
  // bleiben leer.
  const erstellerV1 = await db.prepare("SELECT value FROM settings WHERE key = 'ersteller_v1'").first();
  if (!erstellerV1) {
    const res = await db.prepare(`UPDATE entries SET erstellt_von = (
        SELECT c.wer FROM changelog c WHERE c.nr = entries.nr AND c.text LIKE 'angelegt%' ORDER BY c.id LIMIT 1)
      WHERE COALESCE(erstellt_von, '') = ''
        AND EXISTS (SELECT 1 FROM changelog c WHERE c.nr = entries.nr AND c.text LIKE 'angelegt%')`).run();
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ersteller_v1', ?)").bind(new Date().toISOString()).run();
    if (res && res.meta && res.meta.changes) { try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ } }
  }
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_changelog_nr ON changelog (nr)').run();
  // Einmalig: Ersteller von Punkten aus Excel-Importen nachtragen. Die Importe
  // stehen nur als Sammelzeile im Protokoll ("Excel-Import (zusammenführen):
  // … n neu"); passt das Anlagedatum eines Punkts zu genau einer Person, die an
  // dem Tag neue Punkte importiert hat, gilt sie als Ersteller.
  const erstellerV2 = await db.prepare("SELECT value FROM settings WHERE key = 'ersteller_v2'").first();
  if (!erstellerV2) {
    const importe = `FROM changelog c WHERE c.nr = 0 AND c.text LIKE 'Excel-Import%' AND c.text NOT LIKE '%ersetzen%'
        AND c.text NOT LIKE '%, 0 neu' AND substr(c.wann, 1, 10) = entries.erstellt_am`;
    const res = await db.prepare(`UPDATE entries SET erstellt_von = (SELECT MIN(c.wer) ${importe}) || ' (Excel-Import)'
      WHERE COALESCE(erstellt_von, '') = '' AND COALESCE(erstellt_am, '') <> ''
        AND (SELECT COUNT(DISTINCT c.wer) ${importe}) = 1`).run();
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ersteller_v2', ?)").bind(new Date().toISOString()).run();
    if (res && res.meta && res.meta.changes) { try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ } }
  }
  // Einmalig: Schreibweise "Jannik Goez" auf "Jannik Göz" vereinheitlichen
  // (Verantwortlicher), mit Eintrag im Verlauf der betroffenen Punkte.
  const namenV1 = await db.prepare("SELECT value FROM settings WHERE key = 'namen_v1'").first();
  if (!namenV1) {
    const jetzt = new Date().toISOString();
    const wo = "WHERE verantwortlicher LIKE '%Jannik Goez%'";
    const res = await db.batch([
      db.prepare(`INSERT INTO changelog (nr, text, wann, wer)
        SELECT nr, 'verantwortlicher: "' || verantwortlicher || '" → "' || replace(verantwortlicher, 'Jannik Goez', 'Jannik Göz') || '"', ?, 'Automatik'
          FROM entries ${wo}`).bind(jetzt),
      db.prepare(`UPDATE entries SET verantwortlicher = replace(verantwortlicher, 'Jannik Goez', 'Jannik Göz'), geaendert_am = ? ${wo}`).bind(jetzt),
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('namen_v1', ?)").bind(jetzt)
    ]);
    const n = (res[1] && res[1].meta && res[1].meta.changes) || 0;
    if (n) {
      await db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)')
        .bind(`Namen vereinheitlicht: Jannik Goez → Jannik Göz (${n} Punkte)`, jetzt, 'Automatik').run();
      try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ }
    }
  }
  // Einmalig: Aenderungen vom Pre-Series Development Server (11.11.2026,
  // Karoly Beres) uebernehmen. Nur Punkte, bei denen hier noch Karoly Beres
  // verantwortlich ist; Status nur von Open/In Progress auf Assigned,
  // Faelligkeit/Seite nur wenn leer. Jede Aenderung steht im Verlauf.
  const abgleichV1 = await db.prepare("SELECT value FROM settings WHERE key = 'abgleich_server_v1'").first();
  if (!abgleichV1) {
    const jetzt = new Date().toISOString();
    const wer = 'Karoly Beres (Abgleich Pre-Series-Server)';
    const ALT = 'Karoly Beres';
    const liste = [
      { nr: 11124, verant: 'Margit Kubale', status: 'Assigned', faellig: '2026-11-13' },
      { nr: 11128, verant: 'Josef Mecid' },
      { nr: 11130, verant: 'Margit Kubale', status: 'Assigned' },
      { nr: 11131, verant: 'Margit Kubale', status: 'Assigned' },
      { nr: 11132, verant: 'Andreas Kopp', status: 'Assigned' },
      { nr: 11133, verant: 'Alexander Mayer', status: 'Assigned', seite: 'Beidseitig' },
      { nr: 11138, verant: 'Josef Mecid', status: 'Assigned' },
      { nr: 11139, verant: 'Alexander Mayer', status: 'Assigned' },
      { nr: 11143, verant: 'Josef Mecid', status: 'Assigned' }
    ];
    const stmts = [];
    const log = (nr, feld, ausdruckNeu, bedingung, ...werte) => stmts.push(db.prepare(
      `INSERT INTO changelog (nr, text, wann, wer) SELECT nr, '${feld}: "' || COALESCE(${feld}, '') || '" → "' || ${ausdruckNeu} || '"', ?, ?
         FROM entries WHERE nr = ? AND verantwortlicher LIKE '%${ALT}%' AND ${bedingung}`).bind(...werte, jetzt, wer, nr));
    for (const p of liste) {
      // Reihenfolge: erst Status/Faelligkeit/Seite (solange Karoly Beres noch eingetragen ist), zuletzt Verantwortlicher
      if (p.status) {
        log(p.nr, 'status', '?', "status IN ('Open', 'In Progress')", p.status);
        stmts.push(db.prepare(`UPDATE entries SET status = ?, geaendert_am = ?, geaendert_von = ?
          WHERE nr = ? AND verantwortlicher LIKE '%${ALT}%' AND status IN ('Open', 'In Progress')`).bind(p.status, jetzt, wer, p.nr));
      }
      for (const feld of ['faellig', 'seite']) {
        if (!p[feld]) continue;
        log(p.nr, feld, '?', `COALESCE(${feld}, '') = ''`, p[feld]);
        stmts.push(db.prepare(`UPDATE entries SET ${feld} = ?, geaendert_am = ?, geaendert_von = ?
          WHERE nr = ? AND verantwortlicher LIKE '%${ALT}%' AND COALESCE(${feld}, '') = ''`).bind(p[feld], jetzt, wer, p.nr));
      }
      log(p.nr, 'verantwortlicher', `replace(verantwortlicher, '${ALT}', ?)`, '1 = 1', p.verant);
      stmts.push(db.prepare(`UPDATE entries SET verantwortlicher = replace(verantwortlicher, '${ALT}', ?), geaendert_am = ?, geaendert_von = ?
        WHERE nr = ? AND verantwortlicher LIKE '%${ALT}%'`).bind(p.verant, jetzt, wer, p.nr));
      stmts.push(null); // Marke: letztes Update dieses Punkts
    }
    const echte = stmts.filter(Boolean);
    const res = await db.batch(echte);
    // Welche Punkte wurden uebernommen? (Verantwortlicher-Update je Punkt)
    const uebernommen = [], uebersprungen = [];
    let k = -1, p = 0;
    for (const s of stmts) {
      if (s === null) { ((res[k].meta && res[k].meta.changes) ? uebernommen : uebersprungen).push(liste[p].nr); p++; continue; }
      k++;
    }
    await db.batch([
      db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)').bind(
        `Abgleich Pre-Series-Server (Änderungen vom 11.11.2026): ${uebernommen.length} Punkte übernommen` +
        (uebernommen.length ? ` (${uebernommen.join(', ')})` : '') +
        (uebersprungen.length ? `; übersprungen, da nicht mehr Karoly Beres verantwortlich oder nicht vorhanden: ${uebersprungen.join(', ')}` : ''),
        jetzt, 'Automatik'),
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('abgleich_server_v1', ?)").bind(jetzt)
    ]);
    if (uebernommen.length) { try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ } }
  }
  // Einmalig (12/2026): neue Regeln auf die ganze OPL anwenden, jede Aenderung im Verlauf:
  // Assigned → Open, Bein/Fuß → Beine, Verantwortliche nach Baugruppe, Seite Beidseitig.
  const regelnV1 = await db.prepare("SELECT value FROM settings WHERE key = 'regeln_v1'").first();
  if (!regelnV1) {
    const jetzt = new Date().toISOString();
    const wer = 'Automatik (Standardregeln)';
    const stmts = [];
    // Verlaufszeile + Aenderung fuer eine Bedingung
    const regel = (feld, neuAusdruck, wo, werte = []) => {
      stmts.push(db.prepare(`INSERT INTO changelog (nr, text, wann, wer)
        SELECT nr, '${feld}: "' || COALESCE(${feld}, '') || '" → "' || ${neuAusdruck} || '"', ?, ? FROM entries WHERE ${wo}`)
        .bind(...werte, jetzt, wer, ...werte));
      stmts.push(db.prepare(`UPDATE entries SET ${feld} = ${neuAusdruck}, geaendert_am = ?, geaendert_von = ? WHERE ${wo}`)
        .bind(...werte, jetzt, wer, ...werte));
    };
    regel('status', "'Open'", "status = 'Assigned'");
    regel('baugruppe', "'Beine'", "baugruppe IN ('Bein', 'Fuß')");
    for (const [bg, name] of Object.entries(VERANT_STANDARD)) {
      // Platzhalter: erst Wert (fuer den Ausdruck), dann Baugruppe und Wert (fuer WHERE)
      stmts.push(db.prepare(`INSERT INTO changelog (nr, text, wann, wer)
        SELECT nr, 'verantwortlicher: "' || COALESCE(verantwortlicher, '') || '" → "' || ? || '"', ?, ?
          FROM entries WHERE baugruppe = ? AND COALESCE(verantwortlicher, '') <> ?`).bind(name, jetzt, wer, bg, name));
      stmts.push(db.prepare(`UPDATE entries SET verantwortlicher = ?, geaendert_am = ?, geaendert_von = ?
        WHERE baugruppe = ? AND COALESCE(verantwortlicher, '') <> ?`).bind(name, jetzt, wer, bg, name));
    }
    regel('seite', "'Beidseitig'", "baugruppe IN ('Arm', 'Beine') AND COALESCE(seite, '') = ''");
    stmts.push(db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('regeln_v1', ?)").bind(jetzt));
    const res = await db.batch(stmts);
    const n = res.filter((r, i) => i % 2 === 1 && i < res.length - 1).reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
    await db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)')
      .bind(`Standardregeln angewendet: ${n} Änderungen (Assigned → Open, Bein/Fuß → Beine, Verantwortliche nach Baugruppe, Seite Beidseitig)`, jetzt, 'Automatik').run();
    if (n) { try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ } }
  }
  // Einmalig (12/2026): Übergreifend + Montage (Thema "Montage & Service" oder Bereich
  // "Montage/Fertigung") → Marc Zinner, mit Verlaufseintrag
  const regelnV2 = await db.prepare("SELECT value FROM settings WHERE key = 'regeln_v2'").first();
  if (!regelnV2) {
    const jetzt = new Date().toISOString();
    const wo = "baugruppe = 'Übergreifend' AND (thema = 'Montage & Service' OR bereich = 'Montage/Fertigung') AND COALESCE(verantwortlicher, '') <> 'Marc Zinner'";
    const res = await db.batch([
      db.prepare(`INSERT INTO changelog (nr, text, wann, wer) SELECT nr, 'verantwortlicher: "' || COALESCE(verantwortlicher, '') || '" → "Marc Zinner"', ?, 'Automatik (Standardregeln)' FROM entries WHERE ${wo}`).bind(jetzt),
      db.prepare(`UPDATE entries SET verantwortlicher = 'Marc Zinner', geaendert_am = ?, geaendert_von = 'Automatik (Standardregeln)' WHERE ${wo}`).bind(jetzt),
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('regeln_v2', ?)").bind(jetzt)
    ]);
    const n = (res[1].meta && res[1].meta.changes) || 0;
    if (n) {
      await db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)')
        .bind(`Standardregel angewendet: Übergreifend + Montage → Marc Zinner (${n} Punkte)`, jetzt, 'Automatik').run();
      try { await standErhoehen(db, true); } catch (e) { /* nur Hinweis */ }
    }
  }
  await db.prepare(`CREATE TABLE IF NOT EXISTS lastenheft_ziele (
    schluessel TEXT PRIMARY KEY, anforderung TEXT NOT NULL DEFAULT '', ziel TEXT NOT NULL DEFAULT '',
    geaendert_am TEXT NOT NULL DEFAULT '', geaendert_von TEXT NOT NULL DEFAULT '')`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS forderungen (
    id INTEGER PRIMARY KEY AUTOINCREMENT, kategorie TEXT NOT NULL, text TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', beispiele TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL DEFAULT 0,
    geaendert_am TEXT NOT NULL DEFAULT '', geaendert_von TEXT NOT NULL DEFAULT '')`).run();
  // Releases-Tabelle beim ersten Mal mit den Gen4-Releases vorbelegen;
  // spaeter geloeschte Releases kommen dadurch nicht wieder.
  const vorhanden = await db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'releases'"
  ).first();
  if (!vorhanden) {
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS releases (
        name TEXT PRIMARY KEY, ziel TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Geplant',
        beschreibung TEXT NOT NULL DEFAULT '', geaendert_am TEXT NOT NULL DEFAULT '')`),
      ...['4.0.1', '4.0.2', '4.0.3'].map(n =>
        db.prepare('INSERT OR IGNORE INTO releases (name) VALUES (?)').bind(n))
    ]);
  }
  // Einmalig (12/2026): Unterthema "Musterbau" unter "Montage & Service" ergaenzen
  if (!(await db.prepare("SELECT value FROM settings WHERE key = 'kat_musterbau_v1'").first())) {
    const k = await kategorienLaden(db);
    const l = k.unterthemen['Montage & Service'] || [];
    if (!l.includes('Musterbau')) l.push('Musterbau');
    const neu = { ...k, unterthemen: { ...k.unterthemen, 'Montage & Service': l } };
    const jetzt = new Date().toISOString();
    await db.batch([
      db.prepare("INSERT INTO settings (key, value) VALUES ('kategorien', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(JSON.stringify(neu)),
      db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (0, ?, ?, ?)').bind('Kategorie ergänzt: Montage & Service › Musterbau', jetzt, 'Automatik'),
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('kat_musterbau_v1', ?)").bind(jetzt)
    ]);
  }
  schemaOk = true;
}

// Status-Workflow (muss zu store.js passen); Closed und Canceled = abgeschlossen
const STATUS_LISTE = ['Open', 'In Progress', 'In Review', 'Closed', 'Canceled'];
// Alte Werte (bis 11/2026) und Schreibvarianten
// "Assigned" gibt es seit 12/2026 nicht mehr (Zuordnung steckt in der Person) → Open
const STATUS_ALT = { offen: 'Open', inarbeit: 'In Progress', erledigt: 'Closed', cancelled: 'Canceled', done: 'Closed', assigned: 'Open', zugewiesen: 'Open' };
function statusNormalisieren(v) {
  const k = String(v || '').toLowerCase().replace(/[^a-z]/g, '');
  return STATUS_LISTE.find(s => s.toLowerCase().replace(/[^a-z]/g, '') === k) || STATUS_ALT[k] || '';
}

// Ziel-Release je Punkt (feste Auswahl); abgeschlossene (Closed) Punkte ohne Angabe → 4.1.1
const ZIEL_RELEASES = ['4.1.1', '4.1.2', '4.1.3', '4.1.4', '4.2.0'];

// Baugruppen (muss zu store.js passen): Bein und Fuß laufen unter "Beine"
const BAUGRUPPEN_LISTE = ['Kopf', 'Torso', 'Arm', 'Pelvis/Hüfte', 'Beine', 'Übergreifend'];
const BAUGRUPPE_ALT = { 'Bein': 'Beine', 'Fuß': 'Beine', 'Fuss': 'Beine' };
// Paarige Baugruppen: Seite standardmaessig "Beidseitig"
const PAARIG = ['Arm', 'Beine'];
// Standard-Verantwortliche je Baugruppe (im Punkt von Hand aenderbar)
const VERANT_STANDARD = { 'Arm': 'Jannik Göz', 'Beine': 'Marc Gunia', 'Torso': 'Hendrix Mortimore', 'Pelvis/Hüfte': 'Wilson Colin', 'Kopf': 'Marc Zinner' };
const BEREICHE_LISTE = ['Hardware/Mechanik', 'Elektrik/Elektronik', 'Simulation/Berechnung', 'Montage/Fertigung', 'Design', 'Software', 'Advanced Development'];

// Regeln fuer Standardwerte (Admins aendern sie im Tool; gespeichert in settings.regeln).
// personen: erste passende Regel gewinnt, Regeln mit Bedingung (Bereich/Thema) vor allgemeinen.
const REGELN_STANDARD = {
  personen: [
    { baugruppe: 'Übergreifend', feld: 'thema', wert: 'Montage & Service', person: 'Marc Zinner' },
    { baugruppe: 'Übergreifend', feld: 'bereich', wert: 'Montage/Fertigung', person: 'Marc Zinner' },
    ...Object.entries(VERANT_STANDARD).map(([baugruppe, person]) => ({ baugruppe, feld: '', wert: '', person }))
  ],
  zielRelease: '4.1.3',  // Vorbelegung fuer neue Punkte
  seite: 'Beidseitig'    // Vorbelegung bei Arm/Beine
};
let aktuelleRegeln = REGELN_STANDARD;

function regelnPruefen(r) {
  const fehler = [];
  const themen = Object.keys(UNTERTHEMEN);
  const personen = (Array.isArray(r && r.personen) ? r.personen : []).slice(0, 60).map(x => ({
    baugruppe: String(x.baugruppe || ''), feld: String(x.feld || ''), wert: String(x.wert || ''), person: String(x.person || '').trim().slice(0, 80)
  })).filter(x => x.person);
  personen.forEach((x, i) => {
    if (!BAUGRUPPEN_LISTE.includes(x.baugruppe)) fehler.push(`Regel ${i + 1}: Baugruppe "${x.baugruppe}" unbekannt`);
    if (!['', 'bereich', 'thema'].includes(x.feld)) fehler.push(`Regel ${i + 1}: Bedingung unbekannt`);
    if (x.feld === 'bereich' && !BEREICHE_EFF.includes(x.wert)) fehler.push(`Regel ${i + 1}: Bereich "${x.wert}" unbekannt`);
    if (x.feld === 'thema' && !themen.includes(x.wert)) fehler.push(`Regel ${i + 1}: Thema "${x.wert}" unbekannt`);
    if (!x.feld) x.wert = '';
  });
  const zielRelease = ZIEL_RELEASES.includes(r && r.zielRelease) ? r.zielRelease : '';
  const seite = ['Links', 'Rechts', 'Beidseitig'].includes(r && r.seite) ? r.seite : '';
  return { regeln: { personen, zielRelease, seite }, fehler };
}

// Regeln und Kategorien aus settings mit einer Abfrage laden und je Instanz 60 s merken
// (Aenderungen per PUT gelten in derselben Instanz sofort, in anderen nach spaetestens 60 s)
let einstellungenZeit = 0;
async function einstellungenLaden(db) {
  if (Date.now() - einstellungenZeit < 60e3) return;
  const { results } = await db.prepare("SELECT key, value FROM settings WHERE key IN ('regeln', 'kategorien')").all();
  const wert = k => (results.find(r => r.key === k) || {}).value;
  let kat = KATEGORIEN_LEER;
  try { if (wert('kategorien')) { const p = kategorienPruefen(JSON.parse(wert('kategorien'))); if (!p.fehler.length) kat = p.kategorien; } } catch (e) { /* leer */ }
  kategorienSetzen(kat);
  let reg = REGELN_STANDARD;
  try { if (wert('regeln')) { const p = regelnPruefen(JSON.parse(wert('regeln'))); if (!p.fehler.length) reg = p.regeln; } } catch (e) { /* Standard */ }
  aktuelleRegeln = reg;
  einstellungenZeit = Date.now();
}

async function regelnLaden(db) {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'regeln'").first();
    if (row && row.value) {
      const { regeln, fehler } = regelnPruefen(JSON.parse(row.value));
      if (!fehler.length) return regeln;
    }
  } catch (e) { /* Standard nehmen */ }
  return REGELN_STANDARD;
}

// Passende Personen-Regel fuer einen Punkt (Bedingungen zuerst)
function standardRegel(regeln, e) {
  const l = (regeln && regeln.personen) || [];
  const passt = x => x.baugruppe === e.baugruppe && (!x.feld || e[x.feld] === x.wert);
  return l.find(x => x.feld && passt(x)) || l.find(x => !x.feld && passt(x)) || null;
}
function standardPerson(regeln, e) {
  const r = standardRegel(regeln, e);
  return r ? r.person : '';
}

// Personen-Regeln auf alle Punkte anwenden (jede Aenderung im Verlauf)
async function regelnAnwenden(db, regeln, wer) {
  const { results } = await db.prepare('SELECT nr, baugruppe, bereich, thema, verantwortlicher FROM entries').all();
  const jetzt = new Date().toISOString();
  const stmts = [];
  for (const e of results) {
    const soll = standardPerson(regeln, e);
    if (!soll || (e.verantwortlicher || '') === soll) continue;
    stmts.push(db.prepare('INSERT INTO changelog (nr, text, wann, wer) VALUES (?, ?, ?, ?)')
      .bind(e.nr, `verantwortlicher: "${e.verantwortlicher || ''}" → "${soll}"`, jetzt, wer));
    stmts.push(db.prepare('UPDATE entries SET verantwortlicher = ?, geaendert_am = ?, geaendert_von = ? WHERE nr = ?').bind(soll, jetzt, wer, e.nr));
  }
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  return stmts.length / 2;
}
const ZIEL_RELEASE_ERLEDIGT = '4.1.1';

// Unterthemen je fester Kategorie (zweite Ebene); muss zu store.js passen
const UNTERTHEMEN_BASIS = {
  'Kollision & Bauraum': ['Bewegungsbereich & Endanschläge', 'Kabel- & Steckerfreigang', 'Aussparungen & Ausschnitte', 'Bauraum Aktuatoren & Gelenke', 'Bauraum Elektronik & Komponenten', 'Gehäuse & Shells', 'Kollisionsprüfung & Review'],
  'Kabel & Steckverbinder': ['Glasfaser & Trennstellen', 'Vorkonfektionierte Kabel & Kabelbaum', 'Stecker- & Kabeltypen', 'Kabelplan & Routing', 'Zugentlastung & Fixierung'],
  'Montage & Service': ['Montagereihenfolge', 'Zugänglichkeit & Werkzeug', 'Ausrichtung & Passstifte', 'Demontage & Service', 'Montageanleitung & Kennzeichnung', 'Funktionsprüfung im Aufbau'],
  'Verbindungstechnik & Toleranzen': ['Schrauben & Gewinde', 'Passungen & Toleranzen', 'Lager & Lagersitze', 'Schraubensicherung'],
  'Poka Yoke & Varianten': ['Verwechslungsschutz', 'Links/Rechts-Varianten', 'Gleichteile'],
  'Auslegung & Simulation': ['Festigkeit & FEM', 'Lastfälle & Spezifikation', 'Aktuator-Auslegung', 'Anschläge & Federn'],
  'Thermik': ['Kühlung & Lüftung', 'Wärmeabfuhr Aktuatoren & Elektronik'],
  'Elektronik & Software': ['Platinen & Sensorik', 'Stromversorgung & Batterie', 'Kommunikation & Bus', 'Software & Tests'],
  'BOM/CAD & Dokumentation': ['BOM', 'CAD-Daten & Modellpflege', 'Zeichnungen & Normteile', 'Prozesse & Freigabe'],
  'Industrialisierung & Design': ['Fertigungsverfahren', 'Montagekonzept & Vorrichtungen', 'Design & Optik', 'Verpackung & Logistik', 'Serienreife & Kosten']
};
// Wirksame Liste: Basis plus eigene Kategorien der Admins (settings.kategorien), je Anfrage neu
let UNTERTHEMEN = UNTERTHEMEN_BASIS;
let BEREICHE_EFF = BEREICHE_LISTE;
const KATEGORIEN_LEER = { bereiche: [], themen: [], unterthemen: {} };
let kategorienExtra = KATEGORIEN_LEER;

function kategorienSetzen(k) {
  kategorienExtra = k || KATEGORIEN_LEER;
  BEREICHE_EFF = BEREICHE_LISTE.concat(kategorienExtra.bereiche.filter(b => !BEREICHE_LISTE.includes(b)));
  const u = {};
  for (const [t, l] of Object.entries(UNTERTHEMEN_BASIS)) u[t] = l.slice();
  for (const t of kategorienExtra.themen) if (!u[t]) u[t] = [];
  for (const [t, l] of Object.entries(kategorienExtra.unterthemen)) {
    if (!u[t]) continue;
    for (const x of l) if (!u[t].includes(x)) u[t].push(x);
  }
  UNTERTHEMEN = u;
}

async function kategorienLaden(db) {
  try {
    const row = await db.prepare("SELECT value FROM settings WHERE key = 'kategorien'").first();
    if (row && row.value) { const { kategorien, fehler } = kategorienPruefen(JSON.parse(row.value)); if (!fehler.length) return kategorien; }
  } catch (e) { /* leer */ }
  return KATEGORIEN_LEER;
}

// Eigene Kategorien pruefen: kurze Texte, keine Dopplungen mit der Basis
function kategorienPruefen(k) {
  const fehler = [];
  const sauber = v => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const liste = (a, basis) => [...new Set((Array.isArray(a) ? a : []).map(sauber).filter(Boolean))].filter(x => !basis.includes(x)).slice(0, 50);
  const bereiche = liste(k && k.bereiche, BEREICHE_LISTE);
  const themen = liste(k && k.themen, Object.keys(UNTERTHEMEN_BASIS));
  const alleThemen = Object.keys(UNTERTHEMEN_BASIS).concat(themen);
  const unterthemen = {};
  for (const [t, l] of Object.entries((k && k.unterthemen) || {})) {
    if (!alleThemen.includes(t)) { fehler.push(`Unbekanntes Thema "${t}"`); continue; }
    const neu = liste(l, UNTERTHEMEN_BASIS[t] || []);
    if (neu.length) unterthemen[t] = neu;
  }
  return { kategorien: { bereiche, themen, unterthemen }, fehler };
}

// Komponenten: Teilenummern/Kennungen, gespeichert als "4101, 4701, X8" (wie im Client)
function komponentenNormalisieren(v) {
  const gesehen = new Set();
  return String(v ?? '').split(/[\s,;|]+/)
    .map(t => t.trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').toUpperCase())
    .filter(t => t && t.length <= 30 && /^[A-Z0-9][A-Z0-9._\/-]*$/.test(t) && !gesehen.has(t) && gesehen.add(t))
    .slice(0, 30).join(', ');
}

function normalize(e) {
  const BEREICHE = [
    'Hardware/Mechanik','Elektrik/Elektronik','Simulation/Berechnung',
    'Montage/Fertigung','Design','Software','Advanced Development'
  ];
  const PRIOS = ['Hoch','Mittel','Niedrig'];
  const STATI = STATUS_LISTE;
  const VERANTWORTLICHKEITEN = ['Advanced Development','Pre Series'];
  const BAUGRUPPEN = BAUGRUPPEN_LISTE;
  const baugruppe = BAUGRUPPE_ALT[e.baugruppe] || (BAUGRUPPEN.includes(e.baugruppe) ? e.baugruppe : '');
  // Seite aus Sicht des Roboters
  const SEITEN = ['Links','Rechts','Beidseitig'];
  // Nacharbeit an bestehenden Teilen
  const NACHARBEIT = ['Re-Milling','Modification','Re-Milling + Modification'];
  const status = statusNormalisieren(e.status) || 'Open';
  let zielRelease = ZIEL_RELEASES.includes(e.zielRelease) ? e.zielRelease : '';
  // Abgeschlossene (Closed) Punkte ohne Ziel-Release laufen automatisch unter 4.1.1
  if (status === 'Closed' && !zielRelease) zielRelease = ZIEL_RELEASE_ERLEDIGT;
  return {
    nr: e.nr,
    bereich: BEREICHE_EFF.includes(e.bereich) ? e.bereich : BEREICHE_EFF[0],
    thema: e.thema || '',
    prio: PRIOS.includes(e.prio) ? e.prio : 'Mittel',
    verantwortlicher: String(e.verantwortlicher || '').trim() || standardPerson(aktuelleRegeln, { baugruppe, bereich: e.bereich, thema: e.thema }) || '',
    verantwortlichkeit: VERANTWORTLICHKEITEN.includes(e.verantwortlichkeit) ? e.verantwortlichkeit : '',
    baugruppe,
    seite: SEITEN.includes(e.seite) ? e.seite : (PAARIG.includes(baugruppe) ? (aktuelleRegeln.seite || '') : ''),
    nacharbeit: NACHARBEIT.includes(e.nacharbeit) ? e.nacharbeit : '',
    zielRelease,
    // nur gueltig, wenn es zum gewaehlten Thema gehoert (Themenwechsel leert es)
    unterthema: (UNTERTHEMEN[e.thema] || []).includes(e.unterthema) ? e.unterthema : '',
    komponenten: komponentenNormalisieren(e.komponenten),
    // Lastenheft: Kurztitel und Anforderung (Zielzustand) zum OPL-Punkt
    lhTitel: String(e.lhTitel || '').trim().slice(0, 200),
    anforderung: String(e.anforderung || '').trim().slice(0, 4000),
    release: releaseName(e.release),
    faellig: e.faellig || '',
    status,
    todo: e.todo || '',
    bilder: Array.isArray(e.bilder) ? e.bilder : [],
    notiz: e.notiz || '',
    erstelltAm: e.erstelltAm || new Date().toISOString().slice(0, 10),
    erstelltVon: String(e.erstelltVon || '').trim().slice(0, 120),
    geaendertAm: e.geaendertAm || '',
    geaendertVon: e.geaendertVon || ''
  };
}

function dbToEntry(row) {
  let bilder = [];
  try { bilder = JSON.parse(row.bilder || '[]'); } catch { bilder = []; }
  return {
    nr: row.nr,
    bereich: row.bereich,
    thema: row.thema,
    prio: row.prio,
    verantwortlicher: row.verantwortlicher,
    verantwortlichkeit: row.verantwortlichkeit || '',
    baugruppe: row.baugruppe || '',
    seite: row.seite || '',
    nacharbeit: row.nacharbeit || '',
    zielRelease: row.ziel_release || '',
    unterthema: row.unterthema || '',
    komponenten: row.komponenten || '',
    lhTitel: row.lh_titel || '',
    anforderung: row.anforderung || '',
    release: row.release || '',
    faellig: row.faellig,
    status: row.status,
    todo: row.todo,
    bilder,
    notiz: row.notiz,
    erstelltAm: row.erstellt_am || '',
    erstelltVon: row.erstellt_von || '',
    geaendertAm: row.geaendert_am,
    geaendertVon: row.geaendert_von
  };
}

function insertStmt(db, e) {
  return db.prepare(
    `INSERT INTO entries (nr, bereich, thema, prio, verantwortlicher, verantwortlichkeit, baugruppe, seite, nacharbeit, ziel_release, unterthema, komponenten, lh_titel, anforderung, release, faellig, status, todo, bilder, notiz, erstellt_am, erstellt_von, geaendert_am, geaendert_von)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(e.nr, e.bereich, e.thema, e.prio, e.verantwortlicher, e.verantwortlichkeit, e.baugruppe, e.seite, e.nacharbeit, e.zielRelease, e.unterthema, e.komponenten, e.lhTitel, e.anforderung, e.release, e.faellig, e.status, e.todo,
         JSON.stringify(e.bilder), e.notiz, e.erstelltAm, e.erstelltVon || '', e.geaendertAm, e.geaendertVon);
}

async function insertEntry(db, e) { await insertStmt(db, e).run(); }

function updateStmt(db, e) {
  // erstellt_am ist unveraenderlich, sobald gesetzt – ein leerer/fehlender
  // Wert in der DB wird aber mit dem mitgeschickten Wert aufgefuellt (Backfill).
  return db.prepare(
    `UPDATE entries SET bereich=?, thema=?, prio=?, verantwortlicher=?, verantwortlichkeit=?, baugruppe=?, seite=?, nacharbeit=?, ziel_release=?, unterthema=?, komponenten=?, lh_titel=?, anforderung=?, release=?, faellig=?, status=?, todo=?, bilder=?, notiz=?,
       erstellt_am = CASE WHEN erstellt_am IS NULL OR erstellt_am = '' THEN ? ELSE erstellt_am END,
       geaendert_am=?, geaendert_von=?
     WHERE nr=?`
  ).bind(e.bereich, e.thema, e.prio, e.verantwortlicher, e.verantwortlichkeit, e.baugruppe, e.seite, e.nacharbeit, e.zielRelease, e.unterthema, e.komponenten, e.lhTitel, e.anforderung, e.release, e.faellig, e.status, e.todo,
         JSON.stringify(e.bilder), e.notiz, e.erstelltAm, e.geaendertAm, e.geaendertVon, e.nr);
}

async function updateEntry(db, e) { await updateStmt(db, e).run(); }

async function logChange(db, nr, text, wer) {
  await db.prepare(
    'INSERT INTO changelog (nr, text, wann, wer) VALUES (?, ?, ?, ?)'
  ).bind(nr, text, new Date().toISOString(), wer || 'unbekannt').run();
}

/* -------------------------------------------------------- Response helpers */

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function corsResponse(res) {
  const h = new Headers(res.headers);
  h.set('access-control-allow-origin', '*');
  h.set('access-control-allow-methods', 'GET,POST,PUT,DELETE,OPTIONS');
  h.set('access-control-allow-headers', 'content-type');
  return new Response(res.body, { status: res.status, headers: h });
}
