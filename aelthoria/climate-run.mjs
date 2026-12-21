// Solves FMG's climate headless for aelthoria-world, on a raster Python builds with one latitude per row.
// Usage: node aelthoria/climate-run.mjs <input dir> <output dir>
// in:  input.json {nx, ny, ox, oy, cols, rows, deg, stepKm, lat[ny], temperature{equator,northPole,southPole}, precipitation}
//      metres.f32  ny*nx float32, little-endian, rows north first, 0 over water
// out: output.json {nx, ny, months, lapseRate, koppen[{code, name, color}]}
//      temp-sea.f32, prec.f32  12*ny*nx float32: monthly sea-level °C, and mm in the month
//      wind.f32  4*ny*nx float32, m/s at the surface: January u, January v, July u, July v (u along a row: east;
//                v along a column, toward row 0: north only where the raster's columns are meridians)
//      koppen.u8  ny*nx: 0 for water, else the index into output.json's koppen, plus 1
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "vite";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MODULES = {
  climate: "/src/model/physical/climate/climate.ts",
  raster: "/src/model/physical/climate/raster.ts",
  koppen: "/src/model/physical/climate/koppen.ts",
  winds: "/src/model/physical/climate/winds.ts",
  parameters: "/src/model/physical/climate/parameters.ts",
  dates: "/src/model/story/dates.ts",
  koppenData: "/src/data/koppen.ts"
};

/** FMG's climate modules, loaded through Vite so the `@/` imports resolve; close `server` when done */
export async function loadFmg() {
  const server = await createServer({
    root: ROOT,
    configFile: `${ROOT}vitest.config.ts`,
    server: { middlewareMode: true, hmr: false },
    appType: "custom",
    logLevel: "error",
    optimizeDeps: { noDiscovery: true, include: [] }
  });
  const fmg = { server };
  try {
    for (const [name, path] of Object.entries(MODULES)) fmg[name] = await server.ssrLoadModule(path);
  } catch (error) {
    await server.close();
    throw error;
  }
  return fmg;
}

/** throws an Error naming the first bad field of the input */
function validate(input) {
  if (!input || typeof input !== "object") throw new Error("input must be an object");
  const finite = (name, v) => {
    if (typeof v !== "number" || !Number.isFinite(v))
      throw new Error(`input.${name} must be a finite number, got ${v}`);
  };
  for (const name of ["nx", "ny", "ox", "oy", "cols", "rows", "deg", "stepKm", "precipitation"])
    finite(name, input[name]);
  for (const name of ["equator", "northPole", "southPole"]) finite(`temperature.${name}`, input.temperature?.[name]);
  for (const name of ["nx", "ny", "cols", "rows"]) {
    if (!Number.isInteger(input[name]) || input[name] <= 0)
      throw new Error(`input.${name} must be a positive integer, got ${input[name]}`);
  }
  for (const name of ["ox", "oy"]) {
    if (input[name] < 0) throw new Error(`input.${name} must be >= 0, got ${input[name]}`);
  }
  if (input.ox + input.cols > input.nx)
    throw new Error(`input.ox + cols (${input.ox + input.cols}) exceeds nx (${input.nx})`);
  if (input.oy + input.rows > input.ny)
    throw new Error(`input.oy + rows (${input.oy + input.rows}) exceeds ny (${input.ny})`);
}

