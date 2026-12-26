// FlyEye — archivio.js (punti 3, 4 e 11: archivio offline di mappe e rilievo, tratte)
// Contiene: fonti delle immagini, definizione delle zone (tratte e zona di prova),
// calcolo delle tile, archivio IndexedDB, scaricamento delle tile (a casa, in Wi-Fi).
'use strict';

/* =====================================================================
   FONTI DELLE IMMAGINI
   Verifica fatta il 16/11/2026: EOX Sentinel-2 cloudless, uso non
   commerciale libero con attribuzione (CC BY-NC-SA 4.0).
   ===================================================================== */
const FONTI = {
  's2-2025': {
    nome: 'Sentinel-2 cloudless 2025 (EOX)',
    url: (z, x, y) =>
      'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g/' +
      z + '/' + y + '/' + x + '.jpg',
    zoomMax: 14,       // livello più alto scaricato (14 solo attorno agli aeroporti)
    kbMedi: 10,        // peso medio misurato al punto 3 (≈ 10 KB per tile)
    paralleli: 2,      // richieste contemporanee (basso, per rispetto del server)
    pausaMs: 150,      // pausa dopo ogni tile, per ogni richiesta parallela
    attribuzione:
      '<a href="https://s2maps.eu" target="_blank" rel="noopener">Sentinel-2 cloudless</a> ' +
      'by <a href="https://eox.at" target="_blank" rel="noopener">EOX IT Services GmbH</a> ' +
      '(Contains modified Copernicus Sentinel data 2025)'
  },
  // Quote del terreno (punto 11). Verifica del 26/12/2026: Terrain Tiles di Mapzen, dati aperti
  // ospitati da AWS Open Data (registry.opendata.aws/terrain-tiles), uso libero con attribuzione.
  'dem': {
    nome: 'Terrain Tiles (Mapzen / AWS Open Data)',
    url: (z, x, y) => 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/' + z + '/' + x + '/' + y + '.png',
    zoomMax: 10,       // 113 m per pixel: basta da 11.000 m
    kbMedi: 60,
    paralleli: 3,
    pausaMs: 80,
    trasforma: (dati) => demSenzaFondali(dati),
    attribuzione: 'Rilievo: Terrain Tiles (Mapzen/AWS)'
  }
};
const FONTE_SAT = 's2-2025';
const FONTE_DEM = 'dem';

