// FlyEye — app.js (GPS, strumenti, simulatore, schermata Scarica tratta, navigazione)
// Altri file, caricati prima: archivio.js (dati offline), mappa.js (mappa), punti.js (luoghi),
// volo.js (volo in corso, stima, tracce), vista.js (viste a tutto schermo).
'use strict';

const VERSIONE = '1.0.0'; // deve coincidere con VERSIONE in sw.js

const $ = (id) => document.getElementById(id);

/* =====================================================================
   GEOGRAFIA (calcoli sulla sfera terrestre)
   ===================================================================== */
const R_TERRA = 6371008.8; // metri
const rad = (g) => g * Math.PI / 180;
const deg = (r) => r * 180 / Math.PI;

// Distanza in metri tra due punti {lat, lon}
function distanza(a, b) {
  const f1 = rad(a.lat), f2 = rad(b.lat);
  const df = f2 - f1, dl = rad(b.lon - a.lon);
  const h = Math.sin(df / 2) ** 2 + Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) ** 2;
  return 2 * R_TERRA * Math.asin(Math.min(1, Math.sqrt(h)));
}

// Direzione iniziale da a verso b, in gradi 0–360 (0 = nord)
function rotta(a, b) {
  const f1 = rad(a.lat), f2 = rad(b.lat), dl = rad(b.lon - a.lon);
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

// Punto sulla rotta più breve (ortodromia) da a a b; fr da 0 a 1
function puntoIntermedio(a, b, fr) {
  const d = distanza(a, b) / R_TERRA;
  if (d === 0) return { lat: a.lat, lon: a.lon };
  const A = Math.sin((1 - fr) * d) / Math.sin(d);
  const B = Math.sin(fr * d) / Math.sin(d);
  const f1 = rad(a.lat), l1 = rad(a.lon), f2 = rad(b.lat), l2 = rad(b.lon);
  const x = A * Math.cos(f1) * Math.cos(l1) + B * Math.cos(f2) * Math.cos(l2);
  const y = A * Math.cos(f1) * Math.sin(l1) + B * Math.cos(f2) * Math.sin(l2);
  const z = A * Math.sin(f1) + B * Math.sin(f2);
  return { lat: deg(Math.atan2(z, Math.hypot(x, y))), lon: deg(Math.atan2(y, x)) };
}

// Punto raggiunto partendo da a, in direzione dir (gradi), per metri
function puntoDa(a, dir, metri) {
  const d = metri / R_TERRA, t = rad(dir), f1 = rad(a.lat), l1 = rad(a.lon);
  const f2 = Math.asin(Math.sin(f1) * Math.cos(d) + Math.cos(f1) * Math.sin(d) * Math.cos(t));
  const l2 = l1 + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(f1),
                             Math.cos(d) - Math.sin(f1) * Math.sin(f2));
  return { lat: deg(f2), lon: ((deg(l2) + 540) % 360) - 180 };
}

function cardinale(g) {
  const nomi = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
  return nomi[Math.round(g / 45) % 8];
}

/* =====================================================================
   AEROPORTI E TRATTE
   Per aggiungere una tratta: aggiungere gli aeroporti mancanti qui sotto
   e una riga in TRATTE. Ogni tratta vale nei due sensi.
   ===================================================================== */
const AEROPORTI = {
  CTA: { nome: 'Catania', lat: 37.4668, lon: 15.0664, quota: 12 },
  PMO: { nome: 'Palermo', lat: 38.1760, lon: 13.0910, quota: 20 },
  VRN: { nome: 'Verona',  lat: 45.3957, lon: 10.8885, quota: 73 }
};

const TRATTE = [
  { a: 'CTA', b: 'VRN' },
  { a: 'PMO', b: 'VRN' }
];

// Tutti i sensi di volo: CTA-VRN, VRN-CTA, PMO-VRN, VRN-PMO
function direzioniVolo() {
  return TRATTE.flatMap((t) => [
    { id: t.a + '-' + t.b, da: t.a, a: t.b },
    { id: t.b + '-' + t.a, da: t.b, a: t.a }
  ]);
}

// Zone da scaricare, una per tratta (definite in archivio.js)
const ZONE_TRATTE = TRATTE.map((t) => zonaTratta(t, AEROPORTI));
const ZONE_RILIEVO = TRATTE.map((t) => zonaRilievo(t, AEROPORTI));
const ZONE_SCARICO = TRATTE.flatMap((t, i) => [ZONE_TRATTE[i], ZONE_RILIEVO[i]]);

/* =====================================================================
   MOTORE POSIZIONE
   Unica fonte da cui leggono tutte le viste (strumenti ora, mappa dopo).
   Riceve i dati dal GPS vero o dal simulatore.
   Dato: { lat, lon, quota, velocita (m/s), direzione (gradi), precisione (m),
           precisioneQuota, ricevuto (ms), origine: 'gps'|'sim',
           velocitaCalcolata, direzioneCalcolata }
   ===================================================================== */
const SOGLIA_VECCHIO = 5000;  // ms: oltre, l'età del dato diventa arancione
const SOGLIA_PERSO = 15000;   // ms: oltre, il GPS è considerato PERSO

