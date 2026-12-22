import { APP_NAME, PRODUCT_NAME } from "@oh-my-pi/pi-utils";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { BROWSER_RELAY_ACTIONS, runBrowserRelayCommand } from "../cli/browser-relay-cli";
import { browserRelayHelp } from "../cli/command-help";

export default class BrowserRelay extends Command {
	static description = browserRelayHelp.description;

	static args = {
		action: Args.string({
			description: `Action: ${BROWSER_RELAY_ACTIONS.join(" | ")} (Chrome launches native-host)`,
			options: [...BROWSER_RELAY_ACTIONS],
			required: true,
		}),
	};

	static flags = {
		dir: Flags.string({ description: "Extension install directory (install only)" }),
	};

	static examples = [
		`${APP_NAME} browser-relay install    # install the ${PRODUCT_NAME} extension files and native host, then load unpacked in Chrome`,
		`${APP_NAME} browser-relay sync       # sync every registered extension directory`,
		`${APP_NAME} browser-relay chill      # restart Chrome without the "started debugging this browser" infobar`,
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(BrowserRelay);
		const action = BROWSER_RELAY_ACTIONS.find(candidate => candidate === args.action);
		if (action === undefined) throw new Error(`Unknown action: ${args.action}`);
		await runBrowserRelayCommand({ action, dir: flags.dir });
	}
}
