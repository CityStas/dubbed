/**
 * Применяет Simplilearn-патчи к node_modules/@vot.js/ext (идемпотентно).
 * Запуск: node ./scripts/apply-simplilearn-patch.mjs
 * Вызывай ПОСЛЕ apply-rezka-patch.mjs и apply-kinogo-patch.mjs.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const extDist = path.join(root, "node_modules", "@vot.js", "ext", "dist");

if (!fs.existsSync(extDist)) {
  console.error(
    "[simplilearn-patch] node_modules/@vot.js/ext не найден. Сначала npm install.",
  );
  process.exit(1);
}

const read = (p) => fs.readFileSync(p, "utf8");
const write = (p, s) => fs.writeFileSync(p, s);

const files = {
  helperJs: path.join(extDist, "helpers", "simplilearn.js"),
  helperDts: path.join(extDist, "helpers", "simplilearn.d.ts"),
  helperIndex: path.join(extDist, "helpers", "index.js"),
  helperIndexDts: path.join(extDist, "helpers", "index.d.ts"),
  serviceJs: path.join(extDist, "types", "service.js"),
  serviceDts: path.join(extDist, "types", "service.d.ts"),
  sites: path.join(extDist, "data", "sites.js"),
};

// 1. Копируем helper-файлы
const patchDir = path.join(root, "scripts", "simplilearn-patch-files");
fs.mkdirSync(patchDir, { recursive: true });
if (!fs.existsSync(path.join(patchDir, "simplilearn.js"))) {
  console.error("[simplilearn-patch] нет scripts/simplilearn-patch-files/simplilearn.js");
  process.exit(1);
}
fs.copyFileSync(path.join(patchDir, "simplilearn.js"), files.helperJs);
fs.copyFileSync(path.join(patchDir, "simplilearn.d.ts"), files.helperDts);

// 2. types/service.js — enum
{
  let t = read(files.serviceJs);
  if (!t.includes('ExtVideoService["simplilearn"]')) {
    t = t.replace(
      'ExtVideoService["kinogo"] = "kinogo";',
      'ExtVideoService["kinogo"] = "kinogo";\n    ExtVideoService["simplilearn"] = "simplilearn";',
    );
    write(files.serviceJs, t);
  }
}
// 3. types/service.d.ts — enum
{
  let t = read(files.serviceDts);
  if (!t.includes("simplilearn = ")) {
    t = t.replace(
      'kinogo = "kinogo"',
      'kinogo = "kinogo",\n    simplilearn = "simplilearn"',
    );
    write(files.serviceDts, t);
  }
}
// 4. helpers/index.js — import + availableHelpers
{
  let t = read(files.helperIndex);
  if (!t.includes("simplilearn.js")) {
    t = t.replace(
      'import KinogoHelper from "./kinogo.js";',
      'import KinogoHelper from "./kinogo.js";\nimport SimplilearnHelper from "./simplilearn.js";',
    );
    t = t.replace(
      "[ExtVideoService.kinogo]: KinogoHelper,",
      "[ExtVideoService.kinogo]: KinogoHelper,\n    [ExtVideoService.simplilearn]: SimplilearnHelper,",
    );
    write(files.helperIndex, t);
  }
}
// 5. helpers/index.d.ts — import + availableHelpers
{
  let t = read(files.helperIndexDts);
  if (!t.includes("simplilearn.js")) {
    t = t.replace(
      'import KinogoHelper from "./kinogo.js";',
      'import KinogoHelper from "./kinogo.js";\nimport SimplilearnHelper from "./simplilearn.js";',
    );
    t = t.replace(
      "kinogo: typeof KinogoHelper;",
      "kinogo: typeof KinogoHelper;\n    simplilearn: typeof SimplilearnHelper;",
    );
    write(files.helperIndexDts, t);
  }
}
// 6. data/sites.js — сервис simplilearn
{
  let t = read(files.sites);
  if (!t.includes("ExtVideoService.simplilearn")) {
    const siteFragment = read(
      path.join(patchDir, "simplilearn-site.js"),
    ).trimEnd();
    const anchor = `    {
        host: ExtVideoService.skilljar,`;
    if (t.includes(anchor)) {
      t = t.replace(anchor, siteFragment + "\n" + anchor);
      write(files.sites, t);
    } else {
      console.error(
        "[simplilearn-patch] не найден якорь skilljar-блока в sites.js.",
      );
      process.exit(1);
    }
  }
}

// 7. Синхронизация селектора simplilearn. Источник истины — simplilearn-site.js.
{
  const siteFragment = read(path.join(patchDir, "simplilearn-site.js"));
  const wantSelector = /selector:\s*("(?:[^"\\]|\\.)*")/.exec(siteFragment)?.[1];
  if (!wantSelector) {
    console.error("[simplilearn-patch] в simplilearn-site.js не найден selector:");
    process.exit(1);
  }

  const t = read(files.sites);
  const anchor = "host: ExtVideoService.simplilearn,";
  const anchorAt = t.indexOf(anchor);
  if (anchorAt < 0) {
    console.error(
      "[simplilearn-patch] в sites.js нет блока simplilearn.",
    );
    process.exit(1);
  }

  const tail = t.slice(anchorAt);
  const current = /selector:\s*"(?:[^"\\]|\\.)*"/.exec(tail)?.[0];
  if (!current) {
    console.error("[simplilearn-patch] в блоке simplilearn нет selector:");
    process.exit(1);
  }

  const next = `selector: ${wantSelector}`;
  if (current !== next) {
    write(files.sites, t.slice(0, anchorAt) + tail.replace(current, next));
    console.log(
      `[simplilearn-patch] селектор simplilearn обновлён:\n  было:  ${current}\n  стало: ${next}`,
    );
  }
}

console.log(
  "[simplilearn-patch] готово: helper simplilearn установлен в @vot.js/ext",
);