const Motore = {
  sorgente: null,      // 'gps' | 'sim'
  dato: null,          // ultimo dato ricevuto
  errore: null,        // { tipo, testo }
  imprecisi: 0,        // posizioni scartate perché troppo imprecise
  inizioAttesa: 0,     // quando è iniziata l'attesa del primo dato GPS
  ascoltatori: [],

  iscriviti(fn) { this.ascoltatori.push(fn); },
  avvisa() { this.ascoltatori.forEach((fn) => fn(this.dato, this.stato())); },

  ricevi(dato) {
    dato.t = dato.t || dato.ricevuto; // ora del volo (col simulatore è quella simulata)
    this.dato = dato;
    Volo.ricevi(dato);
    if (this.errore && this.errore.tipo !== 'negato') this.errore = null;
    this.avvisa();
  },

  segnalaErrore(tipo, testo) {
    this.errore = { tipo, testo };
    this.avvisa();
  },

  imposta(sorgente) {
    if (sorgente === this.sorgente) return;
    if (this.sorgente === 'gps') GPS.ferma();
    if (this.sorgente === 'sim') Sim.pausa();
    this.sorgente = sorgente;
    this.dato = null;
    this.errore = null;
    if (sorgente === 'sim') {
      if (!Sim.st) Sim.prepara(); else Sim.emetti();
    }
    this.avvisa();
  },

  // SPENTO, IN ATTESA, REALE, PERSO, NEGATO, SIMULATO, PAUSA, ARRIVATO
  stato() {
    if (this.sorgente === 'sim') {
      if (!Sim.st) return 'SPENTO';
      if (Sim.timer) return 'SIMULATO';
      return Sim.st.fase === 'arrivato' ? 'ARRIVATO' : 'PAUSA';
    }
    if (this.sorgente === 'gps') {
      if (this.errore && this.errore.tipo === 'negato') return 'NEGATO';
      if (!GPS.attivo()) return 'SPENTO';
      if (!this.dato) return 'IN ATTESA';
      return (Date.now() - this.dato.ricevuto) > SOGLIA_PERSO ? 'PERSO' : 'REALE';
    }
    return 'SPENTO';
  }
};

/* =====================================================================
   GPS VERO
   ===================================================================== */
const GPS = {
  id: null,
  prec: null,   // dato precedente
  rif: null,    // ultimo punto usato per calcolare la direzione

  attivo() { return this.id !== null; },

  avvia() {
    if (!('geolocation' in navigator)) {
      Motore.segnalaErrore('assente', 'Questo browser non dà accesso alla posizione.');
      return;
    }
    if (this.id !== null) return;
    this.prec = null;
    this.rif = null;
    Motore.dato = null;
    Motore.errore = null;
    Motore.inizioAttesa = Date.now();
    this.id = navigator.geolocation.watchPosition(
      (p) => this.posizione(p),
      (e) => this.errore(e),
      { enableHighAccuracy: true, maximumAge: 0 }
    );
    Motore.avvisa();
  },

  riavvia() {
    navigator.geolocation.clearWatch(this.id);
    this.id = navigator.geolocation.watchPosition(
      (p) => this.posizione(p), (e) => this.errore(e), { enableHighAccuracy: true, maximumAge: 0 });
  },

  ferma() {
    if (this.id !== null) navigator.geolocation.clearWatch(this.id);
    this.id = null;
    Motore.avvisa();
  },

  posizione(p) {
    if (Motore.sorgente !== 'gps') return;
    const c = p.coords;
    const ora = Date.now();
    // Posizioni ricavate da reti o antenne, sbagliate di chilometri: in volo confondono
    if (c.accuracy > 3000) { Motore.imprecisi++; return; }
    const d = {
      lat: c.latitude,
      lon: c.longitude,
      quota: (c.altitude === null || isNaN(c.altitude)) ? null : c.altitude,
      precisione: c.accuracy,
      precisioneQuota: c.altitudeAccuracy ?? null,
      velocita: null,
      direzione: null,
      ricevuto: ora,
      origine: 'gps',
      velocitaCalcolata: false,
      direzioneCalcolata: false
    };
    const prec = this.prec;

    // Velocità: dal GPS; se manca, calcolata dallo spostamento
    if (c.speed !== null && !isNaN(c.speed)) {
      d.velocita = c.speed;
    } else if (prec) {
      const dt = (ora - prec.ricevuto) / 1000;
      if (dt >= 0.5 && dt <= 30) {
        d.velocita = distanza(prec, d) / dt;
        d.velocitaCalcolata = true;
      }
    }

    // Direzione: dal GPS se in movimento; altrimenti calcolata
    // quando ci si è spostati di almeno 25 m; da fermi resta l'ultima
    const inMoto = (d.velocita ?? 0) > 1;
    if (c.heading !== null && !isNaN(c.heading) && inMoto) {
      d.direzione = c.heading;
      this.rif = d;
    } else if (this.rif && inMoto && distanza(this.rif, d) > 25) {
      d.direzione = rotta(this.rif, d);
      d.direzioneCalcolata = true;
      this.rif = d;
    } else {
      if (!this.rif) this.rif = d;
      if (prec) {
        d.direzione = prec.direzione;
        d.direzioneCalcolata = prec.direzioneCalcolata;
      }
    }

    this.prec = d;
    Motore.ricevi(d);
  },

  errore(e) {
    if (e.code === 1) {
      this.ferma();
      Motore.segnalaErrore('negato',
        'Permesso posizione negato. In Chrome: ⋮ → Impostazioni → Impostazioni sito → ' +
        'Posizione → consenti pablobongo.github.io. Poi premi di nuovo Avvia GPS.');
    } else if (e.code === 2) {
      Motore.segnalaErrore('non-disponibile',
        'Posizione non disponibile: controlla che la Posizione del telefono sia attiva.');
    }
    // code 3 (timeout) non si verifica: non è impostato alcun timeout
  }
};

/* =====================================================================
   SIMULATORE
   Volo finto lungo la rotta più breve tra i due aeroporti, con fasi
   realistiche. Valori indicativi, non presi da voli veri.
   ===================================================================== */
const SIM = {
  vRullaggio: 6,          // m/s (≈22 km/h)
  tRullaggio: 240,        // s di rullaggio in partenza
  accDecollo: 2.0,        // m/s² in corsa di decollo
  vRotazione: 80,         // m/s (≈290 km/h) stacco da terra
  vSalita: 11,            // m/s di salita (≈17 min fino in crociera)
  quotaCrociera: 11000,   // m
  vCrociera: 230,         // m/s (≈830 km/h)
  pendenzaDiscesa: 18,    // metri in orizzontale per ogni metro di discesa
  vAvvicinamento: 72,     // m/s (≈260 km/h) all'atterraggio
  decAtterraggio: 1.8,    // m/s² in frenata
  tRullaggioArrivo: 180   // s di rullaggio all'arrivo
};

const MOLTIPLICATORI = [1, 10, 30, 60];

