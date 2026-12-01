/* SHIA private PWA (v0.4.0-mvp1; c2 synthetic test + h1 hybrid acquisition reporting). Backends: "local" (same-origin /api/ops on the local server) or "github" (the PRIVATE repo via
   the GitHub REST API with a fine-grained token kept only on this device). Devices only APPEND inbox items; the scheduled
   scanner is the single writer of state/. No landlord is ever contacted by SHIA; ad claims are shown as unverified. */
"use strict";
const VERSION = "v0.4.0-mvp1";
const $ = (s) => document.querySelector(s);
const h = (v) => String(v === null || v === undefined ? "" : v).replace(/[&<>"']/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
const finiteNumber = (x) => {
  if (typeof x !== "number" && (typeof x !== "string" || !x.trim())) return null;
  // MVP1 review: the snapshot serialises exact amounts as Fraction strings ("40033/100" = 400.33)
  const m = typeof x === "string" ? x.trim().match(/^(-?\d+)\/(\d+)$/) : null;
  const n = m ? (Number(m[2]) ? Number(m[1]) / Number(m[2]) : NaN) : Number(x);
  return Number.isFinite(n) ? n : null;
};
const eur = (x) => {
  const n = finiteNumber(x);
  return n === null ? '<span class="tag warn">onbekend</span>' : "€" + n.toFixed(2);
};
const READY = {READY_TO_CONTACT: ["ok", "Klaar voor (handmatig) contact"], VERIFICATION_REQUIRED: ["warn", "Verificatie vereist"], SUSPENDED: ["bad", "Opgeschort"],
  NEEDS_VERIFICATION: ["warn", "Verificatie vereist"], DISCOVERED: ["warn", "Alleen link"], EXCLUDED: ["bad", "Uitgesloten"], NOT_READY: ["warn", "Niet gereed"]};

// ---------------------------------------------------------------- settings (device-local)
const LS = "shia.ops.settings";
function settings() { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch (_) { return {}; } }
function saveSettings(s) { localStorage.setItem(LS, JSON.stringify(s)); }

// ---------------------------------------------------------------- backends
function b64ToUtf8(b64) { const bin = atob(b64.replace(/\n/g, "")); const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0)); return new TextDecoder().decode(bytes); }
function utf8ToB64(s) { const bytes = new TextEncoder().encode(s); let bin = ""; bytes.forEach((b) => (bin += String.fromCharCode(b))); return btoa(bin); }
function rid() { const a = new Uint8Array(5); crypto.getRandomValues(a); return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join(""); }
function stamp() { return new Date().toISOString().replace(/\.\d+Z$/, "Z"); }

