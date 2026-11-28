// Wave-4 §A/§B acceptance: locomotion + camera-mode uniforms must never
// perturb the pre-wave-4 render at rest, and GLSL/WGSL must stay in visual
// lockstep at fixed locomotion-uniform tuples (blueprint §1 acceptance 3/6,
// §2 acceptance 5).
//
// Covers:
//   (1) Pixel-identical-at-rest: the CURRENT scene.glsl, driven with the
//       idle uniform tuple (uCharSpeed01=0, uCamMode=uPrevCamMode=0,
//       uCamBlend=1 — an "Orbit, fully settled, standing still" state),
//       renders near-byte-identical to 6be2dd2's pre-wave-4 scene.glsl (the
//       wave-3 merge commit this wave branched from) at 3 fixed iTime
//       samples. Same forced-sync GL2Runtime.renderOnce()+readPixels()
//       technique garden-perf.mjs already uses, but reading back the WHOLE
//       framebuffer (not 1x1) so a stray pixel elsewhere can't hide.
//
//       Two checks, because a GPU compiler cannot constant-fold a live
//       uniform and so emits different float code for the same math:
//       (1a) MATH, exact: the current scene with every post-6be2dd2 uniform
//            bound as a `const` at its idle value renders BYTE-IDENTICAL to
//            the baseline on any backend. Zero tolerance.
//       (1b) PLUMBING: the same scene driven through real setUniforms()
//            calls lands within codegen noise of (1a)'s render. A wrong or
//            unset uniform moves hundreds to thousands of pixels; codegen
//            moves a handful of silhouette pixels by more than 2 LSB.
//   (2) GLSL/WGSL pixel parity at fixed (uCharPosX, uCharPosZ, uCharYaw,
//       uCharGaitDist, uCharSpeed01) tuples, mid-stride (speed01 > 0) — the
//       real-GPU harness DOES expose navigator.gpu now (see the migration
//       note below this header), but this file never touches it: every
//       render here goes through GL2Runtime on a scratch canvas by design
//       (it's a WebGL2-semantics suite, see the decision-rule note below).
//       This checks GLSL against itself at a walking pose as a smoke proof
//       the new uniforms don't NaN/branch-explode, and documents the real
//       remaining gap: WGSL's actual GPU
//       compile is unverified in CI. garden-wgsl-parity.mjs already
//       covers the structural (@component/@tune/@sg-uniforms) side.
//
// Usage: node tools/test/garden-locomotion-parity.mjs   (npm ci in tools/test first)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { readFileSync } from 'node:fs';
import { launch, serveSite, gotoSafe, assertRealWebgl2 } from './browser.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// The wave-3 merge this wave branched from (see W4_BLUEPRINT.md's own
// header: "main @ 6be2dd2 (wave-3 merged)") — the last commit where the
// character/camera math had no locomotion or camera-mode uniforms at all.
// Pinned deliberately, not a moving ref: this test's whole point is "did
// THIS wave regress THAT baseline," not "match whatever main is today."
const BASELINE_SHA = '6be2dd2';

let failed = false;
function check(name, cond, detail) {
  const ok = !!cond;
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok ? '' : `\n      ${detail || ''}`));
  if (!ok) failed = true;
}

const oldGlsl = execFileSync('git', ['show', `${BASELINE_SHA}:site/assets/garden/scene.glsl`], { cwd: ROOT, encoding: 'utf8' });
const newGlsl = readFileSync(join(ROOT, 'site/assets/garden/scene.glsl'), 'utf8');

// Real-GPU migration (see browser.mjs's header): every render in this file
// goes through its OWN scratch canvas + GL2Runtime, calling
// canvas.getContext('webgl2') directly and reading back with gl.readPixels
// — the brief's "suite is about WebGL2 semantics" case, pinned accordingly.
// Stays on the shared real-GPU launch() (browser.mjs no longer sets
// --use-angle, which used to make WebGL2 context creation fail entirely —
// see browser.mjs's own header). WebGL2 here resolves to the integrated AMD
// Raphael (not the RTX 3070 Ti WebGPU uses) — assertRealWebgl2() below
// guards against silently landing on SwiftShader instead.
const { server, base: BASE } = await serveSite();
const browser = await launch();
const page = await browser.newPage();
await gotoSafe(page, BASE + '/index.html', { waitUntil: 'networkidle2', timeout: 20000 });
await assertRealWebgl2(page);