const NOMI_FASE = {
  'rullaggio': 'Rullaggio',
  'decollo': 'Decollo',
  'salita': 'Salita',
  'crociera': 'Crociera',
  'discesa': 'Discesa',
  'atterraggio': 'Atterraggio',
  'rullaggio-arrivo': 'Rullaggio all\'arrivo',
  'arrivato': 'Arrivato'
};

const Sim = {
  direzione: 'CTA-VRN',
  moltiplicatore: 10,
  timer: null,
  st: null,
  senzaSegnale: false,   // simula la perdita del GPS (punto 7)
  inizio: 0,             // ora (ms) in cui comincia il volo simulato
  ultimoTick: 0,

  // Ora simulata: scorre in modo continuo anche tra un dato e l'altro
  ora() {
    const extra = this.timer ? Math.min(1500, Date.now() - this.ultimoTick) * this.moltiplicatore : 0;
    return this.inizio + this.st.tSim * 1000 + extra;
  },

  prepara() {
    const [da, a] = this.direzione.split('-');
    const A = AEROPORTI[da], B = AEROPORTI[a];
    const D = distanza(A, B);
    this.inizio = Date.now();
    this.st = {
      A, B, D,
      dirFinale: rotta(puntoIntermedio(A, B, 0.999), B),
      s: 0,              // metri percorsi
      quota: A.quota,
      v: 0,
      fase: 'rullaggio',
      tFase: 0,
      tSim: 0            // secondi di volo simulato
    };
    this.emetti();
  },

  scegliDirezione(id) {
    const eraInCorso = !!this.timer;
    this.pausa();
    this.direzione = id;
    this.prepara();
    if (eraInCorso) this.avvia();
  },

  avvia() {
    if (this.timer) return;
    if (!this.st || this.st.fase === 'arrivato') this.prepara();
    this.ultimoTick = Date.now();
    this.timer = setInterval(() => this.tick(), 1000);
    Motore.avvisa();
  },

  pausa() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    Motore.avvisa();
  },

  ricomincia() {
    this.pausa();
    this.prepara();
  },

  tick() {
    this.ultimoTick = Date.now();
    for (let i = 0; i < this.moltiplicatore; i++) {
      this.passo(1);
      if (this.st.fase === 'arrivato') break;
    }
    if (this.st.fase === 'arrivato') {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.emetti();
  },

  cambia(fase) { this.st.fase = fase; this.st.tFase = 0; },

  // Avanza la simulazione di dt secondi
  passo(dt) {
    const st = this.st, P = SIM;

    switch (st.fase) {
      case 'rullaggio':
        st.v = P.vRullaggio;
        st.tFase += dt;
        if (st.tFase >= P.tRullaggio) this.cambia('decollo');
        break;
      case 'decollo':
        st.v = Math.min(P.vRotazione, st.v + P.accDecollo * dt);
        if (st.v >= P.vRotazione) this.cambia('salita');
        break;
      case 'salita': {
        st.quota = Math.min(P.quotaCrociera, st.quota + P.vSalita * dt);
        const fr = (st.quota - st.A.quota) / (P.quotaCrociera - st.A.quota);
        st.v = P.vRotazione + (P.vCrociera - P.vRotazione) * fr;
        if (st.quota >= P.quotaCrociera) this.cambia('crociera');
        break;
      }
      case 'crociera':
        st.v = P.vCrociera;
        break;
      case 'atterraggio':
        st.v = Math.max(P.vRullaggio, st.v - P.decAtterraggio * dt);
        if (st.v <= P.vRullaggio) this.cambia('rullaggio-arrivo');
        break;
      case 'rullaggio-arrivo':
        st.v = P.vRullaggio;
        st.tFase += dt;
        if (st.tFase >= P.tRullaggioArrivo) { st.v = 0; this.cambia('arrivato'); }
        break;
      case 'arrivato':
        st.v = 0;
        break;
    }

    st.s += st.v * dt;
    st.tSim += dt;

    // Discesa: quota massima consentita per arrivare all'aeroporto
    const restante = st.D - st.s;
    const quotaProfilo = st.B.quota + Math.max(0, restante / P.pendenzaDiscesa);
    if ((st.fase === 'salita' || st.fase === 'crociera') && quotaProfilo < st.quota) {
      this.cambia('discesa');
    }
    if (st.fase === 'discesa') {
      st.quota = Math.min(st.quota, quotaProfilo);
      const fr = (st.quota - st.B.quota) / (P.quotaCrociera - st.B.quota);
      st.v = P.vAvvicinamento + (P.vCrociera - P.vAvvicinamento) * Math.max(0, fr);
      if (restante <= 0) {
        st.quota = st.B.quota;
        this.cambia('atterraggio');
      }
    }
  },

  posizione() {
    const st = this.st;
    if (st.s <= st.D) return puntoIntermedio(st.A, st.B, st.s / st.D);
    return puntoDa(st.B, st.dirFinale, st.s - st.D);
  },

  emetti() {
    if (Motore.sorgente !== 'sim' || !this.st || (this.senzaSegnale && this.st.tSim > 0)) return;
    const st = this.st;
    const p = this.posizione();
    const dir = (st.D - st.s) > 200 ? rotta(p, st.B) : st.dirFinale;
    Motore.ricevi({
      lat: p.lat,
      lon: p.lon,
      quota: st.quota,
      velocita: st.v,
      direzione: dir,
      precisione: 5,
      precisioneQuota: 10,
      ricevuto: Date.now(),
      t: this.inizio + st.tSim * 1000,
      origine: 'sim',
      velocitaCalcolata: false,
      direzioneCalcolata: false
    });
  }
};

/* =====================================================================
   SCHERMO SEMPRE ACCESO (Wake Lock)
   Attivo nella schermata Volo e durante un download di mappe.
   ===================================================================== */
