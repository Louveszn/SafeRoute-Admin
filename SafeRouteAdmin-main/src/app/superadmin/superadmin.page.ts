// super-admin.page.ts
import { Component, AfterViewInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, AlertController } from '@ionic/angular';
import { SidebarComponent } from '../sidebar/sidebar.component';
import * as L from 'leaflet';

import {
  Firestore,
  collection, where, query as fsQuery, collectionData,
  Timestamp,
} from '@angular/fire/firestore';
import { Subscription } from 'rxjs';

/* ---------- Types ---------- */
type ReportStatus = 'pending' | 'verified' | 'resolved';
interface ReportDoc {
  id?: string;
  category?: string;
  description?: string;
  barangay?: string;
  datetime?: any;
  lat?: number | string;
  lng?: number | string;
  status?: ReportStatus;
  landmark?: string;
  createdBy?: string;
  color?: string;
}

type PointEx = {
  id?: string;
  lat: number; lng: number; color: string;
  category?: string; when?: Date;
  barangay?: string; landmark?: string; description?: string; status?: ReportStatus;
};

type ClusterEx = { center: { lat: number; lng: number }; points: PointEx[] };

@Component({
  selector: 'app-super-admin',
  templateUrl: './superadmin.page.html', // <-- ensure filename matches your HTML
  styleUrls: ['./superadmin.page.scss'], // <-- ensure filename matches your SCSS
  standalone: true,
  imports: [IonicModule, CommonModule, FormsModule, SidebarComponent],
})
export class SuperAdminPage implements AfterViewInit, OnDestroy {
  /* Map & layers */
  private map!: L.Map;
  private outlineLayer = L.layerGroup();      // all barangay borders
  private outlineFocusLayer = L.layerGroup(); // highlight selected
  private clusterLayer = L.layerGroup();
  private reportHaloLayer = L.layerGroup();
  private reportDotLayer = L.layerGroup();

  private resizeHandler = () => this.map?.invalidateSize();

  /* UI state (read-only page) */
  selected = new Set<string>();
  readonly SHOW_ALL_WHEN_NONE_SELECTED = true;

  barangayList: string[] = [];
  selectedBarangay: string = '__ALL__'; // "__ALL__" = show all

  /* Colors (same as Zones) */
  private catColor: Record<string, string> = {
    Theft: '#e11d48',
    Assault: '#2563eb',
    Flood: '#0ea5e9',
    'Car Accident': '#f97316',
    'Blocked Lane': '#22c55e',
    Others: '#6b7280',
  };
  private dangerColor(score01: number): string {
    if (score01 < 0.33) return '#ffff00'; // Low
    if (score01 < 0.66) return '#ffa500'; // Medium
    return '#ff0000';                     // High
  }

  /* Radii (same as Zones) */
  private readonly HALO_RADIUS_M = 100;
  private readonly CLUSTER_RADIUS_M = 300;

  /* Barangay polygons (5 barangays) */
  private POLYGONS: Record<string, [number, number][]> = {
    'Carig Sur': [
      [17.66301947673273, 121.73118056780248],
      [17.650777604730315, 121.7363049725038],
      [17.648095285699988, 121.74142937724469],
      [17.646994835565994, 121.7474198785615],
      [17.647613839593724, 121.75781303747257],
      [17.64630705081782, 121.76113307434694],
      [17.65634844734729, 121.76726792509308],
      [17.662056662792782, 121.7737636494125],
      [17.671068730302334, 121.75253549600292],
    ],
    'Carig Norte': [
      [17.671624175550466, 121.75279319559237],
      [17.672237528276824, 121.74996078301383],
      [17.67332111298083, 121.74805105029046],
      [17.671787736482027, 121.74712837043535],
      [17.681661811641, 121.73468332259671],
      [17.68650365860692, 121.741034546962],
      [17.685115906896026, 121.74414498449481],
      [17.685313, 121.757698],
      [17.683964, 121.765294],
      [17.685068, 121.772676],
      [17.684542, 121.779993],
      [17.664244, 121.770551],
    ],
    'Linao East': [
      [17.653743857017393, 121.73299772466706],
      [17.649092512763534, 121.71937432688945],
      [17.645146066156926, 121.72080126212546],
      [17.6462195899607, 121.7286011259559],
      [17.646833029272294, 121.7316266578886],
      [17.65229853844148, 121.73136629557996],
      [17.65253368248669, 121.73312582478904],
    ],
    'Linao West': [
      [17.648167710601882, 121.7070070603481],
      [17.66948759569577, 121.71155406737171],
      [17.653029482477105, 121.72105254734704],
      [17.64898010205808, 121.71935316957513],
      [17.648167710601882, 121.7070070603481],
    ],
    'Linao Norte': [
      [17.653767069733973, 121.73300244317701],
      [17.677981484640267, 121.72552487289595],
      [17.66942999982645, 121.7115730269331],
      [17.653057626072606, 121.7210653878961],
    ],
  };