const Backends = {
  local: {
    async snapshot() { const r = await fetch("api/ops/snapshot", {cache: "no-store"}); if (r.status === 404) return null; if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); },
    async submit(item) { const r = await fetch("api/ops/inbox", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(item)}); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); },
    async refresh() { const r = await fetch("api/ops/refresh", {method: "POST"}); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); },
  },
  github: {
    cfg() { const s = settings(); if (!s.owner || !s.repo || !s.token) throw new Error("GitHub-koppeling niet ingesteld (Instellingen)"); return Object.assign({branch: "main", api: "https://api.github.com"}, s); },
    async req(method, path, body, accept) {
      const c = this.cfg();
      const r = await fetch(c.api.replace(/\/$/, "") + path, {method, cache: "no-store", headers: {"Authorization": "Bearer " + c.token, "Accept": accept || "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(body ? {"Content-Type": "application/json"} : {})}, body: body ? JSON.stringify(body) : undefined});
      if (r.status === 401) throw new Error("GitHub HTTP 401: token verlopen of ongeldig. Vernieuw het token in Instellingen.");
      return r;
    },
    async snapshot() {
      const c = this.cfg();
      const r = await this.req("GET", `/repos/${c.owner}/${c.repo}/contents/state/snapshot.json?ref=${encodeURIComponent(c.branch)}`, null, "application/vnd.github.raw+json");
      if (r.status === 404) return null;
      if (!r.ok) throw new Error("GitHub HTTP " + r.status);
      return JSON.parse(await r.text());
    },
    async submit(item) {
      const c = this.cfg();
      const snap = await this.snapshot();  // D10 pilot card: no cloud real-data upload until the clearance is recorded in the private repo config
      const synthOk = isSyntheticTest(snap) && snap.clearance && snap.clearance.cloud_synthetic_test === true &&
        (item.type !== "intake" || (item.synthetic === true && SYN_URL.test(item.url || "")));
      if (!synthOk && (!snap || !snap.clearance || snap.clearance.cloud_real_data_sync !== true)) throw new Error(isSyntheticTest(snap) ? "SYNTHETIC TEST DEPLOYMENT: alleen synthetische records (https://example.com/listings/SYN-…) zijn toegestaan; echte gegevens zijn niet vrijgegeven. Er is niets verzonden." : "Cloud-synchronisatie van echte gegevens is nog niet vrijgegeven (D10-pilotkaart: clearance vereist). Er is niets verzonden.");
      const name = `inbox/${stamp().replace(/[-:]/g, "")}-${String(Date.now()).padStart(20, "0")}-${rid()}.json`;
      const body = {message: `inbox: ${item.type} from ${item.device || "device"}`, content: utf8ToB64(JSON.stringify(item)), branch: c.branch};
      const r = await this.req("PUT", `/repos/${c.owner}/${c.repo}/contents/${name}`, body);
      if (!r.ok) throw new Error("GitHub HTTP " + r.status);
      return {queued: name};
    },
    async refresh() {
      const c = this.cfg();
      const r = await this.req("POST", `/repos/${c.owner}/${c.repo}/actions/workflows/${c.workflow || "shia-scan.yml"}/dispatches`, {ref: c.branch, inputs: {trigger: "refresh_now"}});
      if (r.status !== 204 && !r.ok) throw new Error("GitHub HTTP " + r.status);
      return {dispatched: true, note: "Scan gestart in GitHub Actions; resultaat verschijnt na ca. 1–3 minuten."};
    },
  },
};
function backend() { return Backends[settings().backend || "local"]; }
function device() { return settings().device || (/iPad/.test(navigator.userAgent) ? "ipad" : /iPhone/.test(navigator.userAgent) ? "iphone" : "browser"); }
async function submit(item) { return backend().submit(Object.assign({submitted_at: stamp(), device: device()}, item)); }

// ---------------------------------------------------------------- offline cache (IndexedDB, device only)
function idb() { return new Promise((res, rej) => { const r = indexedDB.open("shia-ops", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
async function cachePut(k, v) { const db = await idb(); return new Promise((res, rej) => { const t = db.transaction("kv", "readwrite"); t.objectStore("kv").put(v, k); t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); }); }
async function cacheGet(k) { const db = await idb(); return new Promise((res) => { const t = db.transaction("kv"); const q = t.objectStore("kv").get(k); q.onsuccess = () => res(q.result); q.onerror = () => res(null); }); }

let SNAP = null, SNAP_ORIGIN = "none", LAST_ERROR = null, SNAP_SCOPE = null;
function snapshotScope() {
  const s = settings();
  return JSON.stringify([s.backend || "local", s.api || "https://api.github.com", s.owner || "", s.repo || "", s.branch || "main"]);
}
async function load() {
  const scope = snapshotScope(), key = "snapshot:" + scope;
  try {
    const next = await backend().snapshot();
    if (scope !== snapshotScope()) return {ok: false, status: "settings_changed"};
    if (next !== null && !Array.isArray(next?.properties)) throw new Error("Ongeldige snapshot");
    SNAP = next; SNAP_SCOPE = scope; SNAP_ORIGIN = "live"; LAST_ERROR = null;
    if (!next) return {ok: false, status: "missing", error: "Nog geen snapshot. Start de eerste scan; controleer zo nodig repository en branch."};
    cachePut(key, next).catch(() => {});
    return {ok: true, status: "live", snapshot: next};
  } catch (e) {
    let cached = null;
    try { cached = await cacheGet(key); } catch (_) {}
    if (scope !== snapshotScope()) return {ok: false, status: "settings_changed"};
    LAST_ERROR = String(e.message || e);
    SNAP = cached || (SNAP_SCOPE === scope ? SNAP : null);
    SNAP_SCOPE = scope; SNAP_ORIGIN = SNAP ? "cache" : "none";
    return {ok: false, status: "error", error: LAST_ERROR};
  }
}

// ---------------------------------------------------------------- views
// c2 (PO t24u): synthetic cloud-test deployment. Only explicitly marked synthetic records (https://example.com/listings/SYN-…)
// may be uploaded while the real-data clearance is absent; the scanner enforces the same rule (BLOCKED_CLEARANCE).
const SYN_URL = /^https:\/\/example\.com\/(?:listings|shia-synthetic\/listing)\/SYN-[A-Za-z0-9_-]{1,60}$/;
function isSyntheticTest(s) { return !!(s && s.deployment && s.deployment.mode === "SYNTHETIC_TEST"); }
function synthBanner() { return isSyntheticTest(SNAP) ? `<div class="banner bad" id="synthTestBanner" role="note"><b>SYNTHETIC TEST DEPLOYMENT</b> — alleen synthetische testgegevens (example.com, SYN-…); geen echte woningen. ${h(SNAP.deployment.ref || "")}</div>` : ""; }
function staleness() {
  const out = [], health = SNAP?.health || {};
  const parsed = Date.parse(health.last_success_at);
  const ageH = (Date.now() - parsed) / 3.6e6;
  if (LAST_ERROR) out.push(`<div class="banner warn" id="offlineBanner">Offline/fout (${h(LAST_ERROR)}): ${SNAP ? "laatst opgeslagen gegevens worden getoond." : "geen opgeslagen gegevens beschikbaar."}</div>`);
  if (!Number.isFinite(parsed)) out.push(`<div class="banner warn" id="neverScannedBanner">Nog geen geldige geslaagde scan. Start een scan via Scans; controleer zo nodig repository en branch.</div>`);
  else if (ageH < 0 || ageH > (finiteNumber(health.stale_after_hours) ?? 30)) out.push(`<div class="banner bad" id="staleBanner">${ageH < 0 ? "Ongeldige scantijd." : `Gegevens verouderd: laatste geslaagde scan ${h(health.last_success_at)} (${ageH.toFixed(0)} uur geleden).`}</div>`);
  const lr = health.last_run;
  if (lr && lr.intake && lr.intake.rejected > 0) out.push(`<div class="banner ${lr.status === "INTAKE_REJECTED" ? "bad" : "warn"}" id="intakeRejBanner">Laatste scan ${h(lr.run_id)}: ${h(lr.status)} — ${lr.intake.rejected} intake-item(s) afgewezen, ${lr.intake.accepted} geaccepteerd. <a href="#/runs">Details in Scans</a></div>`);
  if (health.last_failure) out.push(`<div class="banner bad" id="failBanner">Laatste scan mislukt (${h(health.last_failure.at)}): ${h(health.last_failure.error)} — vorige resultaten blijven zichtbaar.</div>`);
  return out.join("");
}
function rd(r) { const [c, l] = READY[r] || ["", r]; return `<span class="tag ${c}">${h(l)}</span>`; }
function score(p) {
  const n = finiteNumber(p.score), lo = finiteNumber(p.score_lower), hi = finiteNumber(p.score_upper);
  if (p.complete && n !== null) return `<b>${h(n)}</b>`;
  if (!p.complete && lo !== null && hi !== null) return `<span class="tag">${lo.toFixed(0)}–${hi.toFixed(0)}</span>`;
  return '<span class="tag warn">onbekend</span>';
}

function exclusionReason(p) {
  if (p.lifecycle?.rejected) return "USER_REJECTED";
  if (p.lifecycle?.archived) return "USER_ARCHIVED";
  if (p.availability_expired) return "AVAILABILITY_EXPIRED";
  if (p.unavailable) return "UNAVAILABLE";
  if (p.readiness === "EXCLUDED" || p.bucket === "EXCLUDED" || p.gate_outcome === "FAIL") return "HARD_GATE_EXCLUDED";
  return "";
}
function duplicateKeys() {
  const active = new Set((SNAP?.properties || []).filter(p => !exclusionReason(p)).map(p => p.key));
  const parent = new Map([...active].map(k => [k, k]));
  const root = k => { while (parent.get(k) !== k) k = parent.get(k); return k; };
  for (const d of SNAP?.duplicates || []) {
    if (d.status !== "CONFIRMED_SAME" || !active.has(d.a) || !active.has(d.b)) continue;
    const a = root(d.a), b = root(d.b);
    if (a !== b) parent.set(a < b ? b : a, a < b ? a : b);
  }
  return new Set([...active].filter(k => root(k) !== k));
}
function listingStatus(p, duplicates = duplicateKeys()) {
  const reason = exclusionReason(p) || (duplicates.has(p.key) ? "CONFIRMED_DUPLICATE" : "");
  return reason ? `<span class="tag bad">${h(reason)}</span>` : rd(p.readiness);
}
function monthlyHousingCost(p) {
  return p.primary_months == null ? null : (p.scenarios || []).find(s => s.months === p.primary_months)?.H;
}
// MVP1 review: H = R+U+F stays authoritative (frozen evaluation). When H is unknown but R and U are known,
// show an explicit lower bound instead of a bare "onbekend"; never present it as the total.
function monthlyCostCell(p) {
  const H = finiteNumber(monthlyHousingCost(p));
  if (H !== null) return eur(H);
  const R = finiteNumber(p.costs?.rent_R), U = finiteNumber(p.costs?.extra_U);
  if (R !== null && R > 0 && U !== null && U >= 0 && finiteNumber(p.costs?.fees_F) === null) return `≥ ${eur(R + U)} · <span class="tag warn">vaste lasten (F) onbekend</span>`;
  return eur(null);
}
function excludedCount(properties, duplicates) {
  return new Set(properties.filter(p => exclusionReason(p) || duplicates.has(p.key)).map(p => p.property_id ?? JSON.stringify([p.source_id, p.key]))).size;
}
function pilotUsage() {
  const used = finiteNumber(SNAP?.pilot?.used), max = finiteNumber(SNAP?.pilot?.max);
  return used !== null && max !== null ? `<div class="card" id="pilotUsage">Pilot: ${h(used)}/${h(max)} gebruikt · ${h(SNAP.pilot.stored ?? "—")}/${h(finiteNumber(SNAP.pilot.storage_max) || finiteNumber(SNAP.pilot.max) || 20)} opgeslagen</div>` : "";
}

function viewDashboard(q) {
  if (!SNAP) return `<div class="card" id="empty">Nog geen gegevens. ${LAST_ERROR ? "Fout: " + h(LAST_ERROR) : "Voeg een woning toe of start een scan."}</div>`;
  const city = q.get("city") || "", st = q.get("status") || "";
  const duplicates = duplicateKeys();
  const active = SNAP.properties.filter(p => !exclusionReason(p) && !duplicates.has(p.key));
  const activeKeys = new Set(active.map(p => p.key));
  const queue = SNAP.verification_queue.filter(p => activeKeys.has(p.key));
  let rows = st === "unavail" ? SNAP.properties.filter(p => (exclusionReason(p) || duplicates.has(p.key))) : active;
  if (city) rows = rows.filter((p) => p.city === city);
  if (st === "ready") rows = rows.filter((p) => p.readiness === "READY_TO_CONTACT");
  if (st === "short") rows = rows.filter((p) => p.lifecycle.shortlisted);
  const ch = SNAP.changes;
  return pilotUsage() + `<div class="card"><a href="#/?status=unavail">${excludedCount(SNAP.properties, duplicates)} uitgesloten (bekijk)</a></div><div class="grid">
    <div class="card"><div class="muted">Actieve unieke woningen</div><div class="kpi" id="kTotal">${active.length}</div></div>
    <div class="card"><div class="muted">Nieuw (laatste scan)</div><div class="kpi" id="kNew">${ch.new.filter(k => activeKeys.has(k)).length}</div></div>
    <div class="card"><div class="muted">Gewijzigd</div><div class="kpi" id="kChanged">${ch.changed.filter(k => activeKeys.has(k)).length}</div></div>
    <div class="card"><div class="muted">Niet meer beschikbaar</div><div class="kpi" id="kUnavail">${ch.unavailable.length}</div></div>
    <div class="card"><div class="muted">Verificatiewachtrij</div><div class="kpi">${queue.length}</div></div>
    <div class="card"><div class="muted">Volgende scan</div><div>${h(SNAP.next_scan_at || "—")}</div></div></div>
  <div class="card row"><label>Stad <select id="fCity"><option value="">alle</option>${SNAP.cities.map((c) => `<option ${c === city ? "selected" : ""}>${h(c)}</option>`).join("")}</select></label>
   <label>Filter <select id="fStatus"><option value="">alle</option><option value="ready" ${st === "ready" ? "selected" : ""}>klaar voor contact</option><option value="short" ${st === "short" ? "selected" : ""}>shortlist</option><option value="unavail" ${st === "unavail" ? "selected" : ""}>uitgesloten / niet beschikbaar / dubbel</option></select></label></div>
  <div class="card"><table class="resp" id="tbl"><thead><tr><th>Woning</th><th>Stad</th><th>Score</th><th>Status</th><th>Kosten/mnd</th><th></th></tr></thead><tbody>
  ${rows.map((p) => `<tr data-key="${h(p.key)}"><td><a href="#/p/${encodeURIComponent(p.key)}">${h(p.title || p.key)}</a><div class="muted">${h(p.source_id)}${ch.new.includes(p.key) ? ' <span class="tag ok">nieuw</span>' : ""}${ch.changed.includes(p.key) ? ' <span class="tag warn">gewijzigd</span>' : ""}${p.unavailable ? ' <span class="tag bad">niet beschikbaar</span>' : ""}${p.lifecycle.shortlisted ? ' <span class="tag ok">shortlist</span>' : ""}</div></td>
  <td>${h(p.city || "?")}${p.district ? " · " + h(p.district) : ""}</td><td>${score(p)}</td><td>${listingStatus(p, duplicates)}</td><td>${monthlyCostCell(p)}</td>
  <td><label class="muted"><input type="checkbox" class="cmp" value="${h(p.key)}"> vergelijk</label></td></tr>`).join("") || '<tr><td colspan="6">Geen woningen.</td></tr>'}</tbody></table></div>`;
}

function viewDetail(key) {
  const p = SNAP && SNAP.properties.find((x) => x.key === key);
  if (!p) return `<div class="card">Onbekende woning.</div>`;
  const d = SNAP.details[key] || {};
  const ev = d.evaluation || {};
  const stale = (ev.criteria || []).flatMap((c) => c.indicators.filter((i) => /ROUTE_EVIDENCE_(STALE|UNVERIFIED|FUTURE|TIME_MISSING)/.test(i.reason || "")).map((i) => `${c.id} ${i.indicator}`));
  const c = p.costs;
  return `<div class="card"><h2 style="margin:0 0 4px;font-size:18px">${h(p.title || p.key)}</h2>
   <div class="muted">${h(p.source_id)} · <a href="${h(p.url)}" target="_blank" rel="noopener noreferrer">advertentie openen</a> · eerst gezien ${h(p.first_seen_at)}</div>
   <div class="banner info">Alle gegevens zijn <b>advertentieclaims</b> die u zelf invoerde — <b>niet geverifieerd</b>. SHIA neemt nooit contact op met verhuurders.</div>
   <div class="row">${listingStatus(p)} ${score(p)} <span class="tag">${h(p.bucket || p.classification)}</span> ${p.budget_exception ? '<span class="tag warn">budgetuitzondering</span>' : ""}</div>
   <div class="muted">Beschikbaar tot: ${h(p.available_to || "onbekend")} · Oppervlakte: ${finiteNumber(p.area_m2) !== null && finiteNumber(p.area_m2) > 0 ? h(finiteNumber(p.area_m2)) + " m²" : "onbekend"}</div>
   <div class="muted">Redenen: ${(p.readiness_reasons || []).map((r) => `<span class="tag">${h(r)}</span>`).join(" ") || "—"}</div>
   ${stale.length ? `<div class="banner warn" id="routeAdvisory">Routebewijs verouderd/onbevestigd (${h(stale.join(", "))}): criterium telt als onbekend. Volgens D10 F05 blokkeert dit de contactgereedheid niet — controleer de route vóór contact.</div>` : ""}</div>
  <div class="card"><h3 style="margin-top:0">Kosten (apart)</h3><table id="costTbl"><tr><th>Huur (R)</th><td>${eur(c.rent_R)}</td></tr><tr><th>Bijkomend/mnd (U)</th><td>${eur(c.extra_U)}</td></tr><tr><th>Vaste lasten (F)</th><td>${eur(c.fees_F)}</td></tr>
   <tr><th>Eenmalig (O)</th><td>${eur(c.once_O)}</td></tr><tr><th>Reis (V)</th><td>${eur(c.travel_V)}</td></tr><tr><th>Borg, terugbetaalbaar (D)</th><td>${eur(c.deposit_D)}</td></tr>
   <tr><th>Budget</th><td>${p.budget_fit === true ? '<span class="tag ok">binnen budget</span>' : p.budget_fit === false ? '<span class="tag bad">buiten budget</span>' : '<span class="tag warn">onbekend (kosten onvolledig)</span>'}</td></tr></table>
   ${c.missing.length ? `<div class="muted">Ontbreekt: ${c.missing.map((m) => `<span class="tag warn">${h(m)}</span>`).join(" ")}</div>` : ""}
   <table><tr><th>Maanden</th><th>H/mnd</th><th>M/mnd</th><th>Totaal</th></tr>${(p.scenarios || []).map((s) => `<tr><td>${h(s.months)}</td><td>${eur(s.H)}</td><td>${eur(s.M)}</td><td>${eur(s.T)}</td></tr>`).join("")}</table></div>
  <div class="card"><h3 style="margin-top:0">13 criteria</h3><table>${(ev.criteria || []).map((r) => `<tr><td>${h(r.id)} ${h(r.name)}</td><td>gewicht ${h(r.weight)}</td><td>${finiteNumber(r.score) === null ? '<span class="tag warn">onbekend</span>' : h(finiteNumber(r.score).toFixed(1))}</td></tr>`).join("")}</table>
   <h4>Harde eisen</h4>${((ev.gates || {}).gates || []).map((g) => `<span class="tag ${g.outcome === "PASS" ? "ok" : g.outcome === "FAIL" ? "bad" : "warn"}">${h(g.id)} ${h(g.outcome)}</span>`).join(" ")}</div>
  <div class="card"><h3 style="margin-top:0">Levenscyclus</h3><div class="row">
   ${[["shortlist", "Shortlist"], ["unshortlist", "Van shortlist"], ["contacted_manually", "Zelf gecontacteerd"], ["mark_unavailable", "Niet beschikbaar"], ["mark_available", "Weer beschikbaar"], ["reject", "Afwijzen"], ["archive", "Archiveren"]].map(([a, l]) => `<button data-life="${a}">${l}</button>`).join("")}</div>
   <label>Notitie</label><textarea id="note" rows="2" style="width:100%"></textarea><button data-life="note">Notitie opslaan</button>
   <div id="lifeMsg" class="muted"></div>
   <h4>Geschiedenis</h4><ul>${(d.lifecycle_history || []).map((x) => `<li>${h(x.at)} — ${h(x.action)} ${h(x.note || "")}</li>`).join("")}${(d.history || []).map((x) => `<li>${h(x.at)} — versie ${h(x.version)}</li>`).join("")}</ul></div>`;
}

function viewQueue() {
  if (!SNAP) return viewDashboard(new URLSearchParams());
  const duplicates = duplicateKeys();
  const active = new Set(SNAP.properties.filter(p => !exclusionReason(p) && !duplicates.has(p.key)).map(p => p.key));
  const queue = SNAP.verification_queue.filter(p => active.has(p.key));
  return `<div class="card"><h2 style="margin-top:0;font-size:18px">Verificatiewachtrij (${queue.length})</h2>
   <p class="muted">Wat u zelf moet nakijken in de advertentie/bij de verhuurder. Verificatie door de PO zelf is pas toegestaan na PO-besluit (PO-CE-03).</p>
   <table class="resp" id="queueTbl"><tbody>${queue.map((x) => `<tr><td><a href="#/p/${encodeURIComponent(x.key)}">${h(x.title || x.key)}</a></td><td>${rd(x.readiness)}</td><td>${x.unknown_gates.slice(0, 8).map((g) => `<span class="tag warn">${h(g)}</span>`).join("")}${x.unknown_gates.length > 8 ? " …" : ""}</td><td>${x.missing_costs.map((m) => `<span class="tag">${h(m)}</span>`).join("")}</td></tr>`).join("") || "<tr><td>Leeg.</td></tr>"}</tbody></table></div>
   <div class="card"><h3 style="margin-top:0">Mogelijke dubbele advertenties (andere bron)</h3>${(SNAP.duplicates || []).map((d) => `<div class="row" data-dup="${h(d.a)}|${h(d.b)}"><span class="tag ${d.status === "CONFIRMED_SAME" ? "ok" : "warn"}">${h(d.status)} ${h(d.score)}</span> <a href="#/p/${encodeURIComponent(d.a)}">${h(d.a)}</a> ↔ <a href="#/p/${encodeURIComponent(d.b)}">${h(d.b)}</a> <span class="muted">${h(d.reasons.join(", "))}</span>
     <button data-same="${h(d.a)}|${h(d.b)}">Zelfde woning</button><button data-notsame="${h(d.a)}|${h(d.b)}">Verschillend</button></div>`).join("") || '<span class="muted">Geen.</span>'}</div>`;
}

function viewCompare(q) {
  if (!SNAP) return viewDashboard(q);
  const keys = (q.get("k") || "").split(",").filter(Boolean).slice(0, 4);
  const ps = keys.map((k) => SNAP.properties.find((p) => p.key === k)).filter(Boolean);
  if (ps.length < 2) return `<div class="card">Kies 2–4 woningen in het overzicht (vinkje “vergelijk”). <button id="cmpGo" class="primary">Vergelijk aangevinkte</button></div>`;
  const line = (l, f) => `<tr><th>${l}</th>${ps.map((p) => `<td>${f(p)}</td>`).join("")}</tr>`;
  return `<div class="card"><table id="cmpTbl"><tr><th></th>${ps.map((p) => `<th><a href="#/p/${encodeURIComponent(p.key)}">${h(p.title || p.key)}</a></th>`).join("")}</tr>
   ${line("Bron", (p) => h(p.source_id))}${line("Stad", (p) => h(p.city))}${line("Score", score)}${line("Status", (p) => listingStatus(p))}
   ${line("Huur (R)", (p) => eur(p.costs.rent_R))}${line("Bijkomend (U)", (p) => eur(p.costs.extra_U))}${line("Eenmalig (O)", (p) => eur(p.costs.once_O))}${line("Reis (V)", (p) => eur(p.costs.travel_V))}${line("Borg (D)", (p) => eur(p.costs.deposit_D))}
   ${line("Budget", (p) => (p.budget_fit === true ? "binnen" : p.budget_fit === false ? "buiten" : "onbekend"))}${line("Beschikbaar vanaf", (p) => h(p.available_from || "?"))}${line("Harde eisen onbekend", (p) => h(p.unknown_gates.length))}</table></div>`;
}

function viewAdd(q) {
  const shared = [q.get("url"), q.get("text"), q.get("title")].filter(Boolean).join(" ");
  const m = shared.match(/https:\/\/\S+/);
  const cities = Array.isArray(SNAP?.cities) ? SNAP.cities.filter(c => typeof c === "string" && c.trim()) : [];
  const f = (id, l, t = "text", extra = "") => `<label for="${id}">${l}</label><input id="${id}" type="${t}" ${extra} style="width:100%">`;
  const yn = (id, l) => `<label for="${id}">${l}</label><select id="${id}"><option value="">onbekend</option><option value="true">ja</option><option value="false">nee</option></select>`;
  return `<div class="card"><h2 style="margin-top:0;font-size:18px">Woning toevoegen</h2>
   <p class="muted">Deel een advertentie via het deelmenu (Android/desktop) of plak de link (iPhone/iPad: kopieer link → plakken). SHIA haalt de pagina <b>niet</b> op; vul alleen in wat u zelf in de advertentie leest (advertentieclaims, niet geverifieerd).</p>
   ${f("aUrl", "Link (https)", "url", `value="${h(m ? m[0] : "")}" required`)}
   ${f("aTitle", "Titel (eigen woorden)", "text", `value="${h(q.get("title") || "")}"`)}
   <div class="grid"><div><label for="aCity">Stad</label><select id="aCity"><option value="">${cities.length ? "onbekend" : "onbekend — nog geen steden beschikbaar"}</option>${cities.map(c => `<option value="${h(c)}">${h(c)}</option>`).join("")}</select></div><div>${f("aDistrict", "Wijk")}</div>
   <div><label for="aType">Type</label><select id="aType"><option value="">onbekend</option><option>studio</option><option>apartment</option><option>other</option></select></div>
   <div>${f("aArea", "Oppervlakte (m²)", "number", 'step="any" min="0"')}</div><div>${f("aFrom", "Beschikbaar vanaf", "date")}</div><div>${f("aTo", "Beschikbaar tot", "date")}</div>
   <div>${f("aMin", "Min. maanden", "number", 'min="1"')}</div><div>${f("aMax", "Max. maanden", "number", 'min="1"')}</div>
   <div>${yn("aFurn", "Gemeubileerd")}</div><div>${yn("aKitchen", "Eigen keuken")}</div><div>${yn("aBath", "Eigen badkamer")}</div><div>${yn("aIndep", "Zelfstandig")}</div></div>
   <h3>Kosten (EUR, apart)</h3><div class="grid">
   <div>${f("cAllIn", "Huur all-in /mnd", "number", 'step="0.01" min="0"')}</div><div>${f("cBase", "Kale huur /mnd", "number", 'step="0.01" min="0"')}</div>
   <div>${f("cUtil", "Bijkomend /mnd", "number", 'step="0.01" min="0"')}</div><div>${f("cDeposit", "Borg", "number", 'step="0.01" min="0"')}</div>
   <div>${f("cOnce", "Eenmalig (niet terug)", "number", 'step="0.01" min="0"')}</div><div>${f("cTravel", "Reis", "number", 'step="0.01" min="0"')}</div></div>
   <p><button class="primary" id="addBtn">Opslaan</button></p><div id="addMsg" role="status"></div></div>`;
}

function viewSources() {
  if (!SNAP) return viewDashboard(new URLSearchParams());
  return `<div class="card"><h2 style="margin-top:0;font-size:18px">Bronnen (${SNAP.sources.length})</h2><p class="muted">Status = aangetoonde capaciteit. Onbekende toestemming blokkeert automatisering. Deeplinks openen de eigen zoekpagina/zoekopdracht van de bron.</p>
  <table class="resp" id="srcTbl"><thead><tr><th>Website</th><th>Steden</th><th>Status</th><th>Methode</th><th>Route (voorkeur → effectief)</th><th>Laatste / volgende scan</th><th>Gevonden · nieuw · gewijzigd · weg</th><th>Fouten</th><th>Aan</th></tr></thead><tbody>
  ${SNAP.sources.map((s) => `<tr data-src="${h(s.id)}"><td><a href="${h(s.official_url)}" target="_blank" rel="noopener noreferrer">${h(s.name)}</a><div class="muted">${Object.entries(s.deep_links || {}).map(([c, u]) => `<a href="${h(u)}" target="_blank" rel="noopener noreferrer">zoeken ${h(c)}</a>`).join(" · ")}</div></td>
   <td>${h(s.cities.join(", ") || "—")}</td><td><span class="tag ${s.status.startsWith("ACTIVE") ? "ok" : s.status === "PENDING_VALIDATION" ? "warn" : ""}">${h(s.status)}</span><div class="muted">${h(s.status_reason)}</div></td>
   <td>${h(s.method)}</td><td class="routeCell">${s.route ? `${h(s.route.preferred)} → <span class="tag ${s.route.blocked ? "bad" : s.route.effective === "user_assisted" || s.route.effective === "native_alert" ? "warn" : "ok"}">${h(s.route.blocked ? "BLOCKED" : s.route.effective)}</span>` : "—"}</td><td>${h(s.last_successful_scan || "—")}<br>${h(s.next_scheduled_scan || "—")}</td>
   <td>${s.counts.discovered} · ${s.counts.new} · ${s.counts.changed} · ${s.counts.unavailable}</td><td>${s.errors.map((e) => `<span class="tag bad">${h(e)}</span>`).join("") || "—"}</td>
   <td><input type="checkbox" class="srcToggle" data-id="${h(s.id)}" ${s.enabled ? "checked" : ""}></td></tr>`).join("")}</tbody></table>
   <p class="muted">In-/uitschakelen wordt als voorkeur opgeslagen en bij de volgende scan toegepast.</p></div>`;
}

// h1: run outcome distinguishes SUCCESS / PARTIAL / INTAKE_REJECTED / BLOCKED_CLEARANCE / FAILED; rejected intake is listed
function runTagClass(r) { if (r.status === "SUCCESS" && !(r.intake && r.intake.rejected)) return "ok"; return ["FAILED", "INTAKE_REJECTED", "BLOCKED_CLEARANCE"].includes(r.status) || (r.intake && r.intake.rejected) ? "bad" : "warn"; }
function intakeCell(r) {
  const i = r.intake; if (!i || !i.items) return "";
  const rej = (r.rejected || []).map((x) => `<li class="rejItem" data-item="${h(x.item)}"><span class="tag bad">${h(x.code || "REJECTED")}</span> ${h(x.track || x.type || "")} ${h(x.item)} <span class="muted">${h(x.detail || "")}</span></li>`).join("");
  return ` <div class="muted intakeSum">intake: ${i.accepted} geaccepteerd · ${i.rejected} afgewezen${i.refused ? ` · ${i.refused} geweigerd (clearance)` : ""}</div>${rej ? `<ul class="rejList">${rej}</ul>` : ""}`;
}
function aiRequestCard() {
  const a = SNAP.ai_acquisition; if (!a) return "";
  const r = a.request;
  return `<div class="card" id="aiReqCard"><h3 style="margin-top:0">AI-acquisitieverzoek</h3>${r ? `<p><span class="tag ${r.status === "OPEN" ? "warn" : r.status === "FULFILLED" ? "ok" : ""}" id="aiReqStatus">${h(r.status)}</span> <code>${h(r.request_id)}</code> · ${h(r.created_at)} → ${h(r.expires_at)} · bronnen: ${h((r.authorized_sources || []).join(", "))}</p>` : `<p class="muted" id="aiReqStatus">Geen verzoek gepubliceerd.</p>`}
   <p class="muted">${(a.authorized_sources || []).length ? "Verzoek wordt bij ‘Nu verversen’ en bij geplande scans gepubliceerd." : "Geen bron is gemachtigd voor AI-acquisitie; er wordt geen verzoek gepubliceerd."} Externe start van ChatGPT: <b>niet geverifieerd</b> — SHIA plaatst alleen een verzoekbestand (state/ai_acquisition_request.json) in de privé-repository.</p></div>`;
}

function viewRuns() {
  if (!SNAP) return `<div class="card"><button id="refreshBtn" class="primary">Nu verversen</button><div id="refreshMsg"></div></div>`;
  return pilotUsage() + `<div class="card"><button id="refreshBtn" class="primary">Nu verversen</button> <span class="muted">Schema: ${h(SNAP.schedule.scan_times.join(", "))} (${h(SNAP.schedule.timezone)})</span> <span class="tag" id="clearanceTag">Cloud-sync echte gegevens: ${SNAP.clearance && SNAP.clearance.cloud_real_data_sync === true ? "vrijgegeven" : "niet vrijgegeven (D10-clearance vereist)"}</span><div id="refreshMsg" role="status"></div></div>
  <div class="card"><h3 style="margin-top:0">Scangeschiedenis</h3><table class="resp" id="runTbl"><tbody>${SNAP.runs.slice().reverse().map((r) => `<tr><td>${h(r.started_at)}</td><td>${h(r.trigger)}</td><td><span class="tag ${runTagClass(r)}" data-status="${h(r.status)}">${h(r.status)}</span>${r.status_note ? `<div class="muted">${h(r.status_note)}</div>` : ""}</td><td>${r.changes ? `nieuw ${r.changes.new} · gewijzigd ${r.changes.changed} · weg ${r.changes.unavailable}` : ""}${intakeCell(r)}${(r.missed_slots || []).length ? ` <span class="tag bad">gemist: ${h(r.missed_slots.join(", "))}</span>` : ""}${r.error ? ` <span class="tag bad">${h(r.error)}</span>` : ""}</td></tr>`).join("")}</tbody></table></div>
  ${aiRequestCard()}
  <div class="card"><h3 style="margin-top:0">Meldingen</h3><ul id="notifList">${(SNAP.notifications || []).slice().reverse().map((n) => `<li>${h(n.at)} — ${h(n.title)} <span class="tag">${h(n.status)}</span> <a href="${h(n.url)}">open</a></li>`).join("") || "<li>Geen.</li>"}</ul></div>`;
}

function viewSettings() {
  const s = settings();
  const n = (SNAP && SNAP.schedule) ? "" : "";
  return `<div class="card"><h2 style="margin-top:0;font-size:18px">Koppeling</h2>
   <label for="sBackend">Gegevensbron</label><select id="sBackend"><option value="local" ${s.backend !== "github" ? "selected" : ""}>Lokale server (deze computer)</option><option value="github" ${s.backend === "github" ? "selected" : ""}>Privé GitHub-repository (iPhone/iPad)</option></select>
   <div class="grid"><div><label for="sOwner">Eigenaar</label><input id="sOwner" value="${h(s.owner || "")}"></div><div><label for="sRepo">Repository (privé)</label><input id="sRepo" value="${h(s.repo || "")}"></div>
   <div><label for="sBranch">Branch</label><input id="sBranch" value="${h(s.branch || "main")}"></div><div><label for="sApi">API</label><input id="sApi" value="${h(s.api || "https://api.github.com")}"></div></div>
   <label for="sToken">Fine-grained token (alleen deze repo: Contents R/W, Actions R/W) — blijft op dit apparaat</label><input id="sToken" type="password" autocomplete="off" value="${h(s.token || "")}">
   <label for="sDevice">Apparaatnaam</label><input id="sDevice" value="${h(s.device || device())}">
   <p><button class="primary" id="saveSettings">Opslaan</button> <button id="forget">Token wissen</button></p><div id="setMsg" role="status"></div></div>
  <div class="card"><h2 style="margin-top:0;font-size:18px">Meldingen (Web Push)</h2>
   <p class="muted">Alleen na uw expliciete toestemming. iPhone/iPad: werkt alleen in de op het beginscherm geïnstalleerde app (iOS/iPadOS 16.4+) — nog niet fysiek aangetoond.</p>
   <div id="pushState" class="muted"></div><button id="pushOn" class="primary">Meldingen inschakelen</button> <button id="pushOff">Uitschakelen</button>
   <div class="grid" id="prefGrid">${["new_ready_to_contact", "new_listing", "changed_listing", "became_unavailable", "scan_failed", "missed_scan"].map((k) => `<label><input type="checkbox" class="pref" value="${k}" checked> ${k}</label>`).join("")}</div>
   <button id="savePrefs">Voorkeuren opslaan</button><div id="pushMsg" role="status"></div></div>
  <div class="card"><h2 style="margin-top:0;font-size:18px">Export</h2><button id="exportJson">Download gegevens (JSON)</button> <span class="muted">Privé — niet delen.</span></div>`;
}

// ---------------------------------------------------------------- router + handlers
async function route() {
  const [path, qs] = (location.hash.slice(1) || "/").split("?");
  const q = new URLSearchParams(qs || "");
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.getAttribute("href") === "#" + (path.startsWith("/p/") ? "/" : path)));
  let html;
  if (path.startsWith("/p/")) html = viewDetail(decodeURIComponent(path.slice(3)));
  else html = ({"/queue": viewQueue, "/compare": viewCompare, "/add": viewAdd, "/sources": viewSources, "/runs": viewRuns, "/settings": viewSettings}[path] || viewDashboard)(q);
  $("#main").innerHTML = synthBanner() + `<div id="freshness">${staleness()}</div>` + html;
  if ($("#refreshBtn")) $("#refreshBtn").disabled = REFRESHING;
  bind(path, q);
}
function msg(id, t, bad) { const e = $(id); if (e) e.innerHTML = `<div class="banner ${bad ? "bad" : "info"}">${h(t)}</div>`; }
function bind(path, q) {
  const on = (sel, ev, fn) => document.querySelectorAll(sel).forEach((e) => e.addEventListener(ev, fn));
  on("#fCity,#fStatus", "change", () => { location.hash = `#/?city=${encodeURIComponent($("#fCity").value)}&status=${$("#fStatus").value}`; });
  on("#cmpGo", "click", () => { const ks = JSON.parse(sessionStorage.getItem("cmp") || "[]"); location.hash = "#/compare?k=" + ks.join(","); });
  on(".cmp", "change", () => { const ks = Array.from(document.querySelectorAll(".cmp:checked")).map((c) => c.value).slice(0, 4); sessionStorage.setItem("cmp", JSON.stringify(ks)); if (ks.length >= 2) location.hash = "#/compare?k=" + ks.join(","); });
  on("[data-life]", "click", async (e) => {
    const key = decodeURIComponent(path.slice(3));
    try { await submit({type: "lifecycle", ref: key, action: e.target.dataset.life, note: e.target.dataset.life === "note" ? $("#note").value : undefined}); msg("#lifeMsg", "Opgeslagen; zichtbaar na de volgende verwerking."); await afterWrite(); }
    catch (x) { msg("#lifeMsg", "Fout: " + x.message, true); }
  });
  on("[data-same],[data-notsame]", "click", async (e) => {
    const [a, b] = (e.target.dataset.same || e.target.dataset.notsame).split("|");
    await submit({type: "lifecycle", ref: a, other: b, action: e.target.dataset.same ? "same_as" : "not_same"}); await afterWrite();
  });
  on("#addBtn", "click", async () => {
    const v = (id) => $(id).value.trim();
    const yn = (id) => (v(id) === "" ? undefined : v(id) === "true");
    const num = (id) => (v(id) === "" ? undefined : v(id));
    const facts = {title: v("#aTitle") || undefined, city: v("#aCity") || undefined, district: v("#aDistrict") || undefined, dwelling_type: v("#aType") || undefined,
      area_m2: num("#aArea"), available_from: v("#aFrom") || undefined, available_to: v("#aTo") || undefined, min_rental_months: num("#aMin"), max_rental_months: num("#aMax"),
      furnished: yn("#aFurn"), private_kitchen: yn("#aKitchen"), private_bathroom: yn("#aBath"), independent: yn("#aIndep"),
      costs: {all_in_rent: num("#cAllIn"), base_rent: num("#cBase"), utilities: num("#cUtil"), refundable_deposit: num("#cDeposit"), nonrefundable_fee: num("#cOnce"), travel: num("#cTravel")}};
    Object.keys(facts).forEach((k) => facts[k] === undefined && delete facts[k]);
    Object.keys(facts.costs).forEach((k) => facts.costs[k] === undefined && delete facts.costs[k]);
    if (!/^https:\/\//.test(v("#aUrl"))) return msg("#addMsg", "Geef een https-link op.", true);
    try { const r = await submit(Object.assign({type: "intake", url: v("#aUrl"), facts, origin: q.get("url") || q.get("text") ? "user_share" : "user_paste"}, SYN_URL.test(v("#aUrl")) ? {synthetic: true} : {}));
      const rej = r && r.result && (r.result.inbox || []).find((x) => x.status === "REJECTED");
      if (rej) return msg("#addMsg", `Geweigerd: ${rej.code} ${rej.detail || ""}`, true);
      msg("#addMsg", r && r.queued ? "In de wachtrij gezet; wordt bij de volgende scan (of ‘Nu verversen’) verwerkt." : "Toegevoegd."); await afterWrite(); }
    catch (x) { msg("#addMsg", "Fout: " + x.message, true); }
  });
  on("#refreshBtn", "click", refreshNow);
  on(".srcToggle", "change", async () => {
    const ov = {}; document.querySelectorAll(".srcToggle").forEach((c) => (ov[c.dataset.id] = c.checked));
    await submit({type: "prefs", prefs: {sources: {overrides: ov}}}); await afterWrite();
  });
  on("#saveSettings", "click", () => { saveSettings(Object.assign(settings(), {backend: $("#sBackend").value, owner: $("#sOwner").value.trim(), repo: $("#sRepo").value.trim(), branch: $("#sBranch").value.trim() || "main", api: $("#sApi").value.trim() || "https://api.github.com", token: $("#sToken").value.trim(), device: $("#sDevice").value.trim()})); msg("#setMsg", "Opgeslagen op dit apparaat."); load().then(updateFreshness); });
  on("#forget", "click", () => { const s = settings(); delete s.token; saveSettings(s); msg("#setMsg", "Token gewist."); });
  on("#pushOn", "click", pushOn); on("#pushOff", "click", pushOff);
  on("#savePrefs", "click", async () => { const ev = {}; document.querySelectorAll(".pref").forEach((c) => (ev[c.value] = c.checked)); await submit({type: "prefs", prefs: {notifications: {enabled: true, events: ev}}}); msg("#pushMsg", "Voorkeuren opgeslagen."); await afterWrite(); });
  on("#exportJson", "click", () => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(SNAP, null, 1)], {type: "application/json"})); a.download = "shia-private-export.json"; a.click(); });
  if (path === "/settings") pushStatus();
}
function updateFreshness() { const el = $("#freshness"); if (el) el.innerHTML = staleness(); }
let REFRESHING = false;
async function refreshNow() {
  if (REFRESHING) return;
  REFRESHING = true;
  $("#refreshBtn").disabled = true;
  const scope = snapshotScope();
  try {
    const initial = await load();
    updateFreshness();
    if (!initial.ok && initial.status !== "missing") throw new Error(initial.error || "Instellingen gewijzigd");
    const before = initial.snapshot;
    const r = await backend().refresh();
    if (r.dispatched) {
      msg("#refreshMsg", "Scan gestart; wachten op nieuw resultaat.");
      const deadline = Date.now() + 180000;
      let found = false;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        if (scope !== snapshotScope()) throw new Error("Instellingen gewijzigd");
        const result = await load();
        updateFreshness();
        if (!result.ok) {
          if (result.error?.includes("HTTP 401")) throw new Error(result.error);
          continue;
        }
        const next = result.snapshot, generated = Date.parse(next.generated_at);
        if (Number.isFinite(generated) && (!before || generated > Date.parse(before.generated_at)) && next.run_id && next.run_id !== before?.run_id) {
          found = true; break;
        }
      }
      if (!found) throw new Error("Geen nieuw scanresultaat binnen drie minuten; controleer Scans later.");
    } else {
      const result = await load();
      if (!result.ok) throw new Error(result.error || "Snapshot niet beschikbaar");
    }
    LOADED_AT = Date.now();
    await route();
    const status = SNAP?.health?.last_run?.status || r.status || "onbekend";
    msg("#refreshMsg", `Nieuw scanresultaat: ${status}`, status !== "SUCCESS");
  } catch (x) { updateFreshness(); msg("#refreshMsg", "Fout: " + x.message, true); }
  finally { REFRESHING = false; if ($("#refreshBtn")) $("#refreshBtn").disabled = false; }
}
async function afterWrite() { const result = await load(); updateFreshness(); if (result.ok) LOADED_AT = Date.now(); return result; }

