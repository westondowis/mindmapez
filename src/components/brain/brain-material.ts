import * as THREE from "three";
import { strikeEnvelope } from "@/lib/lightning";

/** Shown in the corner of the brain view so you can tell which build is live. */
// NOTE: Increment this semantic patch version (e.g., v5.19 -> v5.20) on every single feature commit or bug fix.
// v5.20: memory synapse current is CSS stroke-dashoffset (iOS WebKit froze the SMIL-only comet); synapse animations ignore reduced-motion.
// v5.22: memories are owned by stable branch id; creating a sub-branch never moves/re-renders memories under it.
// v5.23: memories anchor to their own branch id; tapping/dragging another branch no longer drags every memory onto it.
// v5.31: scroll padding clears the fixed bottom nav and iOS safe area on every page.
// v5.54: ambient nether lightning bolts strike the brain; triggerStrike() lights the struck cortex in the shader.
// v5.55: lightning visible (side-on bolts, thicker, ellipsoid fallback, tap version to test); iPhone continuous voice records+transcribes on the server; voice choice retries until saved.
// v5.56: lightning bolts were invisible (zero-thickness tubes from zero-tangent curves); own tube builder, double-sided.
// v5.57: lightning schedule runs in the frame loop (timer-free) so automatic strikes fire; manual tap kept.
// v5.58: idle lightning dispatches the same event as the version-label tap, on a timer in BrainOverview; reduced motion gets softer, rarer strikes instead of none.
// v5.49: /api/version reports this value from the server so a publish can be checked without the UI.
// v5.61: neural glass sector dock with a floating overview card (hover on desktop, two taps on touch).
// v5.62: each lightning impact rolls a dull, procedural distant thunder (Web Audio); HUD toggle, quiet during voice/media.
// v6.1.1: auth exceptions reach /api/auth/$ (onAPIError.throw) so sign-in 500s answer JSON naming the cause.
// v6.2.0: personal API keys (mm_live_ Bearer) + agent REST API /api/v1/* with an OpenAPI 3.1 spec.
// v6.6.0: model hub (/hub): connect Claude/GPT/Gemini, per-model branch, chats saved as memories, grant-gated context, voice "ask <model>".
// v6.7.0: tag duplicate review (spelling variants flagged, user merges or keeps both).
// v6.11.8: multi-model LLM provider layer (src/lib/llm: Gemini on @google/genai, OpenAI-compatible, model router); /mcp accepts Google OAuth tokens (fail-closed until connector mapping lands).
// v6.11.9: CI fixes: drive backup toast is null-safe (datasetsNotReady is optional).
// v6.11.10: CI build fix: Gemini SDK module name held in a variable until @google/genai is installed (see llm/gemini.ts).
// v6.11.11: /mcp resolves a Google OAuth token to the connector whose owner bound that account on /connectors (connectors.google_email, migration 0026); unbound accounts are refused.
// v6.11.12: version bump for a fresh deploy of the v6.11.11 Google account binding (no functional change).
// v6.12.0: Helpers and connectors page (/connectors): agent wizard with first-time steps and full-access confirm, Test connection per agent, model keys with Test key, Settings points to one card.
// v6.13.0: agents are one connector each: REST keys bind to a connector (migration 0027; legacy keys revoked), REST reads and writes follow the connector's grants (403 outside_grant), All branches is a wizard toggle, Composio and app-hub removed (Apps shows the OAuth state), Test connection runs in a rolled-back transaction.
// v6.13.1: brand-check tests check the og skill only (AGENTS.md documents MindMeld now); @composio/core dependency removed from package.json and the lockfile.
// v6.13.2: REST direct writes return the full Memory shape; migration rollback chain drops 0027 before connectors.
// v6.13.3: Pending Approvals card on Helpers and connectors (approve or reject agent-proposed browser actions); connector token parser accepts only the exact mm_ + 43 shape.
// v6.13.4: voice uses the server recorder first on iPhone, iPad and Tesla; browser speech that Chromium refuses (network or service-not-allowed) fails over to the recorder and sticks; empty captures show a visible notice; the recorder waits for TTS to finish and the audio session to settle before it listens.
// v6.13.5: voice mirroring learns structure, not phrases (sentence length, openings, framing, tone, never-used stock phrases, up to three complete quotes); imported files stay out unless opted in; Settings regrouped into Account, Brain, Sync and backups, Plan and a confirmed danger zone.
// v6.13.6: voice drift is tracked since the last LLM sync (characters and items from approved memories, typed or spoken notes and chat turns; imports only when opted in). A warning shows in Settings once it crosses a threshold. Refine with LLM runs only on tap, through a connected helper key, and falls back to the rules when the answer fails a strict check. Revert to rules restores the stored baseline.
// v6.13.7: drift counters are written through one shared ingest function (src/lib/personality-ingest.ts) with a database test that covers the defaults, opted-in imports and skipped imports.
// v6.13.8: rolls back the zero-key side effects of v6.13.4. With no server speech key, an unreachable browser speech service now shows one plain notice (type with the keyboard instead) and does not schedule a retry; the server recorder, MIME negotiation and the v6.13.4 fixes are unchanged.
// v6.13.9: server speech-to-text failures are written to Diagnostics with their non-secret reason (code, provider, host, model, key variable, HTTP status, MIME, container, size); silence is no longer an error; a failed segment clears the recording flag.
// v6.13.10: test-only type fix (node assert narrowing in voice-stt.test.ts); no app behaviour change.
// v6.13.11: xAI speech-to-text posts to xAI's /v1/stt with grok-voice-transcribe-2.0 (api.x.ai/v1/audio/transcriptions with whisper-1 returned 404). One request path for the recorder and the memory path; OpenAI-compatible LLM_API_KEY routing is unchanged. Diagnostics lines carry the panel mount number.
// v6.13.12: the decoded audio is typed Uint8Array<ArrayBuffer>, so CI's TypeScript 5.9 accepts it as a Blob part (the v6.13.11 typecheck failed); no behaviour change.
export const BRAIN_BUILD = "v6.13.12";