const Schermo = {
  lock: null,
  voluto: false,
  erroreRichiesta: false,

  attiva() { this.voluto = true; this.richiedi(); },

  async richiedi() {
    if (!('wakeLock' in navigator)) { this.mostra(); return; }
    if (this.lock || !this.voluto || document.visibilityState !== 'visible') return;
    try {
      this.lock = await navigator.wakeLock.request('screen');
      this.erroreRichiesta = false;
      this.lock.addEventListener('release', () => { this.lock = null; this.mostra(); });
    } catch (e) {
      this.lock = null;
      this.erroreRichiesta = true;
    }
    this.mostra();
  },

  disattiva() {
    this.voluto = false;
    if (this.lock) this.lock.release().catch(() => {});
    this.lock = null;
    this.mostra();
  },

  mostra() {
    const el = $('wake');
    if (!el) return;
    if (!('wakeLock' in navigator)) el.textContent = 'Schermo sempre acceso: non supportato';
    else if (this.lock) el.textContent = 'Schermo sempre acceso: sì';
    else if (this.erroreRichiesta) el.textContent = 'Schermo sempre acceso: no (risparmio energetico attivo?)';
    else el.textContent = 'Schermo sempre acceso: no';
  }
};

let nascostaDa = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    nascostaDa = Date.now();
    Volo.memorizza(true); // l'app potrebbe essere chiusa da Android: salva la traccia
    return;
  }
  if (Schermo.voluto) Schermo.richiedi();
  // Dopo una pausa Chrome può non riprendere da solo gli aggiornamenti del GPS
  if (GPS.attivo() && nascostaDa && Date.now() - nascostaDa > 10000) GPS.riavvia();
});

// Decide se lo schermo deve restare acceso (schermata Volo o download in corso)
function aggiornaSchermoAcceso() {
  const nome = location.hash.replace('#', '') || 'home';
  const inVolo = Volo.v && Volo.v.stato !== 'atterrato';
  if (nome === 'volo' || nome === 'vista' || inVolo || Scaricatore.inCorso) Schermo.attiva(); else Schermo.disattiva();
}

/* =====================================================================
   IMPOSTAZIONI SALVATE (scelta sorgente, tratta, velocità simulatore)
   ===================================================================== */
const CHIAVE_IMPOSTAZIONI = 'flyeye-impostazioni';

function leggiImpostazioni() {
  try { return JSON.parse(localStorage.getItem(CHIAVE_IMPOSTAZIONI)) || {}; }
  catch (e) { return {}; }
}

function salvaImpostazioni() {
  try {
    localStorage.setItem(CHIAVE_IMPOSTAZIONI, JSON.stringify({
      vista: leggiImpostazioni().vista,
      sorgente: Motore.sorgente,
      direzione: Sim.direzione,
      moltiplicatore: Sim.moltiplicatore
    }));
  } catch (e) { /* spazio non disponibile: si ignora */ }
}

/* =====================================================================
   FORMATI
   ===================================================================== */
const num = (n) => n.toLocaleString('it-IT');

function durata(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const due = (x) => String(x).padStart(2, '0');
  return h > 0 ? h + ':' + due(m) + ':' + due(s) : m + ':' + due(s);
}

// Durata a parole, arrotondata: "circa 45 min", "circa 1 h 40 min"
function durataTesto(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return min + ' min';
  const h = Math.floor(min / 60), m = min % 60;
  return h + ' h' + (m ? ' ' + m + ' min' : '');
}

function coordinate(d) {
  const lat = Math.abs(d.lat).toFixed(5) + '° ' + (d.lat >= 0 ? 'N' : 'S');
  const lon = Math.abs(d.lon).toFixed(5) + '° ' + (d.lon >= 0 ? 'E' : 'O');
  return lat + '   ' + lon;
}

// Byte in testo leggibile: "12,3 MB", "1,4 GB"
function peso(byte) {
  if (byte === null || byte === undefined || isNaN(byte)) return 'n.d.';
  const mb = byte / 1024 / 1024;
  if (mb >= 1024) return (mb / 1024).toLocaleString('it-IT', { maximumFractionDigits: 1 }) + ' GB';
  return mb.toLocaleString('it-IT', { maximumFractionDigits: 1 }) + ' MB';
}

