import {
	apiKeyAccountKey,
	type AuthStorage,
	getEnvApiKey,
	isCurrentLocalUsageReport,
	type Model,
	type UsageReport,
	usagePaidSpendAllowed,
} from "@oh-my-pi/pi-ai";
import type { ModelAvailability, ModelAvailabilitySnapshot } from "../modes/view-model/overlays/model-browser";
import { getLocale, t } from "@oh-my-pi/pi-utils/i18n";
import type { AgentSession } from "../session/agent-session";
import { formatModelStringWithRouting } from "./model-resolver";

export function eligibleCredentialIdentitiesForModel(
	auth: Pick<AuthStorage, "credentials" | "keys" | "sessions">,
	model: Model,
	sessionId?: string,
): { complete: boolean; identities: readonly (number | "env" | "runtime" | "config")[] } {
	const source = auth.keys.source(model.provider);
	const identities: (number | "env" | "runtime" | "config")[] = [];
	let complete = source?.concrete === true;
	// An unrestricted runtime override returns immediately, before the pool
	// or environment can supply a key. A restricted session permits only
	// explicitly listed stored rows, never an external credential.
	const externalPermitted = !sessionId || auth.sessions.permits(model.provider, sessionId, -1);
	if (source?.kind === "runtime" && externalPermitted) return { complete, identities: ["runtime"] };
	if (externalPermitted && (source?.kind === "env" || source?.kind === "config")) identities.push(source.kind);
	for (const row of auth.credentials.list(model.provider)) {
		if (row.disabledCause !== null || (sessionId && !auth.sessions.permits(model.provider, sessionId, row.id)))
			continue;
		if (model.accountAccess) {
			if (row.credential.type !== "oauth") {
				complete = false;
				continue;
			}
			const { accountId, email } = row.credential;
			if (!accountId && !email) complete = false;
			if (![accountId, email].some(id => id !== undefined && Object.hasOwn(model.accountAccess!, id))) continue;
		}
		identities.push(row.id);
	}
	if (externalPermitted && source?.kind !== "env" && getEnvApiKey(model.provider)) identities.push("env");
	return { complete, identities };
}

export interface ModelAvailabilityEvidence {
	catalogCurrent?(model: Model): boolean;
	paidPoliciesFor?(model: Model): readonly (boolean | undefined)[];
	observed?: ModelAvailabilitySnapshot;
}

export function resolveModelAvailability(
	model: Model,
	evidence: ModelAvailabilityEvidence,
): ModelAvailability | undefined {
	const candidate = model.catalogAvailability;
	const facts =
		evidence.catalogCurrent?.(model) === false ||
		(candidate?.baseUrl !== undefined &&
			(model.transport === "pi-native" ||
				candidate.baseUrl.replace(/\/+$/, "") !== model.baseUrl.replace(/\/+$/, "")))
			? undefined
			: candidate;
	if (facts?.available === false) {
		return {
			source: "catalog",
			reason: t(
				facts.unavailableReason === "tee_verification"
					? "overlaysModel.browser.reason.teeVerification"
					: "overlaysModel.browser.reason.providerUnavailable",
			),
		};
	}
	if (
		facts?.subscriptionIncluded === false &&
		!model.resolveHeaders &&
		!Object.keys(model.headers ?? {}).some(name => /^(?:authorization|api-key|x-api-key)$/i.test(name))
	) {
		const policies = evidence.paidPoliciesFor?.(model);
		if (policies?.length && policies.every(value => value === false)) {
			return { source: "credential", reason: t("overlaysModel.browser.reason.subscriptionExcluded") };
		}
	}
	return evidence.observed?.availabilityFor(model);
}

export function createModelAvailabilitySnapshot(evidence: ModelAvailabilityEvidence): ModelAvailabilitySnapshot {
	return { availabilityFor: model => resolveModelAvailability(model, evidence) };
}

/** A successful sibling report cannot stand in for a missing or unattributed credential. */
export function modelPaidPolicies(
	model: Model,
	eligible: { complete: boolean; identities: readonly (number | "env" | "runtime" | "config")[] },
	reports: readonly UsageReport[],
	isLocalReport: typeof isCurrentLocalUsageReport = isCurrentLocalUsageReport,
): readonly (boolean | undefined)[] {
	if (!eligible.complete) return [];
	const attributable = reports.filter(
		report =>
			report.provider === model.provider &&
			(!Array.isArray(report.metadata?.credentialIds) || report.metadata.credentialIds.length <= 1),
	);
	// Only authenticated attribution to the hard config override can rule out
	// shadowed credentials. A config fallback never receives this tag.
	if (eligible.identities.includes("config")) {
		const configured = attributable.filter(report => isLocalReport(report, "config"));
		if (configured.length === 1) return [usagePaidSpendAllowed(configured[0])];
	}
	return eligible.identities.map(id => {
		const matches = attributable.filter(report =>
			typeof id === "number"
				? report.metadata?.credentialId === id && isLocalReport(report, id)
				: eligible.identities.length === 1 && isLocalReport(report, id),
		);
		return matches.length === 1 ? usagePaidSpendAllowed(matches[0]) : undefined;
	});
}