/** the twelve months of sea-level temperature and precipitation of every sample, and the Köppen class of land */
export function solve(fmg, input, metres) {
  validate(input);
  const { Climate } = fmg.climate;
  const { ClimateRaster } = fmg.raster;
  const { Koppen } = fmg.koppen;
  const { PLANET, MOISTURE, WIND_SPEED } = fmg.parameters;
  const { nx, ny } = input;
  const n = nx * ny;
  if (metres.length !== n) throw new Error(`metres has ${metres.length} samples, expected ${n}`);
  if (input.lat.length !== ny) throw new Error(`lat has ${input.lat.length} rows, expected ${ny}`);

  const land = new Uint8Array(n);
  for (let k = 0; k < n; k++) land[k] = metres[k] > 0 ? 1 : 0;
  const raster = {
    nx,
    ny,
    ox: input.ox,
    oy: input.oy,
    cols: input.cols,
    rows: input.rows,
    stepX: input.stepKm,
    stepY: input.stepKm,
    deg: input.deg,
    lat: Float32Array.from(input.lat),
    metres,
    land,
    sea: new Uint8Array(n),
    lakes: new Uint8Array(n)
  };
  ClimateRaster.markSeas(raster); // private in TypeScript only: what ClimateRaster.build does after sampling
  const { january, july } = Climate.solve(raster, {
    temperature: input.temperature,
    winds: fmg.winds.DEFAULT_WINDS,
    monsoons: null,
    gyres: null
  });

  const phases = Array.from({ length: 12 }, (_, m) => Climate.getPhase(fmg.dates.Dates.midMonth(m + 1)));
  const mmPerRain = MOISTURE.scale * input.precipitation; // model rain to mm a year: scale * pct / 100 * 100 mm
  const { KOPPEN_CODES } = fmg.koppenData;
  const tempSea = new Float32Array(12 * n);
  const prec = new Float32Array(12 * n);
  const koppen = new Uint8Array(n);
  const temps = new Float64Array(12);
  const rains = new Float64Array(12);
  for (let k = 0; k < n; k++) {
    const mean = (january.air[k] + july.air[k]) / 2;
    const swing = (july.air[k] - january.air[k]) / 2;
    const rainMean = (january.rain[k] + july.rain[k]) / 2;
    const lapse = (Math.max(metres[k], 0) / 1000) * PLANET.lapseRate;
    for (let m = 0; m < 12; m++) {
      // as Climate.getShare: the month's share of the year's rain
      const share = rainMean > 0 ? 1 + (phases[m] * (july.rain[k] - january.rain[k])) / 2 / rainMean : 1;
      tempSea[m * n + k] = mean + phases[m] * swing;
      prec[m * n + k] = (rainMean * mmPerRain * share) / 12;
      temps[m] = tempSea[m * n + k] - lapse;
      rains[m] = prec[m * n + k];
    }
    if (land[k]) koppen[k] = KOPPEN_CODES.indexOf(Koppen.classify(temps, rains)) + 1;
  }
  const wind = new Float32Array(4 * n); // FMG's winds are in units of the prevailing wind; its south is our -north
  const winds = [january.wind.east, january.wind.south, july.wind.east, july.wind.south];
  for (let b = 0; b < 4; b++) {
    const sign = b % 2 ? -WIND_SPEED.prevailing : WIND_SPEED.prevailing;
    for (let k = 0; k < n; k++) wind[b * n + k] = winds[b][k] * sign;
  }
  return { tempSea, prec, koppen, wind };
}

async function main() {
  if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) throw new Error("the runner needs a little-endian host");
  const [inDir, outDir] = process.argv.slice(2);
  if (!inDir || !outDir) {
    console.error("usage: node aelthoria/climate-run.mjs <input dir> <output dir>");
    process.exit(2);
  }
  const input = JSON.parse(await readFile(`${inDir}/input.json`, "utf8"));
  const bytes = await readFile(`${inDir}/metres.f32`);
  const metres = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const fmg = await loadFmg();
  try {
    const { tempSea, prec, koppen, wind } = solve(fmg, input, metres);
    const { KOPPEN_CODES, KOPPEN_CLASSES } = fmg.koppenData;
    await mkdir(outDir, { recursive: true });
    await writeFile(`${outDir}/temp-sea.f32`, new Uint8Array(tempSea.buffer));
    await writeFile(`${outDir}/prec.f32`, new Uint8Array(prec.buffer));
    await writeFile(`${outDir}/koppen.u8`, koppen);
    await writeFile(`${outDir}/wind.f32`, new Uint8Array(wind.buffer));
    const classes = KOPPEN_CODES.map(code => ({
      code,
      name: KOPPEN_CLASSES[code].name,
      color: KOPPEN_CLASSES[code].color
    }));
    const header = {
      nx: input.nx,
      ny: input.ny,
      months: 12,
      lapseRate: fmg.parameters.PLANET.lapseRate,
      koppen: classes
    };
    await writeFile(`${outDir}/output.json`, `${JSON.stringify(header, null, 1)}\n`);
  } finally {
    await fmg.server.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
