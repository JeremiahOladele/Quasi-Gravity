/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DEFAULT_MAX_ITERATIONS, MAX_MAX_ITERATIONS, MIN_MAX_ITERATIONS, clampMaxIterations } from '../core/agentConfig';

describe('agent settings clamps', () => {
	it('defaults invalid values to 25', () => {
		assert.strictEqual(clampMaxIterations(undefined), DEFAULT_MAX_ITERATIONS);
		assert.strictEqual(clampMaxIterations('50'), DEFAULT_MAX_ITERATIONS);
		assert.strictEqual(clampMaxIterations(Number.NaN), DEFAULT_MAX_ITERATIONS);
	});
	it('clamps to 1-100 and floors fractions', () => {
		assert.strictEqual(clampMaxIterations(0), MIN_MAX_ITERATIONS);
		assert.strictEqual(clampMaxIterations(-4), MIN_MAX_ITERATIONS);
		assert.strictEqual(clampMaxIterations(1000), MAX_MAX_ITERATIONS);
		assert.strictEqual(clampMaxIterations(12.9), 12);
	});
});
