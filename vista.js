// FlyEye — vista.js (punti 5, 8, 9, 10 e 11: vista dall'alto, luoghi, finestrino, notte, 3D)
// Una sola mappa MapLibre a tutto schermo: cambia soltanto la camera.
// La posizione arriva sempre da Volo.posizione() (volo.js).
'use strict';

const ORIZZONTE_KM = (m) => 3.57 * Math.sqrt(Math.max(0, m));

// Altezza del sole in gradi (approssimata, basta per giorno/notte)
function altezzaSole(ms, lat, lon) {
  const g = ms / 86400000 + 2440587.5 - 2451545;
  const L = rad((280.46 + 0.9856474 * g) % 360), a = rad((357.528 + 0.9856003 * g) % 360);
  const l = L + rad(1.915 * Math.sin(a) + 0.02 * Math.sin(2 * a)), e = rad(23.439 - 4e-7 * g);
  const dec = Math.asin(Math.sin(e) * Math.sin(l)), ar = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l));
  const H = rad(((18.697374558 + 24.06570982441908 * g) % 24) * 15 + lon) - ar;
  return deg(Math.asin(Math.sin(rad(lat)) * Math.sin(dec) + Math.cos(rad(lat)) * Math.cos(dec) * Math.cos(H)));
}

/* =====================================================================
   LUOGHI (dati in punti.js)
   ===================================================================== */
const TIPI = { c: 'Città', m: 'Montagna', v: 'Vulcano', i: 'Isola', l: 'Lago', a: 'Aeroporto', s: 'Mare', t: 'Luogo' };
const Luoghi = {
  tutti: PUNTI_DATI.map((p, i) => ({ i, tipo: p[0], nome: p[1], lat: p[2], lon: p[3], valore: p[4], imp: p[5], nota: p[6] || '' })),

  dato(p) {
    if (p.valore === '') return TIPI[p.tipo];
    if (p.tipo === 'c') return num(p.valore) + ' abitanti';
    if (p.tipo === 'm' || p.tipo === 'v') return num(p.valore) + ' m';
    if (p.tipo === 'i' || p.tipo === 'l') return num(p.valore) + ' km²';
    return TIPI[p.tipo];
  },

  // Luoghi entro km, con distanza e direzione relativa alla rotta (-180..180, negativo = sinistra)
  attorno(pos, km, impMin) {
    const out = [], k = Math.cos(rad(pos.lat)) * 111.2;
    for (const p of this.tutti) {
      if (p.imp < impMin) continue;
      const dy = (p.lat - pos.lat) * 111.2, dx = (p.lon - pos.lon) * k;
      if (Math.abs(dy) > km || Math.abs(dx) > km) continue;
      const d = Math.hypot(dx, dy);
      if (d > km) continue;
      const rel = ((deg(Math.atan2(dx, dy)) - (pos.direzione || 0) + 540) % 360) - 180;
      out.push({ p, d, rel });
    }
    return out;
  },

  // Fin dove si distingue un luogo: dipende da quota, tipo e importanza
  portata(p, quota) {
    const occhio = [0, 0, 0, 0, 18, 30, 45, 75, 110, 140, 170][p.imp];
    const alto = p.tipo === 'm' || p.tipo === 'v' ? p.valore : 0;
    return Math.min(occhio, ORIZZONTE_KM(quota) + ORIZZONTE_KM(alto));
  },

  // Cosa si vede da un lato ('sx', 'dx'), davanti ('su') o da entrambi i lati ('no')
  visibili(pos, lato, notte) {
    const q = pos.quota || 0;
    return this.attorno(pos, 170, 4).filter((o) => {
      if (o.d > this.portata(o.p, q) || o.p.tipo === 'a' || o.p.tipo === 's' && o.p.nome.startsWith('Mar')) return false;
      if (notte && o.p.tipo !== 'c' && !(o.p.tipo === 'v' && o.p.imp >= 10)) return false;
      if (lato === 'su') return Math.abs(o.rel) < 35 && o.d > q / 1000;
      if (o.d < q / 1000 * 0.35) return false; // troppo sotto l'aereo per il finestrino
      const a = Math.abs(o.rel);
      if (a < 25 || a > 150) return false;
      return lato === 'no' || (lato === 'sx' ? o.rel < 0 : o.rel > 0);
    }).sort((a, b) => (b.p.imp * 10 - b.d / 3) - (a.p.imp * 10 - a.d / 3));
  },

  // Prossimo luogo notevole in arrivo: { p, min, lato }
  traPoco(pos, lato, notte) {
    if (!(pos.velocita > 60)) return null;
    const q = pos.quota || 0;
    let meglio = null;
    this.attorno(pos, 200, 8).forEach((o) => {
      if (o.p.tipo === 'a' || (o.p.tipo === 's' && o.p.nome.startsWith('Mar'))) return;
      if (notte && o.p.tipo !== 'c' && o.p.tipo !== 'v') return;
      const avanti = o.d * Math.cos(rad(o.rel)), fianco = o.d * Math.sin(rad(o.rel));
      if (avanti < 15 || Math.abs(fianco) > Math.min(90, this.portata(o.p, q))) return;
      if (lato === 'sx' && fianco > -3 || lato === 'dx' && fianco < 3) return;
      if (lato === 'su' && Math.abs(fianco) > 40) return;
      const min = avanti * 1000 / pos.velocita / 60;
      if (min > 1 && (!meglio || min < meglio.min)) meglio = { p: o.p, min, lato: Math.abs(fianco) < 5 ? 'sotto' : (fianco < 0 ? 'a sinistra' : 'a destra') };
    });
    return meglio;
  },

  geojson() {
    return { type: 'FeatureCollection', features: this.tutti.map((p) => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      properties: { i: p.i, tipo: p.tipo, imp: p.imp, pop: p.tipo === 'c' ? p.valore : 0,
        nome: (p.tipo === 'm' || p.tipo === 'v' ? '▲ ' : '') + p.nome + (p.tipo === 'm' || p.tipo === 'v' ? '\n' + num(p.valore) + ' m' : '') }
    })) };
  }
};