function dataOra(ms) {
  if (!ms) return '–';
  return new Date(ms).toLocaleString('it-IT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

/* =====================================================================
   SCHERMATA VOLO
   ===================================================================== */
const STATI = {
  'SPENTO':    ['SPENTO', 'spento'],
  'IN ATTESA': ['IN ATTESA', 'attesa'],
  'REALE':     ['REALE', 'reale'],
  'PERSO':     ['PERSO', 'perso'],
  'NEGATO':    ['GPS NEGATO', 'perso'],
  'SIMULATO':  ['SIMULATO', 'simulato'],
  'PAUSA':     ['SIMULATORE IN PAUSA', 'pausa'],
  'ARRIVATO':  ['SIMULATORE: ARRIVATO', 'pausa']
};

function etichetta(id, testo, classe) {
  const e = $(id);
  e.textContent = testo;
  e.className = 'orig ' + (classe || '');
}

function aggiornaStrumenti() {
  const stato = Motore.stato();
  const d = Motore.dato;
  const ora = Date.now();

  // Indicatore di stato
  const [testo, classe] = STATI[stato];
  $('stato-pos').textContent = stato === 'IN ATTESA'
    ? testo + ' · ' + durata((ora - Motore.inizioAttesa) / 1000)
    : testo;
  $('stato-pos').className = 'stato-pos ' + classe;

  // Messaggio sotto l'indicatore
  let msg = Motore.errore ? Motore.errore.testo : '';
  if (!msg && stato === 'IN ATTESA' && ora - Motore.inizioAttesa > 60000) {
    msg = 'Nessun segnale finora: avvicinati al finestrino o all\'aperto. ' +
          'Senza rete il primo aggancio può richiedere alcuni minuti.';
  }
  if (!msg && stato === 'PERSO') {
    msg = 'Segnale GPS perso: i valori mostrati sono gli ultimi ricevuti.';
  }
  $('msg-pos').textContent = msg;

  $('strumenti').classList.toggle('vecchio', stato === 'PERSO');

  const o = d ? (d.origine === 'sim' ? ['SIM', 'sim'] : ['GPS', 'gps']) : ['', ''];

  // Velocità
  if (d && d.velocita !== null) {
    $('s-vel').textContent = num(Math.round(d.velocita * 3.6));
    etichetta('o-vel', d.velocitaCalcolata ? 'GPS calc.' : o[0], o[1]);
  } else { $('s-vel').textContent = '—'; etichetta('o-vel', ''); }

  // Quota
  if (d && d.quota !== null) {
    $('s-quota').textContent = num(Math.round(d.quota));
    etichetta('o-quota', o[0], o[1]);
  } else { $('s-quota').textContent = '—'; etichetta('o-quota', ''); }

  // Direzione
  if (d && d.direzione !== null) {
    const g = Math.round(d.direzione) % 360;
    $('s-dir').textContent = String(g).padStart(3, '0') + '°';
    $('s-dir-card').textContent = cardinale(g);
    etichetta('o-dir', d.direzioneCalcolata ? 'GPS calc.' : o[0], o[1]);
  } else {
    $('s-dir').textContent = '—';
    $('s-dir-card').textContent = '';
    etichetta('o-dir', '');
  }

  // Precisione
  const ep = $('s-prec');
  if (d) {
    ep.textContent = '± ' + num(Math.round(d.precisione));
    ep.className = d.precisione <= 20 ? 'c-ok' : (d.precisione <= 100 ? 'c-att' : 'c-err');
    etichetta('o-prec', o[0], o[1]);
  } else { ep.textContent = '—'; ep.className = ''; etichetta('o-prec', ''); }

  // Coordinate
  if (d) { $('s-coord').textContent = coordinate(d); etichetta('o-coord', o[0], o[1]); }
  else { $('s-coord').textContent = '—'; etichetta('o-coord', ''); }

  // Età dell'ultimo dato
  const ee = $('s-eta');
  if (d) {
    const eta = ora - d.ricevuto;
    const sec = Math.floor(eta / 1000);
    ee.textContent = sec < 1 ? 'adesso' : (sec < 60 ? sec + ' s fa' : durata(sec) + ' fa');
    const ferma = d.origine === 'sim' && !Sim.timer; // simulatore in pausa: non è un problema
    ee.className = ferma ? '' : (eta <= SOGLIA_VECCHIO ? 'c-ok' : (eta <= SOGLIA_PERSO ? 'c-att' : 'c-err'));
  } else { ee.textContent = '—'; ee.className = ''; }

  // Pannelli e tasti
  const sim = Motore.sorgente === 'sim';
  $('btn-src-gps').classList.toggle('attivo', !sim);
  $('btn-src-sim').classList.toggle('attivo', sim);
  $('pannello-gps').hidden = sim;
  $('pannello-sim').hidden = !sim;

  const bg = $('btn-gps');
  bg.textContent = GPS.attivo() ? 'Ferma GPS' : 'Avvia GPS';
  bg.classList.toggle('ferma', GPS.attivo());

  if (sim) aggiornaPannelloSim();
}

function aggiornaPannelloSim() {
  const st = Sim.st;
  if (!st) return;
  $('sim-fase').textContent = NOMI_FASE[st.fase];
  $('sim-dist').textContent =
    num(Math.round(Math.min(st.s, st.D) / 1000)) + ' / ' + num(Math.round(st.D / 1000)) + ' km';
  $('sim-tempo').textContent = durata(st.tSim);
  $('sim-barra').style.width = (100 * Math.min(1, st.s / st.D)).toFixed(1) + '%';

  const play = $('btn-sim-play');
  if (Sim.timer) play.textContent = 'Pausa';
  else if (st.fase === 'arrivato') play.textContent = 'Rifai il volo';
  else play.textContent = st.tSim > 0 ? 'Riprendi' : 'Avvia';

  document.querySelectorAll('#sim-tratte .scelta').forEach((b) =>
    b.classList.toggle('attivo', b.dataset.dir === Sim.direzione));
  document.querySelectorAll('#sim-vel .scelta').forEach((b) =>
    b.classList.toggle('attivo', Number(b.dataset.molt) === Sim.moltiplicatore));
}

function preparaSchermataVolo() {
  // Tasti delle tratte simulate
  direzioniVolo().forEach((d) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'scelta';
    b.dataset.dir = d.id;
    b.textContent = AEROPORTI[d.da].nome + ' → ' + AEROPORTI[d.a].nome;
    b.addEventListener('click', () => {
      Sim.scegliDirezione(d.id);
      salvaImpostazioni();
      aggiornaStrumenti();
    });
    $('sim-tratte').appendChild(b);
  });

  // Tasti della velocità del simulatore
  MOLTIPLICATORI.forEach((m) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'scelta';
    b.dataset.molt = m;
    b.textContent = m + 'x';
    b.addEventListener('click', () => {
      Sim.moltiplicatore = m;
      salvaImpostazioni();
      aggiornaStrumenti();
    });
    $('sim-vel').appendChild(b);
  });

  $('btn-src-gps').addEventListener('click', () => { Motore.imposta('gps'); salvaImpostazioni(); });
  $('btn-src-sim').addEventListener('click', () => { Motore.imposta('sim'); salvaImpostazioni(); });

  $('btn-gps').addEventListener('click', () => {
    if (GPS.attivo()) GPS.ferma(); else GPS.avvia();
  });

  $('btn-sim-play').addEventListener('click', () => {
    if (Sim.timer) Sim.pausa(); else Sim.avvia();
  });
  $('btn-sim-reset').addEventListener('click', () => Sim.ricomincia());

  // Ripristina le scelte dell'ultima volta (il GPS non parte da solo)
  const imp = leggiImpostazioni();
  if (direzioniVolo().some((d) => d.id === imp.direzione)) Sim.direzione = imp.direzione;
  if (MOLTIPLICATORI.includes(imp.moltiplicatore)) Sim.moltiplicatore = imp.moltiplicatore;

  Motore.iscriviti(aggiornaStrumenti);
  Motore.iscriviti((d) => MappaTratte.aggiornaAereo(d));
  Motore.imposta(imp.sorgente === 'sim' ? 'sim' : 'gps');

  // Aggiorna ogni secondo l'età del dato e lo stato (REALE → PERSO)
  setInterval(aggiornaStrumenti, 1000);
}

