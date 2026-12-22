/** The operator's canonical words from a live handoff envelope; other content passes through raw. */
export function operatorInput(content: string): string {
	const match = /^<realtime_delegation>\n {2}<input>([\s\S]*?)<\/input>\n/.exec(content);
	if (!match) return content;
	return match[1]!.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}
