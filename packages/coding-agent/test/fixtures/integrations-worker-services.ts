import { authService } from "../../src/thread/services/auth";
import { integrationsThreadService } from "../../src/thread/services/integrations";
import { runtimeThreadService } from "../../src/thread/services/runtime";
import { settingsThreadService } from "../../src/thread/services/settings";

// Settings mirrors can carry an AgentStorage handle, whose RPC codec belongs to the runtime service.
export const INTEGRATIONS_WORKER_SERVICES = [
	settingsThreadService,
	authService,
	integrationsThreadService,
	runtimeThreadService,
];