/* =====================================================================
   SCHERMATA SCARICA TRATTA (punto 4)
   Una scheda per tratta: stato, tile, peso, data, download con
   stima e conferma, pausa/ripresa, eliminazione con doppio tocco.
   ===================================================================== */
const UIScarica = {
  schede: {},            // id zona → elementi della scheda
  confermaElimina: { id: null, ora: 0 },
  ultimoDisegno: 0,

  prepara() {
    $('fonte-sat').textContent = FONTI[FONTE_SAT].nome;
    ZONE_SCARICO.forEach((z) => $('elenco-tratte').appendChild(this.creaScheda(z)));

    // Tasti per centrare la mappa sulle tratte
    ZONE_TRATTE.forEach((z) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'scelta';
      b.textContent = z.nome;
      b.addEventListener('click', () => MappaTratte.centra(z));
      $('mappa-scelte').appendChild(b);
    });

    $('btn-mappa-segui').addEventListener('click', () => {
      const si = !MappaTratte.segui;
      if (si && !Motore.dato) avviso('Nessuna posizione: avvia il simulatore o il GPS nella schermata Volo');
      MappaTratte.impostaSegui(si);
    });

    $('btn-persist').addEventListener('click', async () => {
      const ok = await Archivio.chiediPersistenza();
      avviso(ok ? 'Dati protetti dalla pulizia automatica' :
        'Chrome non ha concesso la protezione: installa l\'app dalla schermata Home e riprova');
      this.aggiornaArchivio();
    });

    Scaricatore.iscriviti(() => this.disegnaDownload(false));
  },

  creaScheda(z) {
    const el = document.createElement('div');
    el.className = 'scheda tratta';
    const km = Math.round(distanza(z.a, z.b) / 1000);
    el.innerHTML =
      '<h2></h2>' +
      '<p class="nota">' + num(km) + ' km in linea d\'aria · ' + (z.fonte === FONTE_DEM ? 'per le viste 3D e finestrino' : 'valida nei due sensi') + '</p>' +
      '<dl class="righe">' +
        '<div><dt>Stato</dt><dd data-r="stato">–</dd></div>' +
        '<div><dt>Tile</dt><dd data-r="tile">–</dd></div>' +
        '<div><dt>Peso</dt><dd data-r="mb">–</dd></div>' +
        '<div><dt>Aggiornata</dt><dd data-r="data">–</dd></div>' +
      '</dl>' +
      '<div class="barra-avanz"><div data-r="barra"></div></div>' +
      '<p class="nota" data-r="info"></p>' +
      '<p class="msg-pos" data-r="msg"></p>' +
      '<div class="stima" data-r="stima" hidden>' +
        '<p data-r="stima-testo"></p>' +
        '<div class="griglia-2">' +
          '<button type="button" class="tasto-azione" data-r="conferma">Conferma</button>' +
          '<button type="button" class="tasto-azione secondario" data-r="annulla">Annulla</button>' +
        '</div>' +
      '</div>' +
      '<div class="griglia-2 senza-margine">' +
        '<button type="button" class="tasto-azione" data-r="scarica">Scarica</button>' +
        '<button type="button" class="tasto-azione secondario" data-r="elimina">Elimina</button>' +
      '</div>';
    el.querySelector('h2').textContent = z.nome;
    const r = {};
    el.querySelectorAll('[data-r]').forEach((n) => { r[n.dataset.r] = n; });
    r.el = el;
    this.schede[z.id] = r;

    r.scarica.addEventListener('click', () => this.premiScarica(z));
    r.conferma.addEventListener('click', () => { r.stima.hidden = true; Scaricatore.avvia(z); });
    r.annulla.addEventListener('click', () => { r.stima.hidden = true; });
    r.elimina.addEventListener('click', () => this.premiElimina(z.id, r.elimina));
    return el;
  },

  mostra() {
    this.aggiornaArchivio();
    this.disegnaTutto();
    // La mappa va creata quando la schermata è visibile (serve la dimensione)
    requestAnimationFrame(() => {
      MappaTratte.mostra(ZONE_TRATTE);
      MappaTratte.aggiornaAereo(Motore.dato);
    });
  },

  async premiScarica(z) {
    if (Scaricatore.inCorso) {
      if (Scaricatore.zona && Scaricatore.zona.id === z.id) Scaricatore.pausa();
      else avviso('C\'è già un download in corso: aspetta che finisca o mettilo in pausa');
      return;
    }
    const r = this.schede[z.id];
    try {
      const s = await Scaricatore.stima(z);
      const rec = await Archivio.leggiZona(z.id);
      const completa = rec && rec.stato === 'completa' && rec.totale === s.totale;
      if (s.mancanti === 0) {
        if (completa) { avviso('Tratta già completa: nulla da scaricare'); return; }
        // Tutte le immagini sono già sul telefono (es. da un'altra tratta): basta assegnarle
        Scaricatore.avvia(z);
        return;
      }
      if (!navigator.onLine) { avviso('Serve la rete: collegati al Wi-Fi'); return; }

      const spazio = await Archivio.spazio();
      const libero = spazio ? spazio.quota - spazio.usage : null;
      const mb = s.mbStimati.toLocaleString('it-IT', { maximumFractionDigits: 0 });
      let testo =
        'Da scaricare: <b>' + num(s.mancanti) + '</b> tile su ' + num(s.totale) +
        (s.presenti ? ' (' + num(s.presenti) + ' già sul telefono)' : '') +
        ', circa <b>' + mb + ' MB</b>, tempo stimato <b>' + durataTesto(s.secondiStimati) + '</b>.<br>' +
        'Usa il Wi-Fi e tieni l\'app aperta in primo piano. Procedo?';
      if (libero !== null && libero < s.mbStimati * 1024 * 1024 * 1.5) {
        testo += '<br><b class="c-err">Attenzione: spazio disponibile ' + peso(libero) + ', potrebbe non bastare.</b>';
      }
      r['stima-testo'].innerHTML = testo;
      r.stima.hidden = false;
    } catch (e) {
      avviso('Errore archivio: ' + e.message, 0);
    }
  },

  async premiElimina(id, tasto) {
    if (Scaricatore.inCorso) { avviso('Metti prima in pausa il download'); return; }
    const ora = Date.now();
    if (this.confermaElimina.id !== id || ora - this.confermaElimina.ora > 4000) {
      this.confermaElimina = { id, ora };
      tasto.textContent = 'Tocca ancora per eliminare';
      setTimeout(() => {
        if (this.confermaElimina.id !== id || Date.now() - this.confermaElimina.ora >= 4000) {
          tasto.textContent = 'Elimina';
        }
      }, 4100);
      return;
    }
    this.confermaElimina = { id: null, ora: 0 };
    tasto.textContent = 'Elimino…';
    tasto.disabled = true;
    avviso('Elimino… può richiedere un minuto', 0);
    try {
      await Archivio.eliminaZona(id);
      avviso('Eliminata. Le immagini in comune con altre tratte restano.');
    } catch (e) {
      avviso('Errore durante l\'eliminazione: ' + e.message, 0);
    }
    tasto.textContent = 'Elimina';
    tasto.disabled = false;
    if (Scaricatore.zona && Scaricatore.zona.id === id) { Scaricatore.st = null; Scaricatore.errore = null; }
    this.aggiornaArchivio();
    this.disegnaTutto();
    MappaTratte.ricarica();
  },

  async aggiornaArchivio() {
    const p = await Archivio.persistente();
    const ep = $('a-persist');
    if (p === null) { ep.textContent = 'Non supportata'; ep.className = 'no'; }
    else { ep.textContent = p ? 'Sì' : 'No'; ep.className = p ? 'si' : 'no'; }
    $('btn-persist').hidden = p !== false;

    try { $('a-tile').textContent = num(await Archivio.contaTile()); }
    catch (e) { $('a-tile').textContent = 'errore'; }

    const s = await Archivio.spazio();
    $('a-usato').textContent = s ? peso(s.usage) : 'n.d.';
    $('a-libero').textContent = s ? peso(Math.max(0, s.quota - s.usage)) : 'n.d.';
  },

  async disegnaTutto() {
    let zone = [];
    try { zone = await Archivio.elencoZone(); } catch (e) { /* archivio non leggibile */ }
    const perId = {};
    zone.forEach((z) => { perId[z.id] = z; });
    ZONE_SCARICO.forEach((z) => this.disegnaZona(z, perId[z.id] || null));
    this.disegnaAltre(zone.filter((z) => !ZONE_SCARICO.some((t) => t.id === z.id)));
  },

  // Stato salvato di una tratta (quando non è lei a scaricare)
  disegnaZona(z, rec) {
    const r = this.schede[z.id];
    if (Scaricatore.inCorso && Scaricatore.zona.id === z.id) { this.disegnaDownload(true); return; }
    const totale = elencoTile(z).length;
    const salvate = rec ? Math.min(rec.salvate, totale) : 0;
    const completa = rec && rec.stato === 'completa' && rec.totale === totale;
    r.stato.textContent = !rec ? 'Assente' : (completa ? 'Completa' : 'Parziale');
    r.stato.className = completa ? 'si' : 'no';
    r.tile.textContent = num(salvate) + ' / ' + num(totale);
    r.mb.textContent = rec ? peso(rec.byte) : '–';
    r.data.textContent = rec ? dataOra(rec.aggiornata) : '–';
    r.barra.style.width = (100 * salvate / totale).toFixed(1) + '%';
    r.info.textContent = !rec ? 'Peso previsto circa ' +
      peso(totale * FONTI[z.fonte].kbMedi * 1024) + '.' : '';
    const mia = Scaricatore.zona && Scaricatore.zona.id === z.id;
    r.msg.textContent = mia && Scaricatore.errore ? Scaricatore.errore : '';
    r.scarica.textContent = !rec ? 'Scarica' : (completa ? 'Controlla / completa' : 'Riprendi');
    r.scarica.classList.remove('ferma');
    r.scarica.disabled = Scaricatore.inCorso;
    r.elimina.disabled = Scaricatore.inCorso || !rec;
  },

  // Zone nell'archivio che non sono tratte (es. zona di prova del punto 3)
  disegnaAltre(altre) {
    $('altre-zone').hidden = altre.length === 0;
    const box = $('elenco-altre');
    box.innerHTML = '';
    altre.forEach((z) => {
      const riga = document.createElement('div');
      riga.className = 'riga-zona';
      const testo = document.createElement('span');
      testo.textContent = (z.id === ZONA_PROVA.id ? ZONA_PROVA.nome : z.nome) + ' · ' + peso(z.byte);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tasto-azione secondario';
      b.textContent = 'Elimina';
      b.disabled = Scaricatore.inCorso;
      b.addEventListener('click', () => this.premiElimina(z.id, b));
      riga.append(testo, b);
      box.appendChild(riga);
    });
  },

  // Avanzamento durante il download (ridisegno al massimo 4 volte al secondo)
  disegnaDownload(forza) {
    if (!$('scarica').classList.contains('attiva')) {
      if (!Scaricatore.inCorso) aggiornaSchermoAcceso();
      return;
    }
    if (!Scaricatore.inCorso) {
      // Download finito o in pausa
      aggiornaSchermoAcceso();
      this.aggiornaArchivio();
      this.disegnaTutto();
      MappaTratte.ricarica();
      if (!Scaricatore.errore && Scaricatore.st) {
        const f = Scaricatore.st.falliti.length;
        const nome = Scaricatore.zona ? Scaricatore.zona.nome : '';
        avviso(Scaricatore.fermato ? 'Download in pausa' :
          (f ? 'Download finito con ' + f + ' tile non scaricate: premi Riprendi' : nome + ': tratta completa'), 6000);
      }
      return;
    }
    const ora = Date.now();
    if (!forza && ora - this.ultimoDisegno < 250) return;
    this.ultimoDisegno = ora;
    aggiornaSchermoAcceso();

    const st = Scaricatore.st;
    const r = this.schede[Scaricatore.zona.id];
    if (!r || !st) return;

    let stato;
    if (Scaricatore.fermato) stato = 'Metto in pausa…';
    else if (st.fase === 'controllo') stato = 'Controllo le immagini già presenti…';
    else if (st.giro > 1) stato = 'Ripeto le fallite (' + st.giro + '° giro)…';
    else stato = 'Scarico…';
    r.stato.textContent = stato;
    r.stato.className = '';
    r.tile.textContent = num(st.salvate) + ' / ' + num(st.totale) +
      (st.falliti.length ? '  (' + st.falliti.length + ' fallite)' : '');
    r.mb.textContent = peso(st.byte);
    r.barra.style.width = (100 * st.salvate / st.totale).toFixed(1) + '%';

    const v = Scaricatore.velocitaAttuale();
    if (v && st.fase === 'scarico') {
      const restanti = Math.max(0, st.totale - st.salvate);
      r.info.textContent = v.toLocaleString('it-IT', { maximumFractionDigits: 1 }) +
        ' tile/s · mancano circa ' + durataTesto(restanti / v);
    } else {
      r.info.textContent = '';
    }
    r.msg.textContent = Scaricatore.errore || '';
    r.scarica.textContent = 'Pausa';
    r.scarica.classList.add('ferma');
    r.scarica.disabled = false;
    r.elimina.disabled = true;

    // Le altre tratte non possono partire nel frattempo
    Object.keys(this.schede).forEach((id) => {
      if (id === Scaricatore.zona.id) return;
      this.schede[id].scarica.disabled = true;
      this.schede[id].elimina.disabled = true;
    });
  }
};