// ---------------------------------------------------------------- push
function urlB64ToUint8(s) { const p = "=".repeat((4 - (s.length % 4)) % 4); const b = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(b, (c) => c.charCodeAt(0)); }
async function pushStatus() {
  const el = $("#pushState"); if (!el) return;
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) { el.textContent = "Web Push niet beschikbaar in deze context (iOS: installeer eerst op beginscherm)."; return; }
  const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription();
  el.textContent = `Toestemming: ${Notification.permission} · abonnement: ${sub ? "actief" : "geen"}`;
}
async function pushOn() {
  try {
    const key = SNAP && SNAP.push && SNAP.push.vapid_public_key; if (!key) throw new Error("VAPID-sleutel nog niet geconfigureerd (activatiestap).");
    const perm = await Notification.requestPermission(); if (perm !== "granted") throw new Error("Geen toestemming: " + perm);
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: urlB64ToUint8(key)});
    await submit({type: "push_subscribe", subscription: sub.toJSON()}); msg("#pushMsg", "Meldingen ingeschakeld."); pushStatus();
  } catch (x) { msg("#pushMsg", "Fout: " + x.message, true); }
}
async function pushOff() {
  const reg = await navigator.serviceWorker.ready; const sub = await reg.pushManager.getSubscription();
  if (sub) { await submit({type: "push_unsubscribe", endpoint: sub.endpoint}); await sub.unsubscribe(); }
  msg("#pushMsg", "Meldingen uitgeschakeld."); pushStatus();
}

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
// h1.2 update flow: the visible label always comes from this app.js; the controlling worker is asked for its version and a
// mismatch shows a reload button; a worker update is checked whenever the app returns to the foreground (iOS standalone
// apps resume without a navigation). After an update the new worker reloads open windows itself (sw.js activate).
const SW_STATE = {swVersion: null};
function showUpdate(text) {
  const el = $("#swUpdate"); if (!el) return;
  el.innerHTML = h(text) + ' <button id="swReload" type="button">Herladen</button>'; el.style.display = "";
  $("#swReload").onclick = () => location.reload();
}
function checkSwVersion() {
  const c = navigator.serviceWorker && navigator.serviceWorker.controller; if (c) c.postMessage({type: "shia-version"});
}
if ($("#appVer")) $("#appVer").textContent = VERSION;
if (navigator.serviceWorker) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (!e.data || e.data.type !== "shia-version") return;
    SW_STATE.swVersion = e.data.version; window.__swVersion = e.data.version;
    if (e.data.version !== VERSION) showUpdate(`Nieuwe versie ${e.data.version} beschikbaar (deze pagina: ${VERSION}).`);
  });
  navigator.serviceWorker.addEventListener("controllerchange", checkSwVersion);
  checkSwVersion();
}
function swUpdateCheck() { if (navigator.serviceWorker) navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => {}); }
navigator.serviceWorker && navigator.serviceWorker.addEventListener("message", (e) => { if (e.data && e.data.type === "push-received") { window.__lastPush = e.data; } });
let LOADED_AT = 0;
window.addEventListener("hashchange", async () => { if (Date.now() - LOADED_AT > 60000) { await load(); LOADED_AT = Date.now(); } route(); });
document.addEventListener("visibilitychange", async () => { if (document.visibilityState === "visible") { swUpdateCheck(); await load(); LOADED_AT = Date.now(); route(); } });
load().then(() => { LOADED_AT = Date.now(); route(); });
swUpdateCheck();  // h1.2: every app start checks for a new worker (do not rely on the browser's navigation heuristics)
window.SHIA_OPS = {load, route, settings, saveSettings, version: VERSION, swUpdateCheck, swState: SW_STATE};