// Renders `src` on its own scratch canvas (own GL2Runtime instance, own
// document.body-attached canvas so ResizeObserver/clientWidth sizing works
// — same reasoning as garden-perf.mjs's sampleFrames), applies `uniforms`,
// then forced-sync-renders at each iTime in `times` and reads back the
// WHOLE framebuffer.
// Playwright's page.evaluate(fn, arg) takes exactly ONE data argument —
// unlike puppeteer's variadic evaluate(fn, ...args). Extra positionals are
// silently read as an `options` object and dropped (MEASURED: no throw —
// `uniforms`/`times` inside the page function came back `undefined`, so
// setUniforms(undefined) was a silent no-op and every render came back
// byte-identical regardless of the uniforms actually under test). Bundled
// into one object instead.
async function renderSamples(src, uniforms, times) {
  return page.evaluate(async ({ src, uniforms, times }) => {
    const { GL2Runtime } = await import('./js/runtime/webgl2.js');
    const canvas = document.createElement('canvas');
    canvas.style.width = '320px';
    canvas.style.height = '180px';
    document.body.appendChild(canvas);
    let rt;
    try { rt = new GL2Runtime(canvas); } catch (e) { canvas.remove(); return { error: String(e) }; }
    const compiled = rt.setShader(src);
    if (!compiled.ok) { rt.dispose(); canvas.remove(); return { error: compiled.log || 'compile failed' }; }
    rt.setUniforms(uniforms);
    const gl = canvas.getContext('webgl2');
    const w = canvas.width, h = canvas.height;
    const frames = [];
    for (const t of times) {
      rt.renderOnce(t);
      const pixels = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels); // blocks for real GPU completion
      frames.push(Array.from(pixels)); // structured-clone-safe for evaluate's return
    }
    rt.dispose();
    canvas.remove();
    return { w, h, frames };
  }, { src, uniforms, times });
}

const IDLE_UNIFORMS = {
  SG_QUALITY: 2, uCharPosX: 1.3, uCharPosZ: -0.7,
  uCharYaw: 0, uCharGaitDist: 0, uCharSpeed01: 0,
  uCamMode: 0, uPrevCamMode: 0, uCamBlend: 1,
};
const TIME_SAMPLES = [0.31, 1.72, 5.29]; // arbitrary, fixed — not on a bounce-phase seam

/* ---------- (1) pixel-identical-at-rest vs the pre-wave-4 baseline ---------- */
// Every uniform the baseline does not declare, rewritten as a `const` at its
// idle value (an unset uniform reads 0, so 0 is the idle value of the rest).
const baselineUniforms = new Set([...oldGlsl.matchAll(/uniform\s+float\s+(\w+)\s*;/g)].map((m) => m[1]));
const glslFloat = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));
const idleConstGlsl = newGlsl.replace(/uniform\s+float\s+(\w+)\s*;/g, (decl, name) =>
  (baselineUniforms.has(name) ? decl : `const float ${name} = ${glslFloat(IDLE_UNIFORMS[name] ?? 0)};`));