/** Resting vs hovered sector lightning: pulse = flicker speed multiplier, amp = brightness. */
export const HOT_REST = { pulse: 1, amp: 1 } as const;
export const HOT_ACTIVE = { pulse: 3, amp: 2.2 } as const;

const NOISE = /* glsl */ `
vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+1.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1.0/6.0,1.0/3.0);
  const vec4 D=vec4(0.0,0.5,1.0,2.0);
  vec3 i=floor(v+dot(v,C.yyy));
  vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz);
  vec3 l=1.0-g;
  vec3 i1=min(g.xyz,l.zxy);
  vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx;
  vec3 x2=x0-i2+C.yyy;
  vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
  float n_=0.142857142857;
  vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.0*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z);
  vec4 y_=floor(j-7.0*x_);
  vec4 x=x_*ns.x+ns.yyyy;
  vec4 y=y_*ns.x+ns.yyyy;
  vec4 h=1.0-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy);
  vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.0+1.0;
  vec4 s1=floor(b1)*2.0+1.0;
  vec4 sh=-step(h,vec4(0.0));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy;
  vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x);
  vec3 p1=vec3(a0.zw,h.y);
  vec3 p2=vec3(a1.xy,h.z);
  vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x;p1*=norm.y;p2*=norm.z;p3*=norm.w;
  vec4 m=max(0.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0);
  m=m*m;
  return 42.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}
float fbm(vec3 p){
  float a=0.5;
  float s=0.0;
  for(int i=0;i<3;i++){s+=a*snoise(p);p*=2.03;a*=0.5;}
  return s;
}
float ridge(vec3 p){return 1.0-abs(snoise(p));}
vec3 brainBump(vec3 surfPos,vec3 surfNorm,vec2 dHdxy,float faceDirection){
  vec3 sx=normalize(dFdx(surfPos));
  vec3 sy=normalize(dFdy(surfPos));
  vec3 r1=cross(sy,surfNorm);
  vec3 r2=cross(surfNorm,sx);
  float det=dot(sx,r1)*faceDirection;
  vec3 grad=sign(det)*(dHdxy.x*r1+dHdxy.y*r2);
  return normalize(abs(det)*surfNorm-grad);
}
`;

