// merge-quarantine: from npm-registry.test.ts; NeoPi deliberately removes the upstream updater.
import { expect, it } from "bun:test";
import { buildBunInstallArgs } from "../../src/cli/update-cli";
import { buildNpmInstallArgs } from "../../src/cli/update-cli";

it("pins bun and npm installs to the registry the release was resolved from", () => {
	const registry = "https://npm.corp.example/api/npm/feed/";
	for (const build of [buildBunInstallArgs, buildNpmInstallArgs]) {
		expect(build("19.0.0", "linux-x64", undefined, { registry })).toContain(`--registry=${registry}`);
	}
});
