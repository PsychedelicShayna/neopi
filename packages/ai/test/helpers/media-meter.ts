import { AuthGatewayDrainMeter, type AuthGatewayDrainMeterOptions } from "@oh-my-pi/pi-ai/auth-gateway";
import type { CredentialBinding } from "@oh-my-pi/pi-ai/auth/types";

export function mediaMeterFixture(
	start = 1_000,
	persistence: Pick<AuthGatewayDrainMeterOptions, "path" | "persisted"> = {},
) {
	let now = start;
	const meter = new AuthGatewayDrainMeter({ ...persistence, now: () => now, sample: async () => null });
	return {
		meter,
		tick: () => {
			now += 1_000;
		},
		read(binding: CredentialBinding, usedFraction: number, fetchedAt = now) {
			const { provider } = binding;
			meter.observe({
				at: now,
				binding,
				source: "report",
				report: {
					provider,
					fetchedAt,
					limits: [
						{
							id: "quota",
							label: "Quota",
							scope: { provider, shared: true },
							amount: { unit: "percent", usedFraction },
						},
					],
				},
			});
			return meter.report([binding]).accounts[0]?.windows[0];
		},
	};
}
