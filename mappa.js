// FlyEye — mappa.js (punti 3 e 4: mappa MapLibre che legge solo dal telefono)
// La mappa chiede le tile con indirizzi "flyeye://fonte/z/x/y": il protocollo
// personalizzato le legge dall'archivio IndexedDB, mai dalla rete.
// Se una tile manca, usa la tile "madre" di uno zoom più basso, ingrandita:
// così non compaiono buchi neri dove il dettaglio alto non è stato scaricato.
'use strict';

// Tile trasparente 1×1 per le zone non scaricate (si vede lo sfondo scuro)
const PNG_VUOTO = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0)
).buffer;

// Tile di quota piatta (livello del mare) dove il rilievo non è stato scaricato
let _demPiatta = null;
async function demPiatta() {
  if (!_demPiatta) {
    const c = new OffscreenCanvas(256, 256), x = c.getContext('2d');
    x.fillStyle = 'rgb(128,0,0)';
    x.fillRect(0, 0, 256, 256);
    _demPiatta = await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer();
  }
  return _demPiatta.slice(0);
}

const MAX_LIVELLI_RISERVA = 6; // fino a quanti zoom più in basso cercare la tile madre

const Mappa = {
  protocolloPronto: false,
  tileServite: 0,     // tile lette dall'archivio
  tileRiserva: 0,     // tile ricavate ingrandendo una tile madre
  tileMancanti: 0,    // tile non disponibili nemmeno come riserva
  _bitmap: new Map(), // ultime tile madri decodificate (per non decodificarle ogni volta)

  disponibile() {
    return typeof maplibregl !== 'undefined';
  },

  registraProtocollo() {
    if (this.protocolloPronto || !this.disponibile()) return;
    maplibregl.addProtocol('flyeye', async (params) => {
      // params.url = "flyeye://s2-2025/13/4400/3150"
      const [fonte, z, x, y] = params.url.slice('flyeye://'.length).split('/');
      try {
        const dati = await this.tileConRiserva(fonte, Number(z), Number(x), Number(y));
        if (dati) return { data: dati };
      } catch (e) { /* archivio non leggibile: tile vuota */ }
      this.tileMancanti++;
      if (fonte === FONTE_DEM) return { data: await demPiatta() };
      return { data: PNG_VUOTO.slice(0) };
    });
    this.protocolloPronto = true;
  },

  async tileConRiserva(fonte, z, x, y) {
    const v = await Archivio.leggiTile(chiaveTile(fonte, z, x, y));
    if (v) { this.tileServite++; return v.dati; }
    if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return null;
    for (let d = 1; d <= MAX_LIVELLI_RISERVA && z - d >= 0; d++) {
      const pz = z - d, px = x >> d, py = y >> d;
      const chiave = chiaveTile(fonte, pz, px, py);
      const p = await Archivio.leggiTile(chiave);
      if (p) {
        this.tileRiserva++;
        if (fonte === FONTE_DEM) return this.ritagliaDem(p.dati, d, x - (px << d), y - (py << d));
        return this.ritaglia(chiave, p.dati, d, x - (px << d), y - (py << d));
      }
    }
    return null;
  },

  // Ritaglia dalla tile madre la parte corrispondente e la ingrandisce a 256×256
  async ritaglia(chiave, dati, d, ox, oy) {
    const img = await this.bitmap(chiave, dati);
    const lato = img.width / (1 << d);
    const c = new OffscreenCanvas(256, 256);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, ox * lato, oy * lato, lato, lato, 0, 0, 256, 256);
    const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    return blob.arrayBuffer();
  },

  // Come ritaglia, ma per le quote: interpola i metri, non i colori
  async ritagliaDem(dati, d, ox, oy) {
    const o = await demPixel(dati), s = o.px.data, n = 256, k = 1 << d;
    const h = (x, y) => { const i = (y * n + x) * 4; return s[i] * 256 + s[i + 1] + s[i + 2] / 256; };
    const out = new ImageData(n, n);
    for (let y = 0; y < n; y++) {
      const fy = Math.max(0, Math.min(n - 1.001, (oy * n + y + 0.5) / k - 0.5)), y0 = Math.floor(fy), v = fy - y0;
      for (let x = 0; x < n; x++) {
        const fx = Math.max(0, Math.min(n - 1.001, (ox * n + x + 0.5) / k - 0.5)), x0 = Math.floor(fx), u = fx - x0;
        const q = (h(x0, y0) * (1 - u) + h(x0 + 1, y0) * u) * (1 - v) + (h(x0, y0 + 1) * (1 - u) + h(x0 + 1, y0 + 1) * u) * v;
        const i = (y * n + x) * 4, g = Math.floor(q);
        out.data[i] = g >> 8; out.data[i + 1] = g & 255; out.data[i + 2] = Math.floor((q - g) * 256); out.data[i + 3] = 255;
      }
    }
    o.px = out;
    return demSalva(o);
  },

  async bitmap(chiave, dati) {
    if (this._bitmap.has(chiave)) {
      const b = this._bitmap.get(chiave);
      this._bitmap.delete(chiave);
      this._bitmap.set(chiave, b);
      return b;
    }
    const b = await createImageBitmap(new Blob([dati], { type: 'image/jpeg' }));
    this._bitmap.set(chiave, b);
    if (this._bitmap.size > 16) this._bitmap.delete(this._bitmap.keys().next().value);
    return b;
  },

  stile(fonteId) {
    const f = FONTI[fonteId];
    return {
      version: 8,
      sources: {
        sat: {
          type: 'raster',
          tiles: ['flyeye://' + fonteId + '/{z}/{x}/{y}'],
          tileSize: 256,
          maxzoom: f.zoomMax,
          attribution: f.attribuzione
        }
      },
      layers: [
        { id: 'sfondo', type: 'background', paint: { 'background-color': '#0b0f14' } },
        { id: 'sat', type: 'raster', source: 'sat' }
      ]
    };
  },

  // Crea una mappa satellitare nel contenitore indicato. Restituisce la mappa o null.
  crea(contenitore, opzioni = {}) {
    if (!this.disponibile()) return null;
    this.registraProtocollo();
    const m = new maplibregl.Map(Object.assign({
      container: contenitore,
      style: this.stile(FONTE_SAT),
      minZoom: 4,
      maxZoom: 16,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      attributionControl: { compact: true },
      fadeDuration: 0
    }, opzioni));
    m.touchZoomRotate.disableRotation();
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    m.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');
    m.on('error', (e) => console.warn('Mappa:', e && e.error ? e.error.message : e));
    // Crediti chiusi all'avvio (si aprono toccando la "i"): non coprono la mappa
    m.on('load', () => {
      m.getContainer().querySelectorAll('.maplibregl-compact-show')
        .forEach((el) => el.classList.remove('maplibregl-compact-show'));
    });
    return m;
  }
};

