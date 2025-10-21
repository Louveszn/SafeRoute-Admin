import { Component, AfterViewInit, OnDestroy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { IonicModule, AlertController } from '@ionic/angular';
import { SidebarComponent } from '../sidebar/sidebar.component';
import * as L from 'leaflet';

import {
  Firestore,
  collection, doc, addDoc, updateDoc, getDoc,
  collectionData, where, query as fsQuery,
  serverTimestamp, Timestamp,
} from '@angular/fire/firestore';

import { getAuth, onAuthStateChanged, User } from 'firebase/auth';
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
  userId?: string;
  createdBy?: string;     // lowercase email
  color?: string;
  severity?: number;
  createdAt?: any;
}

type PointEx = {
  id?: string;
  lat: number; 
  lng: number; 
  color: string;
  category?: string; 
  when?: Date;
  barangay?: string; 
  landmark?: string; 
  description?: string; 
  status?: ReportStatus;
  severity?: number;                
  datetime?: Date | string | null;  
};

type ClusterEx = { center: { lat: number; lng: number }; points: PointEx[] };

@Component({
  selector: 'app-zones',
  templateUrl: './zones.page.html',
  styleUrls: ['./zones.page.scss'],
  standalone: true,
  imports: [IonicModule, CommonModule, FormsModule, SidebarComponent],
})
export class ZonesPage implements AfterViewInit, OnDestroy {
  /* Map & layers */
  private map!: L.Map;
  private outlineLayer = L.layerGroup();
  private clusterLayer = L.layerGroup();
  private reportHaloLayer = L.layerGroup();
  private reportDotLayer = L.layerGroup();
  private freshLayer = L.layerGroup();

  private resizeHandler = () => this.map?.invalidateSize();
  private clickHandler?: (e: L.LeafletMouseEvent) => void;
  private prevCentroids: { lat: number; lng: number }[] | null = null;
  private canvasRenderer?: L.Canvas;     // reused Canvas renderer
  private sharedPopup?: L.Popup;         // one popup for all markers
  private _renderSeq = 0;         

  /* UI state */
  tapEnabled = false;
  reportOpen = false;
  lastLatLng: { lat: number; lng: number } | null = null;

  // multi-select category filter
  selected = new Set<string>();
  private readonly SHOW_ALL_WHEN_NONE_SELECTED = true;

  barangay = '';
  coordText = '';
  nowPreview = '';
  form = { category: '', customCategory: '', landmark: '', description: '' };

  private reportsSub?: Subscription;
  private authUnsub?: () => void;
  private allReports: ReportDoc[] = [];

  // live auth snapshot
  private uid: string | null = null;
  private email: string | null = null;

  // cache admin status per uid
  private adminCheckedForUid: string | null = null;
  private isAdminCached: boolean | null = null;

  /* Colors */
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

  /* Radii */
  private readonly HALO_RADIUS_M = 100;
  private readonly CLUSTER_RADIUS_M = 300;  // proximity radius

  /* Barangay outlines (trim to your data) */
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

  constructor(private alertCtrl: AlertController, private fs: Firestore) {}

  /* Lifecycle */
  ngAfterViewInit(): void {
    // AUTH LISTENER
    const auth = getAuth();
    this.authUnsub = onAuthStateChanged(auth, (user: User | null) => {
      this.uid = user?.uid || null;
      this.email = user?.email ? user.email.toLowerCase() : null;
      if (this.adminCheckedForUid !== this.uid) {
        this.adminCheckedForUid = null;
        this.isAdminCached = null;
      }
    });

    // Map
    this.map = L.map('map', { zoomControl: true, attributionControl: true })
      .setView([17.6333, 121.7220], 14);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);

    this.outlineLayer.addTo(this.map);
    this.clusterLayer.addTo(this.map);
    this.reportHaloLayer.addTo(this.map);
    this.reportDotLayer.addTo(this.map);
    this.freshLayer.addTo(this.map);

    // ⬇️ UPDATED: block taps outside barangay boundary
    this.clickHandler = (e: L.LeafletMouseEvent) => {
      if (!this.tapEnabled) return;

      const { lat, lng } = e.latlng;
      const coords = this.POLYGONS[this.barangay];
      if (!coords || coords.length < 3) return;

      const inside = this.isPointInsidePolygonLL([lat, lng], coords);
      if (!inside) {
        this.alert('Outside Barangay', 'You cannot report incidents outside your barangay boundary.');
        // Optionally close any open form
        this.reportOpen = false;
        return;
      }

      this.lastLatLng = { lat, lng };
      this.coordText = `${lat.toFixed(6)}, ${lng.toFixed(6)}`;
      this.openReport();
    };
    this.map.on('click', this.clickHandler);