// I dati di quota comprendono i fondali marini: li porta a livello del mare.
// Formato terrarium: metri = R*256 + G + B/256 - 32768
async function demPixel(dati) {
  const img = await createImageBitmap(new Blob([dati]), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const c = new OffscreenCanvas(img.width, img.height), ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  return { c, ctx, px: ctx.getImageData(0, 0, img.width, img.height) };
}
async function demSalva(o) {
  o.ctx.putImageData(o.px, 0, 0);
  return (await o.c.convertToBlob({ type: 'image/png' })).arrayBuffer();
}
async function demSenzaFondali(dati) {
  const o = await demPixel(dati), d = o.px.data;
  for (let i = 0; i < d.length; i += 4) if (d[i] < 128) { d[i] = 128; d[i + 1] = 0; d[i + 2] = 0; }
  return demSalva(o);
}

/* =====================================================================
   FORMA DELLE TRATTE (punto 4)
   Ogni tratta è un corridoio attorno alla rotta più breve tra i due
   aeroporti, valido nei due sensi.
   ===================================================================== */
const CORRIDOIO = {
  mezzaLarghezzaKm: 100,  // 100 km per lato = corridoio largo 200 km
  zoomMin: 5,
  zoomMax: 13,
  fasciaLargaKm: 300,     // fascia larga a bassa risoluzione (vista finestrino, punto 9)
  fasciaZoomMax: 9,
  raggioAeroportoKm: 25,  // dettaglio massimo attorno agli aeroporti
  zoomAeroporto: 14
};

// Velocità di download usata per la stima del tempo finché non ce n'è una misurata
const VEL_DOWNLOAD_PREDEFINITA = 4;          // tile al secondo
const CHIAVE_VEL_DOWNLOAD = 'flyeye-velocita-download';

// Crea la zona di una tratta. t = { a: 'CTA', b: 'VRN' }, aeroporti = AEROPORTI (app.js)
function zonaTratta(t, aeroporti) {
  const A = aeroporti[t.a], B = aeroporti[t.b], C = CORRIDOIO;
  const a = { lat: A.lat, lon: A.lon }, b = { lat: B.lat, lon: B.lon };
  return {
    id: 'tratta-' + t.a + '-' + t.b,
    nome: A.nome + ' ↔ ' + B.nome,
    tratta: t.a + '-' + t.b,
    fonte: FONTE_SAT,
    a, b,
    parti: [
      { tipo: 'corridoio', a, b, km: C.mezzaLarghezzaKm, zoomMin: C.zoomMin, zoomMax: C.zoomMax },
      { tipo: 'corridoio', a, b, km: C.fasciaLargaKm, zoomMin: C.zoomMin, zoomMax: C.fasciaZoomMax },
      { tipo: 'cerchio', centro: a, km: C.raggioAeroportoKm, zoomMin: C.zoomAeroporto, zoomMax: C.zoomAeroporto },
      { tipo: 'cerchio', centro: b, km: C.raggioAeroportoKm, zoomMin: C.zoomAeroporto, zoomMax: C.zoomAeroporto }
    ]
  };
}

// Zona del rilievo di una tratta: stessa forma, molto meno dettaglio
function zonaRilievo(t, aeroporti) {
  const z = zonaTratta(t, aeroporti), a = z.a, b = z.b;
  return {
    id: 'rilievo-' + t.a + '-' + t.b, nome: 'Rilievo 3D ' + z.nome, tratta: z.tratta, fonte: FONTE_DEM, a, b,
    parti: [
      { tipo: 'corridoio', a, b, km: 100, zoomMin: 5, zoomMax: 10 },
      { tipo: 'corridoio', a, b, km: 250, zoomMin: 5, zoomMax: 8 }
    ]
  };
}

/* =====================================================================
   ZONA DI PROVA (punto 3). Resta definita solo per riconoscerla
   nell'archivio e poterla eliminare.
   ===================================================================== */
const ZONA_PROVA = {
  id: 'prova-sicilia-est',
  nome: 'Sicilia orientale (prova)',
  fonte: FONTE_SAT,
  parti: [{ tipo: 'rettangolo', sud: 36.90, ovest: 14.60, nord: 38.35, est: 15.75, zoomMin: 5, zoomMax: 13 }]
};

/* =====================================================================
   GEOMETRIA DELLE TILE (schema standard web: z/x/y)
   Nomi con prefisso "geo" per non scontrarsi con le funzioni di app.js.
   ===================================================================== */
const R_TERRA_KM = 6371.0088;
const G_RAD = Math.PI / 180;

function tileDa(lat, lon, z) {
  const n = 2 ** z;
  const r = lat * G_RAD;
  let x = Math.floor((lon + 180) / 360 * n);
  let y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
  x = Math.min(n - 1, Math.max(0, x));
  y = Math.min(n - 1, Math.max(0, y));
  return { x, y };
}

function centroTile(x, y, z) {
  const n = 2 ** z;
  return {
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n))) / G_RAD,
    lon: (x + 0.5) / n * 360 - 180
  };
}

// Lato di una tile in km alla latitudine data
const latoTileKm = (lat, z) => 40075.016 * Math.cos(lat * G_RAD) / 2 ** z;

function geoKm(a, b) {
  const f1 = a.lat * G_RAD, f2 = b.lat * G_RAD;
  const df = f2 - f1, dl = (b.lon - a.lon) * G_RAD;
  const h = Math.sin(df / 2) ** 2 + Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) ** 2;
  return 2 * R_TERRA_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

const geoVett = (p) => {
  const f = p.lat * G_RAD, l = p.lon * G_RAD;
  return [Math.cos(f) * Math.cos(l), Math.cos(f) * Math.sin(l), Math.sin(f)];
};
const geoCroce = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
const geoScal = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];

