// Renders the Team Directory dataset (see teamDirectoryData.js) into a real, multi-page PDF with PDFKit.
// Pure rendering: no database access, no network. Returns a Buffer so the route can fail cleanly (JSON 500)
// instead of ever streaming a half-written PDF.

import PDFDocument from 'pdfkit';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets');
export const LOGO_PATH = path.join(ASSETS, 'champdani-logo.jpg');
const FONT_DIR = path.join(ASSETS, 'fonts');

// ---- Page geometry (A4, points)
const W = 595.28, H = 841.89, M = 40, CW = W - M * 2, TOP = 58, BOTTOM = H - 46;

// ---- Palette (midnight / violet / neon cyan, matches the app's dark gaming theme)
const C = {
  midnight: '#07060F', navy: '#12102B', navy2: '#1B1745', violet: '#7C3AED', purple: '#8B5CF6', lilac: '#C4B5FD',
  cyan: '#22D3EE', gold: '#FBBF24', silver: '#C9CCD8', white: '#FFFFFF',
  bg: '#F6F5FB', card: '#FFFFFF', ink: '#1B1840', muted: '#6B6890', border: '#DCD8EE', zebra: '#EFEDFA', soft: '#E9E4FB',
  green: '#10B981', red: '#EF4444', amber: '#F59E0B'
};
const IST = 'Asia/Kolkata';

export const formatDateTimeIST = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 'Not recorded';
  return `${new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }).format(new Date(n))} IST`;
};
export const formatDateTimeShort = (ms) => formatDateTimeIST(ms).replace(/ IST$/, '');
export const formatDateIST = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 'Not recorded';
  return new Intl.DateTimeFormat('en-IN', { timeZone: IST, day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(n));
};
/** YYYY-MM-DD in IST, used for the download file name. */
export const isoDateIST = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
export const pdfFileName = (ms) => `CHAMPDANI_ESPORTS_Team_Directory_${isoDateIST(ms)}.pdf`;