export type BrainMaterialHandle = {
  material: THREE.MeshStandardMaterial;
  aura: THREE.ShaderMaterial;
  setVoice: (intensity: number, wave: number, prior: number) => void;
  /** Advance the vein animation; call once per frame. */
  tick: (seconds: number) => void;
  /** Light up one region (centre in the brain's normalised noise space); null returns to rest. */
  setHot: (centre: THREE.Vector3 | null, radius?: number) => void;
  /**
   * A lightning bolt just reached the surface at `local` (the brain's normalised noise space, i.e.
   * (point - uCenter) * uInv). Lights the surrounding ridges and veins cyan-violet and decays on its own.
   * Additive with setHot, so a hovered sector keeps its own highlight.
   */
  triggerStrike: (local: THREE.Vector3, strength?: number) => void;
  dispose: () => void;
};

/**
 * One shared material for the whole brain: a dark rocky surface with a violet
 * rim light and animated lightning veins. Everything is procedural (object-space
 * noise), so it needs no UVs and no texture files.
 * @param {THREE.Vector3} center Centre of the model in its own (unscaled) coordinates.
 * @param {number} invSize 1 / longest model dimension, to normalise noise space.
 * @param {boolean} reduced True for prefers-reduced-motion: dim, static veins.
 * @returns {BrainMaterialHandle}
 */
export function createBrainMaterial(
  center: THREE.Vector3,
  invSize: number,
  reduced: boolean,
): BrainMaterialHandle {
  const material = new THREE.MeshStandardMaterial({
    color: new THREE.Color("#120d1c"),
    roughness: 0.72,
    metalness: 0.08,
  });
  const uniforms = {
    uTime: { value: 0 },
    uVoice: { value: 0 },
    uWave: { value: new THREE.Vector2(1,1) },
    uCenter: { value: center.clone() },
    uInv: { value: invSize },
    uVein: { value: reduced ? 0.45 : 1 },
    uFlashO: { value: new THREE.Vector3() },
    uFlashT: { value: 2 },
    uHotC: { value: new THREE.Vector3() },
    uHotR: { value: 0.2 },
    uHot: { value: 0 },
    /** Lightning flicker frequency multiplier for the hovered sector (1 = rest). */
    uHotPulse: { value: HOT_REST.pulse as number },
    /** Brightness/amplitude multiplier for the hovered sector. */
    uHotAmp: { value: HOT_REST.amp as number },
    uStrikeP: { value: new THREE.Vector3() },
    uStrikeA: { value: 0 },
  };
  let strikeStart = -10;
  let strikeStrength = 1;
  let strikePending = false;
  let hotTarget = 0;
  let pulseTarget: number = HOT_REST.pulse;
  let ampTarget: number = HOT_REST.amp;
  let flashStart = -10;
  let nextFlash = 1.2;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nvarying vec3 vBP;\nuniform vec3 uCenter;\nuniform float uInv;",
      )
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvBP=(position-uCenter)*uInv;");

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
varying vec3 vBP;
uniform float uTime;
uniform float uVoice;
uniform vec2 uWave;
uniform float uVein;
uniform vec3 uFlashO;
uniform float uFlashT;
uniform vec3 uHotC;
uniform float uHotR;
uniform float uHot;
uniform float uHotPulse;
uniform float uHotAmp;
uniform vec3 uStrikeP;
uniform float uStrikeA;
${NOISE}`,
      )
      .replace(
        "#include <color_fragment>",
        `#include <color_fragment>
float hb = fbm(vBP*30.0)*0.55 + fbm(vBP*90.0)*0.3 + fbm(vBP*210.0)*0.25;
diffuseColor.rgb *= 0.4 + 1.0*smoothstep(-0.6,0.6,hb);`,
      )
      .replace(
        "#include <normal_fragment_maps>",
        `#include <normal_fragment_maps>
