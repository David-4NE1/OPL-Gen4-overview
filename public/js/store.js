/*
 * store.js – Datenhaltung mit Cloudflare D1 als Backend.
 *
 * Lädt beim Start alle Einträge per API, hält sie im Speicher und
 * synchronisiert Änderungen im Hintergrund zurück an die API.
 * localStorage dient als Offline-Fallback und Zwischenspeicher.
 */
(function (global) {
  'use strict';

  var API = (function () {
    // Wenn die Seite direkt vom Worker/Pages kommt, ist die API relativ.
    // Ansonsten konfigurierbar:
    var base = global.__OPL_API_BASE || '';
    return {
      get:    function (p) { return fetch(base + p).then(toJSON); },
      post:   function (p, d) { return fetch(base + p, { method: 'POST', headers: CT, body: JSON.stringify(d) }).then(toJSON); },
      put:    function (p, d) { return fetch(base + p, { method: 'PUT', headers: CT, body: JSON.stringify(d) }).then(toJSON); },
      del:    function (p) { return fetch(base + p, { method: 'DELETE' }).then(toJSON); }
    };
    function toJSON(r) {
      // Sitzung abgelaufen oder Zugang entzogen: neu laden zeigt die Anmeldung
      if (r.status === 401 && !global.__OPL_NEU_LADEN) {
        global.__OPL_NEU_LADEN = true;
        global.location.reload();
      }
      if (!r.ok) {
        return r.json().catch(function () { return {}; }).then(function (e) {
          var err = new Error(e.error || r.statusText);
          err.status = r.status;
          err.body = e;
          throw err;
        });
      }
      return r.json();
    }
  })();
  var CT = { 'content-type': 'application/json' };

  var KEY = 'opl.4ne1.gen4.v1';

  var BEREICHE = [
    'Hardware/Mechanik', 'Elektrik/Elektronik', 'Simulation/Berechnung',
    'Montage/Fertigung', 'Design', 'Software', 'Advanced Development'
  ];
  var PRIOS = ['Hoch', 'Mittel', 'Niedrig'];
  // Status-Workflow; Closed und Canceled gelten als abgeschlossen
  var STATI = ['Open', 'In Progress', 'In Review', 'Closed', 'Canceled'];
  var STATUS_ABGESCHLOSSEN = ['Closed', 'Canceled'];
  // Alte Werte (bis 11/2026) und Schreibvarianten auf die neuen abbilden
  var STATUS_ALT = { offen: 'Open', inarbeit: 'In Progress', erledigt: 'Closed', cancelled: 'Canceled', done: 'Closed', inprogress: 'In Progress', inreview: 'In Review', assigned: 'Open', zugewiesen: 'Open' };
  function statusNormalisieren(s) {
    var k = String(s || '').toLowerCase().replace(/[^a-z]/g, '');
    for (var i = 0; i < STATI.length; i++) if (STATI[i].toLowerCase().replace(/[^a-z]/g, '') === k) return STATI[i];
    return STATUS_ALT[k] || '';
  }
  function istErledigt(e) {
    var s = e && typeof e === 'object' ? e.status : e;
    return STATUS_ABGESCHLOSSEN.indexOf(s) >= 0;
  }
  var VERANTWORTLICHKEITEN = ['Advanced Development', 'Pre Series'];
  // Feste Themen (Pflicht beim Speichern im Tool); der konkrete Ort/Inhalt steht im To Do
  var THEMEN = [
    'Kollision & Bauraum', 'Kabel & Steckverbinder', 'Montage & Service',
    'Verbindungstechnik & Toleranzen', 'Poka Yoke & Varianten', 'Auslegung & Simulation',
    'Thermik', 'Elektronik & Software', 'BOM/CAD & Dokumentation', 'Industrialisierung & Design'
  ];
  // Reihenfolge von Kopf bis Fuß
  var BAUGRUPPEN = ['Kopf', 'Torso', 'Arm', 'Pelvis/Hüfte', 'Beine', 'Übergreifend'];
  var BAUGRUPPE_ALT = { 'Bein': 'Beine', 'Fuß': 'Beine', 'Fuss': 'Beine' };
  // Paarige Baugruppen: Seite standardmaessig "Beidseitig"
  var PAARIG = ['Arm', 'Beine'];
  // Standard-Verantwortliche je Baugruppe (muss zu worker/index.js passen)
  var VERANT_STANDARD = { 'Arm': 'Jannik Göz', 'Beine': 'Marc Gunia', 'Torso': 'Hendrix Mortimore', 'Pelvis/Hüfte': 'Wilson Colin', 'Kopf': 'Marc Zinner' };
  // Regeln fuer Standardwerte (vom Server: GET /api/regeln; Admins aendern sie im Tool).
  // Bis zum Laden gilt dieser Stand (wie REGELN_STANDARD im Worker).
  var regeln = {
    personen: [
      { baugruppe: 'Übergreifend', feld: 'thema', wert: 'Montage & Service', person: 'Marc Zinner' },
      { baugruppe: 'Übergreifend', feld: 'bereich', wert: 'Montage/Fertigung', person: 'Marc Zinner' }
    ].concat(Object.keys(VERANT_STANDARD).map(function (bg) { return { baugruppe: bg, feld: '', wert: '', person: VERANT_STANDARD[bg] }; })),
    zielRelease: '4.1.3',
    seite: 'Beidseitig'
  };
  function setRegeln(r) { if (r && Array.isArray(r.personen)) regeln = r; }
  function getRegeln() { return regeln; }
  // Passende Personen-Regel: Regeln mit Bedingung (Bereich/Thema) zuerst, dann die allgemeine
  function standardRegel(e) {
    var l = regeln.personen || [];
    function passt(x) { return x.baugruppe === e.baugruppe && (!x.feld || e[x.feld] === x.wert); }
    return l.filter(function (x) { return x.feld && passt(x); })[0] || l.filter(function (x) { return !x.feld && passt(x); })[0] || null;
  }
  function standardPerson(e) { var r = standardRegel(e); return r ? r.person : ''; }
  // Seite aus Sicht des Roboters (fuer paarige Baugruppen wie Arm, Bein, Fuß)
  var SEITEN = ['Links', 'Rechts', 'Beidseitig'];
  // Nacharbeit an bestehenden Teilen
  var NACHARBEIT = ['Re-Milling', 'Modification', 'Re-Milling + Modification'];
  // Ziel-Release je Punkt; erledigte Punkte ohne Angabe laufen unter 4.1.1 (wie im Worker)
  var ZIEL_RELEASES = ['4.1.1', '4.1.2', '4.1.3', '4.1.4', '4.2.0'];
  var ZIEL_RELEASE_ERLEDIGT = '4.1.1';
  // Alte Freitext-Themen ohne eigenen Informationsgehalt: fallen beim Einordnen weg
  var THEMEN_GENERISCH = ['CAD', 'Montage', 'Kabel', 'Design', 'Schrauben', 'Berechnung', 'Passung',
    'Kollision', 'Elektrik', 'Thermik', 'Lagerung', 'Simulation', 'Material', 'Design-Regel'];

  function istThema(t) { return THEMEN.indexOf(t) >= 0; }
  // Unterthemen je Kategorie (zweite Ebene); muss zu worker/index.js passen
  var UNTERTHEMEN = {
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
  function unterthemenVon(thema) { return UNTERTHEMEN[thema] || []; }

  // Eigene Kategorien der Admins (GET /api/kategorien) ergaenzen die festen Listen.
  // Die Arrays werden an Ort und Stelle geaendert, damit alle Verweise darauf gueltig bleiben.
  var BASIS = { bereiche: BEREICHE.slice(), themen: THEMEN.slice(), unterthemen: JSON.parse(JSON.stringify(UNTERTHEMEN)) };
  var kategorienExtra = { bereiche: [], themen: [], unterthemen: {} };
  function setKategorien(k) {
    if (!k || !Array.isArray(k.bereiche) || !Array.isArray(k.themen) || !k.unterthemen) return;
    BEREICHE.length = 0; Array.prototype.push.apply(BEREICHE, k.bereiche);
    THEMEN.length = 0; Array.prototype.push.apply(THEMEN, k.themen);
    Object.keys(UNTERTHEMEN).forEach(function (t) { delete UNTERTHEMEN[t]; });
    Object.keys(k.unterthemen).forEach(function (t) { UNTERTHEMEN[t] = k.unterthemen[t].slice(); });
    kategorienExtra = k.extra || kategorienExtra;
  }
  function getKategorienExtra() { return kategorienExtra; }
  function istBasisKategorie(art, wert, thema) {
    if (art === 'bereich') return BASIS.bereiche.indexOf(wert) >= 0;
    if (art === 'thema') return BASIS.themen.indexOf(wert) >= 0;
    return (BASIS.unterthemen[thema] || []).indexOf(wert) >= 0;
  }

  // Standard-Verantwortlichkeit je Person; greift nur, wenn das Feld leer ist
  var TEAM_STANDARD = {
    'marc zinner': 'Advanced Development',
    'jannik göz': 'Advanced Development',
    'jannik goez': 'Advanced Development',
    'jannik': 'Advanced Development',
    'marcellinus meyer': 'Advanced Development',
    'marcellinus': 'Advanced Development',
    'peter bahn': 'Advanced Development',
    'thorsten grelle': 'Pre Series'
  };
  function teamStandard(name) {
    return TEAM_STANDARD[String(name || '').trim().replace(/\s+/g, ' ').toLowerCase()] || '';
  }

  // Unbekanntes Thema (z. B. aus einer alten Excel) wandert vor das To Do,
  // damit nichts verloren geht; das Thema bleibt leer und wird im Tool gewählt.
  function altesThemaInsTodo(alt, todo) {
    alt = (alt || '').trim();
    todo = todo || '';
    if (!alt || istThema(alt) || THEMEN_GENERISCH.indexOf(alt) >= 0 || todo.indexOf(alt) === 0) return todo;
    return alt + (todo ? ': ' + todo : '');
  }

  function themaEinordnen(n) {
    if (!n.thema || istThema(n.thema)) return n;
    n.todo = altesThemaInsTodo(n.thema, n.todo);
    n.thema = '';
    return n;
  }

  var state = { entries: [], log: [], user: '' };
  var listeners = [];
  var online = true;  // ob die API erreichbar ist
  var statusListener = null;
  var pollFehler = 0;

  function setOnline(wert) {
    var vorher = online;
    online = wert;
    if (statusListener && vorher !== wert) statusListener(wert);
  }

  function heute() { return new Date().toISOString().slice(0, 10); }
  function jetzt() { return new Date().toISOString(); }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // Komponenten: Teilenummern (z. B. 4101, 47012) oder Kennungen (X8, RMD-X8);
  // getrennt durch Komma, Semikolon, Leerzeichen oder Zeilenumbruch.
  // Gespeichert als "4101, 4701, X8": eindeutig, Grossbuchstaben, max. 30 IDs.
  function komponentenNormalisieren(v) {
    var gesehen = {};
    return String(v == null ? '' : v).split(/[\s,;|]+/)
      .map(function (t) { return t.trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').toUpperCase(); })
      .filter(function (t) { return t && t.length <= 30 && /^[A-Z0-9][A-Z0-9._\/-]*$/.test(t) && !gesehen[t] && (gesehen[t] = true); })
      .slice(0, 30).join(', ');
  }

  function normalizeEntry(e) {
    var bg = BAUGRUPPE_ALT[e.baugruppe] || (BAUGRUPPEN.indexOf(e.baugruppe) >= 0 ? e.baugruppe : '');
    return {
      nr: e.nr,
      bereich: BEREICHE.indexOf(e.bereich) >= 0 ? e.bereich : BEREICHE[0],
      thema: e.thema || '',
      prio: PRIOS.indexOf(e.prio) >= 0 ? e.prio : 'Mittel',
      verantwortlicher: String(e.verantwortlicher || '').trim() || standardPerson({ baugruppe: bg, bereich: e.bereich, thema: e.thema }) || '',
      verantwortlichkeit: VERANTWORTLICHKEITEN.indexOf(e.verantwortlichkeit) >= 0 ? e.verantwortlichkeit : '',
      baugruppe: bg,
      seite: SEITEN.indexOf(e.seite) >= 0 ? e.seite : (PAARIG.indexOf(bg) >= 0 ? (regeln.seite || '') : ''),
      nacharbeit: NACHARBEIT.indexOf(e.nacharbeit) >= 0 ? e.nacharbeit : '',
      zielRelease: ZIEL_RELEASES.indexOf(e.zielRelease) >= 0 ? e.zielRelease
        : (statusNormalisieren(e.status) === 'Closed' ? ZIEL_RELEASE_ERLEDIGT : ''),
      // unbekannte Unterthemen behalten (eigene Kategorien; der Server prueft beim Speichern)
      unterthema: unterthemenVon(e.thema).indexOf(e.unterthema) >= 0 || (e.unterthema && String(e.unterthema).length <= 60) ? String(e.unterthema || '') : '',
      komponenten: komponentenNormalisieren(e.komponenten),
      // Lastenheft: Kurztitel und Anforderung (Zielzustand) zum OPL-Punkt
      lhTitel: String(e.lhTitel || '').trim(),
      anforderung: String(e.anforderung || '').trim(),
      release: e.release || '',
      faellig: e.faellig || '',
      status: statusNormalisieren(e.status) || 'Open',
      todo: e.todo || '',
      bilder: Array.isArray(e.bilder) ? e.bilder : [],
      notiz: e.notiz || '',
      erstelltAm: e.erstelltAm || '',
      erstelltVon: e.erstelltVon || '',
      geaendertAm: e.geaendertAm || '',
      geaendertVon: e.geaendertVon || ''
    };
  }

  /* ---- Persistenz: lokal als Fallback ---- */

  function saveLocal() {
    try {
      // Alten (evtl. sehr grossen) Stand zuerst entfernen, sonst scheitert
      // setItem am Speicherlimit und der veraltete Stand bliebe stehen.
      global.localStorage.removeItem(KEY);
      global.localStorage.setItem(KEY, JSON.stringify({
        entries: state.entries, log: state.log.slice(-500), user: state.user
      }));
    } catch (err) { /* voll – ignorieren */ }
  }

  function loadLocal() {
    try {
      var raw = global.localStorage.getItem(KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        state.entries = (parsed.entries || []).map(normalizeEntry);
        state.log = parsed.log || [];
        state.user = parsed.user || '';
        return state.entries.length > 0;
      }
    } catch (err) { /* ignorieren */ }
    return false;
  }

  /* ---- API-Sync ---- */

  function syncToAPI(method, path, data) {
    var p;
    if (method === 'POST') p = API.post(path, data);
    else if (method === 'PUT') p = API.put(path, data);
    else if (method === 'DELETE') p = API.del(path);
    else return;

    p.catch(syncFehler);
  }

  function syncFehler(err) {
    console.warn('API-Sync fehlgeschlagen:', err.message);
    notifyError((global.OPLi18n ? global.OPLi18n.T : String)('Speichern auf dem Server fehlgeschlagen: {msg}').replace('{msg}', err.message));
    // Lokalen Stand wieder an den Server angleichen (z. B. nach fehlenden Rechten)
    if (err.status === 403 || err.status === 404) {
      ladeVomServer().then(function (entries) {
        state.entries = entries.map(normalizeEntry);
        saveLocal();
        emit();
      }).catch(function () {});
    }
  }

  function load() {
    // Erst lokal laden (für sofortige Anzeige)
    var hadLocal = loadLocal();

    // Dann von API laden
    ladeVomServer()
      .then(function (entries) {
        state.entries = entries.map(normalizeEntry);
        saveLocal();
        setOnline(true);
        emit();
      })
      .catch(function (err) {
        console.warn('API nicht erreichbar, verwende lokalen Stand:', err.message);
        online = true; // damit der Listener sicher feuert
        setOnline(false);
        if (!hadLocal) {
          // Seed-Daten als letzter Fallback
          state.entries = (global.OPL_SEED || []).map(normalizeEntry);
          saveLocal();
        }
      })
      .finally(function () {
        emit();
      });

    // Falls es lokale Daten gab, sofort rendern (API-Update kommt nach)
    if (hadLocal) emit();
    else if (global.OPL_SEED) {
      state.entries = (global.OPL_SEED || []).map(normalizeEntry);
      emit();
    }

    startPolling();
  }

  /* ---- Live-Sync: periodisch pruefen, ob andere etwas geaendert haben ---- */

  // Gepollt wird nur der kleine Aenderungsstand (/api/stand); die volle Liste
  // kommt nur, wenn er sich geaendert hat. Sonst kostet jede Abfrage im Worker
  // so viel CPU-Zeit, dass das Cloudflare-Free-Tier-Limit (10 ms) reisst.
  // 30 s statt 10 s: bei ~60 Nutzern bleibt die Zahl der Anfragen pro Tag
  // im Rahmen des Free-Tiers; beim Zurueckwechseln in den Tab wird sofort geprueft.
  var POLL_MS = 30000;
  var pollTimer = null;
  var letzterStand = null;

  function istDialogOffen() {
    return !!document.querySelector('dialog[open]');
  }

  // Stand vor der Liste holen: aendert sich dazwischen etwas, ist der
  // gemerkte Stand aelter und die naechste Abfrage laedt erneut.
  // serverZeit = juengstes geaendert_am aus Serverdaten (fuer ?seit=…)
  var serverZeit = '';
  function merkeServerZeit(entries) {
    entries.forEach(function (e) { if (e.geaendertAm && e.geaendertAm > serverZeit) serverZeit = e.geaendertAm; });
  }

  function ladeVomServer() {
    var stand;
    return API.get('/api/stand').then(function (r) {
      stand = r.stand;
      return API.get('/api/entries');
    }).then(function (entries) {
      letzterStand = stand;
      serverZeit = '';
      merkeServerZeit(entries);
      return entries;
    });
  }

  // Stand "<version>|<anzahl>|<version der letzten Vollaenderung>"
  function standTeile(st) { var t = String(st || '').split('|'); return { anzahl: +t[1], voll: t[2] || '' }; }

  // Nur die seit dem letzten Abruf geaenderten Punkte holen und einmischen.
  // Passt die Anzahl danach nicht (geloescht) oder gab es eine Vollaenderung
  // (Import, Reset, Release), wird die ganze Liste geladen.
  function ladeAenderungen(neuerStand) {
    var alt = standTeile(letzterStand), neu = standTeile(neuerStand);
    if (!serverZeit || !letzterStand || alt.voll !== neu.voll) return ladeVomServer();
    return API.get('/api/entries?seit=' + encodeURIComponent(serverZeit)).then(function (geaendert) {
      var liste = state.entries.slice();
      geaendert.forEach(function (raw) {
        var n = normalizeEntry(raw);
        var i = liste.findIndex(function (e) { return e.nr === n.nr; });
        if (i >= 0) liste[i] = n; else liste.push(n);
      });
      if (liste.length !== neu.anzahl) return ladeVomServer();
      liste.sort(function (a, b) { return a.nr - b.nr; });
      letzterStand = neuerStand;
      merkeServerZeit(geaendert);
      return liste;
    });
  }

  function poll() {
    if (document.hidden || istDialogOffen()) return;
    API.get('/api/stand')
      .then(function (r) {
        if (online && r.stand === letzterStand) return null;
        return online ? ladeAenderungen(r.stand) : ladeVomServer();
      })
      .then(function (entries) {
        pollFehler = 0;
        var warOffline = !online;
        setOnline(true);
        if (!entries) return;
        var neu = entries.map(normalizeEntry);
        if (warOffline || JSON.stringify(neu) !== JSON.stringify(state.entries)) {
          state.entries = neu;
          saveLocal();
          emit();
        }
      })
      .catch(function () {
        // Einzelne Aussetzer nicht sofort melden, erst ab dem zweiten in Folge
        pollFehler++;
        if (pollFehler >= 2) setOnline(false);
      });
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) poll();
    });
  }

  function save() {
    saveLocal();
    return true;
  }

  var errorHandler = null;
  function onError(fn) { errorHandler = fn; }
  function onStatus(fn) { statusListener = fn; }
  function isOnline() { return online; }
  function notifyError(msg) { if (errorHandler) errorHandler(msg); }

  function subscribe(fn) { listeners.push(fn); }
  function emit() { listeners.forEach(function (fn) { fn(state); }); }

  function logEntry(nr, text) {
    state.log.push({ nr: nr, text: text, wann: jetzt(), wer: state.user || 'unbekannt' });
  }

  function commit() { save(); emit(); }

  /* -------------------------------------------------------------- */

  function nextNr() {
    return state.entries.reduce(function (m, e) { return Math.max(m, e.nr); }, 0) + 1;
  }

  function byNr(nr) {
    return state.entries.filter(function (e) { return e.nr === nr; })[0] || null;
  }

  /* ---- Rollen: lesen < bearbeiten < admin (der Worker prueft verbindlich) ---- */

  var rolle = 'bearbeiten';
  var RANG = { lesen: 0, bearbeiten: 1, admin: 2 };
  function setRolle(r) { rolle = RANG[r] != null ? r : 'bearbeiten'; }
  function darf(mindestens) { return RANG[rolle] >= RANG[mindestens]; }
  function verweigert(mindestens) {
    var T = global.OPLi18n ? global.OPLi18n.T : String;
    notifyError(mindestens === 'admin' ? T('Nur für Admins erlaubt.')
      : T('Nur Lesezugriff – Bearbeiten ist für deinen Zugang nicht freigeschaltet.'));
    return null;
  }

  function add(data) {
    if (!darf('bearbeiten')) return verweigert('bearbeiten');
    var e = normalizeEntry(data);
    e.nr = nextNr();
    e.erstelltAm = heute();
    e.erstelltVon = state.user || '';
    e.geaendertAm = jetzt();
    e.geaendertVon = state.user || 'unbekannt';
    state.entries.push(e);
    logEntry(e.nr, 'angelegt');
    commit();
    syncToAPI('POST', '/api/entries', Object.assign({}, e, { user: state.user }));
    return e;
  }

  var FELDER = ['bereich', 'thema', 'prio', 'verantwortlicher', 'verantwortlichkeit', 'baugruppe', 'seite',
    'nacharbeit', 'zielRelease', 'unterthema', 'komponenten', 'release', 'faellig', 'status', 'todo', 'notiz', 'lhTitel', 'anforderung'];

  // Gleicher Fingerabdruck wie bildSignatur() im Worker (Anzahl und Namen)
  function bildSignatur(bilder) {
    var l = (bilder || []).filter(function (b) { return b && b.src; });
    return l.map(function (b) { return b.name || ''; }).join('|') + '#' + l.length;
  }
  function bilderGleich(a, b) {
    var f = function (l) { return JSON.stringify((l || []).map(function (x) { return [x.name || '', x.src || '']; })); };
    return f(a) === f(b);
  }

  // Schickt nur die geaenderten Felder und dazu den Stand, den man beim
  // Bearbeiten gesehen hat ("vorher"). Hat jemand anderes eines dieser Felder
  // inzwischen geaendert, lehnt der Worker mit 409 ab (siehe konfliktLoesen).
  function update(nr, patch) {
    return aendern(nr, patch).eintrag;
  }

  // Mehrere Karten nacheinander speichern (z. B. Lastenheft-Texte uebernehmen);
  // fortschritt(fertig, gesamt) wird nach jeder Karte aufgerufen.
  function updateNacheinander(liste, fortschritt) {
    var fertig = 0;
    return liste.reduce(function (kette, x) {
      return kette.then(function () {
        return aendern(x.nr, x.patch).sync;
      }).then(function () {
        fertig++;
        if (fortschritt) fortschritt(fertig, liste.length);
      });
    }, Promise.resolve()).then(function () { return fertig; });
  }

  // -> { eintrag, sync: Promise }
  function aendern(nr, patch) {
    if (!darf('bearbeiten')) return { eintrag: verweigert('bearbeiten'), sync: Promise.resolve() };
    var e = byNr(nr);
    if (!e) return { eintrag: null, sync: Promise.resolve() };
    var neu = normalizeEntry(Object.assign({}, e, patch));
    var senden = {}, vorher = {};
    FELDER.forEach(function (k) {
      if (!(k in patch) || neu[k] === e[k]) return;
      logEntry(nr, k + ': "' + (e[k] || '–') + '" → "' + (neu[k] || '–') + '"');
      senden[k] = neu[k];
      vorher[k] = e[k];
    });
    if ('bilder' in patch && !bilderGleich(patch.bilder, e.bilder)) {
      senden.bilder = patch.bilder;
      vorher.bilder = bildSignatur(e.bilder);
    }
    if (!Object.keys(senden).length) return { eintrag: e, sync: Promise.resolve() };
    Object.assign(e, neu, { bilder: 'bilder' in senden ? senden.bilder : e.bilder });
    e.geaendertAm = jetzt();
    e.geaendertVon = state.user || 'unbekannt';
    commit();
    senden.vorher = vorher;
    var sync = API.put('/api/entries/' + nr, senden).catch(function (err) {
      if (err.status === 409 && err.body && err.body.eintrag) return konfliktLoesen(nr, senden, err.body);
      syncFehler(err);
    });
    return { eintrag: e, sync: sync };
  }

  var FELD_NAMEN = {
    bereich: 'Bereich', thema: 'Thema', prio: 'Prio', verantwortlicher: 'Verantwortlicher',
    verantwortlichkeit: 'Verantwortlichkeit', baugruppe: 'Baugruppe', seite: 'Seite', nacharbeit: 'Nacharbeit', zielRelease: 'Ziel-Release', komponenten: 'Komponenten',
    release: 'Release', faellig: 'Bis wann', status: 'Status', todo: 'To Do', notiz: 'Notiz', bilder: 'Bilder',
    unterthema: 'Unterthema', lhTitel: 'Lastenheft-Titel', anforderung: 'Anforderung'
  };

  function lokalErsetzen(nr, eintrag) {
    var i = state.entries.findIndex(function (x) { return x.nr === nr; });
    if (i >= 0) state.entries[i] = normalizeEntry(eintrag);
    commit();
  }

  function konfliktLoesen(nr, gesendet, info) {
    var T = global.OPLi18n ? global.OPLi18n.T : function (t, v) {
      return t.replace(/\{(\w+)\}/g, function (m, k) { return v[k]; });
    };
    var felder = info.konflikt.map(function (k) { return T(FELD_NAMEN[k] || k); }).join(', ');
    var wer = info.wer || T('jemand anderem');
    var ok = global.confirm(T('Punkt #{nr} wurde inzwischen von {wer} geändert ({felder}).\n\nOK: deine Änderung trotzdem speichern (überschreibt die von {wer}).\nAbbrechen: die Änderung von {wer} behalten.',
      { nr: nr, wer: wer, felder: felder }));
    if (ok) {
      return API.put('/api/entries/' + nr, Object.assign({}, gesendet, { erzwingen: true }))
        .then(function (eintrag) { lokalErsetzen(nr, eintrag); })
        .catch(syncFehler);
    }
    // Fremden Stand uebernehmen; eigene Aenderungen an anderen Feldern trotzdem speichern
    lokalErsetzen(nr, info.eintrag);
    var rest = {};
    Object.keys(gesendet).forEach(function (k) {
      if (k !== 'vorher' && info.konflikt.indexOf(k) < 0) rest[k] = gesendet[k];
    });
    if (Object.keys(rest).length) update(nr, rest);
  }

  function remove(nr) {
    if (!darf('admin')) return verweigert('admin');
    var i = state.entries.findIndex(function (e) { return e.nr === nr; });
    if (i < 0) return false;
    state.entries.splice(i, 1);
    logEntry(nr, 'gelöscht');
    commit();
    syncToAPI('DELETE', '/api/entries/' + nr);
    return true;
  }

  function cycle(nr, feld) {
    var e = byNr(nr);
    if (!e) return;
    // Status per Klick: Open → In Progress → In Review → Closed → Open
    // (Canceled nur bewusst im Bearbeiten-Dialog)
    var list = feld === 'prio' ? PRIOS : STATI.slice(0, 4);
    var next = list[(list.indexOf(e[feld]) + 1) % list.length];
    var patch = {};
    patch[feld] = next;
    update(nr, patch);
  }

  function setUser(name) {
    state.user = name || '';
    save();
  }

  function applyImport(entries, modus) {
    if (!darf(modus === 'ersetzen' ? 'admin' : 'bearbeiten')) return verweigert(modus === 'ersetzen' ? 'admin' : 'bearbeiten');
    var vorher = state.entries.length;
    var bilderProNr = {};
    var erstelltAmProNr = {};
    var erstelltVonProNr = {};
    state.entries.forEach(function (e) {
      if (e.bilder && e.bilder.length) bilderProNr[e.nr] = e.bilder;
      if (e.erstelltAm) erstelltAmProNr[e.nr] = e.erstelltAm;
      if (e.erstelltVon) erstelltVonProNr[e.nr] = e.erstelltVon;
    });

    var neu = 0, aktualisiert = 0, bilderNeu = 0;
    var betroffen = [];
    // Zeilen ohne Nr: naechste freie Nummern vergeben (hinter allen vorhandenen
    // und allen Nummern in der Datei)
    var hoechste = state.entries.concat(entries).reduce(function (m, e) { return Math.max(m, +e.nr || 0); }, 0);
    entries = entries.map(function (e) { return e.nr ? e : Object.assign({}, e, { nr: ++hoechste }); });
    if (modus === 'ersetzen') {
      state.entries = entries.map(function (e) {
        var n = themaEinordnen(normalizeEntry(e));
        n.verantwortlichkeit = n.verantwortlichkeit || teamStandard(n.verantwortlicher);
        if (!n.bilder.length && bilderProNr[n.nr]) n.bilder = bilderProNr[n.nr];
        n.erstelltAm = n.erstelltAm || erstelltAmProNr[n.nr] || heute();
        n.erstelltVon = erstelltVonProNr[n.nr] || state.user || '';
        return n;
      });
      neu = state.entries.length;
      logEntry(0, 'Excel-Import (ersetzen): ' + vorher + ' → ' + neu + ' Einträge');
    } else {
      entries.forEach(function (raw) {
        var n = normalizeEntry(raw);
        var vorhanden = byNr(n.nr);
        if (vorhanden) {
          if (!n.bilder.length) n.bilder = vorhanden.bilder;
          else bilderNeu += Math.max(0, n.bilder.length - (vorhanden.bilder || []).length);
          n.erstelltAm = n.erstelltAm || vorhanden.erstelltAm || heute();
          n.erstelltVon = vorhanden.erstelltVon || '';
          n.verantwortlichkeit = n.verantwortlichkeit || vorhanden.verantwortlichkeit || teamStandard(n.verantwortlicher);
          n.baugruppe = n.baugruppe || vorhanden.baugruppe;
          n.release = n.release || vorhanden.release;
          n.seite = n.seite || vorhanden.seite;
          n.nacharbeit = n.nacharbeit || vorhanden.nacharbeit;
          n.komponenten = n.komponenten || vorhanden.komponenten;
          if (!n.unterthema && n.thema === vorhanden.thema) n.unterthema = vorhanden.unterthema;
          n.lhTitel = n.lhTitel || vorhanden.lhTitel;
          n.anforderung = n.anforderung || vorhanden.anforderung;
          if (vorhanden.zielRelease && (!n.zielRelease || (n.zielRelease === ZIEL_RELEASE_ERLEDIGT && !raw.zielRelease))) n.zielRelease = vorhanden.zielRelease;
          // Altes Freitext-Thema aus der Datei ueberschreibt kein gueltiges Thema
          if (!istThema(n.thema) && istThema(vorhanden.thema)) n.thema = vorhanden.thema;
          else themaEinordnen(n);
          Object.assign(vorhanden, n, {
            geaendertAm: jetzt(), geaendertVon: state.user || 'Excel-Import'
          });
          betroffen.push(vorhanden);
          aktualisiert++;
        } else {
          themaEinordnen(n);
          n.verantwortlichkeit = n.verantwortlichkeit || teamStandard(n.verantwortlicher);
          if (!n.bilder.length && bilderProNr[n.nr]) n.bilder = bilderProNr[n.nr];
          n.erstelltAm = n.erstelltAm || heute();
          n.erstelltVon = state.user || '';
          n.geaendertAm = jetzt();
          n.geaendertVon = state.user || 'Excel-Import';
          state.entries.push(n);
          betroffen.push(n);
          neu++;
        }
      });
      logEntry(0, 'Excel-Import (zusammenführen): ' + aktualisiert + ' aktualisiert, ' + neu + ' neu');
    }
    state.entries.sort(function (a, b) { return a.nr - b.nr; });
    commit();

    // Beim Zusammenfuehren nur die Eintraege aus der Datei schicken, damit
    // parallele Aenderungen anderer an den uebrigen Karten nicht mit dem
    // lokalen Stand ueberschrieben werden.
    API.post('/api/import', {
      entries: modus === 'ersetzen' ? state.entries : betroffen, modus: modus, user: state.user
    }).catch(function (err) {
      syncFehler(err);
      // Import auf dem Server gescheitert: lokale Anzeige wieder auf den echten Stand bringen
      ladeVomServer().then(function (entries) {
        state.entries = entries.map(normalizeEntry);
        saveLocal();
        emit();
      }).catch(function () {});
    });

    return { neu: neu, aktualisiert: aktualisiert, bilderNeu: bilderNeu };
  }

  function reset() {
    if (!darf('admin')) return verweigert('admin');
    state.entries = (global.OPL_SEED || []).map(normalizeEntry);
    state.log = [];
    commit();
    syncToAPI('POST', '/api/reset', {});
  }

  function istUeberfaellig(e) {
    return !istErledigt(e) && !!e.faellig && e.faellig < heute();
  }

  global.OPLStore = {
    BEREICHE: BEREICHE, PRIOS: PRIOS, STATI: STATI, FELD_NAMEN: FELD_NAMEN, istErledigt: istErledigt, statusNormalisieren: statusNormalisieren, VERANTWORTLICHKEITEN: VERANTWORTLICHKEITEN,
    THEMEN: THEMEN, BAUGRUPPEN: BAUGRUPPEN, BAUGRUPPE_ALT: BAUGRUPPE_ALT, PAARIG: PAARIG, VERANT_STANDARD: VERANT_STANDARD, setRegeln: setRegeln, getRegeln: getRegeln, setKategorien: setKategorien, getKategorienExtra: getKategorienExtra, istBasisKategorie: istBasisKategorie, standardRegel: standardRegel, standardPerson: standardPerson, SEITEN: SEITEN, NACHARBEIT: NACHARBEIT, ZIEL_RELEASES: ZIEL_RELEASES, UNTERTHEMEN: UNTERTHEMEN, unterthemenVon: unterthemenVon, istThema: istThema, teamStandard: teamStandard, altesThemaInsTodo: altesThemaInsTodo,
    state: state,
    load: load, subscribe: subscribe, onError: onError, onStatus: onStatus, isOnline: isOnline,
    add: add, update: update, updateNacheinander: updateNacheinander, remove: remove, cycle: cycle, byNr: byNr,
    setUser: setUser, setRolle: setRolle, darf: darf, applyImport: applyImport, reset: reset,
    istUeberfaellig: istUeberfaellig, komponentenNormalisieren: komponentenNormalisieren, heute: heute, clone: clone
  };
})(window);
