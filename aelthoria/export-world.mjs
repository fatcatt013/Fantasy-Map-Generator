// Exports a map loaded by FMG itself (so its migrations apply) as plain JSON for aelthoria-world.
// Usage: node aelthoria/export-world.mjs <map file> <output.json>
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { chromium } from "playwright";

const [mapFile, outFile] = process.argv.slice(2);
if (!mapFile || !outFile) {
  console.error("usage: node aelthoria/export-world.mjs <map file> <output.json>");
  process.exit(2);
}

const PORT = 5174;
const URL = `http://localhost:${PORT}/Fantasy-Map-Generator/`;
const server = spawn("npm", ["run", "dev", "--", "--port", String(PORT), "--strictPort"], {
  env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" },
  stdio: ["ignore", "pipe", "inherit"],
  detached: true
});
const stopServer = () => {
  try {
    process.kill(-server.pid);
  } catch {
    // already stopped
  }
};
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopServer();
    process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

let browser;
try {
  await new Promise((resolve, reject) => {
    server.stdout.on("data", chunk => String(chunk).includes("Local") && resolve());
    server.on("exit", code => reject(new Error(`dev server exited with ${code}`)));
  });

  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("version", "99.99.99"));
  await page.goto(URL);
  const count = () => window.FMG?.mapHistory?.length ?? 0;
  await page.waitForFunction(count, undefined, { timeout: 120000 });
  const before = await page.evaluate(count);
  await page.locator("#mapToLoad").setInputFiles(mapFile);
  try {
    await page.waitForFunction(seen => (window.FMG?.mapHistory?.length ?? 0) > seen, before, { timeout: 120000 });
  } catch (error) {
    throw new Error(`map load failed: ${error.message}\n${errors.length ? errors.join("\n") : "no page errors"}`);
  }
  if (errors.length) throw new Error(`page errors while loading:\n${errors.join("\n")}`);

  const data = await page.evaluate(() => {
    const { pack, grid, options, heightToMeters, VERSION } = window.FMG;
    const { cells, vertices, features } = pack;
    const r2 = v => Math.round(v * 100) / 100;
    const packCells = Array.from(cells.i, i => ({
      i,
      x: r2(cells.p[i][0]),
      y: r2(cells.p[i][1]),
      polygon: cells.v[i].map(v => vertices.p[v].map(r2)),
      h: cells.h[i],
      meters: Math.round(heightToMeters(cells.h[i])),
      feature: features[cells.f[i]]?.type ?? null,
      featureId: cells.f[i],
      state: cells.state[i],
      culture: cells.culture[i]
    }));
    const gridCells = grid.points.map(([x, y], i) => ({
      x: r2(x),
      y: r2(y),
      h: grid.cells.h[i],
      meters: Math.round(heightToMeters(grid.cells.h[i]))
    }));
    const lakes = features
      .filter(f => f?.type === "lake")
      .map(f => ({ i: f.i, height: f.height, meters: Math.round(heightToMeters(f.height) * 10) / 10 }));
    const live = list => list.filter(e => e?.i && !e.removed);
    return {
      fmgVersion: VERSION,
      settings: {
        seed: options.map.seed,
        width: options.map.graph.width,
        height: options.map.graph.height,
        kmPerPx: options.map.units.distance.scale,
        distanceUnit: options.map.units.distance.unit,
        heightExponent: options.map.units.height.exponent,
        coordinates: options.map.geography.coordinates
      },
      packCells,
      gridCells,
      lakes,
      states: live(pack.states).map(s => ({ i: s.i, name: s.name })),
      cultures: live(pack.cultures).map(c => ({ i: c.i, name: c.name })),
      burgs: live(pack.burgs).map(b => ({
        i: b.i,
        name: b.name,
        x: r2(b.x),
        y: r2(b.y),
        state: b.state,
        capital: Boolean(b.capital),
        port: Boolean(b.port)
      }))
    };
  });
  if (data.settings.distanceUnit !== "km") throw new Error(`expected km, map uses ${data.settings.distanceUnit}`);
  await writeFile(outFile, JSON.stringify(data));
  console.log(
    `exported ${data.packCells.length} cells, ${data.states.length} states, ${data.burgs.length} burgs from FMG ${data.fmgVersion}`
  );
} finally {
  await browser?.close();
  stopServer();
}
