/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const DEFAULT_MAX_ITERATIONS = 25;
export const MIN_MAX_ITERATIONS = 1;
export const MAX_MAX_ITERATIONS = 100;

/** Clamp an untrusted setting to the supported iteration range. */
export function clampMaxIterations(value: unknown): number {
	const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_MAX_ITERATIONS;
	return Math.min(MAX_MAX_ITERATIONS, Math.max(MIN_MAX_ITERATIONS, numeric));
}