// Distanza in km dal punto p al tratto di rotta più breve tra a e b
function geoTrattoKm(p, a, b) {
  const A = geoVett(a), B = geoVett(b), P = geoVett(p);
  let n = geoCroce(A, B);
  const nn = Math.hypot(n[0], n[1], n[2]);
  if (nn < 1e-12) return geoKm(p, a);
  n = n.map((c) => c / nn);
  const s = geoScal(n, P);
  const Q = [P[0] - s * n[0], P[1] - s * n[1], P[2] - s * n[2]];
  // La proiezione cade tra a e b? Allora conta la distanza dalla linea
  if (geoScal(geoCroce(A, Q), n) >= 0 && geoScal(geoCroce(Q, B), n) >= 0) {
    return Math.abs(Math.asin(Math.max(-1, Math.min(1, s)))) * R_TERRA_KM;
  }
  return Math.min(geoKm(p, a), geoKm(p, b));
}

// Riquadro (in gradi) che contiene i punti allargati di km
function geoRiquadro(punti, km) {
  const lats = punti.map((p) => p.lat), lons = punti.map((p) => p.lon);
  const dLat = km / 111.2;
  const sud = Math.max(-85, Math.min(...lats) - dLat);
  const nord = Math.min(85, Math.max(...lats) + dLat);
  const latMax = Math.max(Math.abs(sud), Math.abs(nord));
  const dLon = km / (111.32 * Math.max(0.05, Math.cos(latMax * G_RAD)));
  return {
    sud, nord,
    ovest: Math.max(-180, Math.min(...lons) - dLon),
    est: Math.min(179.9999, Math.max(...lons) + dLon)
  };
}

// Tile di una parte della zona al livello z; chiama aggiungi(x, y) per ognuna
function tileParte(p, z, aggiungi) {
  if (p.tipo === 'rettangolo') {
    const a = tileDa(p.nord, p.ovest, z), b = tileDa(p.sud, p.est, z);
    for (let x = a.x; x <= b.x; x++) for (let y = a.y; y <= b.y; y++) aggiungi(x, y);
    return;
  }
  const punti = p.tipo === 'cerchio' ? [p.centro] : [p.a, p.b];
  const latMedia = punti.reduce((s, q) => s + q.lat, 0) / punti.length;
  const r = geoRiquadro(punti, p.km + latoTileKm(Math.min(80, Math.abs(latMedia)), z));
  const a = tileDa(r.nord, r.ovest, z), b = tileDa(r.sud, r.est, z);
  for (let x = a.x; x <= b.x; x++) {
    for (let y = a.y; y <= b.y; y++) {
      const c = centroTile(x, y, z);
      // Tile dentro se il suo centro è entro km + mezza diagonale: nessun buco ai bordi
      const margine = latoTileKm(c.lat, z) * 0.71;
      const d = p.tipo === 'cerchio' ? geoKm(c, p.centro) : geoTrattoKm(c, p.a, p.b);
      if (d <= p.km + margine) aggiungi(x, y);
    }
  }
}

// Elenco di tutte le tile {z, x, y} di una zona, dallo zoom più basso al più alto.
// Così, se il download si interrompe, tutta la tratta ha almeno la versione meno dettagliata.
const _cacheElenchi = new Map();
function elencoTile(zona) {
  if (_cacheElenchi.has(zona.id)) return _cacheElenchi.get(zona.id);
  const parti = zona.parti || [];
  const zMin = Math.min(...parti.map((p) => p.zoomMin));
  const zMax = Math.max(...parti.map((p) => p.zoomMax));
  const out = [];
  for (let z = zMin; z <= zMax; z++) {
    const visti = new Set();
    parti.forEach((p) => {
      if (z < p.zoomMin || z > p.zoomMax) return;
      tileParte(p, z, (x, y) => {
        const k = x + '/' + y;
        if (!visti.has(k)) { visti.add(k); out.push({ z, x, y }); }
      });
    });
  }
  _cacheElenchi.set(zona.id, out);
  return out;
}

const chiaveTile = (fonte, z, x, y) => fonte + '/' + z + '/' + x + '/' + y;

/* =====================================================================
   ARCHIVIO (IndexedDB "flyeye-dati")
   - store "tile": chiave "fonte/z/x/y" → { dati (ArrayBuffer), byte, zone: [id] }
     Una tile può appartenere a più zone (le tratte si sovrappongono):
     si cancella davvero solo quando nessuna zona la usa più.
   - store "zone": { id, nome, tratta, fonte, totale, salvate, byte, stato, aggiornata }
   ===================================================================== */
const DB_NOME = 'flyeye-dati';
const DB_VERSIONE = 1;

