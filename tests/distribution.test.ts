import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
	buildDistributionCases,
	createDistributionSuite,
	readDistributionOutput,
	runDistributionNode,
	writeDistributionFile,
} from './setupDistribution.js'

const RECOGNITION = `import { createRequire } from 'node:module'
import { cpSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
const imported = await import('@orkestrel/process')
const required = createRequire(import.meta.url)('@orkestrel/process')
const manifest = createRequire(import.meta.url).resolve('@orkestrel/process/package.json')
const copy = join(dirname(dirname(manifest)), 'process-copy')
cpSync(dirname(manifest), copy, { recursive: true })
const copied = await import(pathToFileURL(join(copy, 'dist/src/core/index.js')).href)
class SpecializedError extends imported.ProcessError {
	constructor() {
		super('subclass', { code: 'invalid' })
		this.name = 'SpecializedError'
	}
}
const entries = [imported, required, copied]
const errors = entries.map((entry) => new entry.ProcessError('fixture', { code: 'invalid' }))
const subclass = new SpecializedError()
const lookalike = Object.assign(new Error('fixture'), { code: 'invalid' })
const plain = {}
Object.defineProperty(plain, Symbol.for('@orkestrel/process.ProcessError'), { value: plain })
process.stdout.write(JSON.stringify({
	distinct: new Set(entries.map((entry) => entry.ProcessError)).size,
	answers: entries.map((entry) => [
		...errors.map((error) => entry.isProcessError(error)),
		entry.isProcessError(subclass),
		entry.isProcessError(lookalike),
		entry.isProcessError(new Proxy(errors[0], {})),
		entry.isProcessError(plain),
	]),
}))
`

const DISTRIBUTION_SUITE = createDistributionSuite()

describe('installed package consumer', () => {
	const cases = buildDistributionCases(DISTRIBUTION_SUITE).map((row) => [row.label, row] as const)

	beforeAll(() => DISTRIBUTION_SUITE.start())

	afterAll(() => DISTRIBUTION_SUITE.destroy())

	it.for(cases)('proves the package %s', async ([, row], context) => {
		const observation = await row.observe(context)
		expect(observation.actual).toStrictEqual(observation.expected)
	})

	it('publishes no browser face this proof cannot drive [requires the registry]', (context) => {
		const faces = DISTRIBUTION_SUITE.read(context).entries.filter((entry) => entry.browsable)
		expect(faces.map((entry) => entry.subpath)).toStrictEqual([])
	})

	it('recognizes errors across formats and physical copies without admitting lookalikes [requires the registry]', (context) => {
		const stage = DISTRIBUTION_SUITE.read(context)
		const driver = join(stage.consumer, 'recognize.mjs')
		writeDistributionFile(driver, RECOGNITION)
		const result = runDistributionNode([driver], stage.consumer)
		if (result.status !== 0) {
			throw new Error(`The recognition driver failed: ${readDistributionOutput(result)}`)
		}
		expect(JSON.parse(result.stdout)).toStrictEqual({
			distinct: 3,
			answers: Array.from({ length: 3 }, () => [true, true, true, true, false, false, false]),
		})
	})
})