export function sessionModelAvailability(
	session: Pick<AgentSession, "modelRegistry" | "sessionId"> &
		Partial<Pick<AgentSession, "modelAvailabilityUsageReports">>,
): () => ModelAvailabilitySnapshot {
	let previous: readonly UsageReport[] | undefined;
	let locale: string | undefined;
	let previousAuthState: string | undefined;
	const catalogStaleness = new Map<string, boolean>();
	let snapshot: ModelAvailabilitySnapshot | undefined;
	let observedStore: AgentSession["modelRegistry"]["observedModelFailures"] | undefined;
	let observedRevision: number | undefined;
	let credentialGeneration: number | undefined;
	let previousSessionId: string | undefined;
	let failedModels: ReadonlySet<string> | undefined;
	let failedProviders = new Set<string>();
	return () => {
		const reports = session.modelAvailabilityUsageReports;
		const currentLocale = getLocale();
		const registry = session.modelRegistry;
		const auth = registry.authStorage;
		const store = registry.observedModelFailures;
		const revision = store?.revision;
		const generation = auth.credentials.generation;
		const currentSessionId = session.sessionId;
		if (store !== observedStore || revision !== observedRevision) {
			failedModels = store?.failedModels();
			failedProviders = new Set<string>();
			for (const selector of failedModels ?? []) {
				const separator = selector.indexOf("/");
				if (separator !== -1) failedProviders.add(selector.slice(0, separator));
			}
		}
		let authState = "";
		const seenProviders = new Set<string>();
		for (const report of reports ?? []) {
			if (usagePaidSpendAllowed(report) === undefined) continue;
			authState += `${report.provider}\0${auth.keys.source(report.provider)?.kind}\0${Boolean(getEnvApiKey(report.provider))}`;
			if (!seenProviders.has(report.provider)) {
				seenProviders.add(report.provider);
				for (const row of auth.credentials.list(report.provider)) {
					authState += `\0${row.id}:${auth.sessions.permits(report.provider, session.sessionId, row.id)}`;
				}
			}
			const id = report.metadata?.credentialId;
			if (typeof id === "number") {
				authState += `\0${id}:${isCurrentLocalUsageReport(report, id)}`;
			}
			authState += `\0${auth.sessions.permits(report.provider, session.sessionId, -1)}`;
			for (const source of ["env", "runtime", "config"] as const) {
				if (isCurrentLocalUsageReport(report, source)) authState += `\0${source}`;
			}
			authState += "\n";
		}
		for (const provider of failedProviders) {
			const source = auth.keys.source(provider)?.kind;
			const key = getEnvApiKey(provider);
			authState += JSON.stringify([
				provider,
				source,
				auth.keys.runtimeIdentity?.(provider),
				auth.keys.configIdentity?.(provider, currentSessionId),
				key && apiKeyAccountKey({ key }),
				// A stored row can point at its own env reference and rotate without
				// any other auth signal changing; its opaque identity must invalidate.
				auth.credentials
					.list(provider)
					.map(row => [
						row.id,
						row.disabledCause,
						auth.sessions.permits(provider, currentSessionId, row.id),
						auth.keys.storedIdentity?.(provider, row.id),
					]),
			]);
		}
		let catalogChanged = false;
		for (const [provider, stale] of catalogStaleness) {
			if ((registry.getProviderDiscoveryState(provider)?.stale === true) !== stale) catalogChanged = true;
		}
		if (
			!snapshot ||
			reports !== previous ||
			locale !== currentLocale ||
			authState !== previousAuthState ||
			catalogChanged ||
			store !== observedStore ||
			revision !== observedRevision ||
			generation !== credentialGeneration ||
			currentSessionId !== previousSessionId
		) {
			previousAuthState = authState;
			previous = reports;
			locale = currentLocale;
			observedStore = store;
			observedRevision = revision;
			credentialGeneration = generation;
			previousSessionId = currentSessionId;
			catalogStaleness.clear();
			snapshot = createModelAvailabilitySnapshot({
				catalogCurrent: model => {
					const stale = registry.getProviderDiscoveryState(model.provider)?.stale === true;
					if (model.catalogAvailability) catalogStaleness.set(model.provider, stale);
					return !stale;
				},
				paidPoliciesFor: model =>
					reports
						? modelPaidPolicies(
								model,
								eligibleCredentialIdentitiesForModel(registry.authStorage, model, session.sessionId),
								reports.filter(report => {
									const endpoint = report.metadata?.endpoint;
									const reportOrigin = typeof endpoint === "string" ? URL.parse(endpoint)?.origin : undefined;
									return reportOrigin !== undefined && reportOrigin === URL.parse(model.baseUrl)?.origin;
								}),
							)
						: [],
				observed: store && {
					availabilityFor: model => {
						if (!failedModels?.has(formatModelStringWithRouting(model))) return;
						const eligible = eligibleCredentialIdentitiesForModel(auth, model, currentSessionId);
						const reason = store.reasonForModel(
							model,
							currentSessionId,
							eligible,
							eligible.identities[0] === "config"
								? auth.keys.configIdentity?.(model.provider, currentSessionId)
								: auth.keys.runtimeIdentity?.(model.provider),
							id => auth.keys.storedIdentity?.(model.provider, id),
						);
						return reason ? { source: "observed", reason } : undefined;
					},
				},
			});
		}
		return snapshot;
	};
}
