/**
 * The admin page's hook for `serve`: keys live in the clients file and change
 * through the same edits `npi auth-gateway key` makes, so the page can never
 * write a file the gateway would reject. Edits run one at a time, so two
 * concurrent page actions cannot lose each other's change.
 */
import {
	type AuthGatewayAdminHook,
	type AuthGatewayAdminKeyChange,
	type AuthGatewayAdminKeyResult,
	type AuthGatewayClient,
	hashAuthGatewayToken,
} from "@oh-my-pi/pi-ai/auth-gateway";
import {
	type AuthGatewayKeyChange,
	type AuthGatewayKeyEdit,
	editClientsFile,
	readAuthGatewayClientsText,
	readAuthGatewayKeys,
} from "./auth-gateway-keys";
import { generateToken } from "./token-file";

export interface AuthGatewayAdminHookOptions {
	/** Measure-only drain attribution, when the gateway measures it. */
	drainReport?: () => unknown;
}

/** The key CLI's change for an admin edit. The page sends a whole budget, so it replaces the cap. */
function toKeyChange(change: AuthGatewayAdminKeyChange): AuthGatewayKeyChange {
	const next: AuthGatewayKeyChange = {};
	if (change.models !== undefined) next.models = change.models;
	if (change.spend === null) next.clearCap = true;
	else if (change.spend !== undefined) {
		const { period, limitUsd, inputLimitUsd, outputLimitUsd } = change.spend;
		next.replaceCap = true;
		next.period = period;
		if (limitUsd !== undefined) next.limitUsd = limitUsd;
		if (inputLimitUsd !== undefined) next.inputLimitUsd = inputLimitUsd;
		if (outputLimitUsd !== undefined) next.outputLimitUsd = outputLimitUsd;
	}
	return next;
}

/** An admin hook editing the clients file at `file`. */
export function createAuthGatewayAdminHook(
	file: string,
	options: AuthGatewayAdminHookOptions = {},
): AuthGatewayAdminHook {
	let queue: Promise<unknown> = Promise.resolve();
	const serialized = <T>(work: () => Promise<T>): Promise<T> => {
		const run = queue.then(work, work);
		queue = run.catch(() => {});
		return run;
	};
	const write = (edit: AuthGatewayKeyEdit): Promise<AuthGatewayClient[]> =>
		serialized(() => editClientsFile(file, edit));
	return {
		listKeys: async () => readAuthGatewayKeys(await readAuthGatewayClientsText(file), file),
		createKey: async (name, change): Promise<AuthGatewayAdminKeyResult> => {
			const token = generateToken();
			const clients = await write({
				kind: "create",
				name,
				tokenSha256: hashAuthGatewayToken(token),
				change: toKeyChange(change),
			});
			return { clients, token };
		},
		updateKey: async (name, change): Promise<AuthGatewayAdminKeyResult> => {
			const keyChange = toKeyChange(change);
			const token = change.rotate ? generateToken() : undefined;
			if (token !== undefined) keyChange.tokenSha256 = hashAuthGatewayToken(token);
			const clients = await write({ kind: "set", name, change: keyChange });
			return token === undefined ? { clients } : { clients, token };
		},
		revokeKey: async (name): Promise<AuthGatewayAdminKeyResult> => ({
			clients: await write({ kind: "revoke", name }),
		}),
		drainReport: options.drainReport,
	};
}