/* =====================================================================
   MAPPA DI CONTROLLO nella schermata "Scarica tratta"
   Mostra le tratte (rotta e bordo del corridoio) e, se richiesto,
   segue l'aereo (simulatore o GPS) per controllare che non ci siano buchi.
   Usa rotta(), puntoIntermedio(), puntoDa() di app.js (caricato dopo,
   ma queste funzioni vengono chiamate solo quando l'app è già partita).
   ===================================================================== */
const SVG_AEREO =
  '<svg viewBox="0 0 24 24" width="36" height="36" aria-hidden="true">' +
  '<path d="M12 1.5c.8 0 1.4.7 1.4 1.6V9l7.8 4.7v2.1l-7.8-2.4v5l2.3 1.8v1.6L12 20.9l-3.7.9v-1.6l2.3-1.8v-5' +
  'l-7.8 2.4v-2.1L10.6 9V3.1c0-.9.6-1.6 1.4-1.6z" fill="#ffb84d" stroke="#0b0f14" stroke-width="1"/></svg>';

const MappaTratte = {
  mappa: null,
  zone: [],
  marker: null,
  markerSullaMappa: false,
  segui: false,

  // Riquadro che contiene il corridoio della tratta
  limiti(zona) {
    const r = geoRiquadro([zona.a, zona.b], CORRIDOIO.mezzaLarghezzaKm);
    return [[r.ovest, r.sud], [r.est, r.nord]];
  },

  mostra(zone) {
    this.zone = zone;
    const box = document.getElementById('mappa');
    if (this.mappa) { this.mappa.resize(); return; }
    if (!Mappa.disponibile()) { box.textContent = 'Libreria mappa non caricata.'; return; }
    try {
      this.mappa = Mappa.crea(box, {
        bounds: this.limiti(zone[0]),
        fitBoundsOptions: { padding: 20 }
      });
    } catch (e) {
      box.textContent = 'Impossibile creare la mappa (WebGL non disponibile?): ' + e.message;
      return;
    }
    const m = this.mappa;
    const zEl = document.getElementById('mappa-zoom');
    const scrivi = () => { zEl.textContent = 'Zoom ' + m.getZoom().toFixed(1); };
    m.on('zoom', scrivi);
    m.on('load', () => {
      scrivi();
      m.addSource('rotte', { type: 'geojson', data: this.disegno() });
      m.addLayer({
        id: 'corridoi', type: 'line', source: 'rotte',
        filter: ['==', ['get', 'tipo'], 'corridoio'],
        paint: { 'line-color': '#4cc2ff', 'line-width': 1.5, 'line-opacity': 0.8, 'line-dasharray': [3, 2] }
      });
      m.addLayer({
        id: 'rotte', type: 'line', source: 'rotte',
        filter: ['==', ['get', 'tipo'], 'rotta'],
        paint: { 'line-color': '#ffb84d', 'line-width': 2.5, 'line-opacity': 0.9 }
      });
    });
    // Se l'utente trascina la mappa, smette di seguire l'aereo
    m.on('dragstart', () => { if (this.segui) this.impostaSegui(false); });
  },

  // GeoJSON con rotta e bordo del corridoio di ogni tratta
  disegno() {
    const features = [];
    const lonLat = (p) => [p.lon, p.lat];
    this.zone.forEach((z) => {
      const linea = [];
      for (let i = 0; i <= 40; i++) linea.push(lonLat(puntoIntermedio(z.a, z.b, i / 40)));
      features.push({ type: 'Feature', properties: { tipo: 'rotta' }, geometry: { type: 'LineString', coordinates: linea } });
      features.push({ type: 'Feature', properties: { tipo: 'corridoio' },
        geometry: { type: 'LineString', coordinates: this.contorno(z.a, z.b, CORRIDOIO.mezzaLarghezzaKm).map(lonLat) } });
    });
    return { type: 'FeatureCollection', features };
  },

  // Contorno del corridoio: lato sinistro, curva attorno all'arrivo, lato destro, curva attorno alla partenza
  contorno(a, b, km) {
    const m = km * 1000, n = 40, sx = [], dx = [];
    for (let i = 0; i <= n; i++) {
      const p = puntoIntermedio(a, b, i / n);
      const dir = i < n ? rotta(p, b) : rotta(puntoIntermedio(a, b, 0.999), b);
      sx.push(puntoDa(p, dir - 90, m));
      dx.push(puntoDa(p, dir + 90, m));
    }
    const dirB = rotta(puntoIntermedio(a, b, 0.999), b);
    const dirA = rotta(a, b);
    const anello = sx.slice();
    for (let g = -80; g <= 80; g += 10) anello.push(puntoDa(b, dirB + g, m));
    anello.push(...dx.reverse());
    for (let g = 100; g <= 260; g += 10) anello.push(puntoDa(a, dirA + g, m));
    anello.push(sx[0]);
    return anello;
  },

  centra(zona) {
    if (!this.mappa) return;
    this.impostaSegui(false);
    this.mappa.fitBounds(this.limiti(zona), { padding: 20 });
  },

  impostaSegui(si) {
    this.segui = si;
    const b = document.getElementById('btn-mappa-segui');
    if (b) {
      b.textContent = si ? 'Segui l\'aereo: sì' : 'Segui l\'aereo: no';
      b.classList.toggle('attivo', si);
    }
    if (si && this.mappa) {
      if (this.mappa.getZoom() < 9) this.mappa.setZoom(11);
      this.aggiornaAereo(Motore.dato);
    }
  },

  // Chiamata a ogni nuovo dato del motore posizione
  aggiornaAereo(d) {
    if (!this.mappa) return;
    if (!d) {
      if (this.marker && this.markerSullaMappa) { this.marker.remove(); this.markerSullaMappa = false; }
      return;
    }
    if (!this.marker) {
      const el = document.createElement('div');
      el.className = 'aereo-marker';
      el.innerHTML = SVG_AEREO;
      this.marker = new maplibregl.Marker({ element: el, rotationAlignment: 'map' });
    }
    this.marker.setLngLat([d.lon, d.lat]).setRotation(d.direzione || 0);
    if (!this.markerSullaMappa) { this.marker.addTo(this.mappa); this.markerSullaMappa = true; }
    const visibile = this.mappa.getContainer().offsetParent !== null;
    if (this.segui && visibile) this.mappa.jumpTo({ center: [d.lon, d.lat] });
  },

  // Dopo un download o una cancellazione: ridisegna le tile leggendo di nuovo l'archivio
  ricarica() {
    if (!this.mappa) return;
    Mappa._bitmap.clear();
    const src = this.mappa.getSource('sat');
    if (src && src.setTiles) src.setTiles(['flyeye://' + FONTE_SAT + '/{z}/{x}/{y}']);
  }
};