  private reportsSub?: Subscription;
  private allReports: ReportDoc[] = [];

  constructor(private alertCtrl: AlertController, private fs: Firestore) {}

  /* Lifecycle */
  ngAfterViewInit(): void {
    // Map
    this.map = L.map('map', { zoomControl: true, attributionControl: true })
      .setView([17.6333, 121.7220], 14);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);

    this.outlineLayer.addTo(this.map);
    this.outlineFocusLayer.addTo(this.map);
    this.clusterLayer.addTo(this.map);
    this.reportHaloLayer.addTo(this.map);
    this.reportDotLayer.addTo(this.map);

    window.addEventListener('resize', this.resizeHandler, { passive: true });
    this.map.whenReady(() => setTimeout(() => this.map.invalidateSize(), 80));

    // Build barangay list from polygons
    this.barangayList = Object.keys(this.POLYGONS);

    // Draw all barangay borders
    this.drawAllBarangays();

    // ✅ Automatically fit to ALL barangays on load
    this.fitAllBarangays();

    // Subscribe to VERIFIED reports (read-only)
    this.subscribeReports();
  }

  ngOnDestroy(): void {
    this.reportsSub?.unsubscribe();
    [this.reportHaloLayer, this.reportDotLayer, this.clusterLayer, this.outlineLayer, this.outlineFocusLayer]
      .forEach(l => l.clearLayers());
    this.map?.remove();
    // @ts-ignore
    this.map = undefined;
    window.removeEventListener('resize', this.resizeHandler as any);
  }

  /* Template hooks */
  isSelected(cat: string) { return this.selected.has(cat); }
  toggleCategory(cat: string) {
    if (this.selected.has(cat)) this.selected.delete(cat); else this.selected.add(cat);
    this.renderReports();
  }

  onBarangayChange() {
    const sel = this.selectedBarangay;
    // focus specific polygon or clear focus
    this.focusBarangay(sel === '__ALL__' ? null : sel);

    // Fit view to selection
    if (sel === '__ALL__') {
      this.fitAllBarangays();
    } else {
      const coords = this.POLYGONS[sel];
      if (coords && coords.length >= 3) {
        const polygon = L.polygon(coords);
        this.map.fitBounds(polygon.getBounds(), { padding: [20, 20] });
      }
    }
    this.renderReports();
  }

  /* Reports (verified only) */
  private subscribeReports() {
    const q = fsQuery(collection(this.fs, 'reports'), where('status', '==', 'verified'));
    this.reportsSub = collectionData(q, { idField: 'id' }).subscribe({
      next: (rows: any) => { this.allReports = rows as ReportDoc[]; this.renderReports(); },
      error: (e) => console.error('reports subscribe error', e),
    });
  }

  private renderReports() {
    this.reportDotLayer.clearLayers();
    this.reportHaloLayer.clearLayers();
    this.clusterLayer.clearLayers();

    const hasCatFilter = this.selected.size > 0;
    const active = this.allReports.filter(r => {
      const inCat = hasCatFilter ? (r.category && this.selected.has(r.category!)) : true;
      const inBrgy = this.selectedBarangay === '__ALL__'
        ? true
        : (r.barangay?.trim() === this.selectedBarangay);
      return inCat && inBrgy;
    });

    const points: PointEx[] = [];
    active.forEach((r) => {
      const c = this.coordsOf(r);
      if (!c) return;
      const color = r.color || this.catColor[r.category || 'Others'] || '#6b7280';
      const when = this.toDate(r.datetime);
      points.push({
        id: r.id, lat: c.lat, lng: c.lng, category: r.category, color, when,
        barangay: r.barangay, landmark: r.landmark, description: r.description, status: r.status
      });
    });

    // ---- Proximity clustering @ 300 m (minPts=2) ----
    let clusters: ClusterEx[] = [];
    if (points.length) clusters = this.clusterByProximity(points, this.CLUSTER_RADIUS_M, 2);

    this.drawClusters(clusters);

    // per-report dots + halos + popups
    points.forEach((p) => {
      const popupHtml = this.buildReportPopup(p);

      const dotIcon = L.divIcon({
        html: `<div style="background:${p.color};width:20px;height:20px;border-radius:50%;border:2px solid white"></div>`,
        iconSize: [20, 20],
        className: '',
      });
      L.marker([p.lat, p.lng], { icon: dotIcon })
        .bindPopup(popupHtml, { maxWidth: 280 })
        .addTo(this.reportDotLayer);

      L.circle([p.lat, p.lng], {
        radius: this.HALO_RADIUS_M,
        color: p.color,
        fillColor: p.color,
        fillOpacity: 0.15,
        weight: 2,
        bubblingMouseEvents: true,
        interactive: true,
      })
        .bindPopup(popupHtml, { maxWidth: 280 })
        .addTo(this.reportHaloLayer);
    });
  }

  /* ---------- Proximity clustering (radius = 300m) ---------- */
  private clusterByProximity(points: PointEx[], radiusM = 300, minPts = 2): ClusterEx[] {
    const n = points.length;
    if (n < minPts) return [];

    // Union-Find
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x])));
    const unite = (a: number, b: number) => {
      const pa = find(a), pb = find(b);
      if (pa !== pb) parent[pb] = pa;
    };

    // connect within radius
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const d = this.haversine(points[i].lat, points[i].lng, points[j].lat, points[j].lng);
        if (d <= radiusM) unite(i, j);
      }
    }

    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r)!.push(i);
    }

    const clusters: ClusterEx[] = [];
    groups.forEach(idxList => {
      if (idxList.length < minPts) return;
      const pts = idxList.map(i => points[i]);
      const center = this.centroidMean(pts);
      clusters.push({ center, points: pts });
    });

    return clusters;
  }

  private centroidMean(pts: { lat: number; lng: number }[]): { lat: number; lng: number } {
    const lat = pts.reduce((a, p) => a + p.lat, 0) / pts.length;
    const lng = pts.reduce((a, p) => a + p.lng, 0) / pts.length;
    return { lat, lng };
  }

  /* ---------- Danger scoring & drawing (same formula as Zones) ---------- */
  private drawClusters(clusters: ClusterEx[]) {
    this.clusterLayer.clearLayers();
    if (!clusters.length) return;

    const avgDist = (pts:{lat:number;lng:number}[], c:{lat:number;lng:number}) =>
      pts.reduce((s,p)=> s + this.haversine(p.lat, p.lng, c.lat, c.lng), 0) / (pts.length || 1);

    const counts = clusters.map(c => c.points.length);
    const avgD   = clusters.map(c => avgDist(c.points, c.center)); // meters

    const cMin = Math.min(...counts), cMax = Math.max(...counts);
    const dMin = Math.min(...avgD),   dMax = Math.max(...avgD);

    const normCount = (v:number) => (cMax===cMin ? 1 : (v - cMin) / (cMax - cMin));
    const normCompact = (v:number) => (dMax===dMin ? 1 : 1 - (v - dMin) / (dMax - dMin));

    clusters.forEach((c, i) => {
      const score = 0.65 * normCount(counts[i]) + 0.35 * normCompact(avgD[i]);
      const color = this.dangerColor(score);

      L.circle([c.center.lat, c.center.lng], {
        color, fillColor: color, fillOpacity: 0.45,
        radius: this.CLUSTER_RADIUS_M, bubblingMouseEvents: true, interactive: true,
      })
        .bindPopup(
          `<b>Risk Level:</b> ${score<.33?'Low':score<.66?'Medium':'High'}<br>
           <b>Total Incidents:</b> ${counts[i]}<br>
           <b>Avg. Spread:</b> ${avgD[i].toFixed(0)} m<br>
           <b>Proximity Radius:</b> ${this.CLUSTER_RADIUS_M} m`,
          { maxWidth: 320 }
        )
        .addTo(this.clusterLayer);
    });
  }

  /* ---------- Popups for individual reports (read-only info) ---------- */
  private buildReportPopup(p: PointEx): string {
    const dt = p.when ? this.formatDateTime(p.when) : '—';
    const cat = p.category || '—';
    const brgy = p.barangay || '—';
    const lm = p.landmark || '—';
    const desc = (p.description && p.description.trim().length ? p.description : '—');
    const st = (p.status || 'verified').toUpperCase();
    const lat = p.lat.toFixed(6);
    const lng = p.lng.toFixed(6);

    return `
      <div style="font: 14px/1.3 system-ui, -apple-system, Segoe UI, Roboto, Arial, sans-serif;">
        <div style="font-weight:700;margin-bottom:6px;">Incident Report</div>
        <div><b>Category:</b> ${this.escapeHtml(cat)}</div>
        <div><b>Barangay:</b> ${this.escapeHtml(brgy)}</div>
        <div><b>Landmark:</b> ${this.escapeHtml(lm)}</div>
        <div><b>Description:</b> ${this.escapeHtml(desc)}</div>
        <div><b>Date / Time:</b> ${dt}</div>
        <div><b>Coords:</b> ${lat}, ${lng}</div>
        <div><b>Status:</b> ${st}</div>
      </div>
    `;
  }

  private formatDateTime(d: Date): string {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric', month: 'short', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(d);
  }
  private escapeHtml(s: string): string {
    return (s || '').replace(/[&<>"']/g, c => (
      { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' } as any
    )[c]);
  }

  /* ---------- Helpers ---------- */
  private coordsOf(r: ReportDoc): { lat: number; lng: number } | null {
    const toNum = (v:any)=> (typeof v==='number'?v: typeof v==='string'?parseFloat(v):NaN);
    const lat = toNum(r.lat); const lng = toNum(r.lng);
    return !isNaN(lat)&&!isNaN(lng) ? {lat,lng} : null;
  }
  private toDate(v:any): Date | undefined {
    if (!v) return undefined;
    if (v instanceof Date) return v;
    if (typeof (v as any)?.toDate === 'function') return (v as Timestamp).toDate();
    if (typeof v?.seconds === 'number') return new Date(v.seconds * 1000);
    const d = new Date(v); return isNaN(+d) ? undefined : d;
  }
  private haversine(lat1:number, lon1:number, lat2:number, lon2:number): number {
    const R = 6371000;
    const toRad = (d:number)=> d * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat/2)**2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon/2)**2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /* ---------- Barangay borders (all + focus) ---------- */
  private drawAllBarangays() {
    this.outlineLayer.clearLayers();
    for (const [name, coords] of Object.entries(this.POLYGONS)) {
      if (!coords || coords.length < 3) continue;
      L.polygon(coords, {
        color:'#ff4d4f', dashArray:'6 6', weight:2,
        fillColor:'#ffb3b6', fillOpacity:.08,
        bubblingMouseEvents:true, interactive:false,
      }).addTo(this.outlineLayer);
    }
  }

  private focusBarangay(name: string | null) {
    this.outlineFocusLayer.clearLayers();
    if (!name) return;
    const coords = this.POLYGONS[name];
    if (!coords || coords.length < 3) return;
    L.polygon(coords, {
      color:'#d4380d', weight:3,
      fillColor:'#ffb37c', fillOpacity:.12,
      bubblingMouseEvents:true, interactive:false,
    }).addTo(this.outlineFocusLayer);
  }

  /** ✅ Zoom and center map to show ALL barangay polygons */
  private fitAllBarangays() {
    const allCoords: [number, number][] = [];
    Object.values(this.POLYGONS).forEach(coords => {
      if (coords && coords.length >= 3) allCoords.push(...coords);
    });

    if (allCoords.length < 3) return;
    const polygon = L.polygon(allCoords);
    const bounds = polygon.getBounds();

    this.map.fitBounds(bounds, { padding: [30, 30] });
    this.map.setMaxBounds(bounds.pad(0.1));
  }

  /* ---------- Alerts ---------- */
  private async alert(header:string, message:string){
    const a=await this.alertCtrl.create({ header, message, buttons:['OK'] });
    await a.present();
  }
}
