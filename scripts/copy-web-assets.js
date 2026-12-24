#!/usr/bin/env node
// The web view's page, script and styles are not TypeScript: the build copies them next to dist/web.
const { cpSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "..");
cpSync(join(root, "src", "web", "assets"), join(root, "dist", "web", "assets"), { recursive: true });
