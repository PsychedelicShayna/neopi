import { describe, expect, it } from "bun:test";
import { shellProcessCommand } from "../src/exec/shell-process";

describe("shell process on pipes", () => {
	it.skipIf(process.platform === "win32")(
		"ends its command and exits 143 when terminated",
		async () => {
			const { application, args } = shellProcessCommand({
				command: "/bin/sh -c 'echo $$; exec sleep 60'; echo after",
			});
			const child = Bun.spawn([application, ...args], { stdout: "pipe", stderr: "pipe" });
			const reader = child.stdout.getReader();
			const decoder = new TextDecoder();
			// The program prints its pid once it runs.
			let printed = "";
			while (!printed.includes("\n")) {
				const { value, done } = await reader.read();
				if (done) break;
				printed += decoder.decode(value, { stream: true });
			}

			child.kill("SIGTERM");
			const exitCode = await child.exited;
			for (let read = await reader.read(); !read.done; read = await reader.read()) {
				printed += decoder.decode(read.value, { stream: true });
			}

			expect(exitCode).toBe(143);
			// Nothing after the program ran, and the program is gone with its shell.
			expect(printed).toMatch(/^\d+\n$/);
			expect(() => process.kill(Number(printed), 0)).toThrow();
		},
		60_000,
	);
});
