/*
 * xlsx-io.js – Excel-Export/-Import ohne externe Bibliothek.
 *
 * Schreibt und liest .xlsx-Dateien exakt im Schema der bestehenden
 * OPL-Excel (Titel, KPI-Block mit Formeln, Kopfzeile ab Zeile 7,
 * Daten ab Zeile 8, Spalten A-L). Spalte K enthaelt die Bilder als
 * echte eingebettete Grafiken (Excel Drawing), nicht nur als Text.
 *
 * ZIP wird "stored" (unkomprimiert) geschrieben – das versteht Excel
 * problemlos. Beim Lesen wird deflate ueber die native
 * DecompressionStream-API entpackt.
 */
(function (global) {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* ZIP: Low-Level                                                      */
  /* ------------------------------------------------------------------ */

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  var enc = new TextEncoder();
  var dec = new TextDecoder('utf-8');

  function dosTime(d) {
    return ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() / 2)) & 0xffff;
  }
  function dosDate(d) {
    return (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  }

  /** Baut ein ZIP aus [{name, data:Uint8Array}] – alle Eintraege "stored". */
  function zipBuild(files) {
    var now = new Date();
    var time = dosTime(now);
    var date = dosDate(now);
    var locals = [];
    var centrals = [];
    var offset = 0;

    files.forEach(function (f) {
      var nameBytes = enc.encode(f.name);
      var crc = crc32(f.data);
      var size = f.data.length;

      var local = new Uint8Array(30 + nameBytes.length + size);
      var lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 flag
      lv.setUint16(8, 0, true); // stored
      lv.setUint16(10, time, true);
      lv.setUint16(12, date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);
      local.set(f.data, 30 + nameBytes.length);
      locals.push(local);

      var central = new Uint8Array(46 + nameBytes.length);
      var cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, time, true);
      cv.setUint16(14, date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centrals.push(central);

      offset += local.length;
    });

    var centralSize = centrals.reduce(function (a, b) { return a + b.length; }, 0);
    var eocd = new Uint8Array(22);
    var ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);

    var total = offset + centralSize + 22;
    var out = new Uint8Array(total);
    var p = 0;
    locals.forEach(function (b) { out.set(b, p); p += b.length; });
    centrals.forEach(function (b) { out.set(b, p); p += b.length; });
    out.set(eocd, p);
    return out;
  }

  function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error(
        'Dieser Browser kann komprimierte xlsx-Dateien nicht lesen (DecompressionStream fehlt). ' +
        'Bitte einen aktuellen Chrome, Edge, Firefox oder Safari verwenden.'));
    }
    var ds = new DecompressionStream('deflate-raw');
    var stream = new Blob([bytes]).stream().pipeThrough(ds);
    return new Response(stream).arrayBuffer().then(function (buf) {
      return new Uint8Array(buf);
    });
  }

  /** Liest ein ZIP und gibt {name: Uint8Array} zurueck. */
  function zipRead(buffer) {
    var bytes = new Uint8Array(buffer);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    var eocd = -1;
    for (var i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65535; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Keine gueltige xlsx-Datei (ZIP-Ende nicht gefunden).');

    var count = view.getUint16(eocd + 10, true);
    var cdOffset = view.getUint32(eocd + 16, true);
    if (cdOffset === 0xffffffff) throw new Error('ZIP64-Dateien werden nicht unterstuetzt.');

    var entries = [];
    var p = cdOffset;
    for (var n = 0; n < count; n++) {
      if (view.getUint32(p, true) !== 0x02014b50) break;
      var method = view.getUint16(p + 10, true);
      var compSize = view.getUint32(p + 20, true);
      var nameLen = view.getUint16(p + 28, true);
      var extraLen = view.getUint16(p + 30, true);
      var commentLen = view.getUint16(p + 32, true);
      var localOff = view.getUint32(p + 42, true);
      var name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      entries.push({ name: name, method: method, compSize: compSize, localOff: localOff });
      p += 46 + nameLen + extraLen + commentLen;
    }

    return entries.reduce(function (chain, e) {
      return chain.then(function (acc) {
        var lNameLen = view.getUint16(e.localOff + 26, true);
        var lExtraLen = view.getUint16(e.localOff + 28, true);
        var start = e.localOff + 30 + lNameLen + lExtraLen;
        var raw = bytes.subarray(start, start + e.compSize);
        if (e.method === 0) { acc[e.name] = raw; return acc; }
        if (e.method !== 8) throw new Error('Nicht unterstuetzte ZIP-Kompression in ' + e.name);
        return inflateRaw(raw).then(function (out) { acc[e.name] = out; return acc; });
      });
    }, Promise.resolve({}));
  }

  /* ------------------------------------------------------------------ */
  /* XML-Helfer                                                          */
  /* ------------------------------------------------------------------ */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      // Steuerzeichen sind in XML 1.0 nicht erlaubt
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  }

  function colName(idx) { // 1 -> A
    var s = '';
    while (idx > 0) {
      var m = (idx - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      idx = (idx - m - 1) / 26;
    }
    return s;
  }

  function parseRef(ref) { // "B12" -> {col:2, row:12}
    var m = /^([A-Z]+)(\d+)$/.exec(ref || '');
    if (!m) return null;
    var col = 0;
    for (var i = 0; i < m[1].length; i++) col = col * 26 + (m[1].charCodeAt(i) - 64);
    return { col: col, row: parseInt(m[2], 10) };
  }

  /* ------------------------------------------------------------------ */
  /* Styles (1:1 an die bestehende OPL-Excel angelehnt)                  */
  /* ------------------------------------------------------------------ */

  var S = {
    DEFAULT: 0, TITLE: 1, SUBTITLE: 2, KPI_LABEL: 3, KPI_VALUE: 4, LEGEND: 5,
    HEADER: 6, CELL: 7, NR: 8,
    PRIO_HOCH: 9, PRIO_MITTEL: 10, PRIO_NIEDRIG: 11,
    ST_OFFEN: 12, ST_ARBEIT: 13, ST_ERLEDIGT: 14,
    PFLEGE: 15, UEBERFAELLIG: 16, TEXT: 17
  };

  var STYLES_XML =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="7">' +
      '<font><sz val="11"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="16"/><color rgb="FF1F2733"/><name val="Calibri"/></font>' +
      '<font><i/><sz val="10"/><color rgb="FF666666"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="12"/><color rgb="FF2B3A4A"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>' +
      '<font><b/><i/><sz val="10"/><name val="Calibri"/></font>' +
      '<font><b/><sz val="11"/><color rgb="FFB03030"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="11">' +
      '<fill><patternFill patternType="none"/></fill>' +
      '<fill><patternFill patternType="gray125"/></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFEEF2F6"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FF2B3A4A"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFF4C7C3"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFCE8B2"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFC6E5C3"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFDEBEB"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFF1D6"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFE3F3E1"/><bgColor indexed="64"/></patternFill></fill>' +
      '<fill><patternFill patternType="solid"><fgColor rgb="FFFFFDE7"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
      '<border><left/><right/><top/><bottom/><diagonal/></border>' +
      '<border>' +
        '<left style="thin"><color rgb="FFD0D5DA"/></left>' +
        '<right style="thin"><color rgb="FFD0D5DA"/></right>' +
        '<top style="thin"><color rgb="FFD0D5DA"/></top>' +
        '<bottom style="thin"><color rgb="FFD0D5DA"/></bottom>' +
        '<diagonal/>' +
      '</border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="18">' +
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +                                                    // 0 default
      '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +                                       // 1 title
      '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +                                       // 2 subtitle
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +                                                     // 3 kpi label
      '<xf numFmtId="0" fontId="3" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +                         // 4 kpi value
      '<xf numFmtId="0" fontId="5" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +                                       // 5 legend
      '<xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' + // 6 header
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 7 cell
      '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>' + // 8 nr
      '<xf numFmtId="0" fontId="0" fillId="4" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 9
      '<xf numFmtId="0" fontId="0" fillId="5" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 10
      '<xf numFmtId="0" fontId="0" fillId="6" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 11
      '<xf numFmtId="0" fontId="0" fillId="7" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 12
      '<xf numFmtId="0" fontId="0" fillId="8" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 13
      '<xf numFmtId="0" fontId="0" fillId="9" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 14
      '<xf numFmtId="0" fontId="0" fillId="10" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 15 pflege
      '<xf numFmtId="0" fontId="6" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 16 ueberfaellig
      // 17 Text (Format "@"): "4.1.1" darf Excel nicht in ein Datum verwandeln
      '<xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="top"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Standard" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  /* ------------------------------------------------------------------ */
  /* Export                                                              */
  /* ------------------------------------------------------------------ */

  var HEADERS = ['Nr', 'Bereich', 'Thema/Aufgabe', 'Prio', 'Verantwortlicher',
                 'Bis wann', 'Status', 'To Do', 'Bild', 'Erstellt am', 'Bilder', 'Verantwortlichkeit', 'Baugruppe', 'Nacharbeit', 'Ziel-Release', 'Unterthema', 'Komponenten', 'Ersteller'];

  // Feste Anzeigegroesse je eingebettetem Bild in Pixel (96 dpi).
  var IMG_W_PX = 110, IMG_H_PX = 80, IMG_GAP_PX = 6;
  var EMU_PER_PX = 9525; // 914400 EMU/inch / 96 dpi

  function dataUrlToBytes(dataUrl) {
    var m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
    if (!m) return null;
    var bin;
    try { bin = atob(m[2]); } catch (err) { return null; }
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { mime: m[1], bytes: bytes };
  }

  function extForMime(mime) {
    if (mime === 'image/png') return 'png';
    if (mime === 'image/gif') return 'gif';
    if (mime === 'image/webp') return 'webp';
    return 'jpeg';
  }

  var PRIO_STYLE = { 'Hoch': S.PRIO_HOCH, 'Mittel': S.PRIO_MITTEL, 'Niedrig': S.PRIO_NIEDRIG };
  var STATUS_STYLE = { 'Open': S.ST_OFFEN, 'In Progress': S.ST_ARBEIT, 'In Review': S.ST_ARBEIT,
    'Closed': S.ST_ERLEDIGT, 'Canceled': S.ST_ERLEDIGT };
  var STATI = ['Open', 'In Progress', 'In Review', 'Closed', 'Canceled'];
  // Alte Werte (bis 11/2026) und Schreibvarianten beim Import akzeptieren
  var STATUS_ALT = { offen: 'Open', inarbeit: 'In Progress', erledigt: 'Closed', cancelled: 'Canceled', done: 'Closed' };
  function statusNormalisieren(v) {
    var k = String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!k) return null;
    for (var i = 0; i < STATI.length; i++) if (STATI[i].toLowerCase().replace(/[^a-z]/g, '') === k) return STATI[i];
    return STATUS_ALT[k] || null;
  }
  function istErledigt(e) { return e.status === 'Closed' || e.status === 'Canceled'; }

  function cellStr(ref, style, value) {
    if (value === '' || value == null) return '<c r="' + ref + '" s="' + style + '"/>';
    return '<c r="' + ref + '" s="' + style + '" t="inlineStr"><is><t xml:space="preserve">' +
      esc(value) + '</t></is></c>';
  }
  function cellNum(ref, style, value) {
    if (value == null || value === '') return '<c r="' + ref + '" s="' + style + '"/>';
    return '<c r="' + ref + '" s="' + style + '"><v>' + value + '</v></c>';
  }
  function cellFormula(ref, style, formula) {
    return '<c r="' + ref + '" s="' + style + '"><f>' + esc(formula) + '</f></c>';
  }

  function ddmmyyyy(iso) {
    if (!iso) return '';
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
    return m ? m[3] + '.' + m[2] + '.' + m[1] : iso;
  }

  /**
   * Erzeugt die xlsx-Datei als Blob.
   * @param {Array} entries  OPL-Eintraege
   * @param {Object} opts    {stand: 'DD.MM.YYYY', quelle: string}
   */
  function exportWorkbook(entries, opts) {
    opts = opts || {};
    var first = 8;
    var last = Math.max(first, first + entries.length - 1);
    var rows = [];

    rows.push('<row r="1" ht="24" customHeight="1">' + cellStr('A1', S.TITLE,
      'OPL – Open Point List | 4NE1 Gen4 Humanoid') + '</row>');
    rows.push('<row r="2">' + cellStr('A2', S.SUBTITLE,
      (opts.quelle || 'Quelle: Meeting-Notizen Mechanik-Review (21.09.2026) + Ergaenzungen David Rybinski') +
      ' · Stand: ' + (opts.stand || ddmmyyyy(new Date().toISOString().slice(0, 10)))) + '</row>');

    var kpiLabels = ['Gesamt offene Punkte', 'Prio Hoch', 'Prio Mittel', 'Prio Niedrig',
                     'Status Open', 'Status Closed/Canceled'];
    var r3 = kpiLabels.map(function (l, i) { return cellStr(colName(i + 1) + '3', S.KPI_LABEL, l); });
    r3.push(cellStr('H3', S.KPI_LABEL, 'Legende:'));
    rows.push('<row r="3">' + r3.join('') + '</row>');

    var range = '$A$' + first + ':$A$' + last;
    var prioRange = '$D$' + first + ':$D$' + last;
    var statusRange = '$G$' + first + ':$G$' + last;
    var kpiFormulas = [
      'COUNTA(' + range + ')',
      'COUNTIF(' + prioRange + ',"Hoch")',
      'COUNTIF(' + prioRange + ',"Mittel")',
      'COUNTIF(' + prioRange + ',"Niedrig")',
      'COUNTIF(' + statusRange + ',"Open")',
      'COUNTIF(' + statusRange + ',"Closed")+COUNTIF(' + statusRange + ',"Canceled")'
    ];
    var r5 = kpiFormulas.map(function (f, i) { return cellFormula(colName(i + 1) + '5', S.KPI_VALUE, f); });
    r5.push(cellStr('H5', S.LEGEND, 'Gelbe Zellen (Verantwortlicher/Bis wann/Status) bitte pflegen'));
    rows.push('<row r="5">' + r5.join('') + '</row>');

    rows.push('<row r="7" ht="21.75" customHeight="1">' + HEADERS.map(function (h, i) {
      return cellStr(colName(i + 1) + '7', S.HEADER, h);
    }).join('') + '</row>');

    // Bilder werden als echte eingebettete Grafiken in Spalte K platziert
    // (Excel Drawing), nicht nur als Text. Mehrere Bilder pro Zeile werden
    // untereinander gestapelt; die Zeilenhoehe waechst entsprechend mit.
    var media = [];
    var drawingRels = [];
    var anchors = [];
    var mediaCount = 0;
    var K_COL_IDX = 10; // Spalte K, 0-basiert fuer xdr:col

    var today = new Date().toISOString().slice(0, 10);
    entries.forEach(function (e, idx) {
      var r = first + idx;
      var offen = !istErledigt(e);
      var overdue = offen && e.faellig && e.faellig < today;
      var cells = [
        cellNum('A' + r, S.NR, e.nr),
        cellStr('B' + r, S.CELL, e.bereich),
        cellStr('C' + r, S.CELL, e.thema),
        cellStr('D' + r, PRIO_STYLE[e.prio] != null ? PRIO_STYLE[e.prio] : S.CELL, e.prio),
        cellStr('E' + r, e.verantwortlicher ? S.CELL : S.PFLEGE, e.verantwortlicher),
        cellStr('F' + r, overdue ? S.UEBERFAELLIG : (e.faellig ? S.CELL : S.PFLEGE), ddmmyyyy(e.faellig)),
        cellStr('G' + r, STATUS_STYLE[e.status] != null ? STATUS_STYLE[e.status] : S.CELL, e.status),
        cellStr('H' + r, S.CELL, e.todo),
        cellStr('I' + r, S.CELL, bildSpalte(e)),
        cellStr('J' + r, S.CELL, ddmmyyyy(e.erstelltAm)),
        cellStr('K' + r, S.CELL, ''),
        cellStr('L' + r, e.verantwortlichkeit ? S.CELL : S.PFLEGE, e.verantwortlichkeit),
        cellStr('M' + r, e.baugruppe ? S.CELL : S.PFLEGE, e.baugruppe || ''),
        cellStr('N' + r, S.CELL, e.nacharbeit || ''),
        cellStr('O' + r, S.TEXT, e.zielRelease || ''),
        cellStr('P' + r, S.CELL, e.unterthema || ''),
        cellStr('Q' + r, S.TEXT, e.komponenten || ''),
        cellStr('R' + r, S.CELL, e.erstelltVon || '')
      ];

      var bilder = (e.bilder || []).map(function (b) { return dataUrlToBytes(b.src); })
        .filter(function (p) { return p != null; });

      var rowHeightPt = 31.5;
      if (bilder.length) {
        rowHeightPt = Math.max(rowHeightPt,
          (bilder.length * IMG_H_PX + (bilder.length - 1) * IMG_GAP_PX) * 0.75 + 8);

        bilder.forEach(function (parsed, bi) {
          mediaCount++;
          var ext = extForMime(parsed.mime);
          var mediaName = 'image' + mediaCount + '.' + ext;
          media.push({ name: 'xl/media/' + mediaName, data: parsed.bytes });
          var rId = 'rIdImg' + mediaCount;
          drawingRels.push({ id: rId, target: '../media/' + mediaName });

          var rowOffEmu = bi * (IMG_H_PX + IMG_GAP_PX) * EMU_PER_PX;
          var cx = IMG_W_PX * EMU_PER_PX, cy = IMG_H_PX * EMU_PER_PX;
          anchors.push(
            '<xdr:oneCellAnchor>' +
              '<xdr:from><xdr:col>' + K_COL_IDX + '</xdr:col><xdr:colOff>0</xdr:colOff>' +
                '<xdr:row>' + (r - 1) + '</xdr:row><xdr:rowOff>' + rowOffEmu + '</xdr:rowOff></xdr:from>' +
              '<xdr:ext cx="' + cx + '" cy="' + cy + '"/>' +
              '<xdr:pic>' +
                '<xdr:nvPicPr>' +
                  '<xdr:cNvPr id="' + (mediaCount + 1) + '" name="Bild ' + mediaCount + '"/>' +
                  '<xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr>' +
                '</xdr:nvPicPr>' +
                '<xdr:blipFill><a:blip r:embed="' + rId + '"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>' +
                '<xdr:spPr>' +
                  '<a:xfrm><a:off x="0" y="0"/><a:ext cx="' + cx + '" cy="' + cy + '"/></a:xfrm>' +
                  '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
                '</xdr:spPr>' +
              '</xdr:pic>' +
              '<xdr:clientData/>' +
            '</xdr:oneCellAnchor>'
          );
        });
      }

      rows.push('<row r="' + r + '" ht="' + rowHeightPt + '" customHeight="1">' + cells.join('') + '</row>');
    });
    var hatBilder = anchors.length > 0;

    var sheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheetPr><outlinePr summaryBelow="1" summaryRight="1"/></sheetPr>' +
      '<dimension ref="A1:M' + last + '"/>' +
      '<sheetViews><sheetView tabSelected="1" workbookViewId="0">' +
        '<pane ySplit="7" topLeftCell="A8" activePane="bottomLeft" state="frozen"/>' +
      '</sheetView></sheetViews>' +
      '<sheetFormatPr defaultRowHeight="15"/>' +
      '<cols>' +
        '<col min="1" max="1" width="5" customWidth="1"/>' +
        '<col min="2" max="2" width="20" customWidth="1"/>' +
        '<col min="3" max="3" width="30" customWidth="1"/>' +
        '<col min="4" max="4" width="10" customWidth="1"/>' +
        '<col min="5" max="5" width="18" customWidth="1"/>' +
        '<col min="6" max="6" width="12" customWidth="1"/>' +
        '<col min="7" max="7" width="12" customWidth="1"/>' +
        '<col min="8" max="8" width="60" customWidth="1"/>' +
        '<col min="9" max="9" width="22" customWidth="1"/>' +
        '<col min="10" max="10" width="14" customWidth="1"/>' +
        '<col min="11" max="11" width="17" customWidth="1"/>' +
        '<col min="12" max="12" width="20" customWidth="1"/>' +
        '<col min="13" max="13" width="16" customWidth="1"/>' +
        '<col min="14" max="14" width="24" customWidth="1"/>' +
        '<col min="15" max="15" width="13" style="' + S.TEXT + '" customWidth="1"/>' +
        '<col min="16" max="16" width="30" customWidth="1"/>' +
        '<col min="17" max="17" width="24" style="' + S.TEXT + '" customWidth="1"/>' +
        '<col min="18" max="18" width="20" customWidth="1"/>' +
      '</cols>' +
      '<sheetData>' + rows.join('') + '</sheetData>' +
      '<autoFilter ref="A7:R' + last + '"/>' +
      '<mergeCells count="3">' +
        '<mergeCell ref="A1:R1"/><mergeCell ref="A2:R2"/><mergeCell ref="H5:I5"/>' +
      '</mergeCells>' +
      '<dataValidations count="' + (4 + (opts.themen ? 1 : 0) + (opts.baugruppen ? 1 : 0) + (opts.nacharbeit ? 1 : 0) + (opts.zielReleases ? 1 : 0)) + '">' +
        (opts.themen ? validation('list', 'C' + first + ':C' + last, '"' + opts.themen.join(',') + '"') : '') +
        (opts.baugruppen ? validation('list', 'M' + first + ':M' + last, '"' + opts.baugruppen.join(',') + '"') : '') +
        (opts.nacharbeit ? validation('list', 'N' + first + ':N' + last, '"' + opts.nacharbeit.join(',') + '"') : '') +
        (opts.zielReleases ? validation('list', 'O' + first + ':O' + last, '"' + opts.zielReleases.join(',') + '"') : '') +
        // Unterthema (P) ohne Auswahlliste: Excel erlaubt dort hoechstens 255 Zeichen
        validation('list', 'D' + first + ':D' + last, '"Hoch,Mittel,Niedrig"') +
        validation('list', 'G' + first + ':G' + last, '"Open,In Progress,In Review,Closed,Canceled"') +
        validation('list', 'L' + first + ':L' + last, '"Advanced Development,Pre Series"') +
        validation('list', 'B' + first + ':B' + last,
          '"' + (opts.bereiche || []).join(',') + '"') +
      '</dataValidations>' +
      '<pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
      (hatBilder ? '<drawing r:id="rIdDrawing1"/>' : '') +
      '</worksheet>';

    var files = [
      { name: '[Content_Types].xml', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        (hatBilder ?
          '<Default Extension="jpeg" ContentType="image/jpeg"/>' +
          '<Default Extension="png" ContentType="image/png"/>' +
          '<Default Extension="gif" ContentType="image/gif"/>' +
          '<Default Extension="webp" ContentType="image/webp"/>' : '') +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        (hatBilder ?
          '<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>' : '') +
        '</Types>') },
      { name: '_rels/.rels', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>') },
      { name: 'xl/workbook.xml', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets><sheet name="OPL 4NE1 Gen4" sheetId="1" r:id="rId1"/></sheets>' +
        '<calcPr calcId="0" fullCalcOnLoad="1"/>' +
        '</workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>') },
      { name: 'xl/styles.xml', data: enc.encode(STYLES_XML) },
      { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheet) }
    ];

    if (hatBilder) {
      files.push({ name: 'xl/worksheets/_rels/sheet1.xml.rels', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdDrawing1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/>' +
        '</Relationships>') });
      files.push({ name: 'xl/drawings/drawing1.xml', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
        'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        anchors.join('') +
        '</xdr:wsDr>') });
      files.push({ name: 'xl/drawings/_rels/drawing1.xml.rels', data: enc.encode(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        drawingRels.map(function (d) {
          return '<Relationship Id="' + d.id + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="' + d.target + '"/>';
        }).join('') +
        '</Relationships>') });
      media.forEach(function (m) { files.push(m); });
    }

    return new Blob([zipBuild(files)], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
  }

  function validation(type, sqref, formula) {
    return '<dataValidation type="' + type + '" allowBlank="1" showInputMessage="1" ' +
      'showErrorMessage="0" sqref="' + sqref + '"><formula1>' + esc(formula) + '</formula1></dataValidation>';
  }

  function bildSpalte(e) {
    if (e.notiz) return e.notiz;
    if (e.bilder && e.bilder.length) {
      return 's. Anhang im OPL-Tool (' + e.bilder.length +
        (e.bilder.length === 1 ? ' Bild)' : ' Bilder)');
    }
    return '';
  }

  /* ------------------------------------------------------------------ */
  /* Import                                                              */
  /* ------------------------------------------------------------------ */

  function textOf(node) {
    // <si> kann aus mehreren <r>-Runs bestehen; <t> jeweils einsammeln.
    var ts = node.getElementsByTagName('t');
    var s = '';
    for (var i = 0; i < ts.length; i++) s += ts[i].textContent;
    return s;
  }

  function serialToIso(n) {
    // Excel-Seriennummer (1900-System, inkl. bekanntem Schaltjahr-Bug)
    var ms = Math.round((n - 25569) * 86400000);
    var d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 10);
  }

  function toIsoDate(raw) {
    if (raw == null || raw === '') return '';
    var s = String(raw).trim();
    var m = /^(\d{1,2})[.\/](\d{1,2})[.\/](\d{4})$/.exec(s);
    if (m) return m[3] + '-' + pad(m[2]) + '-' + pad(m[1]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
    if (/^\d+(\.\d+)?$/.test(s)) {
      var n = parseFloat(s);
      if (n > 20000 && n < 80000) return serialToIso(n);
    }
    return '';
  }
  function pad(x) { return String(x).length < 2 ? '0' + x : String(x); }

  /**
   * Liest eine OPL-xlsx und gibt {entries:[...], warnungen:[...]} zurueck.
   * Erwartet das bekannte Schema: Kopfzeile mit "Nr"/"Bereich"/..., Daten darunter.
   */
  function importWorkbook(arrayBuffer) {
    return Promise.resolve().then(function () {
      return zipRead(arrayBuffer);
    }).then(function (zip) {
      var parser = new DOMParser();

      function xml(name) {
        if (!zip[name]) return null;
        var doc = parser.parseFromString(dec.decode(zip[name]), 'application/xml');
        if (doc.getElementsByTagName('parsererror').length) {
          throw new Error('XML in ' + name + ' konnte nicht gelesen werden.');
        }
        return doc;
      }

      // Shared Strings
      var shared = [];
      var ssDoc = xml('xl/sharedStrings.xml');
      if (ssDoc) {
        var sis = ssDoc.getElementsByTagName('si');
        for (var i = 0; i < sis.length; i++) shared.push(textOf(sis[i]));
      }

      // Erstes Worksheet finden
      var sheetName = Object.keys(zip).filter(function (n) {
        return /^xl\/worksheets\/sheet\d+\.xml$/.test(n);
      }).sort()[0];
      if (!sheetName) throw new Error('Kein Tabellenblatt in der Datei gefunden.');

      var doc = xml(sheetName);
      var rowNodes = doc.getElementsByTagName('row');
      var grid = {}; // row -> {col -> value}
      var zellBilder = []; // [{row, vm}] Bilder, die in einer Zelle stehen

      for (var r = 0; r < rowNodes.length; r++) {
        var cs = rowNodes[r].getElementsByTagName('c');
        for (var c = 0; c < cs.length; c++) {
          var cell = cs[c];
          var ref = parseRef(cell.getAttribute('r'));
          if (!ref) continue;
          // Bild "in Zelle platziert" (Excel 365): Wert ist nur ein Platzhalter
          if (cell.getAttribute('vm')) {
            zellBilder.push({ row: ref.row, vm: parseInt(cell.getAttribute('vm'), 10) });
            continue;
          }
          var t = cell.getAttribute('t');
          var val = '';
          if (t === 'inlineStr') {
            var is = cell.getElementsByTagName('is')[0];
            val = is ? textOf(is) : '';
          } else {
            var v = cell.getElementsByTagName('v')[0];
            var raw = v ? v.textContent : '';
            if (t === 's') val = shared[parseInt(raw, 10)] || '';
            else if (t === 'b') val = raw === '1' ? 'WAHR' : 'FALSCH';
            else val = raw;
          }
          if (val === '') continue;
          (grid[ref.row] = grid[ref.row] || {})[ref.col] = val;
        }
      }

      // Kopfzeile suchen: Zeile, in der Spalte A "Nr" steht
      var headerRow = null;
      Object.keys(grid).map(Number).sort(function (a, b) { return a - b; }).some(function (rn) {
        var row = grid[rn];
        if (row[1] && String(row[1]).trim().toLowerCase() === 'nr' &&
            row[2] && /bereich/i.test(String(row[2]))) { headerRow = rn; return true; }
        return false;
      });
      if (headerRow == null) {
        throw new Error('Kopfzeile nicht gefunden. Erwartet wird eine Zeile mit "Nr" in Spalte A ' +
          'und "Bereich" in Spalte B (Schema der OPL-Excel).');
      }

      // Spalten ueber die Ueberschriften zuordnen: so stimmt der Import auch,
      // wenn in der Datei eine Spalte geloescht oder verschoben wurde.
      var sp = spaltenAusKopf(grid[headerRow]);

      var entries = [];
      var warnungen = [];
      var entryByRow = {}; // Zeilennummer (wie in Excel) -> Eintrag
      var rowNums = Object.keys(grid).map(Number).filter(function (n) { return n > headerRow; })
        .sort(function (a, b) { return a - b; });

      rowNums.forEach(function (rn) {
        var row = grid[rn];
        var zelle = function (k) { return sp[k] ? row[sp[k]] : undefined; };
        var nrRaw = zelle('nr');
        var todo = (zelle('todo') || '').trim();
        var thema = (zelle('thema') || '').trim();
        if (!nrRaw && !todo && !thema) return; // Leerzeile

        // Leere Nr = neuer Punkt; die Nummer vergibt der Import (naechste freie)
        var nr = String(nrRaw == null ? '' : nrRaw).trim() === '' ? 0 : parseInt(String(nrRaw).replace(/\D/g, ''), 10);
        if (nr !== 0 && !nr) { warnungen.push('Zeile ' + rn + ': keine gueltige Nr – uebersprungen.'); return; }

        var prio = normalize(zelle('prio'), ['Hoch', 'Mittel', 'Niedrig']);
        if (!prio) {
          if (zelle('prio')) warnungen.push('Zeile ' + rn + ': Prio "' + zelle('prio') + '" unbekannt – auf "Mittel" gesetzt.');
          prio = 'Mittel';
        }
        var status = statusNormalisieren(zelle('status'));
        if (!status) {
          if (zelle('status')) warnungen.push('Zeile ' + rn + ': Status "' + zelle('status') + '" unbekannt – auf "Open" gesetzt.');
          status = 'Open';
        }
        var faellig = toIsoDate(zelle('faellig'));
        if (zelle('faellig') && !faellig) warnungen.push('Zeile ' + rn + ': Datum "' + zelle('faellig') + '" nicht lesbar – leer gelassen.');

        var erstelltAm = toIsoDate(zelle('erstelltAm'));
        if (zelle('erstelltAm') && !erstelltAm) warnungen.push('Zeile ' + rn + ': Erstellt-am-Datum "' + zelle('erstelltAm') + '" nicht lesbar – leer gelassen.');

        var eintrag = {
          nr: nr,
          bereich: (zelle('bereich') || '').trim() || 'Hardware/Mechanik',
          thema: thema,
          prio: prio,
          verantwortlicher: (zelle('verantwortlicher') || '').trim(),
          faellig: faellig,
          status: status,
          todo: todo,
          bilder: [],
          notiz: (zelle('notiz') || '').trim(),
          erstelltAm: erstelltAm,
          verantwortlichkeit: feldWert(rn, 'Verantwortlichkeit', zelle('verantwortlichkeit'), VERANTWORTLICHKEITEN, ALIAS_TEAM, warnungen),
          baugruppe: feldWert(rn, 'Baugruppe', zelle('baugruppe'), BAUGRUPPEN, ALIAS_BAUGRUPPE, warnungen),
          nacharbeit: feldWert(rn, 'Nacharbeit', zelle('nacharbeit'), NACHARBEIT, {}, warnungen),
          zielRelease: feldWert(rn, 'Ziel-Release', zielReleaseText(zelle('zielRelease')), ZIEL_RELEASES, {}, warnungen),
          unterthema: (zelle('unterthema') || '').trim(),
          komponenten: String(zelle('komponenten') || '').trim()
        };
        entries.push(eintrag);
        entryByRow[rn] = eintrag;
      });

      if (!entries.length) throw new Error('Die Datei enthaelt keine lesbaren OPL-Zeilen.');

      // Eingebettete Grafiken (per Insert > Bild in Excel eingefuegt) einlesen
      // und ueber ihre Zeilenposition dem passenden Eintrag zuordnen.
      var bildWarnungen = [];
      try {
        bildWarnungen = bilderEinlesen(zip, xml, sheetName, entryByRow);
      } catch (err) {
        warnungen.push('Eingebettete Bilder konnten nicht gelesen werden: ' + err.message);
      }
      warnungen = warnungen.concat(bildWarnungen);
      if (zellBilder.length) {
        try {
          warnungen = warnungen.concat(zellBilderEinlesen(zip, xml, zellBilder, entryByRow));
        } catch (err) {
          warnungen.push('In Zellen platzierte Bilder konnten nicht gelesen werden: ' + err.message);
        }
      }

      return { entries: entries, warnungen: warnungen };
    });
  }

  // Ueberschrift -> Feld. Verglichen wird ohne Gross-/Kleinschreibung, Leer- und
  // Sonderzeichen, damit auch eigene Listen passen ("Verantwortlich",
  // "Release Version", "Bis wann?"). Fehlt eine Kopfzeile ganz (aeltere Dateien),
  // gilt die feste Position aus dem urspruenglichen Schema.
  var KOPF_FELDER = [
    ['nr', /^(nr|nummer|oplnr|lfdnr)$/, 1],
    ['bereich', /^bereich/, 2],
    ['thema', /^thema/, 3],
    ['prio', /^prio/, 4],
    ['verantwortlicher', /^(verantwortliche[rn]?|verantwortlich|owner|zustaendig|zuständig)$/, 5],
    ['faellig', /^(biswann|faellig|fällig|termin|deadline|due)/, 6],
    ['status', /^status/, 7],
    ['todo', /^(todo|beschreibung|aufgabe)$/, 8],
    ['notiz', /^(bild|notiz|bemerkung|kommentar)$/, 9],
    ['erstelltAm', /^erstellt/, 10],
    ['verantwortlichkeit', /^(verantwortlichkeit|team)$/, 12],
    ['baugruppe', /^baugruppe/, 13],
    ['nacharbeit', /^nacharbeit/, 14],
    ['zielRelease', /^(zielrelease|release)/, 15],
    ['unterthema', /^unterthema/, 16],
    ['komponenten', /^(komponente|komponenten|bauteil|bauteile|bauteilnr|teilenr|teilenummer|teilenummern|teile)$/, 17]
  ];

  function spaltenAusKopf(kopfZeile) {
    var spalten = Object.keys(kopfZeile || {}).map(Number).sort(function (a, b) { return a - b; });
    var vergeben = {};
    var sp = {};
    KOPF_FELDER.forEach(function (f) {
      var treffer = spalten.filter(function (c) {
        return !vergeben[c] && f[1].test(schluesselVon(kopfZeile[c]));
      })[0];
      if (treffer) { sp[f[0]] = treffer; vergeben[treffer] = true; }
    });
    var bekannt = Object.keys(sp).length;
    // Ohne erkennbare Kopfzeile: feste Positionen des urspruenglichen Schemas
    if (bekannt < 5) KOPF_FELDER.forEach(function (f) { if (!sp[f[0]]) sp[f[0]] = f[2]; });
    return sp;
  }

  /* ---------------------------------------------------------------- */
  /* Einfache Tabelle (z. B. Lastenheft) und Anforderungstexte          */
  /* ---------------------------------------------------------------- */

  // Ein oder mehrere Tabellenblaetter: opts = { blatt, titel, untertitel, kopf, breiten, zeilen }
  // oder opts = { blaetter: [ {...}, {...} ] }
  function exportTabelle(opts) {
    var blaetter = opts.blaetter || [opts];
    var first = 4;
    function blattXml(o) {
      var rows = [];
      rows.push('<row r="1"><c r="A1" t="inlineStr" s="' + S.TITLE + '"><is><t>' + esc(o.titel) + '</t></is></c></row>');
      rows.push('<row r="2"><c r="A2" t="inlineStr" s="' + S.SUBTITLE + '"><is><t>' + esc(o.untertitel || '') + '</t></is></c></row>');
      rows.push('<row r="' + first + '" ht="21.75" customHeight="1">' + o.kopf.map(function (h, i) {
        return cellStr(colName(i + 1) + first, S.HEADER, h);
      }).join('') + '</row>');
      o.zeilen.forEach(function (z, idx) {
        var r = first + 1 + idx;
        rows.push('<row r="' + r + '">' + z.map(function (v, i) {
          var ref = colName(i + 1) + r;
          return typeof v === 'number' ? cellNum(ref, S.NR, v) : cellStr(ref, S.CELL, v == null ? '' : v);
        }).join('') + '</row>');
      });
      var last = first + Math.max(o.zeilen.length, 1);
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="' + first + '" topLeftCell="A' + (first + 1) +
          '" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
        '<cols>' + o.breiten.map(function (w, i) {
          return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>';
        }).join('') + '</cols>' +
        '<sheetData>' + rows.join('') + '</sheetData>' +
        '<autoFilter ref="A' + first + ':' + colName(o.kopf.length) + last + '"/>' +
        '<pageMargins left="0.4" right="0.4" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
        '<pageSetup orientation="landscape" paperSize="9" fitToHeight="0"/>' +
        '</worksheet>';
    }
    var name = function (o, i) { return esc((o.blatt || 'Tabelle' + (i + 1)).slice(0, 31)); };
    var files = [
      { name: '[Content_Types].xml', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        blaetter.map(function (o, i) {
          return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
        }).join('') +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>') },
      { name: '_rels/.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>') },
      { name: 'xl/workbook.xml', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<sheets>' + blaetter.map(function (o, i) {
          return '<sheet name="' + name(o, i) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
        }).join('') + '</sheets>' +
        '<definedNames>' + blaetter.map(function (o, i) {
          return '<definedName name="_xlnm._FilterDatabase" localSheetId="' + i + '" hidden="1">\'' + name(o, i) + '\'!$A$' + first +
            ':$' + colName(o.kopf.length) + '$' + (first + Math.max(o.zeilen.length, 1)) + '</definedName>';
        }).join('') + '</definedNames>' +
        '</workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: enc.encode('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        blaetter.map(function (o, i) {
          return '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>';
        }).join('') +
        '<Relationship Id="rId' + (blaetter.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>') },
      { name: 'xl/styles.xml', data: enc.encode(STYLES_XML) }
    ].concat(blaetter.map(function (o, i) {
      return { name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: enc.encode(blattXml(o)) };
    }));
    return new Blob([zipBuild(files)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }

  // Alle Tabellenblaetter einer xlsx als { Zeile: { Spalte: Text } } (fuer die einfachen Importe)
  function tabellenLesen(arrayBuffer) {
    return zipRead(arrayBuffer).then(function (zip) {
      var parser = new DOMParser();
      var shared = [];
      if (zip['xl/sharedStrings.xml']) {
        var ss = parser.parseFromString(dec.decode(zip['xl/sharedStrings.xml']), 'application/xml').getElementsByTagName('si');
        for (var i = 0; i < ss.length; i++) shared.push(textOf(ss[i]));
      }
      return Object.keys(zip).filter(function (n) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(n); }).sort().map(function (n) {
        var grid = {};
        var cs = parser.parseFromString(dec.decode(zip[n]), 'application/xml').getElementsByTagName('c');
        for (var c = 0; c < cs.length; c++) {
          var ref = parseRef(cs[c].getAttribute('r'));
          if (!ref) continue;
          var t = cs[c].getAttribute('t'), val;
          if (t === 'inlineStr') { var is = cs[c].getElementsByTagName('is')[0]; val = is ? textOf(is) : ''; }
          else { var v = cs[c].getElementsByTagName('v')[0]; val = v ? v.textContent : ''; if (t === 's') val = shared[parseInt(val, 10)] || ''; }
          if (val !== '') (grid[ref.row] = grid[ref.row] || {})[ref.col] = val;
        }
        return grid;
      });
    });
  }

  // Sucht in allen Blaettern die erste Kopfzeile, fuer die pruefe(spalten) true liefert,
  // und gibt { spalten, zeilen } zurueck (spalten: Ueberschrift klein -> Spaltennummer)
  function tabelleMitKopf(grids, pruefe) {
    for (var g = 0; g < grids.length; g++) {
      var grid = grids[g];
      var nummern = Object.keys(grid).map(Number).sort(function (x, y) { return x - y; });
      for (var z = 0; z < nummern.length; z++) {
        var sp = {};
        Object.keys(grid[nummern[z]]).forEach(function (k) { sp[String(grid[nummern[z]][k]).trim().toLowerCase()] = Number(k); });
        if (pruefe(sp)) return { spalten: sp, zeilen: nummern.slice(z + 1).map(function (n) { return grid[n]; }) };
      }
    }
    return null;
  }

  // Tabelle mit "OPL-Nr" und mindestens einer der Spalten "Anforderung" oder
  // "Unterthema" (optional "Titel"), z. B. die Lastenheft-Excel
  // → [{ nr, titel, anforderung, unterthema }] (fehlende Spalten = '')
  function importAnforderungen(arrayBuffer) {
    return tabellenLesen(arrayBuffer).then(function (grids) {
      var tab = tabelleMitKopf(grids, function (sp) { return (sp['opl-nr'] || sp['opl']) && (sp['anforderung'] || sp['unterthema']); });
      if (!tab) throw new Error('Keine Tabelle mit den Spalten "OPL-Nr" und "Anforderung" bzw. "Unterthema" gefunden.');
      var sp = tab.spalten;
      var wert = function (r, c) { return c ? String(r[c] || '').trim() : ''; };
      return tab.zeilen.map(function (r) {
        return { nr: parseInt(String(r[sp['opl-nr'] || sp['opl']] || '').replace(/\D/g, ''), 10),
          titel: wert(r, sp['titel']), anforderung: wert(r, sp['anforderung']), unterthema: wert(r, sp['unterthema']) };
      }).filter(function (x) { return x.nr && (x.anforderung || x.unterthema); });
    });
  }

  // Tabelle mit "Kategorie", "Ziel" und "Anforderung" (optional "Unterthema"),
  // ohne OPL-Nr: Lastenheft auf einen Blick → [{ kategorie, unterthema, anforderung, ziel }]
  function importZiele(arrayBuffer) {
    return tabellenLesen(arrayBuffer).then(function (grids) {
      var tab = tabelleMitKopf(grids, function (sp) { return sp['kategorie'] && sp['ziel'] && sp['anforderung'] && !sp['opl-nr']; });
      if (!tab) return [];
      var sp = tab.spalten;
      var wert = function (r, c) { return c ? String(r[c] || '').trim() : ''; };
      return tab.zeilen.map(function (r) {
        return { kategorie: wert(r, sp['kategorie']), unterthema: wert(r, sp['unterthema']), anforderung: wert(r, sp['anforderung']), ziel: wert(r, sp['ziel']) };
      }).filter(function (x) { return x.kategorie && (x.anforderung || x.ziel); });
    });
  }

  // Management-Forderungen: Kategorie | Forderung | Detail | Beispiele (OPL-Nr)
  function importForderungen(arrayBuffer) {
    return tabellenLesen(arrayBuffer).then(function (grids) {
      var tab = tabelleMitKopf(grids, function (sp) { return sp['kategorie'] && sp['forderung']; });
      if (!tab) return [];
      var sp = tab.spalten;
      var wert = function (r, c) { return c ? String(r[c] == null ? '' : r[c]).trim() : ''; };
      var beispielSpalte = Object.keys(sp).filter(function (k) { return /^beispiel/.test(k); })[0];
      return tab.zeilen.map(function (r) {
        return {
          kategorie: wert(r, sp['kategorie']), text: wert(r, sp['forderung']), detail: wert(r, sp['detail']),
          beispiele: (wert(r, sp[beispielSpalte]).match(/\d+/g) || []).map(Number)
        };
      }).filter(function (x) { return x.kategorie && x.text; });
    });
  }

  function resolveRelPath(baseDir, target) {
    if (/^\//.test(target)) return target.slice(1);
    var parts = baseDir.split('/').filter(Boolean);
    target.split('/').forEach(function (p) {
      if (p === '' || p === '.') return;
      if (p === '..') parts.pop();
      else parts.push(p);
    });
    return parts.join('/');
  }

  function mimeForExt(ext) {
    ext = String(ext).toLowerCase();
    if (ext === 'png') return 'image/png';
    if (ext === 'gif') return 'image/gif';
    if (ext === 'webp') return 'image/webp';
    if (ext === 'bmp') return 'image/bmp';
    return 'image/jpeg';
  }

  function bytesToBase64(bytes) {
    var bin = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function getEmbedRid(el) {
    if (!el) return null;
    var v = el.getAttribute('r:embed');
    if (v) return v;
    for (var i = 0; i < el.attributes.length; i++) {
      var a = el.attributes[i];
      if (a.localName === 'embed' || /:embed$/.test(a.name)) return a.value;
    }
    return null;
  }

  /**
   * Liest die im Tabellenblatt eingebetteten Grafiken (Excel-Drawing) ein
   * und haengt sie dem Eintrag der jeweiligen Zeile an. Gibt Warnungen zurueck.
   */
  function bilderEinlesen(zip, xml, sheetName, entryByRow) {
    var warnungen = [];
    var sheetBase = sheetName.split('/').pop();
    var sheetRelsPath = 'xl/worksheets/_rels/' + sheetBase + '.rels';
    if (!zip[sheetRelsPath]) return warnungen; // keine Grafiken in dieser Datei

    var sheetRelsDoc = xml(sheetRelsPath);
    var relNodes = sheetRelsDoc.getElementsByTagName('Relationship');
    var drawingTarget = null;
    for (var i = 0; i < relNodes.length; i++) {
      var type = relNodes[i].getAttribute('Type') || '';
      if (/\/drawing$/.test(type)) {
        drawingTarget = resolveRelPath('xl/worksheets', relNodes[i].getAttribute('Target'));
        break;
      }
    }
    if (!drawingTarget || !zip[drawingTarget]) return warnungen;

    var drawingDoc = xml(drawingTarget);
    var drawingDir = drawingTarget.split('/').slice(0, -1).join('/');
    var drawingRelsPath = drawingDir + '/_rels/' + drawingTarget.split('/').pop() + '.rels';
    var ridToTarget = {};
    if (zip[drawingRelsPath]) {
      var dRelsDoc = xml(drawingRelsPath);
      var dRelNodes = dRelsDoc.getElementsByTagName('Relationship');
      for (var j = 0; j < dRelNodes.length; j++) {
        var id = dRelNodes[j].getAttribute('Id');
        var target = resolveRelPath(drawingDir, dRelNodes[j].getAttribute('Target'));
        ridToTarget[id] = target;
      }
    }

    var anchors = [].slice.call(drawingDoc.getElementsByTagName('xdr:twoCellAnchor'))
      .concat([].slice.call(drawingDoc.getElementsByTagName('xdr:oneCellAnchor')));

    var gefunden = 0;
    anchors.forEach(function (anchor) {
      var fromEl = anchor.getElementsByTagName('xdr:from')[0];
      var rowEl = fromEl && fromEl.getElementsByTagName('xdr:row')[0];
      if (!rowEl) return;
      var row0 = parseInt(rowEl.textContent, 10);
      if (isNaN(row0)) return;
      var rn = row0 + 1; // Excel-Zeile ist 1-basiert
      var eintrag = entryByRow[rn];
      if (!eintrag) {
        // z. B. Bild ragt von der Zeile darueber herein: Endzeile des Ankers probieren
        var toEl = anchor.getElementsByTagName('xdr:to')[0];
        var toRow = toEl && toEl.getElementsByTagName('xdr:row')[0];
        if (toRow) eintrag = entryByRow[parseInt(toRow.textContent, 10) + 1];
      }
      if (!eintrag) return; // Bild ausserhalb einer erkannten Datenzeile

      var blip = anchor.getElementsByTagName('a:blip')[0];
      var rid = getEmbedRid(blip);
      var mediaPath = rid && ridToTarget[rid];
      if (!mediaPath || !zip[mediaPath]) return;

      var ext = mediaPath.split('.').pop();
      var b64 = bytesToBase64(zip[mediaPath]);
      eintrag.bilder.push({
        name: 'Bild ' + (eintrag.bilder.length + 1),
        src: 'data:' + mimeForExt(ext) + ';base64,' + b64
      });
      gefunden++;
    });

    if (!gefunden && anchors.length) {
      warnungen.push('In der Datei eingebettete Grafiken konnten keiner Zeile zugeordnet werden.');
    }
    return warnungen;
  }

  var VERANTWORTLICHKEITEN = ['Advanced Development', 'Pre Series'];
  var BAUGRUPPEN = ['Kopf', 'Torso', 'Arm', 'Pelvis/Hüfte', 'Beine', 'Übergreifend'];
  var NACHARBEIT = ['Re-Milling', 'Modification', 'Re-Milling + Modification'];
  var ZIEL_RELEASES = ['4.1.1', '4.1.2', '4.1.3', '4.1.4', '4.2.0'];
  var ALIAS_TEAM = { ad: 'Advanced Development', advdev: 'Advanced Development', ps: 'Pre Series', vorserie: 'Pre Series', preserie: 'Pre Series' };
  var ALIAS_BAUGRUPPE = { pelvis: 'Pelvis/Hüfte', huefte: 'Pelvis/Hüfte', hufte: 'Pelvis/Hüfte', fuss: 'Beine', fus: 'Beine', bein: 'Beine', beine: 'Beine', uebergreifend: 'Übergreifend', ubergreifend: 'Übergreifend', head: 'Kopf', leg: 'Beine', legs: 'Beine', foot: 'Beine', arme: 'Arm', arms: 'Arm' };

  // Vergleichsschluessel: klein, ohne Leer-/Sonderzeichen (Pre-Series = Pre Series = preseries)
  function schluesselVon(v) {
    return String(v).toLowerCase().replace(/ß/g, 'ss').replace(/[^a-z0-9äöü]+/g, '');
  }

  // Wert einer Auswahlspalte tolerant erkennen; Unbekanntes melden statt still zu verwerfen
  function feldWert(rn, name, value, allowed, alias, warnungen) {
    if (value == null || String(value).trim() === '') return '';
    var k = schluesselVon(value);
    for (var i = 0; i < allowed.length; i++) if (schluesselVon(allowed[i]) === k) return allowed[i];
    if (alias[k]) return alias[k];
    warnungen.push('Zeile ' + rn + ': ' + name + ' "' + String(value).trim() + '" unbekannt – leer gelassen (erlaubt: ' + allowed.join(', ') + ').');
    return '';
  }

  // Ziel-Release: Excel macht aus "4.1.1" ohne Textformat das Datum 04.01.2001
  // (gespeichert als Zahl 36895). Das wird hier zurueckgerechnet.
  function zielReleaseText(value) {
    if (value == null) return value;
    var s = String(value).trim();
    var m = /(\d+)\.(\d+)\.(\d+)/.exec(s);
    if (m) return +m[1] + '.' + +m[2] + '.' + +m[3];
    if (/^\d{4,5}(\.0+)?$/.test(s)) {
      var d = new Date(Date.UTC(1899, 11, 30) + Math.round(parseFloat(s)) * 86400000);
      return d.getUTCDate() + '.' + (d.getUTCMonth() + 1) + '.' + (d.getUTCFullYear() % 100);
    }
    return s;
  }

  /**
   * Bilder, die in Excel 365 "in der Zelle platziert" wurden (Rich Data statt Zeichnung):
   * Zelle -> vm -> metadata.xml -> Rich Value -> richValueRel -> Bilddatei.
   */
  function zellBilderEinlesen(zip, xml, zellBilder, entryByRow) {
    var warnungen = [];
    var rvDoc = xml('xl/richData/rdrichvalue.xml');
    var relDoc = xml('xl/richData/richValueRel.xml');
    var relRelsDoc = xml('xl/richData/_rels/richValueRel.xml.rels');
    if (!rvDoc || !relDoc || !relRelsDoc) {
      warnungen.push(zellBilder.length + ' in Zellen platzierte Bilder konnten nicht zugeordnet werden.');
      return warnungen;
    }
    // vm (1-basiert) -> Index des Rich Value, ueber metadata.xml; sonst vm - 1
    var vmZuRv = {};
    var metaDoc = xml('xl/metadata.xml');
    if (metaDoc) {
      var rvbs = [].slice.call(metaDoc.getElementsByTagName('*')).filter(function (n) { return n.localName === 'rvb'; });
      var vmBlock = [].slice.call(metaDoc.getElementsByTagName('*')).filter(function (n) { return n.localName === 'valueMetadata'; })[0];
      if (vmBlock) {
        [].slice.call(vmBlock.childNodes).filter(function (n) { return n.localName === 'bk'; }).forEach(function (bk, i) {
          var rc = [].slice.call(bk.childNodes).filter(function (n) { return n.localName === 'rc'; })[0];
          var v = rc ? parseInt(rc.getAttribute('v'), 10) : NaN;
          if (!isNaN(v) && rvbs[v]) vmZuRv[i + 1] = parseInt(rvbs[v].getAttribute('i'), 10);
        });
      }
    }
    // Position des Bild-Schluessels je Struktur
    var keyPos = {};
    var stDoc = xml('xl/richData/rdrichvaluestructure.xml');
    if (stDoc) {
      [].slice.call(stDoc.getElementsByTagName('*')).filter(function (n) { return n.localName === 's'; }).forEach(function (st, i) {
        var keys = [].slice.call(st.childNodes).filter(function (n) { return n.localName === 'k'; });
        var pos = keys.map(function (k) { return k.getAttribute('n'); }).indexOf('_rvRel:LocalImageIdentifier');
        keyPos[i] = pos >= 0 ? pos : 0;
      });
    }
    var rvs = [].slice.call(rvDoc.getElementsByTagName('*')).filter(function (n) { return n.localName === 'rv'; });
    var rels = [].slice.call(relDoc.getElementsByTagName('*')).filter(function (n) { return n.localName === 'rel'; });
    var ridZuDatei = {};
    [].slice.call(relRelsDoc.getElementsByTagName('Relationship')).forEach(function (r) {
      ridZuDatei[r.getAttribute('Id')] = resolveRelPath('xl/richData', r.getAttribute('Target'));
    });
    var nicht = 0;
    zellBilder.forEach(function (zb) {
      var eintrag = entryByRow[zb.row];
      var rv = rvs[vmZuRv[zb.vm] != null ? vmZuRv[zb.vm] : zb.vm - 1];
      if (!eintrag || !rv) { nicht++; return; }
      var werte = [].slice.call(rv.childNodes).filter(function (n) { return n.localName === 'v'; });
      var w = werte[keyPos[parseInt(rv.getAttribute('s'), 10)] || 0];
      var rel = w && rels[parseInt(w.textContent, 10)];
      var rid = rel && (rel.getAttribute('r:id') || rel.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
      var datei = rid && ridZuDatei[rid];
      if (!datei || !zip[datei]) { nicht++; return; }
      eintrag.bilder.push({
        name: 'Bild ' + (eintrag.bilder.length + 1),
        src: 'data:' + mimeForExt(datei.split('.').pop()) + ';base64,' + bytesToBase64(zip[datei])
      });
    });
    if (nicht) warnungen.push(nicht + ' in Zellen platzierte Bilder konnten keiner Zeile zugeordnet werden.');
    return warnungen;
  }

  function normalize(value, allowed) {
    if (!value) return null;
    var s = String(value).trim().toLowerCase();
    for (var i = 0; i < allowed.length; i++) {
      if (allowed[i].toLowerCase() === s) return allowed[i];
    }
    return null;
  }

  /* ------------------------------------------------------------------ */

  global.OPLXlsx = {
    exportWorkbook: exportWorkbook,
    importWorkbook: importWorkbook,
    exportTabelle: exportTabelle,
    importAnforderungen: importAnforderungen,
    importZiele: importZiele,
    importForderungen: importForderungen,
    zipBuild: zipBuild,
    escXml: esc,
    ddmmyyyy: ddmmyyyy,
    toIsoDate: toIsoDate
  };
})(window);