    this.barangay = this.normalizeBarangay(localStorage.getItem('barangay') || 'Carig Sur');
    this.fitBarangay();

    this.subscribeReports();

    window.addEventListener('resize', this.resizeHandler, { passive: true });
    this.map.whenReady(() => setTimeout(() => this.map.invalidateSize(), 80));
  }

  ngOnDestroy(): void {
    this.reportsSub?.unsubscribe();
    if (this.authUnsub) this.authUnsub();
    if (this.map && this.clickHandler) this.map.off('click', this.clickHandler);
    [this.reportHaloLayer, this.reportDotLayer, this.clusterLayer, this.outlineLayer, this.freshLayer]
      .forEach(l => l.clearLayers());
    this.map?.remove();
    // @ts-ignore
    this.map = undefined;
    window.removeEventListener('resize', this.resizeHandler as any);
  }

  /* Template hooks */
  toggleTap() {
    this.tapEnabled = !this.tapEnabled;
    if (!this.tapEnabled) this.closeReport();
    if (this.tapEnabled) this.map.closePopup();
    this.renderReports();
  }
  isSelected(cat: string) { return this.selected.has(cat); }
  toggleCategory(cat: string) {
    if (this.selected.has(cat)) this.selected.delete(cat); else this.selected.add(cat);
    this.renderReports();
  }

  openReport() {
    this.nowPreview = new Date().toLocaleString();
    this.form = { category: '', customCategory: '', landmark: '', description: '' };
    this.reportOpen = true;
  }
  closeReport() { this.reportOpen = false; }

  /* Get latest auth snapshot */
  private getCurrentAuth(): { uid: string | null; email: string | null } {
    const auth = getAuth();
    const u = auth.currentUser;
    return {
      uid: u?.uid || this.uid,
      email: (u?.email || this.email || '').toLowerCase() || null,
    };
  }

  /* Admin detector: /admins/{uid} existence (cached per uid) */
  private async isAdmin(): Promise<boolean> {
    const { uid } = this.getCurrentAuth();
    if (!uid) return false;
    if (this.adminCheckedForUid === uid && this.isAdminCached != null) {
      return this.isAdminCached;
    }
    try {
      const snap = await getDoc(doc(this.fs, 'admins', uid));
      this.adminCheckedForUid = uid;
      this.isAdminCached = snap.exists();
      return this.isAdminCached;
    } catch {
      return false;
    }
  }

  // --- NEW: Check if this uid is admin for the given barangay
  private async isAdminForBarangay(uid: string, barangay: string): Promise<boolean> {
    if (!uid || !barangay) return false;

    try {
      const adminDoc = await getDoc(doc(this.fs, 'admins', uid));
      if (!adminDoc.exists()) return false;

      const data: any = adminDoc.data() || {};
      const current = this.normalizeBarangay(barangay);
      const norm = (s: any) => this.normalizeBarangay(String(s ?? ''));

      // Single string
      if (typeof data.barangay === 'string' && norm(data.barangay) === current) return true;

      // Arrays of strings
      if (Array.isArray(data.barangays) && data.barangays.map(norm).includes(current)) return true;
      if (Array.isArray(data.allowedBarangays) && data.allowedBarangays.map(norm).includes(current)) return true;

      // Single DocumentReference (or path-like)
      if (data.barangay_ref) {
        const m = await this.matchBarangayRef(data.barangay_ref, current);
        if (m) return true;
      }

      // Array of DocumentReferences
      if (Array.isArray(data.barangay_refs)) {
        for (const r of data.barangay_refs) {
          const m = await this.matchBarangayRef(r, current);
          if (m) return true;
        }
      }

      return false;
    } catch (e) {
      console.error('isAdminForBarangay() failed:', e);
      return false;
    }
  }

  // Accepts a DocumentReference OR a {path:string} OR a string path; compares to current
  private async matchBarangayRef(refOrPath: any, current: string): Promise<boolean> {
    try {
      let ref: any;
      if (refOrPath && typeof refOrPath === 'object' && typeof refOrPath.id === 'string') {
        ref = refOrPath;
      } else if (typeof refOrPath === 'string') {
        ref = doc(this.fs, refOrPath);
      } else if (refOrPath && typeof refOrPath.path === 'string') {
        ref = doc(this.fs, refOrPath.path);
      } else {
        return false;
      }

      const snap = await getDoc(ref);
      if (!snap.exists()) return false;

      const brgyDoc: any = snap.data() || {};
      const byName = this.normalizeBarangay(String(brgyDoc?.name ?? brgyDoc?.title ?? ''));
      if (byName && byName === current) return true;

      // Fallback: derive from doc id without using replaceAll (TS target safe)
      const byId = this.normalizeBarangay(String(snap.id || '').split('-').join(' '));
      return byId === current;
    } catch {
      return false;
    }
  }

  async saveReport() {
    const { uid, email } = this.getCurrentAuth();
    if (!uid || !email) {
      return this.alert('Not signed in', 'Please sign in to submit a report.');
    }
    if (!this.lastLatLng) {
      return this.alert('Missing location', 'Tap the map to choose a spot.');
    }

    const cat = this.form.category === 'Others'
      ? (this.form.customCategory || '').trim()
      : this.form.category;
    if (!cat) return this.alert('Missing info', 'Choose a category.');

    const { lat, lng } = this.lastLatLng;
    const color = this.catColor[cat] || this.catColor['Others'];

    // Admin page ⇒ always save as verified; Firestore rules will allow it only if user is in /admins
    const brgy = this.normalizeBarangay(this.barangay);
    const status: ReportStatus = 'verified';

    try {
      await addDoc(collection(this.fs, 'reports'), {
        category: cat,
        description: (this.form.description || '').trim(),
        landmark: (this.form.landmark || '').trim(),
        barangay: brgy,
        datetime: serverTimestamp(),
        status,
        lat, lng,
        userId: uid,
        createdBy: email,   // keep lowercase like your code
        color,
        createdAt: serverTimestamp(),
        severity: this.incidentScore(this.form.category),
      });

      await this.alert('Saved', 'Report saved and verified.');
      this.reportOpen = false;
      this.tapEnabled = false;

      L.circleMarker([lat, lng], {
        radius: 28, weight: 3, color, fillColor: color, fillOpacity: 0.35,
      }).addTo(this.freshLayer);

    } catch (e: any) {
      console.error('Save report failed:', e);
      this.alert('Save failed', e.message || 'Could not save the report.');
    }
  }

  /* Admin utilities (requires /admins/{uid}) */
  async markReportStatus(reportId: string, status: ReportStatus) {
    try {
      await updateDoc(doc(this.fs, 'reports', reportId), { status });
      await this.alert('Updated', `Report marked as ${status}.`);
    } catch (e: any) {
      console.error('Update failed:', e);
      await this.alert('Update failed', e?.message || 'Missing or insufficient permissions.');
    }
  }

  /* VERIFIED reports only on map */
  private subscribeReports() {
    const q = fsQuery(collection(this.fs, 'reports'), where('status', '==', 'verified'));
    this.reportsSub = collectionData(q, { idField: 'id' }).subscribe({
      next: (rows: any) => { this.allReports = rows as ReportDoc[]; this.renderReports(); },
      error: (e) => console.error('reports subscribe error', e),
    });
  }

  /* Rendering */
 // ⬇️ change signature