const pretty = (s) => String(s || '').replaceAll('_', ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const pad3 = (n) => String(n).padStart(3, '0');
const money = (amount, currency) => (amount === null || amount === undefined ? '' : `${(currency || 'INR') === 'INR' ? '₹' : `${currency} `}${Number(amount).toLocaleString('en-IN')}`);

const statusTone = (status) => {
  const s = String(status || '').toLowerCase();
  if (['active', 'confirmed', 'verified', 'accepted', 'completed'].includes(s)) return { bg: '#D1FAE5', fg: '#065F46', solid: C.green };
  if (['suspended', 'rejected', 'cancelled', 'expired', 'failed'].includes(s)) return { bg: '#FEE2E2', fg: '#991B1B', solid: C.red };
  if (s.startsWith('pending') || ['awaiting_screenshot', 'cash_collection_requested', 'cash_received_pending_admin_approval'].includes(s)) return { bg: '#FEF3C7', fg: '#92400E', solid: C.amber };
  return { bg: C.soft, fg: '#4C1D95', solid: C.purple };
};

export async function renderTeamDirectoryPdf(directory, { logoPath = LOGO_PATH } = {}) {
  const { teams, registrationOnly, summary, generatedAt } = directory;
  const generatedLabel = formatDateTimeIST(generatedAt);

  const doc = new PDFDocument({
    size: 'A4', margin: 0, bufferPages: true, autoFirstPage: false, compress: true, pdfVersion: '1.7',
    info: {
      Title: 'CHAMPDANI eSPORTS — Team Directory',
      Author: 'CHAMPDANI eSPORTS',
      Subject: 'Complete Team & Player Database',
      Keywords: 'CHAMPDANI eSPORTS, Free Fire MAX, team directory, tournament',
      Creator: 'CHAMPDANI eSPORTS Super Admin',
      Producer: 'CHAMPDANI eSPORTS API (PDFKit)',
      CreationDate: new Date(generatedAt)
    }
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  const F = { r: 'Inter', m: 'Inter-Medium', sb: 'Inter-SemiBold', b: 'Inter-Bold', xb: 'Inter-ExtraBold', mono: 'Mono', monoB: 'Mono-Bold' };
  doc.registerFont(F.r, path.join(FONT_DIR, 'Inter-Regular.otf'));
  doc.registerFont(F.m, path.join(FONT_DIR, 'Inter-Medium.otf'));
  doc.registerFont(F.sb, path.join(FONT_DIR, 'Inter-SemiBold.otf'));
  doc.registerFont(F.b, path.join(FONT_DIR, 'Inter-Bold.otf'));
  doc.registerFont(F.xb, path.join(FONT_DIR, 'Inter-ExtraBold.otf'));
  doc.registerFont(F.mono, path.join(FONT_DIR, 'DejaVuSansMono.ttf'));
  doc.registerFont(F.monoB, path.join(FONT_DIR, 'DejaVuSansMono-Bold.ttf'));

  // ---- Text safety: characters the bundled fonts cannot draw are replaced (counted and disclosed in the notes page).
  const replacedSet = new Set();
  const probe = (name) => { try { return doc.font(name)._font.font; } catch { return null; } };
  const interFont = probe(F.r), monoFont = probe(F.mono);
  const T = (value, mono = false) => {
    const s = String(value ?? '');
    const f = mono ? monoFont : interFont;
    if (!f || typeof f.hasGlyphForCodePoint !== 'function') return s;
    let out = '';
    for (const ch of s) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80 || f.hasGlyphForCodePoint(cp)) out += ch;
      else { out += '?'; replacedSet.add(cp); }
    }
    return out;
  };

  const pages = []; // {kind}
  let y = TOP;
  let runningLabel = 'TEAM DIRECTORY';

  // ================= primitives
  const setFont = (font, size) => doc.font(font).fontSize(size);
  const textH = (text, { font = F.r, size = 9, width, lineGap = 1.5 } = {}) => { setFont(font, size); return doc.heightOfString(text, { width, lineGap }); };
  const text = (s, x, yy, { font = F.r, size = 9, color = C.ink, width, align = 'left', spacing = 0, lineGap = 1.5, opacity = 1, ellipsis = false, lineBreak = true } = {}) => {
    setFont(font, size); doc.fillColor(color);
    if (opacity !== 1) doc.fillOpacity(opacity);
    const opts = { align, lineGap, lineBreak, ellipsis };
    if (width !== undefined) opts.width = width;
    if (spacing) opts.characterSpacing = spacing;
    doc.text(s, x, yy, opts);
    if (opacity !== 1) doc.fillOpacity(1);
  };
  const rrect = (x, yy, w, h, r, fill, stroke, lw = 0.6) => {
    doc.roundedRect(x, yy, w, h, r);
    if (fill && stroke) doc.fillAndStroke(fill, stroke); else if (fill) doc.fill(fill); else if (stroke) { doc.lineWidth(lw).stroke(stroke); }
  };
  const gradRect = (x, yy, w, h, r, stops, angle = 'diag') => {
    const g = angle === 'h' ? doc.linearGradient(x, yy, x + w, yy) : angle === 'v' ? doc.linearGradient(x, yy, x, yy + h) : doc.linearGradient(x, yy, x + w, yy + h);
    stops.forEach(([o, col]) => g.stop(o, col));
    doc.roundedRect(x, yy, w, h, r).fill(g);
  };
  /** Insert hard breaks into over-long unbroken tokens (UIDs, IDs) so nothing is ever clipped. */
  const fit = (value, width, font, size, mono = false) => {
    const s = T(value, mono);
    setFont(font, size);
    return s.split(' ').map((tok) => {
      if (doc.widthOfString(tok) <= width) return tok;
      let out = '', line = '';
      for (const ch of tok) { if (doc.widthOfString(line + ch) > width) { out += `${line}\n`; line = ch; } else line += ch; }
      return out + line;
    }).join(' ');
  };
  const chipW = (label, size = 7, spacing = 0.6) => { setFont(F.b, size); return doc.widthOfString(label) + label.length * spacing + 14; };
  const chip = (label, x, yy, { bg, fg, size = 7, spacing = 0.6 }) => {
    const w = chipW(label, size, spacing);
    rrect(x, yy, w, size + 8, (size + 8) / 2, bg);
    text(label, x, yy + 4.2, { font: F.b, size, color: fg, width: w, align: 'center', spacing, lineBreak: false });
    return w;
  };

  // ================= pages
  function drawContentChrome() {
    doc.rect(0, 0, W, H).fill(C.bg);
    const g = doc.linearGradient(0, 0, W, 0); g.stop(0, C.midnight).stop(0.6, C.navy2).stop(1, '#3B1A86');
    doc.rect(0, 0, W, 38).fill(g);
    doc.rect(0, 38, W, 1.6).fill(C.violet);
    doc.save(); doc.circle(M + 11, 19, 11).clip(); doc.image(logoPath, M, 8, { width: 22 }); doc.restore();
    text('CHAMPDANI eSPORTS', M + 32, 15, { font: F.b, size: 8, color: C.white, spacing: 2, lineBreak: false });
    text(T(runningLabel).toUpperCase(), W / 2, 15, { font: F.m, size: 7, color: C.silver, spacing: 1, width: W / 2 - M, align: 'right', ellipsis: true, lineBreak: false });
  }
  function newPage(kind = 'content') {
    doc.addPage();
    pages.push({ kind });
    if (kind === 'content') drawContentChrome();
    y = TOP;
    return pages.length - 1;
  }
  const ensure = (h) => { if (y + h > BOTTOM) newPage(); };

  // ================= reusable blocks
  function sectionHeading(label, { keep = 80 } = {}) {
    ensure(keep);
    doc.rect(M, y + 1, 3, 11).fill(C.violet);
    text(label.toUpperCase(), M + 9, y + 2.5, { font: F.b, size: 8.5, color: C.ink, spacing: 1.6, lineBreak: false });
    setFont(F.b, 8.5);
    const lw = doc.widthOfString(label.toUpperCase()) + label.length * 1.6;
    doc.moveTo(M + 9 + lw + 10, y + 7).lineTo(M + CW, y + 7).lineWidth(0.5).strokeColor(C.border).stroke();
    y += 19;
  }
  function note(message, { tone = 'muted' } = {}) {
    if (tone === 'muted') { // compact inline empty-state
      const hh = textH(message, { size: 8, width: CW - 20 }) + 6;
      ensure(hh + 4);
      doc.circle(M + 4, y + 5, 1.6).fill(C.border);
      text(message, M + 14, y + 1.5, { size: 8, color: C.muted, width: CW - 20 });
      y += hh + 4;
      return;
    }
    const hh = textH(message, { size: 8.4, width: CW - 24 }) + 16;
    ensure(hh + 4);
    rrect(M, y, CW, hh, 6, C.card, C.border);
    text(message, M + 12, y + 8, { size: 8.4, color: C.ink, width: CW - 24 });
    y += hh + 8;
  }

  /** Label/value cells in a responsive grid. Row-level page breaks; text always wraps inside its cell.
   *  An item with span:'full' always occupies its own full-width row. */
  function infoGrid(items, { cols = 3, gap = 6 } = {}) {
    const cw = (CW - gap * (cols - 1)) / cols;
    const rows = [];
    let cur = [];
    for (const it of items) {
      if (it.span === 'full') { if (cur.length) rows.push(cur); cur = []; rows.push([it]); continue; }
      cur.push(it);
      if (cur.length === cols) { rows.push(cur); cur = []; }
    }
    if (cur.length) rows.push(cur);
    for (const rowItems of rows) {
      const prepared = rowItems.map((it) => {
        const w = it.span === 'full' ? CW : cw;
        const font = it.mono ? F.mono : F.sb, size = it.mono ? 7.6 : 8.8;
        const val = fit(it.value || 'Not recorded', w - 16, font, size, it.mono);
        return { it, w, val, font, size, h: textH(val, { font, size, width: w - 16, lineGap: 1 }) + 22 };
      });
      const rowH = Math.max(...prepared.map((p) => p.h));
      ensure(rowH + gap);
      let x = M;
      for (const p of prepared) {
        rrect(x, y, p.w, rowH, 5, C.card, C.border);
        doc.rect(x, y + 5, 2, rowH - 10).fill(C.purple);
        text(p.it.label.toUpperCase(), x + 9, y + 6, { font: F.b, size: 6, color: C.muted, spacing: 0.9, lineBreak: false });
        text(p.val, x + 9, y + 15.5, { font: p.font, size: p.size, color: p.it.missing ? C.muted : C.ink, width: p.w - 16, lineGap: 1 });
        x += p.w + gap;
      }
      y += rowH + gap;
    }
  }

  /** Table with repeating header, zebra rows, wrapping cells and no row ever split across pages. */
  function table(cols, rows, { empty = 'No records.' } = {}) {
    const padX = 5;
    const drawHead = () => {
      rrect(M, y, CW, 20, 4, C.navy2);
      let x = M;
      for (const c of cols) { text(c.label.toUpperCase(), x + padX, y + 6.8, { font: F.b, size: 6.4, color: C.white, spacing: 0.8, width: c.w - padX * 2, align: c.align || 'left', lineBreak: false }); x += c.w; }
      y += 22;
    };
    if (!rows.length) { note(empty); return; }
    ensure(22 + 22 + 6);
    drawHead();
    rows.forEach((row, idx) => {
      const cells = cols.map((c) => {
        const raw = typeof c.value === 'function' ? c.value(row, idx) : row[c.key];
        const font = (typeof c.font === 'function' ? c.font(row) : c.font) || F.r;
        const size = c.size || 8.6;
        const empty = raw === undefined || raw === null || raw === '';
        const val = fit(empty ? (c.missing || 'Not recorded') : raw, c.w - padX * 2, empty ? F.r : font, size, font === F.mono || font === F.monoB);
        const color = empty ? C.muted : (typeof c.color === 'function' ? c.color(row) : c.color) || C.ink;
        return { c, val, font: empty ? F.r : font, size, color, h: textH(val, { font: empty ? F.r : font, size, width: c.w - padX * 2 }) };
      });
      const rowH = Math.max(18, Math.max(...cells.map((k) => k.h)) + 8);
      if (y + rowH > BOTTOM) { newPage(); drawHead(); }
      if (idx % 2 === 0) doc.rect(M, y, CW, rowH).fill(C.zebra); else doc.rect(M, y, CW, rowH).fill(C.card);
      doc.moveTo(M, y + rowH).lineTo(M + CW, y + rowH).lineWidth(0.4).strokeColor(C.border).stroke();
      let x = M;
      for (const k of cells) { text(k.val, x + padX, y + 5, { font: k.font, size: k.size, color: k.color, width: k.c.w - padX * 2, align: k.c.align || 'left' }); x += k.c.w; }
      y += rowH;
    });
    y += 6;
  }

  function statCard(x, yy, w, h, value, label, sub, accent = C.purple) {
    rrect(x, yy, w, h, 8, C.card, C.border);
    doc.rect(x, yy + 8, 3, h - 16).fill(accent);
    text(String(value), x + 14, yy + 11, { font: F.xb, size: 24, color: C.ink, width: w - 20, lineBreak: false });
    text(label.toUpperCase(), x + 14, yy + 42, { font: F.b, size: 6.6, color: C.muted, spacing: 1, width: w - 20, lineBreak: false });
    if (sub) text(sub, x + 14, yy + 54, { font: F.r, size: 7.2, color: C.muted, width: w - 20, lineBreak: false });
  }

  /** Horizontal bar chart drawn from real counts. Returns consumed height. */
  function barChart(title, items, x, yy, w, palette) {
    const total = items.reduce((s, i) => s + i.count, 0);
    const rowH = 19, headH = 26;
    const shown = items.slice(0, 8);
    const h = headH + Math.max(1, shown.length) * rowH + 8;
    rrect(x, yy, w, h, 8, C.card, C.border);
    text(title.toUpperCase(), x + 12, yy + 10, { font: F.b, size: 7, color: C.ink, spacing: 1.1, width: w - 24, lineBreak: false });
    if (!shown.length) { text('No data recorded', x + 12, yy + headH + 3, { size: 8, color: C.muted, lineBreak: false }); return h; }
    const labelW = 92, barX = x + 12 + labelW, barW = w - 24 - labelW - 54;
    shown.forEach((it, i) => {
      const ry = yy + headH + i * rowH;
      const tone = palette ? palette(it.label) : C.purple;
      text(fit(pretty(it.label), labelW - 4, F.m, 7.6), x + 12, ry + 2.5, { font: F.m, size: 7.6, color: C.ink, width: labelW, ellipsis: true, lineBreak: false });
      rrect(barX, ry + 3, barW, 8, 4, C.zebra);
      const fw = Math.max(5, (it.count / Math.max(1, total)) * barW);
      gradRect(barX, ry + 3, fw, 8, 4, [[0, tone], [1, C.cyan]], 'h');
      text(`${it.count} · ${Math.round((it.count / Math.max(1, total)) * 100)}%`, barX + barW + 6, ry + 3, { font: F.b, size: 7.2, color: C.ink, width: 48, lineBreak: false });
    });
    return h;
  }

  // ================= COVER
  function renderCover() {
    newPage('cover');
    const bg = doc.linearGradient(0, 0, W, H); bg.stop(0, '#05040C').stop(0.55, '#120A2E').stop(1, '#2A0F5E');
    doc.rect(0, 0, W, H).fill(bg);
    // atmosphere: glows, rings, dot grid, neon streaks
    doc.save();
    doc.fillOpacity(0.10).circle(W / 2, 300, 270).fill(C.violet);
    doc.fillOpacity(0.08).circle(W / 2, 300, 190).fill(C.cyan);
    doc.fillOpacity(0.12).circle(W + 20, H - 40, 220).fill(C.purple);
    doc.restore();
    doc.save(); doc.strokeOpacity(0.28).lineWidth(0.8).strokeColor(C.purple);
    for (const r of [175, 215, 262]) doc.circle(W / 2, 300, r).stroke();
    doc.restore();
    doc.save(); doc.fillOpacity(0.22).fillColor(C.lilac);
    for (let gx = 0; gx < 9; gx++) for (let gy = 0; gy < 9; gy++) doc.circle(W - 150 + gx * 14, 40 + gy * 14, 1).fill();
    doc.restore();
    doc.save(); doc.fillOpacity(0.9);
    doc.polygon([0, 536], [64, 528], [60, 532], [0, 541]).fill(C.cyan);
    doc.polygon([W, 722], [W - 140, 706], [W - 134, 710], [W, 728]).fill(C.violet);
    doc.restore();
    // logo (official asset, clipped to its circular badge)
    const cx = W / 2, cy = 300, r = 128;
    doc.save(); doc.strokeOpacity(0.9).lineWidth(2.2).strokeColor(C.violet).circle(cx, cy, r + 7).stroke(); doc.restore();
    doc.save(); doc.circle(cx, cy, r).clip(); doc.image(logoPath, cx - r, cy - r, { width: r * 2, height: r * 2 }); doc.restore();
    // title block
    text('OFFICIAL ESPORTS ORGANIZATION REPORT', 0, 462, { font: F.b, size: 8, color: C.cyan, spacing: 4, width: W, align: 'center', lineBreak: false });
    text('TEAM DIRECTORY', 0, 482, { font: F.xb, size: 44, color: C.white, spacing: 3, width: W, align: 'center', lineBreak: false });
    const dg = doc.linearGradient(W / 2 - 70, 0, W / 2 + 70, 0); dg.stop(0, C.violet).stop(1, C.cyan);
    doc.roundedRect(W / 2 - 70, 544, 140, 3, 1.5).fill(dg);
    text('Complete Team & Player Database', 0, 562, { font: F.m, size: 15, color: C.silver, width: W, align: 'center', lineBreak: false });
    text('CHAMPDANI eSPORTS', 0, 590, { font: F.b, size: 12, color: C.lilac, spacing: 5, width: W, align: 'center', lineBreak: false });
    // stat cards
    const cw = 190, ch = 70, gx = 18, sx = (W - cw * 2 - gx) / 2, sy = 636;
    [[summary.totalTeams, 'TOTAL TEAMS'], [summary.totalPlayers, 'REGISTERED PLAYERS']].forEach(([v, l], i) => {
      const x = sx + i * (cw + gx);
      doc.save(); doc.fillOpacity(0.07).roundedRect(x, sy, cw, ch, 10).fill(C.white); doc.restore();
      doc.save(); doc.strokeOpacity(0.55).lineWidth(0.8).roundedRect(x, sy, cw, ch, 10).stroke(C.purple); doc.restore();
      text(Number(v).toLocaleString('en-IN'), x, sy + 11, { font: F.xb, size: 30, color: C.white, width: cw, align: 'center', lineBreak: false });
      text(l, x, sy + 49, { font: F.b, size: 7, color: C.silver, spacing: 2, width: cw, align: 'center', lineBreak: false });
    });
    text('REPORT GENERATED', 0, 730, { font: F.b, size: 7, color: C.cyan, spacing: 3, width: W, align: 'center', lineBreak: false });
    text(generatedLabel, 0, 744, { font: F.sb, size: 11, color: C.white, width: W, align: 'center', lineBreak: false });
    text('Free Fire MAX  ·  Champdani, West Bengal  ·  Confidential — for Super Admin use only', 0, H - 38, { font: F.r, size: 7.2, color: C.silver, spacing: 0.6, width: W, align: 'center', lineBreak: false, opacity: 0.8 });
  }

  // ================= EXECUTIVE SUMMARY
  function renderSummary() {
    runningLabel = 'Executive Summary';
    newPage();
    doc.rect(M, y + 2, 4, 30).fill(C.violet);
    text('EXECUTIVE SUMMARY', M + 14, y, { font: F.xb, size: 22, color: C.ink, spacing: 1, lineBreak: false });
    text('All figures are calculated live from the platform database at the time of export.', M + 14, y + 27, { size: 8.5, color: C.muted, lineBreak: false });
    y += 52;
    if (!summary.totalTeams && !summary.registrationOnlyEntries) note('No teams are recorded in the database yet. This report was generated from an empty team collection; no data has been invented.', { tone: 'ink' });
    const gap = 10, cw = (CW - gap * 2) / 3, chh = 72;
    const cards = [
      [summary.totalTeams, 'Total teams', `${summary.registrationOnlyEntries ? `+${summary.registrationOnlyEntries} registration-only entr${summary.registrationOnlyEntries === 1 ? 'y' : 'ies'}` : 'Team HQ records'}`, C.purple],
      [summary.totalPlayers, 'Total players', `${summary.rosterEntries} roster entries · ${summary.substitutes} substitute${summary.substitutes === 1 ? '' : 's'}`, C.violet],
      [summary.totalGameUids, 'Free Fire UIDs', `${summary.playersMissingGameUid} roster entr${summary.playersMissingGameUid === 1 ? 'y' : 'ies'} without UID`, C.cyan],
      [summary.tournamentsRepresented, 'Tournaments represented', 'From team & registration records', C.gold],
      [summary.registrationsTotal, 'Tournament registrations', 'Across all tournaments', C.purple],
      [summary.invitesTotal, 'Team invitations', 'Sent by listed teams', C.violet]
    ];
    cards.forEach(([v, l, s, a], i) => statCard(M + (i % 3) * (cw + gap), y + Math.floor(i / 3) * (chh + gap), cw, chh, Number(v).toLocaleString('en-IN'), l, s, a));
    y += (chh + gap) * 2 + 6;
    const colW = (CW - gap) / 2;
    const tone = (l) => statusTone(l).solid;
    const hA = barChart('Team status distribution', summary.teamStatus, M, y, colW, tone);
    const hB = barChart('Registration status distribution', summary.registrationStatus, M + colW + gap, y, colW, tone);
    y += Math.max(hA, hB) + gap;
    const hC = barChart('Payment status distribution', summary.paymentStatus, M, y, colW, tone);
    const hD = barChart('Roster composition by role', summary.roles, M + colW + gap, y, colW, (l) => (l === 'Captain' ? C.violet : l === 'Substitute' ? C.amber : C.purple));
    y += Math.max(hC, hD) + gap + 4;
    // data completeness panel (real counts only)
    const lines = [
      ['Teams with no roster records', summary.teamsWithoutRoster],
      ['Teams with no tournament registration', summary.teamsWithoutRegistrations],
      ['Roster entries missing a Free Fire UID', summary.playersMissingGameUid],
      ['Registration-only tournament entries (no Team HQ record)', summary.registrationOnlyEntries]
    ];
    const ph = 34 + lines.length * 17;
    ensure(ph);
    gradRect(M, y, CW, ph, 8, [[0, C.midnight], [1, '#2A1466']]);
    text('DATA COMPLETENESS', M + 14, y + 12, { font: F.b, size: 7.4, color: C.cyan, spacing: 2, lineBreak: false });
    lines.forEach(([l, v], i) => {
      text(l, M + 14, y + 30 + i * 17, { size: 8.6, color: C.silver, lineBreak: false });
      text(String(v), M + CW - 64, y + 29.5 + i * 17, { font: F.xb, size: 9.6, color: v ? C.gold : C.green, width: 50, align: 'right', lineBreak: false });
    });
    y += ph + 6;
  }

  // ================= TEAM INDEX (rows are filled once page numbers are known)
  const INDEX_ROW_H = 19, INDEX_HEAD_Y = TOP + 44;
  const indexRowsPerPage = Math.floor((BOTTOM - (INDEX_HEAD_Y + 22)) / INDEX_ROW_H);
  const indexEntries = [...teams, ...registrationOnly];
  const indexPages = [];
  const INDEX_COLS = [
    { label: 'No.', w: 32 }, { label: 'Team', w: 190 }, { label: 'Captain', w: 120 }, { label: 'Players', w: 46, align: 'center' },
    { label: 'Status', w: 83 }, { label: 'Page', w: 44, align: 'right' }
  ];
  function reserveIndexPages() {
    if (!indexEntries.length) return;
    const count = Math.ceil(indexEntries.length / indexRowsPerPage);
    for (let p = 0; p < count; p++) {
      runningLabel = 'Team Index';
      indexPages.push(newPage());
      doc.rect(M, y + 2, 4, 26).fill(C.violet);
      text(p === 0 ? 'TEAM INDEX' : 'TEAM INDEX (CONTINUED)', M + 14, y, { font: F.xb, size: 19, color: C.ink, spacing: 1, lineBreak: false });
      text(`${indexEntries.length} entr${indexEntries.length === 1 ? 'y' : 'ies'} · select a row to jump to that team`, M + 14, y + 24, { size: 8.2, color: C.muted, lineBreak: false });
      y = INDEX_HEAD_Y;
      rrect(M, y, CW, 20, 4, C.navy2);
      let x = M;
      for (const c of INDEX_COLS) { text(c.label.toUpperCase(), x + 6, y + 6.8, { font: F.b, size: 6.4, color: C.white, spacing: 0.8, width: c.w - 12, align: c.align || 'left', lineBreak: false }); x += c.w; }
    }
  }
  const teamPageOf = new Map(); // entry no -> page number (1-based)
  function fillIndex() {
    indexEntries.forEach((t, i) => {
      doc.switchToPage(indexPages[Math.floor(i / indexRowsPerPage)]);
      const ry = INDEX_HEAD_Y + 22 + (i % indexRowsPerPage) * INDEX_ROW_H;
      doc.rect(M, ry, CW, INDEX_ROW_H).fill(i % 2 === 0 ? C.zebra : C.card);
      let x = M;
      const status = t.registrationOnly ? `Reg. ${pretty(t.status)}` : pretty(t.status);
      const cells = [
        pad3(t.no), t.name, t.leaderName || 'Not recorded', t.registrationOnly ? '—' : String(t.roster.length), status, String(teamPageOf.get(t.no) || '')
      ];
      INDEX_COLS.forEach((c, k) => {
        const mono = k === 0 || k === 5;
        const color = k === 4 ? statusTone(t.status).fg : k === 5 ? C.violet : C.ink;
        text(T(cells[k], mono), x + 6, ry + 5.6, { font: k === 1 ? F.sb : k === 5 ? F.b : F.r, size: 8, color, width: c.w - 12, align: c.align || 'left', ellipsis: true, lineBreak: false });
        x += c.w;
      });
      try { doc.goTo(M, ry, CW, INDEX_ROW_H, `team-${t.no}`); } catch { /* link is a convenience only */ }
    });
  }

  // ================= TEAM SECTIONS
  const REG_COLS = [
    { label: 'No.', w: 26, align: 'center', value: (_, i) => i + 1 },
    { label: 'Player Name', w: 122, key: 'name', font: F.sb, missing: 'Unnamed player' },
    { label: 'Role', w: 60, key: 'role', color: (r) => (r.role === 'Captain' ? C.violet : r.role === 'Substitute' ? '#B45309' : C.ink), font: F.b, size: 8 },
    { label: 'Free Fire UID', w: 100, key: 'gameUid', font: F.mono, size: 8.2, missing: 'Not recorded' },
    { label: 'Account UID', w: 207.28, key: 'accountUid', font: F.mono, size: 7.4, missing: 'Not linked' }
  ];
  const ROSTER_COLS = [
    { label: 'No.', w: 26, align: 'center', value: (_, i) => i + 1 },
    { label: 'Player Name', w: 112, key: 'name', font: F.sb, missing: 'Unnamed player' },
    { label: 'Role', w: 56, key: 'role', color: (r) => (r.role === 'Captain' ? C.violet : r.role === 'Substitute' ? '#B45309' : C.ink), font: F.b, size: 8 },
    { label: 'Free Fire UID', w: 96, key: 'gameUid', font: F.mono, size: 8.2, missing: 'Not recorded' },
    { label: 'Account UID', w: 154.28, key: 'accountUid', font: F.mono, size: 7.4, missing: 'Not linked' },
    { label: 'Joined', w: 70.98, value: (r) => (r.joinedAt ? formatDateIST(r.joinedAt) : ''), size: 7.8, missing: 'Not recorded' }
  ];
  const INVITE_COLS = [
    { label: 'No.', w: 26, align: 'center', value: (_, i) => i + 1 },
    { label: 'Invited Player', w: 160, value: (r) => `${r.toName || 'Unnamed player'}\n${r.toUid || ''}`.trim(), size: 7.8 },
    { label: 'Invited By', w: 100, key: 'fromName', missing: 'Not recorded' },
    { label: 'Status', w: 66, value: (r) => pretty(r.status), color: (r) => statusTone(r.status).fg, font: F.b, size: 8 },
    { label: 'Sent', w: 80, value: (r) => (r.createdAt ? formatDateIST(r.createdAt) : '') },
    { label: 'Responded', w: 83.28, value: (r) => (r.respondedAt ? formatDateIST(r.respondedAt) : ''), missing: 'No response' }
  ];

  function renderRegistration(reg, fallbackTeamName) {
    ensure(200);
    const title = reg.tournamentTitle || 'Tournament name not recorded';
    const titleStr = fit(title, CW - 210, F.b, 10);
    const th = textH(titleStr, { font: F.b, size: 10, width: CW - 210 });
    const headH = Math.max(27, th + 16);
    gradRect(M, y, CW, headH, 6, [[0, C.soft], [1, '#F3F0FF']], 'h');
    doc.rect(M, y + 4, 3, headH - 8).fill(C.violet);
    text(titleStr, M + 12, y + 9, { font: F.b, size: 10, color: C.ink, width: CW - 210 });
    const reg1 = pretty(reg.status) || 'Unknown', pay1 = reg.paymentStatus ? `Payment: ${pretty(reg.paymentStatus)}` : 'Payment: Not recorded';
    const w2 = chipW(pay1.toUpperCase()), w1 = chipW(reg1.toUpperCase());
    chip(pay1.toUpperCase(), M + CW - 8 - w2, y + headH / 2 - 7.5, { ...statusTone(reg.paymentStatus), });
    chip(reg1.toUpperCase(), M + CW - 14 - w2 - w1, y + headH / 2 - 7.5, { ...statusTone(reg.status) });
    y += headH + 6;
    const amount = money(reg.paymentAmount, reg.paymentCurrency);
    infoGrid([
      { label: 'Tournament ID', value: reg.tournamentId, mono: true },
      { label: 'Registration ID', value: reg.id, mono: true },
      { label: 'Payment method', value: reg.paymentMethod ? pretty(reg.paymentMethod) : '', missing: !reg.paymentMethod },
      { label: 'Amount', value: amount, missing: !amount },
      { label: 'Registered team name', value: reg.teamName || fallbackTeamName },
      { label: 'Captain (at registration)', value: reg.captainName, missing: !reg.captainName },
      { label: 'Registered on (IST)', value: reg.createdAt ? formatDateTimeShort(reg.createdAt) : '', missing: !reg.createdAt },
      { label: 'Confirmed on (IST)', value: reg.confirmedAt ? formatDateTimeShort(reg.confirmedAt) : '', missing: !reg.confirmedAt }
    ], { cols: 4 });
    ensure(70);
    text(`ROSTER SUBMITTED WITH THIS REGISTRATION (HISTORICAL) · ${reg.players.length} PLAYER${reg.players.length === 1 ? '' : 'S'}`, M, y, { font: F.b, size: 6.6, color: C.muted, spacing: 0.9, lineBreak: false });
    y += 11;
    table(REG_COLS, reg.players, { empty: 'No player roster was stored with this registration.' });
  }

  function renderTeam(t) {
    runningLabel = `Team ${pad3(t.no)} · ${t.name}`;
    const pageIndex = newPage();
    teamPageOf.set(t.no, pageIndex + 1);
    try { doc.addNamedDestination(`team-${t.no}`); } catch { /* optional */ }

    // banner
    const nameW = CW - 150;
    const nameStr = fit(t.name, nameW, F.xb, 18);
    const nh = textH(nameStr, { font: F.xb, size: 18, width: nameW, lineGap: 1 });
    const bh = Math.max(72, 24 + nh + 28);
    gradRect(M, y, CW, bh, 10, [[0, C.midnight], [0.6, C.navy2], [1, '#4C1D95']]);
    doc.rect(M + 10, y + bh - 3, CW - 20, 2).fill(C.cyan);
    text(`TEAM ${pad3(t.no)}`, M + 16, y + 12, { font: F.b, size: 7.5, color: C.cyan, spacing: 2.4, lineBreak: false });
    text(nameStr, M + 16, y + 26, { font: F.xb, size: 18, color: C.white, width: nameW, lineGap: 1 });
    text(`ID  ${T(t.id, true)}`, M + 16, y + bh - 17, { font: F.mono, size: 7.2, color: C.silver, width: nameW, lineBreak: false, ellipsis: true });
    const st = pretty(t.status).toUpperCase();
    const sw = chipW(st, 7.4, 1);
    chip(st, M + CW - 16 - sw, y + 12, { bg: statusTone(t.status).solid, fg: '#FFFFFF', size: 7.4, spacing: 1 });
    text(`${t.roster.length} PLAYER${t.roster.length === 1 ? '' : 'S'}`, M + CW - 140, y + 34, { font: F.xb, size: 15, color: C.white, width: 124, align: 'right', lineBreak: false });
    text(T(t.source).toUpperCase(), M + CW - 160, y + bh - 17, { font: F.b, size: 6, color: C.silver, spacing: 0.8, width: 144, align: 'right', lineBreak: false });
    y += bh + 10;

    // team information
    sectionHeading('Team information', { keep: 120 });
    const rosterLabel = `${t.roster.length} player${t.roster.length === 1 ? '' : 's'}${t.declaredMemberCount !== null && t.declaredMemberCount !== t.roster.length ? ` (team record lists ${t.declaredMemberCount})` : ''}`;
    const tournamentsLabel = t.tournaments.length ? t.tournaments.map((x) => x.title || `ID ${x.id}`).join('  ·  ') : '';
    const sizeLabel = `${rosterLabel}${t.maxMembers !== null ? ` · max ${t.maxMembers}` : ''}`;
    const items = [
      { label: 'Team ID', value: t.id, mono: true },
      { label: 'Team captain', value: t.leaderName, missing: !t.leaderName },
      { label: 'Captain account UID', value: t.leaderUid, mono: true, missing: !t.leaderUid },
      { label: 'Team status', value: pretty(t.status) },
      { label: 'Created (IST)', value: t.createdAt ? formatDateTimeShort(t.createdAt) : '', missing: !t.createdAt },
      { label: 'Total player count', value: sizeLabel },
      { label: 'Tournament association', value: tournamentsLabel ? `${tournamentsLabel}   ·   ${t.registrations.length} registration${t.registrations.length === 1 ? '' : 's'}` : 'None recorded', span: 'full', missing: !tournamentsLabel }
    ];
    if (t.description) items.push({ label: 'Description', value: t.description, span: 'full' });
    infoGrid(items);
    y += 2;

    // current Team HQ roster
    sectionHeading('Current player roster (Team HQ)', { keep: 90 });
    table(ROSTER_COLS, t.roster, { empty: 'No player roster records are stored for this team.' });

    // statistics
    sectionHeading('Match statistics', { keep: t.stats ? 90 : 40 });
    if (t.stats) {
      const gap = 8, w = (CW - gap * 3) / 4;
      ensure(58);
      [['Matches', t.stats.matches], ['Wins', t.stats.wins], ['Points', t.stats.points], ['Win rate', t.stats.winRate === null ? null : `${t.stats.winRate}%`]].forEach(([l, v], i) => {
        const x = M + i * (w + gap);
        rrect(x, y, w, 50, 7, C.card, C.border);
        doc.rect(x, y + 7, 3, 36).fill(i % 2 ? C.cyan : C.purple);
        text(v === null || v === undefined ? '—' : String(v), x + 14, y + 8, { font: F.xb, size: 18, color: C.ink, width: w - 18, lineBreak: false });
        text(l.toUpperCase(), x + 14, y + 33, { font: F.b, size: 6.4, color: C.muted, spacing: 1, lineBreak: false });
      });
      y += 60;
    } else note('No match statistics have been recorded for this team yet.');

    // registrations
    sectionHeading(`Tournament registration history (${t.registrations.length})`, { keep: t.registrations.length ? 215 : 40 });
    if (!t.registrations.length) note('No tournament registrations are recorded for this team.');
    t.registrations.forEach((reg) => { renderRegistration(reg, t.name); y += 2; });

    // invitations
    sectionHeading(`Team invitations (${t.invites.length})`, { keep: t.invites.length ? 75 : 40 });
    table(INVITE_COLS, t.invites, { empty: 'No invitations have been sent by this team.' });
  }

  function renderAppendix() {
    if (!registrationOnly.length) return;
    runningLabel = 'Appendix · Registration-only entries';
    const first = newPage();
    text('APPENDIX', M, y, { font: F.b, size: 8, color: C.cyan, spacing: 3, lineBreak: false });
    const apTitle = 'TOURNAMENT ENTRIES WITHOUT A TEAM HQ RECORD';
    const apDesc = 'These registrations exist in the tournament database but have no matching Team HQ team (for example, registrations awaiting payment or expired). They are not counted in "Total teams".';
    const th = textH(apTitle, { font: F.xb, size: 15, width: CW - 14 }), dh = textH(apDesc, { size: 8.5, width: CW - 14 });
    doc.rect(M, y + 18, 4, th + dh + 8).fill(C.violet);
    text(apTitle, M + 14, y + 18, { font: F.xb, size: 15, color: C.ink, width: CW - 14 });
    text(apDesc, M + 14, y + 22 + th, { size: 8.5, color: C.muted, width: CW - 14 });
    y += 18 + th + dh + 26;
    registrationOnly.forEach((t, i) => {
      ensure(150);
      if (i === 0) teamPageOf.set(t.no, first + 1); else teamPageOf.set(t.no, pages.length);
      try { doc.addNamedDestination(`team-${t.no}`); } catch { /* optional */ }
      const nm = fit(t.name, CW - 150, F.xb, 13);
      const nh = textH(nm, { font: F.xb, size: 13, width: CW - 150 });
      const bh = nh + 30;
      gradRect(M, y, CW, bh, 8, [[0, C.midnight], [1, '#3B1A86']]);
      text(`ENTRY ${pad3(t.no)} · REGISTRATION ONLY`, M + 14, y + 9, { font: F.b, size: 6.6, color: C.cyan, spacing: 1.8, lineBreak: false });
      text(nm, M + 14, y + 20, { font: F.xb, size: 13, color: C.white, width: CW - 150 });
      const s1 = pretty(t.status).toUpperCase(), sw = chipW(s1, 7, 1);
      chip(s1, M + CW - 14 - sw, y + 10, { bg: statusTone(t.status).solid, fg: '#FFFFFF', size: 7, spacing: 1 });
      y += bh + 8;
      infoGrid([{ label: 'Team ID (from registration)', value: t.id, mono: true }, { label: 'Captain', value: t.leaderName, missing: !t.leaderName }, { label: 'Registrations', value: String(t.registrations.length) }]);
      t.registrations.forEach((reg) => { renderRegistration(reg, t.name); y += 4; });
      y += 10;
    });
  }

  function renderNotes() {
    runningLabel = 'Report notes';
    newPage();
    doc.rect(M, y + 2, 4, 26).fill(C.violet);
    text('REPORT NOTES', M + 14, y, { font: F.xb, size: 19, color: C.ink, spacing: 1, lineBreak: false });
    y += 44;
    const lines = [
      ['Source', 'Generated directly from the CHAMPDANI eSPORTS Firebase Realtime Database (teams, tournamentRegistrations, tournaments, teamStats, teamInvites, payments and public player profiles). No data is hard-coded or invented.'],
      ['Totals', `Total teams = Team HQ records (${summary.totalTeams}). Total players = unique players across Team HQ rosters (${summary.totalPlayers}). Free Fire UIDs = unique game UIDs on those rosters (${summary.totalGameUids}).`],
      ['Rosters', 'The Team HQ roster is shown separately from the roster submitted with each tournament registration; the two are never merged. Free Fire UIDs and Firebase account UIDs are always shown in separate columns.'],
      ['Missing data', 'Fields that are not stored in the database appear as "Not recorded" or "Not linked".'],
      ['Excluded', 'Authentication tokens, OTP data, phone numbers, payment receipt links, cash-collection codes and other security-sensitive values are never read into this report.'],
      ['Integrity', `Duplicate team records skipped: ${summary.duplicateTeamsSkipped}. Malformed team records skipped: ${summary.malformedTeamsSkipped}. Distinct characters outside the bundled fonts replaced with "?": ${replacedSet.size}.`],
      ['Time zone', 'All dates and times are shown in Indian Standard Time (IST).'],
      ['Confidentiality', 'This document contains player identifiers. Share it only with authorised CHAMPDANI eSPORTS administrators.']
    ];
    lines.forEach(([k, v]) => {
      const h = textH(v, { size: 8.8, width: CW - 120 }) + 18;
      ensure(h + 6);
      rrect(M, y, CW, h, 6, C.card, C.border);
      text(k.toUpperCase(), M + 12, y + 10, { font: F.b, size: 6.8, color: C.violet, spacing: 1.2, width: 96, lineBreak: false });
      text(v, M + 112, y + 9, { size: 8.8, color: C.ink, width: CW - 124 });
      y += h + 6;
    });
  }

  // ================= BUILD
  const yieldLoop = () => new Promise((r) => setImmediate(r));
  renderCover();
  renderSummary();
  reserveIndexPages();
  for (let i = 0; i < teams.length; i++) {
    renderTeam(teams[i]);
    if (i % 8 === 7) await yieldLoop(); // keep the event loop responsive on very large datasets
  }
  renderAppendix();
  renderNotes(); // replacedGlyphs is final only after every page above has been drawn
  fillIndex();

  // ---- footers with "Page X of Y"
  const total = pages.length;
  for (let i = 0; i < total; i++) {
    if (pages[i].kind === 'cover') continue;
    doc.switchToPage(i);
    doc.moveTo(M, H - 34).lineTo(W - M, H - 34).lineWidth(0.5).strokeColor(C.border).stroke();
    text('CHAMPDANI eSPORTS', M, H - 26, { font: F.b, size: 6.6, color: C.violet, spacing: 1.6, lineBreak: false });
    text('Team Directory · Confidential', M + 104, H - 26, { font: F.r, size: 6.6, color: C.muted, lineBreak: false });
    text(`Page ${i + 1} of ${total}`, 0, H - 26, { font: F.b, size: 7, color: C.ink, width: W, align: 'center', lineBreak: false });
    text(generatedLabel, W - M - 200, H - 26, { font: F.r, size: 6.6, color: C.muted, width: 200, align: 'right', lineBreak: false });
  }
  doc.flushPages();
  doc.end();
  const buffer = await done;
  return { buffer, pageCount: total, replacedGlyphs: replacedSet.size };
}
