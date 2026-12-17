#!/usr/bin/env node
/*
 * Validate pack manifests against Fresh's published package schema.
 *
 *   node validate-manifest.js packages/psl/package.json
 *   node validate-manifest.js packages/psl/package.json packages/mumps/package.json
 *
 * The schema is fetched once per run unless PSL_FRESH_SCHEMA points at a local
 * copy, so this works offline and in CI without a network round trip per file.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const https = require("https");

const SCHEMA_URL =
  "https://raw.githubusercontent.com/sinelaw/fresh/main/crates/fresh-editor/plugins/schemas/package.schema.json";

function fetchText(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`GET ${url} -> HTTP ${res.statusCode}`));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(body));
      })
      .on("error", reject);
  });
}

async function loadSchema() {
  const local = process.env.PSL_FRESH_SCHEMA;
  if (local) return JSON.parse(fs.readFileSync(local, "utf8"));
  return JSON.parse(await fetchText(SCHEMA_URL));
}

async function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error("usage: node validate-manifest.js <package.json> [...]");
    process.exitCode = 2;
    return;
  }

  const Ajv2020 = require("ajv/dist/2020");
  const schema = await loadSchema();
  // Strict mode off: Fresh's schema uses draft features ajv flags otherwise.
  // `formats: { uint, uint32: true }` registers the integer formats so ajv
  // stops warning about them; they are annotation-only here.
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    formats: { uint: true, uint32: true },
  });
  const validate = ajv.compile(schema);

  let failed = 0;
  for (const file of files) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      console.log(`INVALID: ${file}`);
      console.log(` - unreadable or not JSON: ${err.message}`);
      failed++;
      continue;
    }

    if (validate(manifest)) {
      console.log(`VALID:   ${path.relative(process.cwd(), file) || file}`);
    } else {
      console.log(`INVALID: ${path.relative(process.cwd(), file) || file}`);
      for (const e of validate.errors) {
        console.log(` - ${e.instancePath || "(root)"} ${e.message}`);
      }
      failed++;
    }
  }

  if (failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
