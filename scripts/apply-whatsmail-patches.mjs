#!/usr/bin/env node
/**
 * Whatsmail local patches for downloaded plugins.
 *
 * Plugins are fetched into `packages/plugin-<id>` from GitHub (gitignored). This fork keeps a few
 * changes on top of the upstream plugin releases; they live in `patches/*.patch` (paths relative
 * to the repository root) and are applied here after the plugins are downloaded.
 *
 * Every patch is checked before it is applied:
 *   - already applied (reverse check passes) → skipped, so running this twice changes nothing;
 *   - applies cleanly (forward check passes) → applied with `git apply`;
 *   - neither → left alone and reported, so a plugin update never fails the build silently.
 *
 * Run: node scripts/apply-whatsmail-patches.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const patchesDir = join(root, "patches");

if (!existsSync(patchesDir)) {
	console.log("WhatsMail patches: none");
	process.exit(0);
}

function gitApply(args) {
	try {
		execFileSync("git", ["apply", ...args], { cwd: root, stdio: "pipe" });
		return true;
	} catch {
		return false;
	}
}

let applied = 0;
let skipped = 0;
const failed = [];
for (const name of readdirSync(patchesDir).filter((file) => file.endsWith(".patch")).sort()) {
	const patch = join(patchesDir, name);
	// Reverse check on the unchanged file fails and forward check succeeds: the patch is new here.
	if (gitApply(["--reverse", "--check", patch])) {
		skipped += 1;
		continue;
	}
	if (gitApply(["--check", patch])) {
		gitApply([patch]);
		console.log(`WhatsMail patch applied: ${name}`);
		applied += 1;
		continue;
	}
	failed.push(name);
}
if (!applied && !failed.length) console.log(`WhatsMail patches: ${skipped} already applied`);
for (const name of failed) console.warn(`WhatsMail patch could not be applied (upstream plugin changed?): ${name}`);