const richiesta = (r) => new Promise((ok, ko) => {
  r.onsuccess = () => ok(r.result);
  r.onerror = () => ko(r.error);
});

const Archivio = {
  _db: null,

  apri() {
    if (this._db) return this._db;
    this._db = new Promise((ok, ko) => {
      if (!('indexedDB' in window)) { ko(new Error('IndexedDB non disponibile')); return; }
      const r = indexedDB.open(DB_NOME, DB_VERSIONE);
      r.onupgradeneeded = () => {
        const db = r.result;
        if (!db.objectStoreNames.contains('tile')) db.createObjectStore('tile');
        if (!db.objectStoreNames.contains('zone')) db.createObjectStore('zone', { keyPath: 'id' });
      };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ko(r.error);
      r.onblocked = () => ko(new Error('Archivio bloccato: chiudi le altre finestre di FlyEye'));
    });
    this._db.catch(() => { this._db = null; });
    return this._db;
  },

  async store(nome, modo = 'readonly') {
    const db = await this.apri();
    return db.transaction(nome, modo).objectStore(nome);
  },

  async leggiTile(chiave) {
    return richiesta((await this.store('tile')).get(chiave));
  },

  // Assegna a questa zona un blocco di tile già presenti (una sola transazione).
  // Restituisce { trovate, byte }.
  async segnaPresenti(chiavi, zonaId) {
    const db = await this.apri();
    return new Promise((ok, ko) => {
      const tx = db.transaction('tile', 'readwrite');
      const st = tx.objectStore('tile');
      let trovate = 0, byte = 0;
      chiavi.forEach((k) => {
        const r = st.get(k);
        r.onsuccess = () => {
          const v = r.result;
          if (!v) return;
          trovate++;
          byte += v.byte;
          if (!v.zone.includes(zonaId)) { v.zone.push(zonaId); st.put(v, k); }
        };
      });
      tx.oncomplete = () => ok({ trovate, byte });
      tx.onerror = () => ko(tx.error);
      tx.onabort = () => ko(tx.error);
    });
  },

  // Salva una tile scaricata; se nel frattempo esiste già, aggiunge solo la zona
  async salvaTile(chiave, dati, zonaId) {
    const st = await this.store('tile', 'readwrite');
    const v = await richiesta(st.get(chiave));
    if (v) {
      if (!v.zone.includes(zonaId)) v.zone.push(zonaId);
      v.dati = dati;
      v.byte = dati.byteLength;
      await richiesta(st.put(v, chiave));
    } else {
      await richiesta(st.put({ dati, byte: dati.byteLength, zone: [zonaId] }, chiave));
    }
  },

  async chiaviPresenti(fonte) {
    const st = await this.store('tile');
    const intervallo = IDBKeyRange.bound(fonte + '/', fonte + '/￿');
    return new Set(await richiesta(st.getAllKeys(intervallo)));
  },

  async contaTile() {
    return richiesta((await this.store('tile')).count());
  },

  async leggiZona(id) {
    return richiesta((await this.store('zone')).get(id));
  },

  async salvaZona(zona) {
    return richiesta((await this.store('zone', 'readwrite')).put(zona));
  },

  async elencoZone() {
    return richiesta((await this.store('zone')).getAll());
  },

  // Toglie la zona; cancella le tile che non servono a nessun'altra zona
  async eliminaZona(id) {
    const db = await this.apri();
    await new Promise((ok, ko) => {
      const tx = db.transaction(['tile', 'zone'], 'readwrite');
      const st = tx.objectStore('tile');
      const cur = st.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const v = c.value;
        if (v.zone.includes(id)) {
          if (v.zone.length === 1) c.delete();
          else { v.zone = v.zone.filter((z) => z !== id); c.update(v); }
        }
        c.continue();
      };
      tx.objectStore('zone').delete(id);
      tx.oncomplete = () => ok();
      tx.onerror = () => ko(tx.error);
      tx.onabort = () => ko(tx.error);
    });
  },

  // Archiviazione persistente: Android non cancella i dati quando manca spazio
  async persistente() {
    if (!navigator.storage || !navigator.storage.persisted) return null;
    try { return await navigator.storage.persisted(); } catch (e) { return null; }
  },

  async chiediPersistenza() {
    if (!navigator.storage || !navigator.storage.persist) return null;
    try { return await navigator.storage.persist(); } catch (e) { return null; }
  },

  async spazio() {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    try { return await navigator.storage.estimate(); } catch (e) { return null; }
  }
};