/* =====================================================================
   NAVIGAZIONE TRA SCHERMATE (con tasto Indietro di Android)
   ===================================================================== */
const SCHERMATE = ['home', 'prepara', 'vista', 'voli', 'volo', 'scarica', 'impostazioni'];

function mostraSchermata() {
  const nome = location.hash.replace('#', '') || 'home';
  const scelta = SCHERMATE.includes(nome) ? nome : 'home';
  SCHERMATE.forEach((s) => $(s).classList.toggle('attiva', s === scelta));
  if (scelta === 'impostazioni') aggiornaStato();
  if (scelta === 'scarica') UIScarica.mostra();
  if (scelta === 'prepara') UIVolo.mostra();
  if (scelta === 'voli') UIVolo.mostraVoli();
  document.body.classList.toggle('a-schermo', scelta === 'vista');
  if (scelta === 'vista') Vista.mostra(); else Vista.nascondi();
  aggiornaSchermoAcceso();
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', mostraSchermata);

/* =====================================================================
   STATO RETE
   ===================================================================== */
function aggiornaRete() {
  const chip = $('stato-rete');
  const online = navigator.onLine;
  chip.textContent = online ? 'Online' : 'Offline';
  chip.className = 'chip ' + (online ? 'online' : 'offline');
  $('i-rete').textContent = online ? 'Connesso' : 'Nessuna rete';
}
window.addEventListener('online', aggiornaRete);
window.addEventListener('offline', aggiornaRete);

/* =====================================================================
   PANNELLO "STATO DELL'APP" (Impostazioni)
   ===================================================================== */
function siNo(el, valore, testoSi, testoNo) {
  el.textContent = valore ? testoSi : testoNo;
  el.className = valore ? 'si' : 'no';
}

async function aggiornaStato() {
  $('i-versione').textContent = VERSIONE;
  aggiornaRete();

  // Pronta senza rete = l'app intera è nella cache del service worker
  let pronta = false;
  if ('caches' in window) {
    try { pronta = !!(await caches.match('./index.html', { ignoreSearch: true })); }
    catch (e) { pronta = false; }
  }
  siNo($('i-offline'), pronta, 'Sì', 'Non ancora');

  const installata =
    window.matchMedia('(display-mode: fullscreen)').matches ||
    window.matchMedia('(display-mode: standalone)').matches;
  siNo($('i-installata'), installata, 'Sì', 'No (aperta nel browser)');

  // Permesso posizione
  const ep = $('i-gps');
  if (navigator.permissions && navigator.permissions.query) {
    try {
      const p = await navigator.permissions.query({ name: 'geolocation' });
      const testi = { granted: 'Concesso', prompt: 'Da chiedere', denied: 'Negato' };
      ep.textContent = testi[p.state] || p.state;
      ep.className = p.state === 'granted' ? 'si' : 'no';
    } catch (e) { ep.textContent = 'n.d.'; ep.className = ''; }
  } else { ep.textContent = 'n.d.'; ep.className = ''; }

  const s = await Archivio.spazio();
  $('i-spazio').textContent = s ? peso(s.usage) : 'n.d.';
}

/* =====================================================================
   AVVISI IN BASSO
   ===================================================================== */
let timerAvviso;
function avviso(testo, durataMs = 4000) {
  $('avviso').textContent = testo;
  clearTimeout(timerAvviso);
  if (durataMs) timerAvviso = setTimeout(() => { $('avviso').textContent = ''; }, durataMs);
}

/* =====================================================================
   SERVICE WORKER
   ===================================================================== */
if ('serviceWorker' in navigator) {
  const avevaController = !!navigator.serviceWorker.controller;

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      avviso('Errore: modalità offline non attiva', 0);
    });
  });

  navigator.serviceWorker.addEventListener('message', (ev) => {
    if (ev.data && ev.data.tipo === 'cache-pronta') {
      avviso('App pronta per l\'uso senza rete');
      aggiornaStato();
    }
  });

  // Nuova versione installata: ricarica una volta per usarla (mai durante un download)
  let ricaricata = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!avevaController || ricaricata || Scaricatore.inCorso || Volo.v) return;
    ricaricata = true;
    location.reload();
  });
} else {
  avviso('Questo browser non supporta la modalità offline', 0);
}

/* =====================================================================
   AVVIO
   ===================================================================== */
aggiornaRete();
preparaSchermataVolo();
UIScarica.prepara();
UIVolo.prepara();
Vista.prepara();
mostraSchermata();

// Un volo era in corso quando l'app è stata chiusa: lo riprende da solo
Volo.riprendi().then((si) => {
  if (!si) return;
  Motore.imposta('gps');
  GPS.avvia();
  Vista.nuovoVolo();
  location.hash = '#vista';
  avviso('Volo ripreso');
});