/* =====================================================================
   VISTA A TUTTO SCHERMO
   ===================================================================== */
const VISTE = { sotto: 'Sotto', finestrino: 'Finestrino', pilota: '3D' };

const Vista = {
  mappa: null, pronta: false, attiva: false,
  tipo: 'sotto', lato: 'sx', nordSu: true, segue: true, zoomAuto: true,
  luce: 'auto', notte: false, esagera: 1.5,
  sguardo: { x: 0, y: 0 },         // dove si guarda, rispetto alla direzione normale
  mostrata: null,                  // posizione a schermo (rincorre quella vera senza salti)
  scarto: null, chiave: null,
  ultimoFrame: 0, lenti: 0, ratio: null, rilievo: false, tuttiVisibili: false,

  prepara() {
    const imp = leggiImpostazioni().vista || {};
    ['lato', 'nordSu', 'luce', 'esagera'].forEach((k) => { if (imp[k] !== undefined) this[k] = imp[k]; });
    Object.keys(VISTE).forEach((t) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'seg'; b.dataset.t = t; b.textContent = VISTE[t];
      b.addEventListener('click', () => this.cambia(t));
      $('v-tab').appendChild(b);
    });
    const su = (id, fn) => $(id).addEventListener('click', fn);
    su('v-nord', () => { this.nordSu = !this.nordSu; this.ricorda(); this.tasti(); });
    su('v-lato', () => { this.lato = this.lato === 'sx' ? 'dx' : 'sx'; this.sguardo.x = 0; this.ricorda(); this.tasti(); this.aggiornaPannello(); });
    su('v-centra', () => { this.segue = this.zoomAuto = true; this.sguardo = { x: 0, y: 0 }; this.tasti(); });
    su('v-piu', () => this.zooma(1));
    su('v-meno', () => this.zooma(-1));
    su('v-menu', () => { $('v-foglio').hidden = false; this.disegnaFoglio(); });
    su('v-foglio-chiudi', () => { $('v-foglio').hidden = true; });
    su('v-scheda-chiudi', () => { $('v-scheda').hidden = true; });
    su('v-lista-titolo', () => { this.tuttiVisibili = !this.tuttiVisibili; this.aggiornaPannello(); });
    document.querySelectorAll('#v-luce .scelta').forEach((b) => b.addEventListener('click', () => {
      this.luce = b.dataset.v; this.ricorda(); this.aggiornaNotte(); this.disegnaFoglio();
    }));
    $('v-esagera').addEventListener('input', (e) => {
      this.esagera = Number(e.target.value); this.ricorda(); this.applicaRilievo(true); this.disegnaFoglio();
    });
    su('v-decollato', () => { Volo.decolla(Volo.ora()); this.disegnaFoglio(); this.aggiornaPannello(); });
    su('v-decollato2', () => { Volo.decolla(Volo.ora()); this.aggiornaPannello(); });
    document.querySelectorAll('#v-sposta .scelta').forEach((b) => b.addEventListener('click', () => {
      Volo.spostaDecollo(Number(b.dataset.v)); this.disegnaFoglio();
    }));
    su('v-termina', () => {
      const b = $('v-termina');
      if (!b.dataset.ok) {
        b.dataset.ok = '1'; b.textContent = 'Tocca ancora per terminare';
        setTimeout(() => { delete b.dataset.ok; b.textContent = 'Termina il volo'; }, 4000);
        return;
      }
      Volo.chiudi(); $('v-foglio').hidden = true; location.hash = '#voli';
    });
    su('v-sim-pausa', () => { if (Sim.timer) Sim.pausa(); else Sim.avvia(); this.disegnaFoglio(); });
    su('v-sim-vel', () => {
      Sim.moltiplicatore = MOLTIPLICATORI[(MOLTIPLICATORI.indexOf(Sim.moltiplicatore) + 1) % MOLTIPLICATORI.length];
      this.disegnaFoglio();
    });
    su('v-sim-gps', () => { Sim.senzaSegnale = !Sim.senzaSegnale; if (!Sim.senzaSegnale) Sim.emetti(); this.disegnaFoglio(); this.aggiornaPannello(); });
    setInterval(() => { Volo.tick(); if (this.attiva) { this.aggiornaPannello(); this.aggiornaTraccia(); } }, 1000);
  },

  ricorda() {
    const i = leggiImpostazioni();
    i.vista = { lato: this.lato, nordSu: this.nordSu, luce: this.luce, esagera: this.esagera };
    try { localStorage.setItem(CHIAVE_IMPOSTAZIONI, JSON.stringify(i)); } catch (e) { /* ignorato */ }
  },

  nuovoVolo() {
    this.mostrata = this.scarto = this.chiave = null;
    this.segue = this.zoomAuto = true;
    this.sguardo = { x: 0, y: 0 };
    if (Volo.v && Volo.v.lato !== 'no') this.lato = Volo.v.lato;
    if (this.pronta) { this.aggiornaRotta(); this.aggiornaTraccia(); }
  },

  mostra() {
    this.attiva = true;
    if (!this.mappa) this.crea(); else this.mappa.resize();
    this.tasti();
    this.aggiornaPannello();
    if (this.pronta) { this.aggiornaRotta(); this.controllaRilievo(); }
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame((t) => this.ciclo(t));
  },

  nascondi() { this.attiva = false; cancelAnimationFrame(this._raf); },

  crea() {
    const box = $('v-mappa');
    try {
      Mappa.registraProtocollo();
      this.ratio = Math.min(2, window.devicePixelRatio || 1);
      this.mappa = new maplibregl.Map({
        container: box, style: this.stile(), center: [13, 41.5], zoom: 6,
        minZoom: 4, maxZoom: 14, maxPitch: 85, pixelRatio: this.ratio, fadeDuration: 0,
        dragRotate: false, pitchWithRotate: false, touchPitch: false, doubleClickZoom: false,
        attributionControl: { compact: true }, centerClampedToGround: false,
        localIdeographFontFamily: false, maxTileCacheSize: 200
      });
    } catch (e) { box.textContent = 'Mappa non disponibile: ' + e.message; return; }
    const m = this.mappa;
    m.touchZoomRotate.disableRotation();
    m.on('error', (e) => console.warn('Vista:', e && e.error ? e.error.message : e));
    const el = document.createElement('div');
    el.className = 'aereo-marker'; el.innerHTML = SVG_AEREO;
    this.marker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' });
    m.on('load', () => {
      box.querySelectorAll('.maplibregl-compact-show').forEach((x) => x.classList.remove('maplibregl-compact-show'));
      this.pronta = true;
      this.aggiornaRotta(); this.aggiornaTraccia(); this.aggiornaNotte(true); this.controllaRilievo(); this.filtri();
    });
    m.on('dragstart', () => { if (this.tipo === 'sotto') { this.segue = false; this.tasti(); } });
    m.on('zoomstart', (e) => { if (e.originalEvent && this.tipo === 'sotto') { this.zoomAuto = false; this.tasti(); } });
    m.on('click', (e) => this.tocca(e));
    // Finestrino e 3D: trascinando si gira lo sguardo
    let da = null;
    box.addEventListener('pointerdown', (e) => { if (this.tipo !== 'sotto' && e.isPrimary) da = { x: e.clientX, y: e.clientY, s: { ...this.sguardo } }; });
    window.addEventListener('pointermove', (e) => {
      if (!da || !e.isPrimary) return;
      this.sguardo.x = Math.max(-80, Math.min(80, da.s.x - (e.clientX - da.x) * 0.15));
      this.sguardo.y = Math.max(-45, Math.min(13, da.s.y + (e.clientY - da.y) * 0.1));
    });
    ['pointerup', 'pointercancel'].forEach((n) => window.addEventListener(n, () => { if (da) { da = null; this.tasti(); } }));
  },

  stile() {
    const linee = (l) => ({ type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: l } } });
    const f = FONTI[FONTE_SAT], vuoto = { type: 'FeatureCollection', features: [] };
    return {
      version: 8,
      sources: {
        sat: { type: 'raster', tiles: ['flyeye://' + FONTE_SAT + '/{z}/{x}/{y}'], tileSize: 256, maxzoom: f.zoomMax,
          attribution: f.attribuzione + ' · Città: GeoNames (CC BY 4.0) · Linee: Natural Earth · Rilievo: Terrain Tiles (Mapzen/AWS)' },
        coste: linee(LINEE_COSTE), confini: linee(LINEE_CONFINI),
        fiumi: { type: 'geojson', data: { type: 'FeatureCollection', features: LINEE_FIUMI.map((x) => ({
          type: 'Feature', properties: { nome: x[0] }, geometry: { type: 'LineString', coordinates: x[1] } })) } },
        rotta: { type: 'geojson', data: vuoto }, traccia: { type: 'geojson', data: vuoto },
        luoghi: { type: 'geojson', data: Luoghi.geojson() }
      },
      layers: [
        { id: 'sfondo', type: 'background', paint: { 'background-color': '#0b0f14' } },
        { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-fade-duration': 0 } },
        { id: 'fiumi', type: 'line', source: 'fiumi', paint: { 'line-color': '#5fb4e6', 'line-width': 1.4, 'line-opacity': 0.55 } },
        { id: 'confini', type: 'line', source: 'confini', paint: { 'line-color': '#e8eef5', 'line-width': 1, 'line-opacity': 0.4, 'line-dasharray': [4, 3] } },
        { id: 'coste', type: 'line', source: 'coste', paint: { 'line-color': '#6fb7dd', 'line-width': 1.4, 'line-opacity': 0 } },
        { id: 'rotta', type: 'line', source: 'rotta', paint: { 'line-color': '#ffb84d', 'line-width': 2, 'line-opacity': 0.75, 'line-dasharray': [2, 2] } },
        { id: 'traccia', type: 'line', source: 'traccia', paint: { 'line-color': '#4cc2ff', 'line-width': 3.5, 'line-opacity': 0.9 } },
        { id: 'luci-alone', type: 'circle', source: 'luoghi', layout: { visibility: 'none' }, filter: ['==', ['get', 'tipo'], 'c'],
          paint: { 'circle-color': '#ffb347', 'circle-blur': 1, 'circle-opacity': 0.6, 'circle-pitch-alignment': 'map', 'circle-pitch-scale': 'map',
            'circle-radius': ['interpolate', ['exponential', 2], ['zoom'],
              5, ['*', 0.0035, ['sqrt', ['get', 'pop']]], 9, ['*', 0.045, ['sqrt', ['get', 'pop']]], 13, ['*', 0.6, ['sqrt', ['get', 'pop']]]] } },
        { id: 'luci', type: 'circle', source: 'luoghi', layout: { visibility: 'none' }, filter: ['==', ['get', 'tipo'], 'c'],
          paint: { 'circle-color': '#ffe2ad', 'circle-blur': 0.5, 'circle-pitch-scale': 'viewport', 'circle-opacity': 0.95,
            'circle-radius': ['interpolate', ['linear'], ['get', 'imp'], 4, 1.3, 7, 2.6, 10, 5.5] } },
        { id: 'punti', type: 'circle', source: 'luoghi', filter: ['==', ['get', 'tipo'], 'c'],
          paint: { 'circle-radius': 2.6, 'circle-color': '#ffffff', 'circle-stroke-color': '#0b0f14', 'circle-stroke-width': 1 } },
        { id: 'nomi-fiumi', type: 'symbol', source: 'fiumi', layout: { 'symbol-placement': 'line', 'text-field': ['get', 'nome'], 'text-size': 13, 'text-font': ['sans-serif'], 'symbol-spacing': 350 },
          paint: { 'text-color': '#a9dcfb', 'text-halo-color': '#0b0f14', 'text-halo-width': 1.5 } },
        { id: 'nomi', type: 'symbol', source: 'luoghi',
          layout: {
            'text-field': ['get', 'nome'], 'text-font': ['sans-serif'], 'symbol-sort-key': ['-', 0, ['get', 'imp']],
            'text-size': ['interpolate', ['linear'], ['get', 'imp'], 4, 12, 7, 15, 10, 20],
            'text-variable-anchor': ['bottom', 'top', 'left', 'right'], 'text-radial-offset': 0.5, 'text-max-width': 9, 'text-padding': 4
          },
          paint: {
            'text-color': ['match', ['get', 'tipo'], ['s', 'l'], '#9fd8ff', 'v', '#ff9a7a', 'm', '#ffe0a8', 'i', '#c9f2cf', 'a', '#d7c6ff', '#ffffff'],
            'text-halo-color': '#0b0f14', 'text-halo-width': 1.6
          } }
      ],
      sky: { 'sky-color': '#3f86cf', 'horizon-color': '#d5e6f2', 'fog-color': '#c3d8e8', 'fog-ground-blend': 0.75, 'horizon-fog-blend': 0.6, 'sky-horizon-blend': 0.7 }
    };
  },

  // Quanti nomi mostrare: più zoom, più dettaglio; nelle viste inclinate solo i principali
  filtri() {
    if (!this.pronta) return;
    const imp = this.tipo === 'sotto'
      ? ['step', ['zoom'], 9, 6, 8, 7, 7, 8, 6, 9.2, 5, 10.5, 4] : 6;
    const soglia = ['>=', ['get', 'imp'], imp];
    this.mappa.setFilter('nomi', this.notte && this.tipo !== 'sotto'
      ? ['all', soglia, ['in', ['get', 'tipo'], ['literal', ['c', 'v', 'i']]]] : soglia);
    this.mappa.setFilter('punti', ['all', ['==', ['get', 'tipo'], 'c'], soglia]);
  },

  cambia(t) {
    if (t === this.tipo) return;
    this.tipo = t;
    this.sguardo = { x: 0, y: 0 };
    this.segue = this.zoomAuto = true;
    this.lenti = 0;
    if (!this.mappa) return;
    const m = this.mappa, sotto = t === 'sotto';
    ['dragPan', 'scrollZoom', 'touchZoomRotate'].forEach((h) => m[h][sotto ? 'enable' : 'disable']());
    if (sotto) m.touchZoomRotate.disableRotation();
    if (this.pronta) { this.applicaRilievo(); this.filtri(); }
    this.tasti();
    this.aggiornaPannello();
  },

  // Il rilievo si usa solo se è stato scaricato, e mai nella vista dall'alto
  async controllaRilievo() {
    try { this.rilievo = (await Archivio.elencoZone()).some((z) => z.fonte === FONTE_DEM && z.salvate > 50); }
    catch (e) { this.rilievo = false; }
    this.applicaRilievo();
  },

  applicaRilievo(forza) {
    if (!this.pronta) return;
    const m = this.mappa, vuole = this.rilievo && this.tipo !== 'sotto' && !this.senzaRilievo;
    if (vuole && !m.getSource('dem')) {
      m.addSource('dem', { type: 'raster-dem', tiles: ['flyeye://' + FONTE_DEM + '/{z}/{x}/{y}'], tileSize: 256, maxzoom: FONTI[FONTE_DEM].zoomMax, encoding: 'terrarium' });
    }
    if (vuole && (forza || !m.getTerrain())) m.setTerrain({ source: 'dem', exaggeration: this.esagera });
    if (!vuole && m.getTerrain()) m.setTerrain(null);
  },

  aggiornaNotte(forza) {
    const p = this.mostrata || AEROPORTI.CTA;
    const n = this.luce === 'notte' || (this.luce === 'auto' && altezzaSole(Date.now(), p.lat, p.lon) < -4);
    if (!forza && n === this.notte) return;
    this.notte = n;
    $('vista').classList.toggle('notte', n);
    if (!this.pronta) return;
    const m = this.mappa;
    m.setPaintProperty('sat', 'raster-brightness-max', n ? 0.3 : 1);
    m.setPaintProperty('sat', 'raster-saturation', n ? -0.5 : 0);
    m.setPaintProperty('coste', 'line-opacity', n ? 0.9 : 0);
    m.setPaintProperty('fiumi', 'line-opacity', n ? 0.35 : 0.55);
    ['luci', 'luci-alone'].forEach((l) => m.setLayoutProperty(l, 'visibility', n ? 'visible' : 'none'));
    m.setLayoutProperty('punti', 'visibility', n ? 'none' : 'visible');
    m.setSky(n
      ? { 'sky-color': '#04070d', 'horizon-color': '#1c2a3d', 'fog-color': '#0d1520', 'fog-ground-blend': 0.75, 'horizon-fog-blend': 0.6, 'sky-horizon-blend': 0.6 }
      : { 'sky-color': '#3f86cf', 'horizon-color': '#d5e6f2', 'fog-color': '#c3d8e8', 'fog-ground-blend': 0.75, 'horizon-fog-blend': 0.6, 'sky-horizon-blend': 0.7 });
    this.filtri();
  },

  aggiornaRotta() {
    if (!this.pronta) return;
    const r = Volo.rotta;
    this.mappa.getSource('rotta').setData({ type: 'Feature', properties: {},
      geometry: { type: 'LineString', coordinates: r ? r.punti.map((p) => [p.lon, p.lat]) : [] } });
  },

  aggiornaTraccia() {
    if (!this.pronta) return;
    const t = Volo.v ? Volo.v.traccia : [];
    const chiave = (Volo.v ? Volo.v.id : 0) + '/' + t.length;
    if (chiave === this._traccia) return;
    this._traccia = chiave;
    this.mappa.getSource('traccia').setData({ type: 'Feature', properties: {},
      geometry: { type: 'LineString', coordinates: t.length > 1 ? t.map((r) => [r[2], r[1]]) : [] } });
  },

  /* ---------- Movimento ---------- */

  // Rincorre la posizione: quando arriva un dato nuovo la differenza si riassorbe in circa 2 s
  ammorbidisci(p, ms) {
    const chiave = p.tipo + '/' + (p.tipo === 'STIMATO' ? Volo.stima.chiave : (Motore.dato ? Motore.dato.t : 0));
    if (this.mostrata && chiave !== this.chiave) {
      this.scarto = { lat: this.mostrata.lat - p.lat, lon: this.mostrata.lon - p.lon };
      if (Math.hypot(this.scarto.lat, this.scarto.lon) > 3) this.scarto = null;
    }
    this.chiave = chiave;
    const f = Math.exp(-ms / 900);
    if (this.scarto) { this.scarto.lat *= f; this.scarto.lon *= f; }
    const dir0 = this.mostrata && this.mostrata.direzione != null ? this.mostrata.direzione : p.direzione;
    const dd = p.direzione == null ? 0 : ((p.direzione - dir0 + 540) % 360) - 180;
    const q0 = this.mostrata && this.mostrata.quota != null ? this.mostrata.quota : p.quota;
    this.mostrata = Object.assign({}, p, {
      lat: p.lat + (this.scarto ? this.scarto.lat : 0), lon: p.lon + (this.scarto ? this.scarto.lon : 0),
      direzione: dir0 == null ? null : (dir0 + dd * (1 - f) + 360) % 360,
      quota: p.quota == null ? null : q0 + (p.quota - q0) * (1 - f)
    });
    return this.mostrata;
  },

  ciclo(t) {
    if (!this.attiva) return;
    this._raf = requestAnimationFrame((x) => this.ciclo(x));
    // In crociera la mappa scorre di pochi pixel al secondo: 12 disegni bastano e scaldano meno
    const veloce = Motore.sorgente === 'sim' && Sim.timer && Sim.moltiplicatore > 1;
    const passo = veloce ? 33 : (this.tipo === 'sotto' ? 85 : 66);
    const ms = t - this.ultimoFrame;
    if (ms < passo - 4 || !this.pronta) return;
    this.ultimoFrame = t;
    const vero = Volo.posizione();
    if (!vero) return;
    const p = this.ammorbidisci(vero, Math.min(ms, 500));
    this.sorveglia(ms);
    const m = this.mappa;
    if (this.tipo === 'sotto') {
      if (m.getVerticalFieldOfView() !== 36.87) m.setVerticalFieldOfView(36.87);
      this.marker.setLngLat([p.lon, p.lat]).setRotation(p.direzione || 0);
      if (!this.marcato) { this.marker.addTo(m); this.marcato = true; }
      if (!this.segue) return;
      const o = { center: [p.lon, p.lat], bearing: this.nordSu ? 0 : (p.direzione || 0), pitch: 0, elevation: 0,
        padding: innerWidth > innerHeight ? { top: 84, bottom: 0, left: 340, right: 0 } : { top: 90, bottom: $('v-basso').offsetHeight, left: 0, right: 0 } };
      if (this.zoomAuto) {
        const km = Math.max(6, Math.min(48, (p.quota || 0) / 1000 * 4.2));
        const voluto = Math.log2(40075 * Math.cos(rad(p.lat)) * m.getContainer().clientWidth / 512 / km);
        const z = m.getPitch() > 0 ? voluto : m.getZoom();
        o.zoom = z + (voluto - z) * Math.min(1, ms / 700);
      } else if (m.isZooming()) return;
      m.jumpTo(o);
    } else {
      if (this.marcato) { this.marker.remove(); this.marcato = false; }
      if (m.getVerticalFieldOfView() !== 58) m.setVerticalFieldOfView(58);
      const lato = this.tipo === 'pilota' ? 0 : (this.lato === 'sx' ? -90 : 90);
      const dir = ((p.direzione || 0) + lato + this.sguardo.x + 360) % 360;
      const incl = Math.max(20, Math.min(85, 72 + this.sguardo.y));
      const alt = Math.max(p.quota || 0, 1500) + (m.getTerrain() && (p.quota || 0) < 6000 ? 1200 : 0);
      const o = m.calculateCameraOptionsFromCameraLngLatAltRotation([p.lon, p.lat], alt, dir, incl, 0);
      o.padding = { top: 0, bottom: 0, left: 0, right: 0 };
      m.jumpTo(o);
    }
  },

  // Se le viste inclinate scattano: prima meno pixel, poi via il rilievo
  sorveglia(ms) {
    if (this.tipo === 'sotto' || document.hidden) { this.lenti = 0; return; }
    this.lenti = Math.max(0, this.lenti + (ms > 170 ? 1 : -0.5));
    if (this.lenti < 25) return;
    this.lenti = 0;
    if (this.ratio > 1) {
      this.ratio = 1; this.mappa.setPixelRatio(1);
      avviso('Qualità ridotta per mantenere fluida la vista');
    } else if (this.mappa.getTerrain()) {
      this.senzaRilievo = true; this.applicaRilievo();
      avviso('Rilievo disattivato: il telefono non reggeva la fluidità');
    }
  },

  zooma(d) {
    if (!this.mappa || this.tipo !== 'sotto') return;
    this.zoomAuto = false;
    this.mappa.jumpTo({ zoom: this.mappa.getZoom() + d * 0.8 });
    this.tasti();
  },

  /* ---------- Pannelli ---------- */

  tasti() {
    const s = this.tipo === 'sotto';
    document.querySelectorAll('#v-tab .seg').forEach((b) => b.classList.toggle('attivo', b.dataset.t === this.tipo));
    ['v-nord', 'v-piu', 'v-meno'].forEach((i) => { $(i).hidden = !s; });
    $('v-lato').hidden = this.tipo !== 'finestrino';
    $('v-nord').textContent = this.nordSu ? 'Nord su' : 'Rotta su';
    $('v-lato').textContent = this.lato === 'sx' ? '◀ Lato sin.' : 'Lato des. ▶';
    $('v-centra').hidden = s ? (this.segue && this.zoomAuto) : (Math.abs(this.sguardo.x) < 2 && Math.abs(this.sguardo.y) < 2);
  },

  aggiornaPannello() {
    if (!this.attiva) return;
    const p = Volo.posizione(), v = Volo.v;
    this.aggiornaNotte();
    // Stato: sempre dichiarato se REALE o STIMATO
    const e = $('v-stato');
    let testo = 'NESSUNA POSIZIONE', cl = 'spento';
    if (p) {
      if (p.tipo === 'REALE') { testo = 'REALE'; cl = 'reale'; }
      else if (p.tipo === 'STIMATO') { testo = 'STIMATO ± ' + Math.round(p.errore) + ' km'; cl = 'attesa'; }
      else if (p.tipo === 'SIMULATO') { testo = 'SIMULATO'; cl = 'simulato'; }
      else if (p.tipo === 'PERSO') { testo = 'GPS PERSO'; cl = 'perso'; }
      else {
        const s = Motore.stato();
        testo = s === 'NEGATO' ? 'GPS NEGATO' : (s === 'IN ATTESA' ? 'CERCO IL GPS ' + durata((Date.now() - Motore.inizioAttesa) / 1000) : 'GPS SPENTO');
        cl = s === 'IN ATTESA' ? 'attesa' : 'perso';
      }
    }
    e.textContent = testo; e.className = 'v-stato ' + cl;
    $('v-fase').textContent = v ? NOMI_FASE_VOLO[v.fase] : 'Nessun volo preparato';
    const arr = v && v.stato !== 'atterrato' ? Volo.arrivo(p) : null;
    $('v-arrivo').textContent = v ? (v.stato === 'atterrato' ? 'Arrivato a ' + AEROPORTI[v.dir.split('-')[1]].nome :
      AEROPORTI[v.dir.split('-')[1]].nome + ' · ' + num(Math.round(arr.km)) + ' km · ' +
      (v.stato === 'volo' ? 'circa ' + durataTesto(arr.sec) : 'volo di circa ' + durataTesto(arr.sec))) : '';
    $('v-decollato2').hidden = !(v && v.stato === 'attesa' && p && p.tipo !== 'SIMULATO' && p.tipo !== 'REALE');

    const stim = p && p.tipo === 'STIMATO' ? '~' : '';
    $('v-vel').textContent = p && p.velocita != null ? stim + num(Math.round(p.velocita * 3.6)) : '—';
    $('v-quota').textContent = p && p.quota != null ? stim + num(Math.round(p.quota / 10) * 10) : '—';
    $('v-dir').textContent = p && p.direzione != null ? Math.round(p.direzione) % 360 + '° ' + cardinale(p.direzione) : '—';

    // Cosa c'è là fuori
    const box = $('v-lista'), senza = v && v.lato === 'no';
    box.innerHTML = '';
    if (!p) { $('v-lista-titolo').textContent = 'Prepara un volo dalla schermata iniziale'; $('v-trapoco').textContent = ''; return; }
    let righe, titolo;
    if (this.tipo === 'sotto') {
      titolo = 'Vicino a te';
      const q = (p.quota || 0) / 1000;
      righe = Luoghi.attorno(p, Math.max(20, q * 4), 4).filter((o) => o.p.tipo !== 'a' || q < 3)
        .sort((a, b) => (a.d - a.p.imp * 6) - (b.d - b.p.imp * 6));
    } else {
      const lato = this.tipo === 'pilota' ? 'su' : (senza ? 'no' : this.lato);
      titolo = this.tipo === 'pilota' ? 'Davanti a te' : (senza ? 'Ai lati' : (this.lato === 'sx' ? 'Dal lato sinistro' : 'Dal lato destro'));
      righe = Luoghi.visibili(p, lato, this.notte);
    }
    const n = this.tuttiVisibili ? 8 : 2;
    $('v-lista-titolo').textContent = titolo + (righe.length > 2 ? (this.tuttiVisibili ? '  ▾' : '  ▴') : '');
    righe.slice(0, n).forEach((o) => {
      const b = document.createElement('button');
      b.type = 'button';
      const a = document.createElement('b'), c = document.createElement('span');
      a.textContent = o.p.nome;
      const r = Math.abs(o.rel), dove = o.d < 6 ? 'qui sotto' :
        (this.tipo === 'finestrino' && !senza ? (r < 65 ? 'avanti' : (r > 115 ? 'dietro' : 'di fianco')) :
          (r < 25 ? 'davanti' : (r > 155 ? 'dietro' : (o.rel < 0 ? '◀ a sinistra' : 'a destra ▶'))));
      c.textContent = Math.round(o.d) + ' km · ' + dove;
      b.append(a, c);
      b.addEventListener('click', () => this.scheda(o.p));
      box.appendChild(b);
    });
    if (!righe.length) box.innerHTML = '<span class="v-vuoto">Niente di riconoscibile in questo momento</span>';
    const tp = Luoghi.traPoco(p, this.tipo === 'sotto' || senza ? 'no' : (this.tipo === 'pilota' ? 'su' : this.lato), this.notte);
    $('v-trapoco').textContent = tp ? 'Tra ' + Math.round(tp.min) + ' min: ' + tp.p.nome + ' ' + tp.lato : '';
    if (!$('v-foglio').hidden) this.disegnaFoglio();
  },

  tocca(e) {
    const r = 18, q = this.mappa.queryRenderedFeatures([[e.point.x - r, e.point.y - r], [e.point.x + r, e.point.y + r]], { layers: ['nomi', 'punti'] });
    if (!q.length) { $('v-scheda').hidden = true; return; }
    q.sort((a, b) => b.properties.imp - a.properties.imp);
    this.scheda(Luoghi.tutti[q[0].properties.i]);
  },

  scheda(p) {
    const pos = Volo.posizione();
    $('v-s-nome').textContent = p.nome;
    $('v-s-dato').textContent = (p.valore === '' ? '' : TIPI[p.tipo] + ' · ') + Luoghi.dato(p) + (pos ? ' · a ' + num(Math.round(distanza(pos, p) / 1000)) + ' km' : '');
    $('v-s-nota').textContent = p.nota;
    $('v-scheda').hidden = false;
  },

  disegnaFoglio() {
    const v = Volo.v, sim = Motore.sorgente === 'sim';
    document.querySelectorAll('#v-luce .scelta').forEach((b) => b.classList.toggle('attivo', b.dataset.v === this.luce));
    $('v-esagera-riga').hidden = !this.rilievo;
    $('v-esagera').value = this.esagera;
    $('v-esagera-val').textContent = this.esagera.toLocaleString('it-IT') + 'x';
    $('v-f-volo').hidden = !v || v.stato === 'atterrato';
    $('v-decollato').hidden = !v || v.stato !== 'attesa' || (!sim && Volo.segnale()); // col GPS attivo il decollo si riconosce da solo
    $('v-sposta-riga').hidden = !v || v.stato !== 'volo';
    if (v && v.decollo) $('v-ora-decollo').textContent = oraMin(v.decollo);
    $('v-f-sim').hidden = !sim;
    if (sim) {
      $('v-sim-pausa').textContent = Sim.timer ? 'Pausa' : 'Riprendi';
      $('v-sim-vel').textContent = 'Velocità ' + Sim.moltiplicatore + 'x';
      $('v-sim-gps').textContent = Sim.senzaSegnale ? 'Riaccendi il GPS finto' : 'Spegni il GPS finto';
    }
  }
};