/* =====================================================================
   SCARICATORE
   1) controlla quali tile della zona sono già sul telefono (anche scaricate
      per un'altra tratta) e le assegna alla zona, senza riscaricarle;
   2) scarica le mancanti, dallo zoom più basso al più alto;
   3) ripete due volte quelle fallite; rallenta se il server lo chiede.
   Pausa e ripresa: la ripresa riparte saltando quanto già salvato.
   ===================================================================== */
const attendi = (ms) => new Promise((ok) => setTimeout(ok, ms));

class ErroreFatale extends Error {}

const Scaricatore = {
  inCorso: false,
  fermato: false,
  zona: null,
  st: null,          // { totale, fatti, salvate, byte, falliti: [], giro, fase, scaricate, inizioScarico }
  errore: null,
  erroriDiFila: 0,
  ascoltatori: [],

  iscriviti(fn) { this.ascoltatori.push(fn); },
  avvisa() { this.ascoltatori.forEach((fn) => fn(this)); },

  // Velocità di download (tile/s): l'ultima misurata, altrimenti quella predefinita
  velocitaNota() {
    try {
      const v = Number(localStorage.getItem(CHIAVE_VEL_DOWNLOAD));
      if (v > 0.2 && v < 100) return v;
    } catch (e) { /* ignorato */ }
    return VEL_DOWNLOAD_PREDEFINITA;
  },

  // Velocità del download in corso (null se ancora troppo presto)
  velocitaAttuale() {
    const st = this.st;
    if (!st || !st.inizioScarico || st.scaricate < 10) return null;
    const sec = (Date.now() - st.inizioScarico) / 1000;
    return sec >= 5 ? st.scaricate / sec : null;
  },

  // Stima prima del download: tile totali, già presenti, da scaricare, MB, secondi
  async stima(zona) {
    const lista = elencoTile(zona);
    const presenti = await Archivio.chiaviPresenti(zona.fonte);
    let mancanti = 0;
    lista.forEach((t) => { if (!presenti.has(chiaveTile(zona.fonte, t.z, t.x, t.y))) mancanti++; });
    const kb = FONTI[zona.fonte].kbMedi;
    return {
      totale: lista.length,
      presenti: lista.length - mancanti,
      mancanti,
      mbStimati: mancanti * kb / 1024,
      secondiStimati: mancanti / this.velocitaNota()
    };
  },

  pausa() {
    if (this.inCorso) { this.fermato = true; this.avvisa(); }
  },

  async avvia(zona) {
    if (this.inCorso) return;
    const fonte = FONTI[zona.fonte];
    this.inCorso = true;
    this.fermato = false;
    this.errore = null;
    this.erroriDiFila = 0;
    this.zona = zona;
    await Archivio.chiediPersistenza();

    const tutte = elencoTile(zona);
    const st = this.st = {
      totale: tutte.length, fatti: 0, salvate: 0, byte: 0, falliti: [], giro: 1,
      fase: 'controllo', scaricate: 0, inizioScarico: 0
    };
    this.avvisa();

    const salvaStato = async (finale) => {
      const completa = st.salvate === st.totale;
      await Archivio.salvaZona({
        id: zona.id, nome: zona.nome, tratta: zona.tratta || null, fonte: zona.fonte,
        totale: st.totale, salvate: st.salvate, byte: st.byte,
        stato: completa ? 'completa' : 'parziale',
        aggiornata: Date.now()
      });
      if (finale) this.avvisa();
    };

    const esegui = async (elenco) => {
      let i = 0;
      const prendi = () => (i < elenco.length ? elenco[i++] : null);
      const lavora = async () => {
        let t;
        while (!this.fermato && (t = prendi())) {
          await this.unaTile(zona, fonte, t);
          if (st.fatti % 50 === 0) await salvaStato(false);
        }
      };
      await Promise.all(Array.from({ length: fonte.paralleli }, lavora));
    };

    try {
      // 1) Tile già sul telefono: le assegna alla zona a blocchi
      const presenti = await Archivio.chiaviPresenti(zona.fonte);
      const gia = [], daScaricare = [];
      tutte.forEach((t) => {
        const k = chiaveTile(zona.fonte, t.z, t.x, t.y);
        if (presenti.has(k)) gia.push(k); else daScaricare.push(t);
      });
      for (let i = 0; i < gia.length && !this.fermato; i += 400) {
        const blocco = gia.slice(i, i + 400);
        const r = await Archivio.segnaPresenti(blocco, zona.id);
        st.salvate += r.trovate;
        st.byte += r.byte;
        st.fatti += blocco.length;
        // Una tile sparita nel frattempo va scaricata
        if (r.trovate < blocco.length) {
          const ancora = await Archivio.chiaviPresenti(zona.fonte);
          blocco.filter((k) => !ancora.has(k)).forEach((k) => {
            const [, z, x, y] = k.split('/').map(Number);
            daScaricare.push({ z, x, y });
            st.fatti--;
          });
        }
        this.avvisa();
      }

      // 2) Tile mancanti
      st.fase = 'scarico';
      st.inizioScarico = Date.now();
      this.avvisa();
      if (!this.fermato) await esegui(daScaricare);

      // 3) Ripete le tile fallite, fino a 2 volte
      for (let g = 2; g <= 3 && !this.fermato && st.falliti.length; g++) {
        const lista = st.falliti;
        st.falliti = [];
        st.fatti -= lista.length;
        st.giro = g;
        this.avvisa();
        await attendi(3000);
        await esegui(lista);
      }
    } catch (e) {
      this.errore = e.message;
    }

    // Memorizza la velocità misurata, per le stime successive
    const v = this.velocitaAttuale();
    if (v && st.scaricate >= 50 && zona.fonte === FONTE_SAT) {
      try { localStorage.setItem(CHIAVE_VEL_DOWNLOAD, String(v)); } catch (e) { /* ignorato */ }
    }

    this.inCorso = false;
    try { await salvaStato(true); }
    catch (e) { this.errore = this.errore || ('Errore archivio: ' + e.message); this.avvisa(); }
  },

  async unaTile(zona, fonte, t) {
    const st = this.st;
    const chiave = chiaveTile(zona.fonte, t.z, t.x, t.y);
    try {
      let dati = await this.scarica(fonte.url(t.z, t.x, t.y));
      if (fonte.trasforma) dati = await fonte.trasforma(dati);
      await Archivio.salvaTile(chiave, dati, zona.id);
      st.byte += dati.byteLength;
      st.salvate++;
      st.scaricate++;
      this.erroriDiFila = 0;
      await attendi(fonte.pausaMs);
    } catch (e) {
      if (e instanceof ErroreFatale) {
        this.errore = e.message;
        this.fermato = true;
        st.falliti.push(t);
      } else if (e && e.name === 'QuotaExceededError') {
        this.errore = 'Spazio sul telefono esaurito.';
        this.fermato = true;
        st.falliti.push(t);
      } else {
        st.falliti.push(t);
        this.erroriDiFila++;
        if (this.erroriDiFila >= 10) {
          this.errore = navigator.onLine
            ? 'Il server delle mappe non risponde o rifiuta le richieste (10 errori di fila). Riprova più tardi.'
            : 'Rete assente: collegati al Wi-Fi e premi Riprendi.';
          this.fermato = true;
        }
      }
    }
    st.fatti++;
    this.avvisa();
  },

  // Scarica una tile; se il server chiede di rallentare (429/503) aspetta e riprova
  async scarica(url) {
    for (let tentativo = 1; tentativo <= 3; tentativo++) {
      if (!navigator.onLine) throw new ErroreFatale('Rete assente: collegati al Wi-Fi e premi Riprendi.');
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 20000);
      let r;
      try {
        r = await fetch(url, { mode: 'cors', signal: ac.signal, cache: 'no-store' });
      } finally {
        clearTimeout(timer);
      }
      if (r.status === 429 || r.status === 503) {
        await attendi(15000 * tentativo);
        continue;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const tipo = r.headers.get('content-type') || '';
      if (!tipo.startsWith('image/')) throw new Error('Risposta non è un\'immagine');
      const dati = await r.arrayBuffer();
      if (dati.byteLength < 100) throw new Error('Tile vuota o danneggiata');
      return dati;
    }
    throw new Error('Server occupato');
  }
};
