import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { attempt } from '@orkestrel/contract'
import { waitForDelay } from '@orkestrel/test'
import { createScratch } from '@orkestrel/test/server'
import { isProcessError } from '@src/core'
import { ProcessExecution } from '@src/server'
import { describe, expect, it } from 'vitest'
import { childCommand } from '../../../setupServer.js'

describe('ProcessExecution', () => {
	it('delivers a settled outcome from direct construction in strict and non-strict modes', async () => {
		const succeeded = await new ProcessExecution(childCommand('exit', '0'), {
			workspace: process.cwd(),
		}).read()
		const failed = await new ProcessExecution(childCommand('exit', '2'), {
			workspace: process.cwd(),
			strict: false,
		}).read()

		expect(succeeded.failed).toBe(false)
		expect(succeeded.code).toBe(0)
		expect(failed.failed).toBe(true)
		expect(failed.code).toBe(2)
	})

	it('rejects a failed run with a ProcessError carrying the settled result under strict mode', async () => {
		const run = new ProcessExecution(childCommand('exit', '3'), {
			workspace: process.cwd(),
		})
		const thrown: unknown = await run.read().then(
			() => undefined,
			(error: unknown) => error,
		)

		expect(isProcessError(thrown)).toBe(true)
		expect(isProcessError(thrown) ? thrown.result?.code : undefined).toBe(3)
		expect(isProcessError(thrown) ? thrown.result?.failed : undefined).toBe(true)
	})

	it('refuses a pre-aborted signal before spawning a child', async () => {
		const scratch = createScratch()
		const marker = join(scratch.path, 'pre-aborted.txt')
		const reason = new Error('already cancelled')

		try {
			const strictRun = new ProcessExecution(childCommand('write', marker), {
				workspace: process.cwd(),
				signal: AbortSignal.abort(reason),
			})
			const nonStrictRun = new ProcessExecution(childCommand('write', marker), {
				workspace: process.cwd(),
				signal: AbortSignal.abort(reason),
				strict: false,
			})
			const thrown: unknown = await strictRun.read().then(
				() => undefined,
				(error: unknown) => error,
			)
			const settled = await nonStrictRun.read()
			await waitForDelay(150)

			expect(isProcessError(thrown)).toBe(true)
			expect(isProcessError(thrown) ? thrown.cause : undefined).toBe(reason)
			expect(isProcessError(thrown) ? thrown.result?.aborted : undefined).toBe(true)
			expect(settled.aborted).toBe(true)
			expect(settled.failed).toBe(true)
			expect(existsSync(marker)).toBe(false)
		} finally {
			scratch.destroy()
		}
	})

	it('rejects an input write fault with an input-coded ProcessError under strict mode', async () => {
		const input = 'x'.repeat(4 * 1_024 * 1_024)
		const faulting = {
			file: process.execPath,
			arguments: ['-e', 'setTimeout(() => process.exit(0), 150)'],
		}
		const run = new ProcessExecution(faulting, { input })
		const thrown: unknown = await run.read().then(
			() => undefined,
			(error: unknown) => error,
		)

		expect(isProcessError(thrown)).toBe(true)
		expect(isProcessError(thrown) ? thrown.code : undefined).toBe('input')
		expect(isProcessError(thrown) ? thrown.cause : undefined).toBeInstanceOf(Error)
		expect(isProcessError(thrown) ? thrown.result?.failed : undefined).toBe(true)
	})

	it('omits a public settled member and pins ProcessExecution prototype members', async () => {
		const run = new ProcessExecution(childCommand('exit', '0'), {
			workspace: process.cwd(),
		})
		expect('settled' in run).toBe(false)
		expect(Object.getOwnPropertyNames(ProcessExecution.prototype).sort()).toEqual([
			'constructor',
			'read',
		])
		expect(Object.getOwnPropertyDescriptor(ProcessExecution.prototype, 'read')?.configurable).toBe(
			false,
		)
		await run.read()
	})

	it('propagates a throwing signal option getter before spawning a child', async () => {
		const scratch = createScratch()
		const marker = join(scratch.path, 'throwing-signal.txt')
		const failure = new Error('hostile signal getter')

		try {
			const outcome = attempt(
				() =>
					new ProcessExecution(childCommand('write', marker), {
						workspace: process.cwd(),
						get signal(): AbortSignal {
							throw failure
						},
					}),
			)
			await waitForDelay(150)

			expect(outcome.success).toBe(false)
			expect(outcome.success ? undefined : outcome.error).toBe(failure)
			expect(existsSync(marker)).toBe(false)
		} finally {
			scratch.destroy()
		}
	})
})
