// FlyEye — volo.js (punti 6 e 7: gestione del volo, posizione stimata, tracce)
// Usa Motore, Sim, GPS e le funzioni di geografia di app.js (caricato dopo:
// le funzioni qui dentro vengono chiamate solo ad app avviata).
'use strict';

/* =====================================================================
   ARCHIVIO DEI VOLI — database separato "flyeye-voli", così le mappe
   ("flyeye-dati") non vengono mai toccate.
   ===================================================================== */
const ArchivioVoli = {
  _db: null,
  apri() {
    if (this._db) return this._db;
    this._db = new Promise((ok, ko) => {
      const r = indexedDB.open('flyeye-voli', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('voli', { keyPath: 'id' });
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ko(r.error);
    });
    this._db.catch(() => { this._db = null; });
    return this._db;
  },
  async st(modo) { return (await this.apri()).transaction('voli', modo).objectStore('voli'); },
  async salva(v) { return richiesta((await this.st('readwrite')).put(v)); },
  async tutti() { return richiesta((await this.st('readonly')).getAll()); },
  async elimina(id) { return richiesta((await this.st('readwrite')).delete(id)); }
};

/* =====================================================================
   PROFILO TIPICO DEL VOLO: quota e velocità in base ai metri percorsi.
   Stessi valori del simulatore (salita 11 m/s, 11.000 m, 230 m/s).
   ===================================================================== */
const Profilo = {
  Q: 11000,
  quota(s, D) {
    // salita: s = (80 q + 150 q² / 22000) / 11
    const a = 150 / 22000, su = (-80 + Math.sqrt(6400 + 44 * a * Math.max(0, s))) / (2 * a);
    return Math.max(0, Math.min(this.Q, su, (D - s) / 18));
  },
  velocita(s, D) { return 76 + 154 * this.quota(s, D) / this.Q; },
  // Secondi per andare da s1 a s2
  tempo(s1, s2, D) {
    let t = 0;
    for (let s = s1; s < s2; s += 3000) t += Math.min(3000, s2 - s) / this.velocita(s + 1500, D);
    return t;
  }
};

/* =====================================================================
   ROTTA TIPICA di una tratta: linea diretta, oppure la traccia GPS
   dell'ultimo volo vero registrato nello stesso senso.
   ===================================================================== */
function creaRotta(punti, registrata) {
  const cum = [0];
  for (let i = 1; i < punti.length; i++) cum.push(cum[i - 1] + distanza(punti[i - 1], punti[i]));
  return { punti, cum, D: cum[cum.length - 1], registrata: !!registrata };
}

function rottaDiretta(dir) {
  const [da, a] = dir.split('-'), p = [];
  for (let i = 0; i <= 100; i++) p.push(puntoIntermedio(AEROPORTI[da], AEROPORTI[a], i / 100));
  return creaRotta(p, false);
}

async function rottaTipica(dir) {
  const [da, a] = dir.split('-').map((c) => AEROPORTI[c]);
  try {
    const voli = (await ArchivioVoli.tutti())
      .filter((v) => v.dir === dir && !v.sim && v.traccia && v.traccia.length > 100)
      .sort((x, y) => y.id - x.id);
    for (const v of voli) {
      const t = v.traccia, P = (r) => ({ lat: r[1], lon: r[2] });
      let buco = 0;
      for (let i = 1; i < t.length; i++) buco = Math.max(buco, distanza(P(t[i - 1]), P(t[i])));
      if (distanza(P(t[0]), da) > 30000 || distanza(P(t[t.length - 1]), a) > 30000 || buco > 60000) continue;
      const punti = [{ lat: da.lat, lon: da.lon }];
      t.forEach((r) => {
        const p = P(r);
        if (distanza(punti[punti.length - 1], p) > 4000 && distanza(p, a) > 4000) punti.push(p);
      });
      punti.push({ lat: a.lat, lon: a.lon });
      return creaRotta(punti, true);
    }
  } catch (e) { /* archivio non leggibile: linea diretta */ }
  return rottaDiretta(dir);
}

// Punto e direzione a s metri dall'inizio della rotta
function puntoRotta(r, s) {
  s = Math.max(0, Math.min(r.D, s));
  let i = 1;
  while (i < r.cum.length - 1 && r.cum[i] < s) i++;
  const a = r.punti[i - 1], b = r.punti[i], l = r.cum[i] - r.cum[i - 1];
  const p = puntoIntermedio(a, b, l > 0 ? (s - r.cum[i - 1]) / l : 0);
  p.direzione = distanza(p, b) > 200 ? rotta(p, b) : rotta(a, b);
  return p;
}

// Metri lungo la rotta del punto della rotta più vicino a p
function proiettaRotta(r, p) {
  const k = Math.cos(rad(p.lat));
  let meglio = Infinity, s = 0;
  for (let i = 1; i < r.punti.length; i++) {
    const a = r.punti[i - 1], b = r.punti[i];
    const bx = (b.lon - a.lon) * k, by = b.lat - a.lat, px = (p.lon - a.lon) * k, py = p.lat - a.lat;
    const l2 = bx * bx + by * by;
    const f = l2 ? Math.max(0, Math.min(1, (px * bx + py * by) / l2)) : 0;
    const d = (px - f * bx) ** 2 + (py - f * by) ** 2;
    if (d < meglio) { meglio = d; s = r.cum[i - 1] + f * (r.cum[i] - r.cum[i - 1]); }
  }
  return s;
}

/* =====================================================================
   VOLO IN CORSO
   v = { id, dir, numero, data, orario, lato, sim, stato: 'attesa'|'volo'|'atterrato',
         decollo (ms), fine (ms), fase, metri, vMax, qMax, stimato (s), traccia }
   traccia: [ms, lat, lon, quota, velocità m/s]
   ===================================================================== */
const V_DECOLLO = 100 / 3.6;      // m/s: soglia dell'avvio automatico vicino all'aeroporto
const V_IN_VOLO = 250 / 3.6;      // m/s: sopra, si è in volo ovunque ci si trovi
const NOMI_FASE_VOLO = {
  attesa: 'In attesa del decollo', rullaggio: 'Rullaggio', salita: 'Salita', crociera: 'Crociera',
  discesa: 'Discesa', atterrato: 'Atterrato', arrivo: 'In arrivo'
};
const CHIAVE_VOLO = 'flyeye-volo';

const Volo = {
  v: null,
  rotta: null,
  ultimo: null,      // ultimo dato vero (GPS o simulatore con segnale)
  prec: null,        // dato precedente, per la salita
  vs: 0,             // velocità verticale smussata, m/s
  conta: 0,          // letture consecutive per decollo e atterraggio
  stima: null,       // { base, s, t } avanzamento della stima
  ultimoSalvataggio: 0,

  // Ora del volo in ms: vera col GPS, simulata (accelerata) col simulatore
  ora() { return Motore.sorgente === 'sim' && Sim.st ? Sim.ora() : Date.now(); },

  async prepara(dati) {
    this.v = Object.assign({
      id: Date.now(), stato: 'attesa', fase: 'attesa', decollo: null, fine: null,
      metri: 0, vMax: 0, qMax: 0, stimato: 0, traccia: []
    }, dati);
    this.ultimo = this.prec = this.stima = null;
    this.vs = 0; this.conta = 0;
    this.rotta = await rottaTipica(dati.dir);
    this.memorizza(true);
  },

  // Ripresa dopo chiusura o ricaricamento dell'app a metà volo (solo GPS vero)
  async riprendi() {
    let v = null;
    try { v = JSON.parse(localStorage.getItem(CHIAVE_VOLO)); } catch (e) { /* ignorato */ }
    if (!v || v.sim || v.stato === 'atterrato') return false;
    if (Date.now() - (v.decollo || v.id) > (v.decollo ? 5 : 12) * 3600000) { localStorage.removeItem(CHIAVE_VOLO); return false; }
    try {
      const salvato = (await ArchivioVoli.tutti()).find((x) => x.id === v.id);
      v.traccia = salvato ? salvato.traccia : [];
    } catch (e) { v.traccia = []; }
    this.v = v;
    this.rotta = await rottaTipica(v.dir);
    const u = v.traccia[v.traccia.length - 1];
    if (u) this.ultimo = { t: u[0], lat: u[1], lon: u[2], quota: u[3], velocita: u[4], direzione: null };
    return true;
  },

  memorizza(tutto) {
    const v = this.v;
    if (!v) return;
    try {
      if (v.sim || v.stato === 'atterrato') localStorage.removeItem(CHIAVE_VOLO);
      else localStorage.setItem(CHIAVE_VOLO, JSON.stringify(Object.assign({}, v, { traccia: [] })));
    } catch (e) { /* ignorato */ }
    if (tutto && v.traccia.length) ArchivioVoli.salva(v).catch(() => {});
    this.ultimoSalvataggio = Date.now();
  },

  // C'è un dato vero e recente?
  segnale() {
    const d = Motore.dato;
    if (!d) return false;
    if (d.origine === 'sim') return !Sim.senzaSegnale;
    return Date.now() - d.ricevuto <= SOGLIA_PERSO;
  },

  // Chiamata dal Motore a ogni dato nuovo
  ricevi(d) {
    if (!d) return;
    const u = this.ultimo;
    if (u && d.t <= u.t && d.origine === u.origine) return;
    if (u && u.quota != null && d.quota != null && d.t - u.t < 120000) {
      const dt = (d.t - u.t) / 1000;
      if (dt > 0) {
        const k = Math.min(1, dt / 12);
        this.vs += k * ((d.quota - u.quota) / dt - this.vs);
      }
    }
    this.prec = u;
    this.ultimo = d;
    const v = this.v;
    if (!v || v.stato === 'atterrato') return;
    const vel = d.velocita || 0, A = AEROPORTI[v.dir.split('-')[0]];
    const serve = d.origine === 'sim' ? 1 : 3;

    if (v.stato === 'attesa') {
      const vicino = distanza(d, A) < 10000;
      const su = (vel > V_DECOLLO && vicino) || vel > V_IN_VOLO;
      this.conta = su ? this.conta + 1 : 0;
      v.fase = vel > 3 && vicino ? 'rullaggio' : 'attesa';
      if (this.conta >= serve) {
        const s = vicino ? 0 : proiettaRotta(this.rotta, d);
        this.decolla(d.t - Profilo.tempo(0, s, this.rotta.D) * 1000);
      }
    }
    if (v.stato === 'volo') {
      const t = v.traccia, r = t[t.length - 1];
      if (r) {
        const passo = distanza({ lat: r[1], lon: r[2] }, d);
        if (d.t - r[0] >= 5000 || passo > 1000) { v.metri += passo; this.annota(d); }
      } else this.annota(d);
      v.vMax = Math.max(v.vMax, vel);
      if (d.quota != null) v.qMax = Math.max(v.qMax, d.quota);
      const minuti = (d.t - v.decollo) / 60000;
      // Atterrato: di nuovo lento dopo aver volato
      this.conta = minuti > 10 && vel < 80 / 3.6 ? this.conta + 1 : 0;
      if (this.conta >= (d.origine === 'sim' ? 1 : 10)) { this.atterra(d.t); return; }
      if (this.vs > 2.5) v.fase = 'salita';
      else if (this.vs < -2.5) v.fase = 'discesa';
      else v.fase = d.quota == null || d.quota > 5000 ? 'crociera' : (minuti < 15 ? 'salita' : 'discesa');
      if (Date.now() - this.ultimoSalvataggio > 20000) this.memorizza(true);
    }
  },

  annota(d) {
    this.v.traccia.push([Math.round(d.t), +d.lat.toFixed(5), +d.lon.toFixed(5),
      d.quota == null ? null : Math.round(d.quota), Math.round((d.velocita || 0) * 10) / 10]);
  },

  // quando: ms del distacco da terra
  decolla(quando) {
    const v = this.v;
    if (!v) return;
    v.stato = 'volo'; v.fase = 'salita'; v.decollo = quando;
    this.conta = 0; this.stima = null;
    this.memorizza(true);
    avviso('Decollo registrato alle ' + oraMin(quando));
  },

  spostaDecollo(min) {
    if (!this.v || !this.v.decollo) return;
    this.v.decollo = Math.min(this.ora(), this.v.decollo + min * 60000);
    this.stima = null;
    this.memorizza(false);
  },

  atterra(quando) {
    const v = this.v;
    if (!v) return;
    v.stato = 'atterrato'; v.fase = 'atterrato'; v.fine = quando;
    this.memorizza(true);
    Vista.volando = false;
    avviso('Volo concluso', 6000);
    Vista.aggiornaPannello();
  },

  // Termina il volo a mano
  chiudi() {
    const v = this.v;
    if (!v) return;
    if (v.stato === 'volo') this.atterra(this.ora());
    this.v = null; this.rotta = null; this.stima = null;
    try { localStorage.removeItem(CHIAVE_VOLO); } catch (e) { /* ignorato */ }
    if (Motore.sorgente === 'gps') GPS.ferma(); else Sim.pausa();
    Schermo.disattiva();
  },

  /* Posizione da mostrare. tipo: REALE | SIMULATO | STIMATO | PERSO | ATTESA
     Restituisce { lat, lon, quota, velocita, direzione, tipo, errore (km) } o null */
  posizione() {
    const ora = this.ora(), v = this.v, d = Motore.dato;
    if (this.segnale()) {
      const dt = Math.max(0, Math.min(d.origine === 'sim' ? 90 : 5, (ora - d.t) / 1000));
      const p = d.velocita > 1 && d.direzione != null ? puntoDa(d, d.direzione, d.velocita * dt) : d;
      return { lat: p.lat, lon: p.lon, quota: d.quota, velocita: d.velocita, direzione: d.direzione,
        tipo: d.origine === 'sim' ? 'SIMULATO' : 'REALE', errore: d.precisione / 1000 };
    }
    if (v && v.stato === 'volo') return this.stimata(ora);
    const u = this.ultimo;
    if (u && d) return Object.assign({}, u, { tipo: 'PERSO', errore: 0 });
    if (v) {
      const A = AEROPORTI[v.dir.split('-')[0]];
      return { lat: A.lat, lon: A.lon, quota: null, velocita: null, direzione: puntoRotta(this.rotta, 0).direzione, tipo: 'ATTESA', errore: 0 };
    }
    return null;
  },

  stimata(ora) {
    const v = this.v, r = this.rotta, u = this.ultimo && this.ultimo.t >= v.decollo ? this.ultimo : null;
    const chiave = u ? u.t : 'dec' + v.decollo;
    if (!this.stima || this.stima.chiave !== chiave || this.stima.t > ora) {
      const s0 = u ? proiettaRotta(r, u) : 0;
      const p0 = puntoRotta(r, s0);
      this.stima = {
        chiave, s0, s: s0, t: u ? u.t : v.decollo,
        dLat: u ? u.lat - p0.lat : 0, dLon: u ? u.lon - p0.lon : 0,
        fattore: u && u.velocita > 60 ? Math.max(0.75, Math.min(1.2, u.velocita / Profilo.velocita(s0, r.D))) : 1,
        quota: u && u.quota > 6000 ? u.quota : null, dir: u ? u.direzione : null
      };
    }
    const S = this.stima;
    while (S.t < ora && S.s < r.D) {
      const dt = Math.min(5, (ora - S.t) / 1000);
      S.s = Math.min(r.D, S.s + Profilo.velocita(S.s, r.D) * S.fattore * dt);
      S.t += dt * 1000;
    }
    if (S.s >= r.D) S.t = ora;
    // Lo scostamento dalla rotta tipica si riassorbe verso l'arrivo
    const k = r.D > S.s0 ? (r.D - S.s) / (r.D - S.s0) : 0;
    const p = puntoRotta(r, S.s);
    const q = Profilo.quota(S.s, r.D);
    return {
      lat: p.lat + S.dLat * k, lon: p.lon + S.dLon * k,
      quota: S.quota ? Math.min(S.quota, (r.D - S.s) / 18) : q,
      velocita: Profilo.velocita(S.s, r.D) * S.fattore, direzione: p.direzione,
      tipo: 'STIMATO', errore: Math.min(80, (u ? 2 : 8) + (S.s - S.s0) / 1000 * 0.08), arrivato: S.s >= r.D
    };
  },

  // { km, sec } all'arrivo dalla posizione p
  arrivo(p) {
    if (!this.v || !p || !this.rotta) return null;
    const B = AEROPORTI[this.v.dir.split('-')[1]], D = this.rotta.D;
    const m = this.v.stato === 'attesa' ? D : distanza(p, B);
    const s = Math.max(0, D - m);
    let sec = Profilo.tempo(s, D, D);
    if (p.velocita > 180) { const q = Math.min(m, Math.max(0, m - 200000)); sec += q / p.velocita - q / 230; }
    return { km: m / 1000, sec };
  },

  // Chiamata ogni secondo
  tick() {
    const v = this.v;
    if (!v || v.stato !== 'volo') return;
    if (!this.segnale()) {
      v.stimato = (v.stimato || 0) + 1;
      const p = this.posizione();
      if (p && p.tipo === 'STIMATO') {
        const S = this.stima;
        v.fase = p.arrivato ? 'arrivo' : (p.quota < 10500 ? (S.s < this.rotta.D / 2 && !S.quota ? 'salita' :
          (S.s > this.rotta.D / 2 ? 'discesa' : 'crociera')) : 'crociera');
      }
    }
  }
};

const oraMin = (ms) => new Date(ms).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

/* =====================================================================
   SCHERMATE "Prepara il volo" e "Voli fatti"
   ===================================================================== */
const UIVolo = {
  scelta: { dir: 'CTA-VRN', lato: 'sx' },

  prepara() {
    try { Object.assign(this.scelta, JSON.parse(localStorage.getItem('flyeye-scheda')) || {}); } catch (e) { /* ignorato */ }
    if (!direzioniVolo().some((d) => d.id === this.scelta.dir)) this.scelta.dir = 'CTA-VRN';
    direzioniVolo().forEach((d) => this.tasto('p-tratte', 'dir', d.id, AEROPORTI[d.da].nome + ' → ' + AEROPORTI[d.a].nome));
    [['sx', 'Sinistra'], ['dx', 'Destra'], ['no', 'Senza finestrino']].forEach((l) => this.tasto('p-lato', 'lato', l[0], l[1]));
    $('p-numero').value = this.scelta.numero || '';
    $('p-orario').value = this.scelta.orario || '';
    ['numero', 'orario'].forEach((k) => $('p-' + k).addEventListener('change', (e) => { this.scelta[k] = e.target.value; this.salva(); }));
    $('btn-parti').addEventListener('click', () => this.parti(false));
    $('btn-parti-sim').addEventListener('click', () => this.parti(true));
    $('btn-torna-volo').addEventListener('click', () => { location.hash = '#vista'; });
  },

  tasto(box, campo, valore, testo) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'scelta'; b.textContent = testo; b.dataset.v = valore;
    b.addEventListener('click', () => { this.scelta[campo] = valore; this.salva(); this.mostra(); });
    $(box).appendChild(b);
  },

  salva() { try { localStorage.setItem('flyeye-scheda', JSON.stringify(this.scelta)); } catch (e) { /* ignorato */ } },

  mostra() {
    document.querySelectorAll('#p-tratte .scelta').forEach((b) => b.classList.toggle('attivo', b.dataset.v === this.scelta.dir));
    document.querySelectorAll('#p-lato .scelta').forEach((b) => b.classList.toggle('attivo', b.dataset.v === this.scelta.lato));
    $('p-in-corso').hidden = !Volo.v || Volo.v.stato === 'atterrato';
    this.controlla();
  },

  // Controllo pre-volo, col semaforo
  async controlla() {
    const dir = this.scelta.dir, righe = [];
    const zona = ZONE_TRATTE.find((z) => z.tratta === dir || z.tratta === dir.split('-').reverse().join('-'));
    const stato = async (z) => {
      const r = await Archivio.leggiZona(z.id).catch(() => null), tot = elencoTile(z).length;
      return r ? Math.min(1, r.salvate / tot) : 0;
    };
    const m = await stato(zona);
    righe.push([m === 1 ? 2 : (m > 0.6 ? 1 : 0), 'Mappe della tratta', m === 1 ? 'Complete' : (m ? Math.floor(m * 100) + '%' : 'Da scaricare')]);
    const zr = ZONE_RILIEVO.find((z) => z.tratta === zona.tratta), q = await stato(zr);
    righe.push([q === 1 ? 2 : 1, 'Rilievo 3D', q === 1 ? 'Completo' : (q ? Math.floor(q * 100) + '%' : 'Da scaricare (facoltativo)')]);
    let cache = false;
    try { cache = !!(await caches.match('./punti.js', { ignoreSearch: true })); } catch (e) { /* ignorato */ }
    righe.push([cache ? 2 : 0, 'App pronta senza rete', cache ? 'Sì' : 'No: riaprila con la rete']);
    let gps = 'prompt';
    try { gps = (await navigator.permissions.query({ name: 'geolocation' })).state; } catch (e) { /* ignorato */ }
    righe.push([gps === 'granted' ? 2 : (gps === 'denied' ? 0 : 1), 'Permesso posizione', { granted: 'Concesso', denied: 'Negato', prompt: 'Verrà chiesto' }[gps]]);
    const p = await Archivio.persistente();
    righe.push([p ? 2 : 1, 'Dati protetti da Android', p ? 'Sì' : 'No']);
    if (navigator.getBattery) {
      try {
        const b = await navigator.getBattery(), l = Math.round(b.level * 100);
        righe.push([l >= 60 || b.charging ? 2 : (l >= 30 ? 1 : 0), 'Batteria', l + '%']);
      } catch (e) { /* ignorato */ }
    }
    if (dir !== this.scelta.dir) return;
    const box = $('p-controllo');
    box.innerHTML = '';
    righe.forEach((r) => {
      const d = document.createElement('div'), t = document.createElement('dt'), s = document.createElement('dd');
      t.textContent = r[1]; s.textContent = r[2]; s.className = ['c-err', 'c-att', 'si'][r[0]];
      d.append(t, s); box.appendChild(d);
    });
    const min = Math.min(...righe.map((r) => r[0]));
    const e = $('p-esito');
    e.textContent = ['Non sei pronto: sistema le voci in rosso', 'Puoi volare: controlla le voci in arancione', 'Tutto pronto'][min];
    e.className = 'stato-pos ' + ['perso', 'attesa', 'reale'][min];
  },

  async parti(sim) {
    if (Volo.v && Volo.v.stato !== 'atterrato' && !confirm('C\'è già un volo in corso. Lo chiudo e ne apro uno nuovo?')) return;
    if (Volo.v) Volo.chiudi();
    const s = this.scelta;
    if (sim) {
      Motore.imposta('sim');
      Sim.senzaSegnale = false;
      Sim.moltiplicatore = 30;
      Sim.scegliDirezione(s.dir);
    } else {
      Motore.imposta('gps');
      GPS.avvia();
    }
    await Volo.prepara({ dir: s.dir, lato: s.lato, numero: (s.numero || '').trim().toUpperCase(), orario: s.orario || '', sim });
    if (sim) Sim.avvia();
    salvaImpostazioni();
    Vista.nuovoVolo();
    location.hash = '#vista';
  },

  // --- Voli fatti ---
  async mostraVoli() {
    const box = $('elenco-voli');
    let voli = [];
    try { voli = (await ArchivioVoli.tutti()).sort((a, b) => b.id - a.id); } catch (e) { /* ignorato */ }
    box.innerHTML = '';
    if (!voli.length) box.innerHTML = '<p class="scheda nota">Ancora nessun volo registrato.</p>';
    voli.forEach((v) => {
      const [da, a] = v.dir.split('-').map((c) => AEROPORTI[c].nome);
      const el = document.createElement('div');
      el.className = 'scheda';
      const righe = [
        ['Data', dataOra(v.decollo || v.id)],
        ['Durata', v.fine && v.decollo ? durataTesto((v.fine - v.decollo) / 1000) : 'non concluso'],
        ['Percorsi', num(Math.round(v.metri / 1000)) + ' km'],
        ['Velocità massima', num(Math.round(v.vMax * 3.6)) + ' km/h'],
        ['Quota massima', num(Math.round(v.qMax)) + ' m'],
        ['Tempo senza GPS', v.stimato > 59 ? durataTesto(v.stimato) : 'meno di 1 min']
      ];
      el.innerHTML = '<h2></h2><dl class="righe">' + righe.map((r) => '<div><dt>' + r[0] + '</dt><dd>' + r[1] + '</dd></div>').join('') +
        '</dl><div class="griglia-2 senza-margine"><button type="button" class="tasto-azione secondario">Esporta traccia</button>' +
        '<button type="button" class="tasto-azione secondario">Elimina</button></div>';
      el.querySelector('h2').textContent = da + ' → ' + a + (v.numero ? ' · ' + v.numero : '') + (v.sim ? ' · simulato' : '');
      const [esp, eli] = el.querySelectorAll('button');
      esp.addEventListener('click', () => this.esporta(v));
      eli.addEventListener('click', async () => {
        if (eli.dataset.ok) { await ArchivioVoli.elimina(v.id); this.mostraVoli(); return; }
        eli.dataset.ok = '1'; eli.textContent = 'Tocca ancora';
        setTimeout(() => { delete eli.dataset.ok; eli.textContent = 'Elimina'; }, 4000);
      });
      box.appendChild(el);
    });
  },

  // Traccia in formato GPX (si apre con Google Earth e con le app di mappe)
  esporta(v) {
    const x = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="FlyEye" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>' +
      v.dir + '</name><trkseg>\n' + v.traccia.map((r) => '<trkpt lat="' + r[1] + '" lon="' + r[2] + '">' +
      (r[3] == null ? '' : '<ele>' + r[3] + '</ele>') + '<time>' + new Date(r[0]).toISOString() + '</time></trkpt>').join('\n') +
      '\n</trkseg></trk></gpx>';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([x], { type: 'application/gpx+xml' }));
    a.download = 'flyeye-' + v.dir + '-' + new Date(v.id).toISOString().slice(0, 10) + '.gpx';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }
};