normal = brainBump(-vViewPosition, normal, vec2(dFdx(hb), dFdy(hb))*2.2, faceDirection);`,
      )
      .replace(
        "#include <emissivemap_fragment>",
        `#include <emissivemap_fragment>
{
  vec3 wp = vBP;
  vec3 warpSeed = wp*6.0 + vec3(0.0, uTime*0.03, 0.0);
  vec3 warp = vec3(snoise(warpSeed), snoise(warpSeed+7.3), snoise(warpSeed+13.1));
  float r1 = ridge(wp*8.5 + warp*0.55);
  float r2 = ridge(wp*19.0 + warp*0.8 + 3.7);
  float region = smoothstep(0.0, 0.5, snoise(wp*2.2 + 1.3));
  float core1 = smoothstep(0.958, 0.992, r1);
  float halo1 = smoothstep(0.88, 0.985, r1);
  float core2 = smoothstep(0.974, 0.996, r2) * 0.5;
  float veins = (core1 + core2) * region;
  float halo = halo1 * region;
  float pulse = 0.55 + 0.45*sin(uTime*2.1 + snoise(wp*4.0)*9.0 + wp.z*11.0);
  // A strike: a bright band races outward from a random point along the veins.
  float ft = clamp(uFlashT, 0.0, 1.0);
  float band = exp(-pow((distance(wp, uFlashO) - ft*1.3)*7.0, 2.0)) * (1.0 - ft);
  float strike = band * 2.6 * step(uFlashT, 1.0);
  vec3 vc = mix(vec3(0.5,0.1,1.0), vec3(0.96,0.8,1.0), clamp(core1*region, 0.0, 1.0));
  totalEmissiveRadiance += (vc*(veins*(3.8*pulse + strike)) + vec3(0.42,0.08,0.85)*halo*(0.5 + strike*0.5)) * uVein;
  float rim = pow(1.0 - saturate(dot(normalize(vViewPosition), normal)), 3.0);
  totalEmissiveRadiance += vec3(0.36,0.14,0.78) * rim * 0.5;
  float fib = smoothstep(0.92, 0.985, ridge(wp*52.0 + warp*0.35 + 9.1)) * smoothstep(0.25, 0.9, rim);
  totalEmissiveRadiance += vec3(0.5,0.34,1.0) * fib * 1.1 * uVein;
  // Speech illuminates recessed folds first, then travels across the branching
  // ridges. Reuse the material's existing noise so the light sticks to the anatomy.
  if (uVoice > 0.001) {
    float depth = length((wp - vec3(0.0, -0.065, 0.04)) * vec3(1.12, 1.28, 0.94));
    float inside = 1.0 - smoothstep(0.22, 0.54, depth);
    float path = depth + 0.055 * warp.y + 0.026 * warp.x;
    vec2 shell = 1.0 - smoothstep(0.015, 0.145, abs(path - (0.12 + uWave * 0.62)));
    vec2 fronts = shell * smoothstep(0.0, 0.16, uWave) * (1.0 - smoothstep(0.72, 1.0, uWave));
    float front = max(fronts.x, fronts.y);
    float strands = 0.62 * smoothstep(0.82, 0.99, r1) + 0.38 * smoothstep(0.90, 1.0, r2);
    float lace = (core1 + core2) * (0.38 + 0.62 * region);
    vec3 violet = vec3(0.33, 0.055, 0.92);
    vec3 ice = vec3(0.19, 0.84, 1.0);
    vec3 light = mix(violet, ice, clamp(inside * 0.60 + front * 0.62 + strands * 0.28, 0.0, 1.0));
    float glow = 0.038 + inside * 0.23 + rim * 0.44 + strands * 0.48 + front * (0.31 + 2.1 * strands);
    totalEmissiveRadiance += uVoice * (light * glow + mix(ice, vec3(0.81,0.96,1.0),front) * lace * (1.1 + 2.4 * front));
  }
  // Hovered sector: electric cyan-gold lightning confined to that region.
  if (uHot > 0.001) {
    float m = uHot * (1.0 - smoothstep(uHotR * 0.55, uHotR, distance(wp, uHotC)));
    float flick = 0.45 + 0.55 * sin(uTime * 22.0 * uHotPulse + snoise(wp * 9.0) * 7.0);
    float bolt = smoothstep(0.90, 0.99, ridge(wp * 14.0 + warp * 0.9 + uTime * 0.6 * uHotPulse));
    float arc = smoothstep(0.93, 0.995, ridge(wp * 31.0 + warp * 1.2 - uTime * 0.9 * uHotPulse));
    vec3 hotCol = mix(vec3(0.1, 0.85, 1.0), vec3(1.0, 0.86, 0.35), clamp(bolt * flick, 0.0, 1.0));
    totalEmissiveRadiance += hotCol * (bolt * 7.0 * (0.6 + flick) + arc * 3.5 + 0.35) * m * uHotAmp;
  }
  // Cosmic lightning impact: ridges and veins around the strike glow electric cyan to violet (additive).
  if (uStrikeA > 0.001) {
    float sd = distance(wp, uStrikeP);
    float sm = uStrikeA * (1.0 - smoothstep(0.02, 0.38, sd));
    float ridges = smoothstep(0.86, 0.985, r1) + 0.7 * smoothstep(0.93, 0.995, r2) + 0.45 * smoothstep(0.9, 0.99, ridge(wp * 52.0 + warp * 0.35 + 9.1));
    vec3 sc = mix(vec3(0.22, 0.74, 0.97), vec3(0.75, 0.52, 0.99), smoothstep(0.0, 0.34, sd));
    float core = (1.0 - smoothstep(0.0, 0.07, sd));
    totalEmissiveRadiance += sc * (ridges * 5.5 + 0.35) * sm + vec3(0.8, 0.95, 1.0) * core * uStrikeA * 1.6;
  }
}`,
      );
  };
  material.customProgramCacheKey = () => "brain-veins-v9";

  // The far side of a fitted ellipsoid forms a feathered halo behind the brain.
  // Its depth test lets the real cortex silhouette mask the glow as the view rotates.
  const aura = new THREE.ShaderMaterial({
    uniforms: { uVoice: uniforms.uVoice },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.BackSide,
    vertexShader: /* glsl */ `
      varying vec3 vLocal;
      varying vec3 vEye;
      varying vec3 vNormal;
      uniform float uVoice;
      void main() {
        vLocal = position;
        vec4 view = modelViewMatrix * vec4(position * (1.0 + 0.075 * uVoice), 1.0);
        vEye = -view.xyz;
        vNormal = normalMatrix * normal;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: /* glsl */ `
      varying vec3 vLocal;
      varying vec3 vEye;
      varying vec3 vNormal;
      uniform float uVoice;
      void main() {
        float facing = max(0.0, -dot(normalize(vEye), normalize(vNormal)));
        float falloff = pow(facing, 7.0);
        vec3 color = mix(vec3(0.24,0.025,0.85),vec3(0.045,0.42,0.94),
                         smoothstep(-0.4,0.85,vLocal.y + 0.55*vLocal.z));
        gl_FragColor = vec4(color, uVoice * falloff * 0.76);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  });

  return {
    material,
    aura,
    setVoice: (intensity, wave, prior) => {
      uniforms.uVoice.value = intensity;
      uniforms.uWave.value.set(wave, prior);
    },
    setHot: (centre, radius = 0.2) => {
      hotTarget = centre ? 1 : 0;
      pulseTarget = centre ? HOT_ACTIVE.pulse : HOT_REST.pulse;
      ampTarget = centre ? HOT_ACTIVE.amp : HOT_REST.amp;
      if (centre) {
        uniforms.uHotC.value.copy(centre);
        uniforms.uHotR.value = radius;
      }
      // Reduced motion: no tween, just a steady, dimmer highlight.
      if (reduced) {
        uniforms.uHot.value = centre ? 0.5 : 0;
        uniforms.uHotPulse.value = HOT_REST.pulse;
        uniforms.uHotAmp.value = centre ? 1.2 : HOT_REST.amp;
      }
    },
    triggerStrike: (local, strength = 1) => {
      uniforms.uStrikeP.value.copy(local);
      strikeStrength = strength;
      strikePending = true;
    },
    tick: (seconds) => {
      uniforms.uTime.value = seconds;
      if (strikePending) {
        strikeStart = seconds;
        strikePending = false;
      }
      uniforms.uStrikeA.value = strikeEnvelope(seconds - strikeStart) * strikeStrength;
      uniforms.uHot.value += (hotTarget - uniforms.uHot.value) * 0.16;
      uniforms.uHotPulse.value += (pulseTarget - uniforms.uHotPulse.value) * 0.1;
      uniforms.uHotAmp.value += (ampTarget - uniforms.uHotAmp.value) * 0.12;
      if (reduced) return;
      if (seconds >= nextFlash) {
        flashStart = seconds;
        nextFlash = seconds + 1.6 + Math.random() * 2.2;
        uniforms.uFlashO.value.randomDirection().multiplyScalar(0.45);
      }
      uniforms.uFlashT.value = (seconds - flashStart) / 1.1;
    },
    dispose: () => { material.dispose(); aura.dispose(); },
  };
}
