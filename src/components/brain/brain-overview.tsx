import type { VoiceGlow } from "@/lib/voice-glow";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { Line, OrbitControls, Stars, useGLTF } from "@react-three/drei";
import { Bloom, EffectComposer } from "@react-three/postprocessing";
import { Minus, Plus, RotateCcw, Volume2, VolumeX } from "lucide-react";
import {
  Component,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import * as THREE from "three";
import { sectorTitle, type BrainSector, type BrainSectorId } from "@/lib/brain";
import type { Concept } from "@/lib/types";
import type { SectorStats } from "@/lib/sector-stats";
import { withSectorStats } from "@/lib/sector-dock";
import { SectorDock } from "./sector-dock";
import { armAmbientAudio, holdAmbientAudio, playDistantThunder, playPortalWarpSfx, playSectorHoverSfx, readAmbientSfx, setThunderGate, writeAmbientSfx } from "@/lib/nether-audio";
import { canvasNdc, owningSector, brainIntersections } from "@/lib/brain-picking";
import { BRAIN_BUILD, createBrainMaterial, type BrainMaterialHandle } from "./brain-material";
import { buildTube, firstStrikeDelay, generateBolt, generateForks, nextStrikeDelay, pickOrigin, strikeEnvelope, STRIKE_DURATION, STRIKE_GROW, type V3 } from "@/lib/lightning";
import { EmojiGlyph } from "@/components/emoji-glyph";

const MIN_DIST = 1.35;
const MAX_DIST = 7.5;
/**
 * Lateral three-quarter view. The model's front is +Z, so a camera on +X sees
 * the side of the brain with the frontal lobe on the left of the screen and all
 * five lobes (frontal, parietal, temporal, occipital, cerebellum) in one view.
 */
const HOME = new THREE.Vector3(3.2, 0.45, 0.95);
/** Which side of the brain faces the home camera (+X). */
const VIEW_SIDE = 1;

/** How far the brain sits above the scene centre, in scene units. */
const BRAIN_LIFT = 0.14;
/** During the first-run tour a card covers the bottom third, so lift and shrink the brain above it. */
const GUIDE_LIFT = 0.76;
const GUIDE_BACKOFF = 1.35;

/** Region names stored in the anatomy model, mapped to the app's sectors. */
const REGION_SECTOR: Record<string, BrainSectorId> = {
  "Frontal lobe": "frontal",
  "Parietal lobe": "parietal",
  "Temporal lobe": "temporal",
  "Occipital lobe": "occipital",
  Cerebellum: "cerebellum",
};

/**
 * Where the (removed) brain stem sat, as a fraction of the fitted brain's size
 * from its centre. Measured from the original model before the stem was cut.
 */
const BRAINSTEM_NORM = new THREE.Vector3(0, -0.37, -0.03);

/**
 * Which way each label floats from its pin, as [up, toward-the-front] in the
 * plane we look at (front is screen-left in the home view), with an optional
 * length multiplier. Spread by hand so
 * the six labels fan out around the brain without touching.
 */
const LABEL_DIR: Record<BrainSectorId, [number, number, number?]> = {
  frontal: [0.8, 0.6],
  parietal: [1, -0.25],
  occipital: [0.15, -1],
  cerebellum: [-0.7, -0.75],
  temporal: [-0.3, 1, 0.52],
  brainstem: [-1, 0, 0.2],
};

function sectorPoint(sector: BrainSector, radius = 1.02) {
  const lon = ((sector.x - 50) / 50) * Math.PI * 0.85;
  const lat = ((42 - sector.y) / 50) * Math.PI * 0.55;
  return new THREE.Vector3(
    Math.sin(lon) * Math.cos(lat) * radius,
    Math.sin(lat) * radius * 0.85,
    Math.cos(lon) * Math.cos(lat) * radius,
  );
}

/** Anatomy-model categories that dangle below the brain and are not part of it. */
const STRAY_CATEGORIES = new Set(["cranial_nerves", "arteries", "brainstem"]);

/**
 * Pin a sector marker to the real brain surface: cast a ray from outside toward
 * the centre along the sector's direction and sit just above the first hit.
 * Falls back to the fitted ellipsoid when the ray misses.
 * @param {THREE.Object3D} model Fitted brain (world matrices already updated).
 * @param {THREE.Vector3} dir Direction from the brain centre (any length).
 * @param {THREE.Vector3} radii Half-extents of the fitted brain.
 * @returns {THREE.Vector3} Marker position in brain space.
 */
function snapToSurface(model: THREE.Object3D, dir: THREE.Vector3, radii: THREE.Vector3) {
  const d = dir.clone().normalize();
  const fallback = d.clone().multiply(radii).multiplyScalar(1.04);
  if (!Number.isFinite(d.x + d.y + d.z)) return fallback;
  const ray = new THREE.Raycaster(d.clone().multiplyScalar(4), d.clone().negate(), 0, 8);
  const hit = ray.intersectObject(model, true)[0];
  if (!hit) return fallback;
  return hit.point.clone().add(d.multiplyScalar(0.04));
}

/**
 * Pin a marker onto the part of a lobe that is actually visible from the camera
 * side. Rays are fired in along the X axis across the lobe's footprint; only
 * samples whose first hit belongs to that same lobe count (a lobe tucked behind
 * another, like the cerebellum, is skipped where it is hidden). The pin goes on
 * the visible sample nearest the middle of the visible area.
 * @param {THREE.Object3D} model Fitted brain (world matrices already updated).
 * @param {BrainSectorId} id Lobe the pin belongs to.
 * @param {THREE.Box3} box Footprint of the lobe's pieces, in fitted space.
 * @returns {THREE.Vector3 | null} Surface point nudged outward, or null if no part is visible.
 */
function visiblePin(model: THREE.Object3D, id: BrainSectorId, box: THREE.Box3) {
  const dir = new THREE.Vector3(-VIEW_SIDE, 0, 0);
  const ray = new THREE.Raycaster();
  ray.far = 8;
  const hits: THREE.Vector3[] = [];
  const N = 6;
  for (let i = 0; i < N; i++) {
    for (let k = 0; k < N; k++) {
      const y = THREE.MathUtils.lerp(box.min.y, box.max.y, (i + 0.5) / N);
      const z = THREE.MathUtils.lerp(box.min.z, box.max.z, (k + 0.5) / N);
      ray.set(new THREE.Vector3(VIEW_SIDE * 4, y, z), dir);
      const hit = ray.intersectObject(model, true)[0];
      if (hit && REGION_SECTOR[regionOf(hit.object)] === id) hits.push(hit.point.clone());
    }
  }
  if (!hits.length) return null;
  const mid = hits.reduce((a, h) => a.add(h), new THREE.Vector3()).divideScalar(hits.length);
  let best = hits[0];
  for (const h of hits) if (h.distanceToSquared(mid) < best.distanceToSquared(mid)) best = h;
  return best.clone().add(new THREE.Vector3(VIEW_SIDE * 0.045, 0, 0));
}

/**
 * Region tag for a mesh. The loader puts a node's metadata on the node itself,
 * so for a multi-part piece it sits on the parent group, not the mesh.
 * @param {THREE.Object3D} obj Mesh to look up.
 * @returns {string} Region name, or "" when none is tagged.
 */
function regionOf(obj: THREE.Object3D) {
  for (let o: THREE.Object3D | null = obj; o; o = o.parent) {
    const r = o.userData?.bx_region;
    if (typeof r === "string" && r) return r;
  }
  return "";
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const apply = () => setReduced(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);
  return reduced;
}


/** Brain-shader space is the fitted space divided by the fit size (1.7), same as setHot callers use. */
const SHADER_FIT = 1.7;

const TUBE_RADIAL = 5;

type BoltLayer = { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; base: THREE.Color; hdr: number; opacity: number; indexCount: number };
type Strike = { born: number; impact: THREE.Vector3; normal: THREE.Vector3; strength: number; arrived: boolean; layers: BoltLayer[] };

function boltLayer(points: V3[], radius: number, color: string, hdr: number, opacity: number): BoltLayer {
  const { positions, indices } = buildTube(points, radius, TUBE_RADIAL);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  const base = new THREE.Color(color);
  const mat = new THREE.MeshBasicMaterial({
    color: base.clone(),
    transparent: true,
    opacity,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    depthWrite: false,
    toneMapped: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 20;
  mesh.raycast = () => {};
  geo.setDrawRange(0, 0);
  return { mesh, mat, base, hdr, opacity, indexCount: indices.length };
}

/** Free every GPU resource of one strike. */
function disposeStrike(strike: Strike, parent: THREE.Object3D | null) {
  for (const l of strike.layers) {
    parent?.remove(l.mesh);
    l.mesh.geometry.dispose();
    l.mat.dispose();
  }
  strike.layers.length = 0;
}

/**
 * Ambient cosmic lightning: every 5-25 s (first one after 3-5 s) a jagged bolt arcs from deep space and ends
 * on the real brain surface, lights the struck cortex via handle.triggerStrike, and spikes a local point light.
 * Skipped while the tab is hidden or when the user prefers reduced motion. Lives in the brain's lifted group,
 * so coordinates match the fitted model.
 */
function NetherLightning({ fitted, handle, reduced, radii }: { fitted: THREE.Object3D; handle: BrainMaterialHandle; reduced: boolean; radii: THREE.Vector3 }) {
  const anchor = useRef<THREE.Group>(null);
  const light = useRef<THREE.PointLight>(null);
  const active = useRef<Strike[]>([]);
  const camera = useThree((s) => s.camera);

  /** Latest start(), also reachable through the "mindmeld:strike" window event (the version-label tap and the idle scheduler both use it). */
  const startRef = useRef<(strength: number) => void>(() => {});

  useEffect(() => {
    const clear = () => {
      active.current.forEach((x) => disposeStrike(x, anchor.current));
      active.current = [];
      if (light.current) light.current.intensity = 0;
    };

    const start = (strength: number) => {
      const group = anchor.current;
      if (!group || active.current.length >= 3) return;
      group.updateWorldMatrix(true, false);
      const camLocal = group.worldToLocal(camera.position.clone());
      const camAz = Math.atan2(camLocal.z, camLocal.x);
      const caster = new THREE.Raycaster();
      const build = (o: V3, impact: THREE.Vector3, normal: THREE.Vector3) => {
        const end: V3 = [impact.x, impact.y, impact.z];
        const main = generateBolt(o, end, 14 + Math.floor(Math.random() * 7), Math.random, 0.07);
        const forks = generateForks(main, Math.random);
        const layers: BoltLayer[] = [
          boltLayer(main, 0.07, "#a855f7", 2.4, 0.22),
          boltLayer(main, 0.034, "#38bdf8", 3, 0.35),
          boltLayer(main, 0.016, "#e0f7ff", 3.8, 0.8),
          boltLayer(main, 0.008, "#ffffff", 5, 1),
        ];
        for (const f of forks) {
          layers.push(boltLayer(f, 0.03, "#a855f7", 2.2, 0.2), boltLayer(f, 0.007, "#e0f7ff", 3.6, 0.85));
        }
        layers.forEach((l) => group.add(l.mesh));
        active.current.push({ born: performance.now() / 1000, impact, normal, strength, arrived: false, layers });
      };
      for (let attempt = 0; attempt < 6; attempt++) {
        const o = pickOrigin(camAz);
        const aim = new THREE.Vector3((Math.random() - 0.5) * 1.0, (Math.random() - 0.5) * 0.6, (Math.random() - 0.5) * 0.7);
        const originW = group.localToWorld(new THREE.Vector3(o[0], o[1], o[2]));
        const dirW = group.localToWorld(aim).sub(originW).normalize();
        caster.set(originW, dirW);
        caster.far = 12;
        const hit = caster.intersectObject(fitted, true)[0];
        if (!hit) continue;
        const impact = group.worldToLocal(hit.point.clone());
        const normal = impact.clone().normalize();
        // Only strike what the viewer can see.
        if (normal.dot(camLocal.clone().normalize()) < -0.05) continue;
        return build(o, impact, normal);
      }
      // The ray test found nothing usable (or the mesh could not be hit): still strike, on the fitted ellipsoid.
      const o = pickOrigin(camAz);
      const dir = new THREE.Vector3(o[0], o[1], o[2]).normalize().lerp(camLocal.clone().normalize(), 0.35).normalize();
      const impact = dir.clone().multiply(radii).multiplyScalar(0.98);
      build(o, impact, dir.clone());
    };

    startRef.current = start;
    // Tap the version label (or dispatch "mindmeld:strike") to fire one on demand.
    const manual = (e: Event) => {
      const strength = (e as CustomEvent<{ strength?: number }>).detail?.strength;
      start(typeof strength === "number" ? strength : 1);
    };
    window.addEventListener("mindmeld:strike", manual);

    return () => {
      window.removeEventListener("mindmeld:strike", manual);
      startRef.current = () => {};
      clear();
    };
  }, [reduced, camera, fitted, radii]);

  useFrame(() => {
    const now = performance.now() / 1000;
    let bright = 0;
    let top: Strike | null = null;
    for (const s of active.current.slice()) {
      const t = now - s.born;
      const grow = Math.min(1, t / STRIKE_GROW);
      if (!s.arrived && t >= STRIKE_GROW) {
        s.arrived = true;
        handle.triggerStrike(s.impact.clone().divideScalar(SHADER_FIT), s.strength);
        // Distant rumble a beat after the flash (skipped when muted, in voice mode, hidden, or media plays).
        playDistantThunder(s.strength);
      }
      const level = (t < STRIKE_GROW ? 1 : strikeEnvelope(t - STRIKE_GROW)) * s.strength;
      for (const l of s.layers) {
        l.mat.color.copy(l.base).multiplyScalar(l.hdr * level);
        l.mat.opacity = l.opacity * Math.min(1, level * 1.6);
        const per = TUBE_RADIAL * 6;
        l.mesh.geometry.setDrawRange(0, Math.ceil(grow * (l.indexCount / per)) * per);
      }
      if (s.arrived && level >= bright) {
        bright = level;
        top = s;
      }
      if (t >= STRIKE_GROW + STRIKE_DURATION) {
        disposeStrike(s, anchor.current);
        active.current = active.current.filter((x) => x !== s);
      }
    }
    const pl = light.current;
    if (pl) {
      if (top) pl.position.copy((top as Strike).impact).addScaledVector((top as Strike).normal, 0.14);
      pl.intensity = 18 * bright;
    }
  });

  return (
    <group ref={anchor}>
      <pointLight ref={light} intensity={0} distance={2.6} decay={2} color="#8fd3ff" />
    </group>
  );
}

/** Swallows a render error so a failed glow effect never blanks the whole brain. */
class Quiet extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

useGLTF.preload("/brain.glb", "/draco/");

type Pin = { sector: BrainSector; pos: THREE.Vector3; label: THREE.Vector3 };

function BrainModel({
  glow,
  sectors,
  spotlightId,
  reduced,
  anchors,
  labelEls,
  guide,
  onPick,
  onHover,
  activeId,
}: {
  glow: VoiceGlow;
  activeId?: string | null;
  sectors: BrainSector[];
  spotlightId?: string | null;
  guide: boolean;
  reduced: boolean;
  anchors: MutableRefObject<Record<string, THREE.Vector3>>;
  labelEls: MutableRefObject<Record<string, HTMLButtonElement | null>>;
  onPick: (id: BrainSectorId) => void;
  onHover?: (id: BrainSectorId | null) => void;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const gltf = useGLTF("/brain.glb", "/draco/");
  const halo = useRef<THREE.Mesh>(null);
  const pickRoot = useRef<THREE.Group>(null);
  const { gl, camera } = useThree();
  const pickCallbacks = useRef({ onPick, onHover });
  pickCallbacks.current = { onPick, onHover };
  // Phones get tighter leader lines and smaller labels so nothing leaves the screen.
  const compact = useThree((s) => s.size.width) < 640;

  const { fitted, radii, handle, size, lobeBoxes } = useMemo(() => {
    const root = gltf.scene.clone(true);
    // Safety net: the shipped model already has the stem, nerves and arteries cut
    // out. If an older copy is loaded, drop them so they never skew the fit.
    const stray: THREE.Object3D[] = [];
    root.traverse((obj) => {
      if (STRAY_CATEGORIES.has(String(obj.userData?.bx_cat ?? ""))) stray.push(obj);
    });
    stray.forEach((obj) => obj.removeFromParent());
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const rawSize = box.getSize(new THREE.Vector3());
    const rawCenter = box.getCenter(new THREE.Vector3());
    const maxDim = Math.max(rawSize.x, rawSize.y, rawSize.z) || 1;
    const scale = 1.7 / maxDim;

    // One shared dark-veined material for every piece of the brain.
    const handle = createBrainMaterial(rawCenter, 1 / maxDim, reduced);
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.material = handle.material;
    });

    root.scale.setScalar(scale);
    root.position.copy(rawCenter).multiplyScalar(-scale);
    root.updateMatrixWorld(true);

    // Union of each lobe's pieces on the camera-facing side, in fitted space.
    const unions = new Map<BrainSectorId, THREE.Box3>();
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const id = REGION_SECTOR[regionOf(mesh)];
      if (!id) return;
      const b = new THREE.Box3().setFromObject(mesh);
      if (b.getCenter(new THREE.Vector3()).x * VIEW_SIDE < -0.02) return;
      const u = unions.get(id) ?? new THREE.Box3();
      u.union(b);
      unions.set(id, u);
    });
    const fittedSize = rawSize.clone().multiplyScalar(scale);
    const spots = unions;

    return {
      fitted: root,
      radii: fittedSize.clone().multiplyScalar(0.5),
      handle,
      size: fittedSize,
      lobeBoxes: spots,
    };
  }, [gltf.scene, reduced]);

  useEffect(() => () => handle.dispose(), [handle]);

  const projected = useMemo(() => new THREE.Vector3(), []);
  useFrame(({ clock, camera, size: view }) => {
    const light = glow.sample(performance.now(), reduced);
    handle.setVoice(light.intensity, light.wave, light.prior);
    if (halo.current) halo.current.visible = light.intensity > 0.001;
    if (!reduced) handle.tick(clock.elapsedTime);
    // Labels are plain DOM buttons (one shared overlay), positioned from the 3D
    // anchor each frame and clamped on screen, so none can drift off the edge.
    const lift = guide ? GUIDE_LIFT : BRAIN_LIFT;
    type Slot = { el: HTMLButtonElement; x: number; y: number; hw: number; hh: number };
    const slots: Slot[] = [];
    for (const { sector, label } of pins) {
      const el = labelEls.current[sector.id];
      if (!el) continue;
      projected.copy(label);
      projected.y += lift;
      projected.project(camera);
      if (projected.z > 1 || view.height < 245) {
        el.style.opacity = "0";
        el.style.pointerEvents = "none";
        continue;
      }
      slots.push({
        el,
        x: (projected.x * 0.5 + 0.5) * view.width,
        y: (-projected.y * 0.5 + 0.5) * view.height,
        // +7px each side keeps a 14px gutter, so the 12px hit padding never reaches a neighbour.
        hw: el.offsetWidth / 2 + 7,
        hh: el.offsetHeight / 2 + 7,
      });
    }
    // Keep pins inside the space between the toolbar and dock on every
    // relaxation pass. A final clamp alone can pile pins up along an edge.
    const bound = (t: Slot) => {
      t.x = THREE.MathUtils.clamp(t.x, t.hw, view.width - t.hw);
      t.y = THREE.MathUtils.clamp(t.y, 56 + t.hh, view.height - 62 - t.hh);
    };
    // 2D relaxation: push overlapping labels apart along the axis of least overlap.
    for (let pass = 0; pass < 10; pass++) {
      slots.forEach(bound);
      for (let i = 0; i < slots.length; i++) {
        for (let j = i + 1; j < slots.length; j++) {
          const a = slots[i]!;
          const b = slots[j]!;
          const ox = a.hw + b.hw - Math.abs(a.x - b.x);
          const oy = a.hh + b.hh - Math.abs(a.y - b.y);
          if (ox <= 0 || oy <= 0) continue;
          if (oy <= ox) {
            const d = (a.y <= b.y ? 1 : -1) * (oy / 2 + 0.5);
            a.y -= d;
            b.y += d;
          } else {
            const d = (a.x <= b.x ? 1 : -1) * (ox / 2 + 0.5);
            a.x -= d;
            b.x += d;
          }
        }
      }
    }
    for (const t of slots) {
      bound(t);
      const { x, y } = t;
      // Scale lives in the same inline transform, otherwise it would overwrite the hover scale.
      const k = t.el.dataset.hot === "1" ? 1.08 : 1;
      t.el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) scale(${k})`;
      t.el.style.opacity = "1";
      t.el.style.pointerEvents = "auto";
    }
  });

  // Each sector's pin sits on the real lobe it names, on the camera-facing side.
  const pins = useMemo<Pin[]>(() => {
    return sectors.map((sector) => {
      const box = lobeBoxes.get(sector.id);
      // The stem is cut from the model, so its marker hangs where the stem sat.
      const stem = sector.id === "brainstem";
      const pos = stem
        ? new THREE.Vector3(0, -(radii.y + 0.1), BRAINSTEM_NORM.z * size.z)
        : (box ? visiblePin(fitted, sector.id, box) : null) ??
          snapToSurface(fitted, sectorPoint(sector, 1), radii);
      // Label floats outward from the brain's centre, in the plane we look at.
      const [up, front, len = 0.34] = LABEL_DIR[sector.id] ?? [1, 0];
      const out = new THREE.Vector3(0, up, front).normalize().multiplyScalar(len * (compact ? 0.62 : 1));
      const label = pos.clone().add(out).add(new THREE.Vector3(VIEW_SIDE * 0.15, 0, 0));
      return { sector, pos, label };
    });
  }, [sectors, fitted, radii, size, lobeBoxes, compact]);

  useEffect(() => {
    const map: Record<string, THREE.Vector3> = {};
    pins.forEach((p) => {
      map[p.sector.id] = p.pos.clone();
    });
    anchors.current = map;
  }, [pins, anchors]);

  // Drive the shader highlight from whichever sector is hovered (3D mesh, label or chip).
  const litId = hover ?? activeId ?? null;
  useEffect(() => {
    if (!litId) {
      handle.setHot(null);
      return;
    }
    const box = lobeBoxes.get(litId as BrainSectorId);
    const pin = pins.find((p) => p.sector.id === litId);
    const c = box ? box.getCenter(new THREE.Vector3()) : pin?.pos.clone();
    if (!c) {
      handle.setHot(null);
      return;
    }
    const ext = box ? Math.max(...box.getSize(new THREE.Vector3()).toArray()) : 0.4;
    // Fitted space is (raw - rawCenter) * 1.7 / maxDim; the shader's vBP is
    // (raw - rawCenter) / maxDim, so dividing by the fit scale 1.7 lands in noise space.
    handle.setHot(c.divideScalar(1.7), THREE.MathUtils.clamp((ext / 1.7) * 0.6, 0.12, 0.36));
  }, [litId, handle, lobeBoxes, pins]);

  /**
   * Which sector a click/hover on the brain belongs to: the lobe the touched piece
   * is tagged with, or — for connecting pieces like the insula — the closest pin.
   */
  const sectorAt = useCallback((hit: { object: THREE.Object3D; point: THREE.Vector3 }) => {
    const direct = owningSector(hit.object);
    if (direct) return direct;
    // Hit points are in scene space; pins live in the lifted group's space.
    const local = hit.point.clone().sub(new THREE.Vector3(0, guide ? GUIDE_LIFT : BRAIN_LIFT, 0));
    let best = pins[0];
    let bestD = Infinity;
    for (const p of pins) {
      const d = p.pos.distanceTo(local);
      if (d < bestD) {
        best = p;
        bestD = d;
      }
    }
    return best?.sector.id as BrainSectorId | undefined;
  }, [pins, guide]);

  useEffect(() => {
    const canvas = gl.domElement;
    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let down: { x: number; y: number; dragged: boolean } | null = null;
    function hitAt(event: MouseEvent) {
      const ndc = canvasNdc(event, canvas.getBoundingClientRect());
      if (!ndc || !pickRoot.current) return undefined;
      pointer.set(ndc.x, ndc.y);
      pickRoot.current.updateWorldMatrix(true, true);
      raycaster.setFromCamera(pointer, camera);
      // Recurse through GLTF lobe groups; decorative lines must not steal surface hits.
      const hit = brainIntersections(raycaster, [pickRoot.current])[0];
      return hit ? sectorAt(hit) : undefined;
    }
    function clear() {
      setHover(null);
      pickCallbacks.current.onHover?.(null);
      canvas.style.cursor = "";
    }
    function move(event: PointerEvent) {
      if (down && Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) down.dragged = true;
      const id = hitAt(event) ?? null;
      setHover(id);
      pickCallbacks.current.onHover?.(id);
      canvas.style.cursor = id ? "pointer" : "";
    }
    function press(event: PointerEvent) {
      down = event.button === 0 ? { x: event.clientX, y: event.clientY, dragged: false } : null;
    }
    function click(event: MouseEvent) {
      const start = down;
      down = null;
      if (!start || start.dragged || Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) return;
      const id = hitAt(event);
      if (id) pickCallbacks.current.onPick(id);
    }
    function leave() { down = null; clear(); }
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerdown", press);
    canvas.addEventListener("click", click);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("pointercancel", leave);
    return () => {
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerdown", press);
      canvas.removeEventListener("click", click);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("pointercancel", leave);
      canvas.style.cursor = "";
    };
  }, [gl, camera, sectorAt]);

  return (
    // Lifted a little so the tour card and hover panel don't cover the lower lobes.
    <group ref={pickRoot} position={[0, guide ? GUIDE_LIFT : BRAIN_LIFT, 0]}>
      <primitive object={fitted} />
      <mesh
        ref={halo}
        scale={[radii.x * 1.52, radii.y * 1.53, radii.z * 1.46]}
        material={handle.aura}
        raycast={() => {}}
        renderOrder={-1}
      >
        <sphereGeometry args={[1, 48, 32]} />
      </mesh>
      <Quiet>
        <NetherLightning fitted={fitted} handle={handle} reduced={reduced} radii={radii} />
      </Quiet>
      {pins.map(({ sector, pos, label }) => {
        const hot = hover === sector.id || spotlightId === sector.id;
        return (
          <group key={sector.id}>
            <mesh position={pos} userData={{ sectorId: sector.id }}>
              <sphereGeometry args={[hot ? 0.034 : 0.022, 16, 16]} />
              <meshBasicMaterial color={hot ? "#f9c54b" : "#7df0ff"} toneMapped={false} />
            </mesh>
            <Line
              points={[pos, label]}
              color={hot ? "#f9c54b" : "#b77cff"}
              lineWidth={1}
              transparent
              opacity={0.6}
            />
          </group>
        );
      })}
    </group>
  );
}

/** Half the brain's fitted length plus room for the labels. */
const FIT_HALF_WIDTH = 1.25;

/**
 * Keep the whole brain in frame on narrow (portrait) screens. The home distance
 * was fixed for a landscape viewport, which cropped the brain on phones. Only
 * ever pushes the camera back, so it never overrides a user's own zoom-in.
 * @param {MutableRefObject<number>} homeDist Receives the aspect-aware home distance.
 */
function FitCamera({ homeDist, guide }: { homeDist: MutableRefObject<number>; guide: boolean }) {
  const { camera, size } = useThree();
  const guideChanged = useRef(guide);
  useEffect(() => {
    const cam = camera as THREE.PerspectiveCamera;
    if (!cam.isPerspectiveCamera || !size.width || !size.height) return;
    const aspect = size.width / size.height;
    const halfFov = THREE.MathUtils.degToRad(cam.fov / 2);
    const needed = FIT_HALF_WIDTH / (Math.tan(halfFov) * aspect);
    const base = Math.max(HOME.length(), needed) * (guide ? GUIDE_BACKOFF : 1);
    const dist = THREE.MathUtils.clamp(base, MIN_DIST, MAX_DIST);
    const changed = homeDist.current !== dist;
    homeDist.current = dist;
    // Pull back when too close; also re-frame when the tour starts or ends.
    if (cam.position.length() < dist || (changed && guideChanged.current !== guide)) cam.position.setLength(dist);
    guideChanged.current = guide;
  }, [camera, size.width, size.height, homeDist, guide]);
  return null;
}

function CameraRig({
  target,
  reduced,
  controls,
  onArrive,
}: {
  target: THREE.Vector3 | null;
  reduced: boolean;
  controls: MutableRefObject<{ enabled: boolean } | null>;
  onArrive: () => void;
}) {
  const { camera } = useThree();
  const start = useRef(new THREE.Vector3());
  const began = useRef(0);
  const arrived = useRef(false);
  useFrame(({ clock }) => {
    if (!target) return;
    if (arrived.current) return;
    if (controls.current) controls.current.enabled = false;
    const dest = target.clone().normalize().multiplyScalar(MIN_DIST + 0.18);
    if (began.current === 0) {
      start.current.copy(camera.position);
      began.current = clock.elapsedTime;
    }
    const dur = reduced ? 0.18 : 0.85;
    const t = Math.min(1, (clock.elapsedTime - began.current) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    camera.position.lerpVectors(start.current, dest, eased);
    camera.lookAt(0, 0, 0);
    if (t >= 1) {
      arrived.current = true;
      if (controls.current) controls.current.enabled = true;
      onArrive();
    }
  });
  useEffect(() => {
    arrived.current = false;
    began.current = 0;
  }, [target]);
  return null;
}

export function BrainOverview({
  glow,
  concepts,
  sectors,
  sectorStats,
  spotlightId,
  guide = false,
  speaking,
  voiceActive,
  onOpenSector,
  onGuidePick,
}: {
  concepts: Concept[];
  sectors: BrainSector[];
  /** Per-sector description, counts and top tags from getGraph (dock overview card). */
  sectorStats?: SectorStats[];
  spotlightId?: string | null;
  guide?: boolean;
  glow: VoiceGlow;
  speaking: boolean;
  voiceActive: boolean;
  onOpenSector: (id: BrainSectorId) => void;
  onEditSector: (id: BrainSectorId) => void;
  onGuidePick?: (id: BrainSectorId) => void;
  onOpenBranch?: (sectorId: BrainSectorId, branchId: string) => void;
}) {
  const reduced = useReducedMotion();
  const controls = useRef<any>(null);
  const homeDist = useRef(HOME.length());
  const anchors = useRef<Record<string, THREE.Vector3>>({});
  const labelEls = useRef<Record<string, HTMLButtonElement | null>>({});
  const [fly, setFly] = useState<BrainSectorId | null>(null);
  const [hovered, setHovered] = useState<BrainSectorId | null>(null);
  // Ambient thunder on/off; read after mount so the server render and first paint agree.
  const [sfxOn, setSfxOn] = useState(true);
  const pending = useRef<BrainSectorId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const dockSectors = useMemo(() => withSectorStats(sectors, sectorStats, concepts), [sectors, sectorStats, concepts]);
  const flyTarget = useMemo(() => {
    const sector = sectors.find((s) => s.id === fly);
    if (!sector) return null;
    return anchors.current[sector.id]?.clone() ?? sectorPoint(sector, 1);
  }, [fly, sectors]);

  // Idle lightning: exactly what a tap on the version label does, fired on a randomized schedule
  // (first 3-5 s after entering the view, then every 5-25 s). Retries shortly while the tab is hidden.
  // Reduced motion keeps the strikes but softer (single dim pulse) and rarer.
  useEffect(() => {
    if (speaking) return;
    let timer: number | undefined;
    let first = true;
    const bursts: number[] = [];
    const fire = () => {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (hidden) {
        timer = window.setTimeout(fire, 2000);
        return;
      }
      // 1-3 strikes per visit, nearly together, each from its own random angle.
      const n = 1 + Math.floor(Math.random() * 3);
      for (let i = 0; i < n; i++) {
        bursts.push(
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent("mindmeld:strike", { detail: { strength: reduced ? 0.45 : first && i === 0 ? 0.85 : 0.7 + Math.random() * 0.3 } }));
          }, i * (60 + Math.random() * 220)),
        );
      }
      first = false;
      timer = window.setTimeout(fire, nextStrikeDelay() + (reduced ? 10000 : 0));
    };
    timer = window.setTimeout(fire, firstStrikeDelay());
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      bursts.forEach((t) => window.clearTimeout(t));
    };
  }, [reduced, speaking]);

  useEffect(() => {
    setSfxOn(readAmbientSfx());
    armAmbientAudio();
    return () => holdAmbientAudio(true);
  }, []);
  // One cue each time a different sector becomes hot: desktop hover, lobe hover, and the
  // first mobile tap that expands a dock pill. The 120 ms cooldown absorbs fast sweeps.
  useEffect(() => {
    if (hovered) playSectorHoverSfx();
  }, [hovered]);
  useEffect(() => {
    setThunderGate({ muted: !sfxOn, voiceActive });
    holdAmbientAudio(!sfxOn || voiceActive);
  }, [sfxOn, voiceActive]);

  function toggleSfx() {
    const next = !sfxOn;
    writeAmbientSfx(next);
    setSfxOn(next);
  }

  function pick(id: BrainSectorId) {
    if (guide && onGuidePick) {
      onGuidePick(id);
      return;
    }
    playPortalWarpSfx();
    pending.current = id;
    setFly(id);
  }

  function arrive() {
    const id = pending.current;
    if (!id) return;
    pending.current = null;
    onOpenSector(id);
  }

  function zoomBy(factor: number) {
    const c = controls.current;
    if (!c) return;
    const dist = c.object.position.length();
    const next = THREE.MathUtils.clamp(dist * factor, MIN_DIST, MAX_DIST);
    c.object.position.normalize().multiplyScalar(next);
    c.update();
  }

  function reset() {
    const c = controls.current;
    if (!c) return;
    c.object.position.copy(HOME).setLength(homeDist.current);
    c.target.set(0, 0, 0);
    c.update();
    setFly(null);
  }

  return (
    <div ref={rootRef} className="absolute inset-0 bg-black">
      <Canvas
        camera={{ position: [HOME.x, HOME.y, HOME.z], fov: 42 }}
        dpr={[1, 1.5]}
        gl={{ antialias: false }}
      >
        <color attach="background" args={["#00030a"]} />
        <ambientLight intensity={0.45} />
        <pointLight position={[2.6, 2.0, 2.6]} intensity={46} color="#e6d2ff" />
        <pointLight position={[3.4, 0.2, -1.2]} intensity={14} color="#8f6bff" />
        <pointLight position={[-2.2, -0.6, 1.4]} intensity={8} color="#3aa0ff" />
        <Stars radius={40} depth={20} count={reduced ? 200 : 900} factor={2} fade speed={reduced ? 0 : 0.4} />
        <BrainModel
          glow={glow}
          sectors={sectors}
          spotlightId={spotlightId}
          reduced={reduced}
          guide={guide}
          anchors={anchors}
          labelEls={labelEls}
          activeId={hovered}
          onPick={pick}
          onHover={setHovered}
        />
        <FitCamera homeDist={homeDist} guide={guide} />
        <CameraRig target={flyTarget} reduced={reduced} controls={controls} onArrive={arrive} />
        <OrbitControls
          ref={controls}
          enablePan={false}
          enableDamping
          dampingFactor={0.08}
          rotateSpeed={0.55}
          zoomSpeed={0.7}
          minDistance={MIN_DIST}
          maxDistance={MAX_DIST}
          minPolarAngle={0.35}
          maxPolarAngle={Math.PI - 0.35}
          target={[0, 0, 0]}
        />
        <Quiet>
          <EffectComposer multisampling={0}>
            <Bloom mipmapBlur intensity={0.95} luminanceThreshold={0.7} luminanceSmoothing={0.25} radius={0.72} />
          </EffectComposer>
        </Quiet>
      </Canvas>
      <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
        {sectors.map((sector) => {
          const hot = hovered === sector.id || spotlightId === sector.id;
          return (
            <button
              key={sector.id}
              ref={(el) => {
                labelEls.current[sector.id] = el;
              }}
              type="button"
              onClick={() => pick(sector.id)}
              onPointerEnter={() => setHovered(sector.id)}
              onPointerLeave={() => setHovered(null)}
              data-hot={hot ? "1" : "0"}
              style={{ opacity: 0, pointerEvents: "none" }}
              className={`pointer-events-auto absolute left-0 top-0 max-w-[43%] truncate rounded-full border px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm transition-[box-shadow,background-color,border-color] duration-200 sm:px-2.5 sm:py-1 sm:text-[11px] ${
                hot
                  ? "z-20 border-2 border-cyan-200 bg-black/85 shadow-[0_0_24px_6px_rgba(34,211,238,0.8),0_0_8px_2px_rgba(250,204,21,0.6)]"
                  : "border-violet-400/45 bg-black/65 shadow-[0_0_14px_rgba(168,85,247,0.4)]"
              }`}
            >
              {(() => { const t = sectorTitle(sector); return <>{t.anatomy} <EmojiGlyph value={t.emoji} />{t.renamed ? ` ${t.short}` : null}</>; })()}
            </button>
          );
        })}
      </div>
      <button
        type="button"
        onClick={() => window.dispatchEvent(new Event("mindmeld:strike"))}
        className="pointer-events-auto absolute left-2 top-3 z-10 min-h-8 max-w-[calc(100%_-_14rem)] truncate md:max-w-none text-[10px] tracking-wide text-white/35"
        aria-label={`Build ${BRAIN_BUILD}. Tap to trigger a lightning strike.`}
      >
        {BRAIN_BUILD}
        {reduced ? " · motion reduced" : ""}
      </button>
      <div className="pointer-events-none absolute right-2 top-2 z-20 flex flex-row gap-1.5">
        <button type="button" className="brain-ctrl pointer-events-auto" aria-label="Zoom in" onClick={() => zoomBy(0.82)}>
          <Plus className="size-4" />
        </button>
        <button type="button" className="brain-ctrl pointer-events-auto" aria-label="Zoom out" onClick={() => zoomBy(1.18)}>
          <Minus className="size-4" />
        </button>
        <button type="button" className="brain-ctrl pointer-events-auto" aria-label="Reset view" onClick={reset}>
          <RotateCcw className="size-4" />
        </button>
        <button
          type="button"
          className="brain-ctrl pointer-events-auto text-white/70 hover:text-white"
          aria-label={sfxOn ? "Mute ambient thunder" : "Unmute ambient thunder"}
          aria-pressed={sfxOn}
          title={sfxOn ? "Ambient sound on" : "Ambient sound off"}
          data-testid="ambient-sfx-toggle"
          onClick={toggleSfx}
        >
          {sfxOn ? <Volume2 className="size-4" /> : <VolumeX className="size-4" />}
        </button>
      </div>

      <SectorDock
        sectors={dockSectors}
        concepts={concepts}
        hovered={hovered}
        reduced={reduced}
        rootRef={rootRef}
        setHot={setHovered}
        onEnter={pick}
        clearFab={!guide}
      />
    </div>
  );
}
