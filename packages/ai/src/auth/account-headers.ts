// Headers that can replace the selected credential or delegate to another account.
export const ACCOUNT_SELECTING_HEADER =
	/^(?:authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|cookie|chatgpt-account-id|anthropic-user-profile-id|openai-project|openai-organization)$/i;

export function hasAccountSelectingHeader(headers: Record<string, string> | undefined): boolean {
	return headers !== undefined && Object.keys(headers).some(name => ACCOUNT_SELECTING_HEADER.test(name));
}
