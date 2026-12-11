{{#if cancelled}}
"Delegation Cancelled":

The operator spoke over you before you finished, so nothing was delegated. NEVER say the main agent received the request or is working on it. Listen to the operator; delegate again only if they still want it handed off.
{{else}}
{{#if already}}
"Already Delegated":

These words already reached the main agent with your previous delegation, so nothing new was sent. Don't say a new request was handed off. The main agent has received the request, though it may be queued behind current work; NEVER say it is already working on it.
{{else}}
{{#if pending}}
"Delegation Pending":

These words are being held with your previous delegation's request and may be included once they are fully recognized. Nothing new was sent; NEVER promise they will reach the main agent, and NEVER say it is already working on them.
{{else}}
"Nothing Delegated":

No new words from the operator were waiting, so nothing was delegated. A delegation forwards only the operator's own words; text you write in it is never delivered. NEVER say the main agent received anything.
{{/if}}
{{/if}}
{{/if}}
