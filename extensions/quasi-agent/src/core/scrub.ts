/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Best-effort scrubber for common credential shapes. This is defense in depth,
 * not a guarantee: it runs before every history write on top of the provider's
 * exact-value redaction. Unknown formats can still slip through.
 */
const TOKEN_PATTERNS: ReadonlyArray<RegExp> = [
	// PEM private-key blocks, with or without a trailing newline.
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	// JSON Web Tokens (header.payload.signature).
	/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
	// OpenAI/DeepSeek/OpenRouter-style keys.
	/\bsk-[A-Za-z0-9_-]{16,}\b/g,
	// GitHub tokens.
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
	// AWS access key ids.
	/\bAKIA[0-9A-Z]{16}\b/g,
	// Google API keys.
	/\bAIza[0-9A-Za-z_-]{20,}\b/g,
	// xAI / Perplexity / Groq-style prefixes used by the provider layer.
	/\bxai-[A-Za-z0-9]{16,}\b/g,
	/\bpplx-[A-Za-z0-9]{16,}\b/g,
	/\bgsk_[A-Za-z0-9]{16,}\b/g
];

const KEY_VALUE_LINE = /^([ \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_.-]*(?:KEY|SECRET|TOKEN|PASSWORD)[A-Za-z0-9_.-]*[ \t]*=[ \t]*)(?!\*{3}[ \t]*$)(.+)$/gim;

export const SCRUB_REPLACEMENT = '***';

/** Replace common token shapes and KEY=value credential lines. Never throws. */
export function scrubSecrets(text: string): string {
	let result = text;
	for (const pattern of TOKEN_PATTERNS) {
		result = result.replace(pattern, SCRUB_REPLACEMENT);
	}
	result = result.replace(KEY_VALUE_LINE, (_match, prefix: string) => `${prefix}${SCRUB_REPLACEMENT}`);
	return result;
}