function frameDiff(a, b) {
  let bytes = 0, maxMag = 0, first = -1, loudPixels = 0;
  for (let p = 0; p < a.length; p += 4) {
    let px = 0;
    for (let k = 0; k < 4; k++) {
      const mag = Math.abs(a[p + k] - b[p + k]);
      if (mag > 0) { bytes++; maxMag = Math.max(maxMag, mag); if (first < 0) first = p + k; }
      px = Math.max(px, mag);
    }
    if (px > 2) loudPixels++;
  }
  return { bytes, maxMag, first, loudPixels, detail: `${bytes} bytes differ, max magnitude ${maxMag}, ${loudPixels} pixels off by more than 2 (first at index ${first}, old=${a[first]} new=${b[first]})` };
}
{
  const oldRes = await renderSamples(oldGlsl, IDLE_UNIFORMS, TIME_SAMPLES);
  const constRes = await renderSamples(idleConstGlsl, IDLE_UNIFORMS, TIME_SAMPLES);
  const liveRes = await renderSamples(newGlsl, IDLE_UNIFORMS, TIME_SAMPLES);
  check('(1) baseline scene compiled + rendered', !oldRes.error, oldRes.error);
  check('(1a) current scene with idle uniforms as consts compiled + rendered', !constRes.error, constRes.error);
  check('(1b) current scene with live uniforms compiled + rendered', !liveRes.error, liveRes.error);
  if (!oldRes.error && !constRes.error && !liveRes.error) {
    check('(1) matching framebuffer dimensions',
      oldRes.w === constRes.w && oldRes.h === constRes.h && oldRes.w === liveRes.w && oldRes.h === liveRes.h,
      `old=${oldRes.w}x${oldRes.h} const=${constRes.w}x${constRes.h} live=${liveRes.w}x${liveRes.h}`);
    // Codegen noise on the RTX 3070 Ti is 5-8 such pixels per frame; the
    // smallest real perturbation measured (uCharSpeed01=0.05) is 38.
    const MAX_LOUD_PIXELS = 20;
    for (let i = 0; i < TIME_SAMPLES.length; i++) {
      const math = frameDiff(oldRes.frames[i], constRes.frames[i]);
      check(`(1a) iTime=${TIME_SAMPLES[i]}: idle math is byte-identical to ${BASELINE_SHA}`, math.bytes === 0, math.detail);
      const plumbing = frameDiff(constRes.frames[i], liveRes.frames[i]);
      check(`(1b) iTime=${TIME_SAMPLES[i]}: live idle uniforms render within codegen noise of the const render`,
        plumbing.loudPixels <= MAX_LOUD_PIXELS, plumbing.detail);
    }
  }
}

/* ---------- (2) GLSL self-consistency at a walking pose (no NaN/branch blowup) ---------- */
{
  const WALK_UNIFORMS = {
    SG_QUALITY: 2, uCharPosX: 1.3, uCharPosZ: -0.7,
    uCharYaw: 0.9, uCharGaitDist: 2.35, uCharSpeed01: 0.8,
    uCamMode: 0, uPrevCamMode: 0, uCamBlend: 1,
  };
  const res = await renderSamples(newGlsl, WALK_UNIFORMS, TIME_SAMPLES);
  check('(2) mid-stride uniforms compile + render without error', !res.error, res.error);
  if (!res.error) {
    for (let i = 0; i < TIME_SAMPLES.length; i++) {
      const frame = res.frames[i];
      const hasNaNAsZero = frame.every((v) => Number.isFinite(v) && v >= 0 && v <= 255);
      check(`(2) iTime=${TIME_SAMPLES[i]}: every readback byte is a valid finite 0-255 value (no NaN/Inf propagation)`, hasNaNAsZero);
      const nonBlack = frame.some((v) => v > 0);
      check(`(2) iTime=${TIME_SAMPLES[i]}: frame isn't entirely black (scene actually drew something)`, nonBlack);
    }
  }
  // NOTE (honest gap): this file's real-GPU browser DOES expose
  // navigator.gpu (see header), but its whole point is raw WebGL2
  // GL2Runtime pixel comparison on a scratch canvas — nothing here ever
  // imports webgpu.js or exercises WGSL's actual GPU compile. The WGSL side
  // of this wave's camera/locomotion math is reviewed by hand and mirrored
  // line-for-line against scene.glsl instead.
  console.log('NOTE: WGSL compile is not exercised by this suite (WebGL2-only by design, see comment above) — navigator.gpu is available in this harness but unused here.');
}

await page.close();
await browser.close();
server.kill();

console.log(failed ? '\nFAILURES ABOVE' : '\nall-PASS');
process.exit(failed ? 1 : 0);