private async renderReports() {
  this.reportDotLayer.clearLayers();
  this.reportHaloLayer.clearLayers();
  this.clusterLayer.clearLayers();

  const hasFilter = this.selected.size > 0;
  const base = this.allReports.slice(); // verified only
  const active = hasFilter
    ? base.filter(r => r.category && this.selected.has(r.category!))
    : base;

  // Build points
  const points: PointEx[] = [];
  active.forEach((r) => {
    const c = this.coordsOf(r);
    if (!c) return;
    const color = r.color || this.catColor[r.category || 'Others'] || '#6b7280';
    const when = this.toDate(r.datetime) || this.toDate((r as any).createdAt);
    points.push({
      id: r.id,
      lat: c.lat,
      lng: c.lng,
      category: r.category,
      color,
      when,
      datetime: when || null,
      severity: typeof r.severity === 'number' ? r.severity : undefined,
      barangay: r.barangay,
      landmark: r.landmark,
      description: r.description,
      status: r.status
    });
  });

  // ⬇️ NEW: if the current user is an admin for this barangay,
  // restrict all visuals to the barangay polygon.
  let filtered = points;
  try {
    const { uid } = this.getCurrentAuth();
    const restrict = !!uid && await this.isAdminForBarangay(uid, this.barangay);
    const poly = this.POLYGONS[this.barangay];
    if (restrict && poly && poly.length >= 3) {
      filtered = points.filter(p => this.isPointInsidePolygonLL([p.lat, p.lng], poly));
    }
  } catch (e) {
    // non-fatal; fall back to unfiltered points on any error
    console.warn('Admin boundary filter skipped:', e);
  }

  // ---- Proximity clustering @ 300 m (minPts=2) ----
  let clusters: ClusterEx[] = [];
  if (filtered.length) clusters = this.clusterByProximity(filtered, this.CLUSTER_RADIUS_M, 2);

  // draw cluster rings with danger score (frequency + compactness)
  this.drawClusters(clusters);

  // per-report dots + halos (each bound with its own popup)
  filtered.forEach((p) => {
    const popupHtml = this.buildReportPopup(p);
    const isInteractive = !this.tapEnabled;

    const dotIcon = L.divIcon({
      html: `<div style="background:${p.color};width:20px;height:20px;border-radius:50%;border:2px solid white"></div>`,
      iconSize: [20, 20],
      className: '',
    });
    L.marker([p.lat, p.lng], { icon: dotIcon, interactive: isInteractive })
      .bindPopup(popupHtml, { maxWidth: 280 })
      .addTo(this.reportDotLayer);

    L.circle([p.lat, p.lng], {
      radius: this.HALO_RADIUS_M,
      color: p.color,
      fillColor: p.color,
      fillOpacity: 0.15,
      weight: 2,
      bubblingMouseEvents: true,
      interactive: isInteractive, 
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

  /* ---------- Incident scoring (fixed per category) ---------- */
private incidentScore(category: string): number {
  switch ((category || '').toLowerCase()) {
    case 'assault': return 10;
    case 'theft': return 8;
    case 'fire': return 7;
    case 'car accident': return 6;
    case 'blocked lane': return 4;
    case 'flood': return 3;
    default: return 1; 
  }
}

private normCount(v: number): number {
  const COUNT_SAT = 10; // tweak: 10 incidents = max frequency
  return Math.min(v / COUNT_SAT, 1);
}

private normCompact(avgDist: number): number {
  const COMPACT_SAT_M = this.CLUSTER_RADIUS_M; // 1 cluster radius = min compactness
  return Math.max(0, 1 - (avgDist / COMPACT_SAT_M));
}

private normSeverity(avgSeverity: number): number {
  return Math.min(Math.max(avgSeverity / 10, 0), 1);
}

private normRecency(avgAgeDays: number): number {
  return Math.max(0, 1 - Math.min(avgAgeDays / 30, 1)); // 1 = today, 0 = 30+ days old
}

/* Utility to compute average distance from centroid */
private avgDistToCentroid(
  pts: { lat: number; lng: number }[],
  c: { lat: number; lng: number }
): number {
  return (
    pts.reduce(
      (s, p) => s + this.haversine(p.lat, p.lng, c.lat, c.lng),
      0
    ) / (pts.length || 1)
  );
}

 /* ---------- Danger scoring & drawing (relative coloring) ---------- */
private drawClusters(clusters: ClusterEx[]) {
  this.clusterLayer.clearLayers();
  if (!clusters.length) return;

  type Scored = {
    c: ClusterEx;
    count: number;
    avgD: number;
    avgSeverity: number;
    avgAgeDays: number;
    score: number;   // absolute score in [0,1]
  };

  // 1) Score all clusters with absolute formula
  const scored: Scored[] = clusters.map((c) => {
    const count = c.points.length;
    const avgD = this.avgDistToCentroid(c.points, c.center);

    // Severity (stored or fallback to category-based)
    const avgSeverity =
      c.points.reduce(
        (s, p) =>
          s +
          (typeof p.severity === 'number'
            ? p.severity
            : this.incidentScore(p.category || '')),
        0
      ) / (c.points.length || 1);

    // Recency (average age of reports in days) — use provided datetime/when; fallback to now
    const now = Date.now();
    const avgAgeDays =
      c.points.reduce((s, p) => {
        const raw = (p.datetime as any) || p.when || new Date();
        const d = new Date(raw as any).getTime();
        return s + (now - d) / (1000 * 60 * 60 * 24);
      }, 0) / (c.points.length || 1);

    const sCount = this.normCount(count);
    const sCompact = this.normCompact(avgD);
    const sSeverity = this.normSeverity(avgSeverity);
    const sRecency = this.normRecency(avgAgeDays);

    const score =
      0.4 * sCount +      // frequency
      0.3 * sCompact +    // grouping
      0.2 * sSeverity +   // severity
      0.1 * sRecency;     // recency

    return { c, count, avgD, avgSeverity, avgAgeDays, score };
  });

  // 2) Derive relative cut lines (33rd/66th percentiles) for coloring
  const sorted = [...scored].sort((a, b) => a.score - b.score);
  let t1 = 0.33, t2 = 0.66; // defaults if something odd happens
  if (sorted.length >= 3) {
    const i1 = Math.floor(sorted.length * 0.33);
    const i2 = Math.floor(sorted.length * 0.66);
    t1 = sorted[Math.min(i1, sorted.length - 1)].score;
    t2 = sorted[Math.min(i2, sorted.length - 1)].score;
    if (t2 < t1) [t1, t2] = [t2, t1];
  } else if (sorted.length === 2) {
    t1 = sorted[0].score;
    t2 = sorted[1].score;
  }

  // 3) Draw
  scored.forEach(({ c, count, avgD, avgSeverity, avgAgeDays, score }) => {
    const color = score < t1 ? '#ffff00' : score < t2 ? '#ffa500' : '#ff0000';
    const isInteractive = !this.tapEnabled;

    L.circle([c.center.lat, c.center.lng], {
      color,
      fillColor: color,
      fillOpacity: 0.45,
      radius: this.CLUSTER_RADIUS_M,
      bubblingMouseEvents: isInteractive,
      interactive: isInteractive,
    })
      .bindPopup(
        `<b>Risk Level:</b> ${
          score < t1 ? 'Low' : score < t2 ? 'Medium' : 'High'
        }<br>
         <b>Total Incidents:</b> ${count}<br>
         <b>Avg. Severity:</b> ${avgSeverity.toFixed(1)} / 10<br>
         <b>Avg. Spread:</b> ${avgD.toFixed(0)} m<br>
         <b>Avg. Age:</b> ${avgAgeDays.toFixed(1)} days`,
        { maxWidth: 320 }
      )
      .addTo(this.clusterLayer);
  });
}

  /* ---------- Popups for individual reports ---------- */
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
        <div><b>Category:</b> ${cat}</div>
        <div><b>Barangay:</b> ${brgy}</div>
        <div><b>Landmark:</b> ${lm}</div>
        <div><b>Description:</b> ${this.escapeHtml(desc)}</div>
        <div><b>Date / Time:</b> ${dt}</div>
        <div><b>Coords:</b> ${lat}, ${lng}</div>
        <div><b>Status:</b> ${st}</div>
      </div>
    `;
  }

  private formatDateTime(d: Date): string {
    // Local, readable
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric', month: 'short', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).format(d);
  }

  private escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, c => (
      { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":"&#39;" } as any
    )[c]);
  }

  /* Helpers */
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

  // ✅ Correct Haversine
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

  private normalizeBarangay(name:string):string{
    const s=(name||'').trim().toLowerCase();
    // Canonicalize all admins' barangays
    if (s.startsWith('carig sur'))   return 'Carig Sur';
    if (s.startsWith('carig norte')) return 'Carig Norte';
    if (s.startsWith('linao east'))  return 'Linao East';
    if (s.startsWith('linao west'))  return 'Linao West';
    if (s.startsWith('linao norte')) return 'Linao Norte';
    // Fallback: title-case the provided name
    return (name||'').trim();
  }

  private fitBarangay(){
    this.outlineLayer.clearLayers();
    const coords=this.POLYGONS[this.barangay];
    if(!coords||coords.length<3) return;
    const polygon=L.polygon(coords,{
      color:'#ff4d4f', dashArray:'6 6', weight:2,
      fillColor:'#ffb3b6', fillOpacity:.10,
      bubblingMouseEvents:true, interactive:true,
    }).addTo(this.outlineLayer);
    const b=polygon.getBounds();
    // @ts-ignore
    this.map.setMaxBounds(undefined as any);
    this.map.fitBounds(b,{padding:[20,20]});
    this.map.setMaxBounds(b.pad(0.05));
  }

  // We treat x = lng and y = lat because Leaflet stores coords as [lat, lng]
  private isPointInsidePolygonLL(point: [number, number], polygon: [number, number][]): boolean {
    const [py, px] = point; // y=lat, x=lng
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const yi = polygon[i][0], xi = polygon[i][1]; // (lat, lng)
      const yj = polygon[j][0], xj = polygon[j][1];

      const intersect = ((yi > py) !== (yj > py)) &&
        (px < ( (xj - xi) * (py - yi) ) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  private async alert(header:string, message:string){
    const a=await this.alertCtrl.create({ header, message, buttons:['OK'] });
    await a.present();
  }
}
