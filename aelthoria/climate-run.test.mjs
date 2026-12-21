// node --test aelthoria/climate-run.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { loadFmg, solve } from "./climate-run.mjs";

// After checking that an upstream change to the climate is wanted, bless its output: paste the new hash here
const GOLDEN = "ab918400ce9d11df0bf8256cf3d2ec5e3cd419ea30336b1d8d900ea389ea96df";

/** an island with a north-south ridge: 16 x 12 samples of 1 degree, padded by 4 of sea, from 60°N down */
function island() {
  const [cols, rows, pad] = [16, 12, 4];
  const [nx, ny] = [cols + 2 * pad, rows + 2 * pad];
  const metres = new Float32Array(nx * ny);
  for (let j = pad + 2; j < pad + rows - 2; j++) {
    for (let i = pad + 3; i < pad + cols - 3; i++) metres[j * nx + i] = i === pad + 8 ? 2500 : 200;
  }
  const lat = Array.from({ length: ny }, (_, j) => 60 - (j + 0.5));
  const temperature = { equator: 27, northPole: -20, southPole: -25 };
  const input = { nx, ny, ox: pad, oy: pad, cols, rows, deg: 1, stepKm: 111.2, lat, temperature, precipitation: 100 };
  return { input, metres };
}

let fmg;
before(async () => {
  fmg = await loadFmg();
});
after(async () => {
  await fmg?.server.close();
});

const digest = ({ tempSea, prec, koppen, wind }) =>
  createHash("sha256")
    .update(new Uint8Array(tempSea.buffer))
    .update(new Uint8Array(prec.buffer))
    .update(koppen)
    .update(new Uint8Array(wind.buffer))
    .digest("hex");

test("is deterministic", () => {
  const { input, metres } = island();
  assert.equal(digest(solve(fmg, input, metres)), digest(solve(fmg, input, metres)));
});

test("land has a winter and a class; water has no class", () => {
  const { input, metres } = island();
  const { tempSea, koppen } = solve(fmg, input, metres);
  const n = input.nx * input.ny;
  for (let k = 0; k < n; k++) {
    if (metres[k] > 0) {
      assert.ok(tempSea[k] < tempSea[6 * n + k], `sample ${k}: January is not colder than July`);
      assert.ok(koppen[k] > 0, `sample ${k}: land without a class`);
    } else assert.equal(koppen[k], 0);
  }
});

test("rejects a raster whose sizes disagree", () => {
  const { input, metres } = island();
  assert.throws(() => solve(fmg, { ...input, ny: input.ny + 1 }, metres), /expected/);
});

test("rejects a missing precipitation and a box that does not fit", () => {
  const { input, metres } = island();
  const { precipitation, ...noRain } = input;
  assert.throws(() => solve(fmg, noRain, metres), /precipitation/);
  assert.throws(() => solve(fmg, { ...input, ox: input.nx }, metres), /ox/);
  assert.throws(() => solve(fmg, { ...input, oy: 2 * input.ny }, metres), /oy/);
});

test("January winds over open ocean at 45°N blow toward the north-east", () => {
  const { input } = island();
  const n = input.nx * input.ny;
  const { wind } = solve(fmg, input, new Float32Array(n));
  const j = input.lat.reduce((best, l, k) => (Math.abs(l - 45) < Math.abs(input.lat[best] - 45) ? k : best), 0);
  const mean = b => {
    let sum = 0;
    for (let i = 0; i < input.nx; i++) sum += wind[b * n + j * input.nx + i];
    return sum / input.nx;
  };
  assert.ok(mean(0) > 0, `January east at ${input.lat[j]}°N is ${mean(0)}`);
  assert.ok(mean(1) > 0, `January north at ${input.lat[j]}°N is ${mean(1)}`);
});

test("matches the blessed output", () => {
  const { input, metres } = island();
  const hash = digest(solve(fmg, input, metres));
  assert.equal(hash, GOLDEN, `the climate output changed; if that is wanted, bless it: GOLDEN = "${hash}"`);
});
