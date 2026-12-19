import type {
	Matrix,
	MatrixCase,
	MatrixSubject,
	StateScenario,
	StateTransition,
	TLACase,
} from '@orkestrel/test'
import type { ExecuteResult, ProcessCommand, ProcessInterface } from '@src/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	buildMatrixSubjects,
	filterMatrixDistinct,
	parseMatrix,
	resolveMatrix,
	resolveRoot,
	waitForCondition,
	waitForDelay,
} from '@orkestrel/test'
import { readMatrix, terminatePid } from '@orkestrel/test/server'
import { isProcessError } from '@src/core'
import { createProcess, execute, Process, Supervisor } from '@src/server'

const WORKSPACE_ROOT = resolveRoot(import.meta)
/** Names the package root directory anchored from `tests/setupServer.ts`. */
export const PACKAGE_ROOT: string = fileURLToPath(WORKSPACE_ROOT)
/** Names the TLA-ts fixture directory under `tests/fixtures/tla`. */
export const TLA_DIRECTORY: string = fileURLToPath(new URL('tests/fixtures/tla', WORKSPACE_ROOT))
const MATRIX_DIRECTORY = new URL('tests/fixtures/matrices/', WORKSPACE_ROOT)
const MATRIX_FILE = new URL('tests/fixtures/matrices/process.md', WORKSPACE_ROOT)
const WORKSPACE_PATH = WORKSPACE_ROOT.pathname.replace(/^\/([A-Za-z]:\/)/u, '$1')
const PING_BYTES = new TextEncoder().encode('ping\n')
const STOP_BYTES = new TextEncoder().encode('stop\n')
const GRANDCHILD_PID_PATTERN = /grandchild:(\d+)/u

/** Resolves the path to the real child fixture entrypoint used by server tests. */
export function resolveChildFixture(): string {
	return join(process.cwd(), 'tests', 'src', 'server', 'fixtures', 'child.mjs')
}

/**
 * Builds a command that drives the child fixture in one of its behavior modes.
 *
 * @param mode - The fixture behavior mode
 * @param detail - An optional per-mode argument, such as an exit code
 * @returns The spawnable command for the current Node runtime
 */
export function childCommand(mode: string, detail?: string): ProcessCommand {
	const argumentsList =
		detail === undefined ? [resolveChildFixture(), mode] : [resolveChildFixture(), mode, detail]
	return { file: process.execPath, arguments: argumentsList }
}

// The members each factory's return must carry, read off the interface each one declares as its
// return type. A factory that returned the wrong entity, or a class that lost a member, fails here
// rather than at the first call site that reaches for one.
export const PROCESS_MEMBERS: readonly string[] = Object.freeze([
	'pid',
	'code',
	'signal',
	'emitter',
	'lines',
	'evidence',
	'truncated',
	'settled',
	'terminated',
	'exit',
	'send',
	'stop',
	'destroy',
])
export const DUPLEX_MEMBERS: readonly string[] = Object.freeze([
	'pid',
	'code',
	'signal',
	'emitter',
	'evidence',
	'settled',
	'terminated',
	'ended',
	'exit',
	'write',
	'end',
	'stop',
	'destroy',
])
export const MANAGER_MEMBERS: readonly string[] = Object.freeze([
	'emitter',
	'count',
	'process',
	'processes',
	'launch',
	'stop',
	'destroy',
])

/**
 * Builds one process-table `stat` line in the layout Linux publishes, for an inert table fixture.
 *
 * @param pid - The process id the line opens with
 * @param command - The command name, written inside parentheses
 * @param state - The one-letter scheduler state
 * @param group - The process-group id
 * @param start - The start time in clock ticks, `stat` field 22
 * @returns The line, with the parent id `1` and every other field zero or its idle value
 */
export function buildProcessStat(
	pid: number,
	command: string,
	state: string,
	group: number,
	start: number,
): string {
	return `${String(pid)} (${command}) ${state} 1 ${String(group)} ${String(group)} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${String(start)} 0 0`
}

/**
 * Builds the `self/mountinfo` line of a `proc` mount at a table root, for an inert table fixture.
 *
 * @param table - The mount point, which a process-table reader compares with its table root; each
 * space is written as the `\040` escape the kernel writes
 * @param options - The file-system options, such as `rw,hidepid=2`
 * @param optional - The optional fields before the `-` separator, such as `shared:12`. Default: none
 * @returns The line, ending in a line feed
 */
export function buildProcessMount(table: string, options: string, optional?: string): string {
	const point = table.replaceAll(' ', '\\040')
	const fields = optional === undefined ? '' : ` ${optional}`
	return `22 27 0:21 / ${point} rw,relatime${fields} - proc proc ${options}\n`
}

// The stderr tail bench reads one trim of a retained tail plus one delivered chunk at the evidence
// bound the audit read (64 KiB), with the cut on a continuation byte so the walk steps past it. The
// shipped walk must cost at most `TRIM_SHARE` of the per-call array walk it replaced, the audit's
// -90% bar for the repair.
export const TRIM_EVIDENCE = 65_536
export const TRIM_CHUNK = 1_024
export const TRIM_SHARE = 0.1
export const TRIM_RUN = Object.freeze({ time: 1_000, warmupTime: 200, iterations: 50 })

/** Records the exit listeners installed by a bounded native-exit wait. */
export class ExitBoundary {
	#listeners: Array<() => void> = []

	get exitCode(): number | null {
		return null
	}

	get signalCode(): NodeJS.Signals | null {
		return null
	}

	get listeners(): ReadonlyArray<() => void> {
		return [...this.#listeners]
	}

	once(_event: 'exit', listener: () => void): void {
		this.#listeners.push(listener)
	}

	off(_event: 'exit', listener: () => void): void {
		this.#listeners.splice(this.#listeners.indexOf(listener), 1)
	}
}

/** Lists all subsystems modeled in `process.md`. */
export const PROCESS_SURFACES: readonly string[] = Object.freeze(['supervisor', 'execution'])

/** Lists all `Supervisor` / `Process` lifecycle states modeled in `process.md`. */
export const PROCESS_STATES: readonly string[] = Object.freeze([
	'running',
	'inputEnded',
	'exited',
	'destroyed',
])

/** Lists all `Supervisor` / `Process` lifecycle events modeled in `process.md`. */
export const PROCESS_EVENTS_MATRIX: readonly string[] = Object.freeze([
	'deliver',
	'endInput',
	'naturalExit',
	'drainCutoff',
	'stop',
	'signalAbort',
	'destroy',
])

/** Lists all `execute` run triggers modeled in `process.md`. */
export const PROCESS_EXEC_TRIGGERS: readonly string[] = Object.freeze([
	'exitZero',
	'exitNonZero',
	'timeout',
	'abort',
	'preAborted',
	'spawnFault',
])

/** Lists both `strict` boolean modes modeled in `process.md`. */
export const PROCESS_EXEC_STRICTS: readonly boolean[] = Object.freeze([true, false])

/** Maps prose concepts in `process.md` to the condition columns that must ground them. */
export const PROCESS_SPOKEN_RULES: ReadonlyArray<
	readonly [pattern: RegExp, fields: readonly string[]]
> = Object.freeze([
	[/\bsupervisor surface\b|\bexecution surface\b/iu, ['surface']],
	[/\bwhile running\b|\bwhile inputended\b|\bwhile exited\b|\bonce destroyed\b/iu, ['from']],
	[
		/\bdeliver\b|\bendinput\b|\bnaturalexit\b|\bdraincutoff\b|\bcalling stop\b|\bsignalabort\b|\bcalling destroy\b/iu,
		['event'],
	],
	[/\bwith strict true\b|\bwith strict false\b|\beither strict mode\b/iu, ['strict']],
	[
		/\bexitzero\b|\bexitnonzero\b|\btimeout\b|\babort or preaborted\b|\bpreaborted\b|\bspawnfault\b/iu,
		['trigger'],
	],
])

/** Names a modeled `Supervisor` / `Process` lifecycle state. */
export type ProcessLifecycleState = 'running' | 'inputEnded' | 'exited' | 'destroyed'

/** Names a modeled `Supervisor` / `Process` lifecycle event. */
export type ProcessLifecycleEvent =
	| 'deliver'
	| 'endInput'
	| 'naturalExit'
	| 'drainCutoff'
	| 'stop'
	| 'signalAbort'
	| 'destroy'

/** Names a modeled `execute` run trigger. */
export type ProcessExecutionTrigger =
	| 'exitZero'
	| 'exitNonZero'
	| 'timeout'
	| 'abort'
	| 'preAborted'
	| 'spawnFault'

/** Drives one real `Supervisor` or `Process` lifecycle transition from arrangement through assertion and teardown. */
export class ProcessScenarioContext {
	readonly #driver: 'supervisor' | 'process' | 'createProcess'
	#supervisor: Supervisor | undefined
	#process: ProcessInterface | undefined
	#controller: AbortController | undefined
	#inputClosed = false
	#grandchildPid = 0
	#stdoutBuffer = ''
	#from: ProcessLifecycleState = 'running'
	#event: ProcessLifecycleEvent = 'deliver'
	#outcome = 'noOp'

	constructor(driver: 'supervisor' | 'process' | 'createProcess' = 'supervisor') {
		this.#driver = driver
	}

	/** Holds the observed outcome token for the completed step. */
	get outcome(): string {
		return this.#outcome
	}

	/** Arranges the instance in `from` using a child mode compatible with `event`. */
	async arrange(from: ProcessLifecycleState, event?: ProcessLifecycleEvent): Promise<void> {
		await this.dispose()
		this.#controller = new AbortController()
		this.#inputClosed = false
		this.#grandchildPid = 0
		this.#stdoutBuffer = ''
		this.#from = from
		this.#event = event ?? 'deliver'
		this.#outcome = 'noOp'

		const command = resolveScenarioCommand(from, event)
		const needsSupervisor =
			this.#driver === 'supervisor' || from === 'inputEnded' || event === 'endInput'
		const options = {
			command,
			workspace: WORKSPACE_PATH,
			writable: true,
			grace: 40,
			drain: 40,
			signal: this.#controller.signal,
		}

		if (needsSupervisor) {
			const engine = new Supervisor(options, {
				chunk: () => undefined,
				fault: () => undefined,
				close: () => undefined,
				terminal: () => undefined,
				teardown: () => undefined,
			})
			this.#supervisor = engine
			if (event === 'drainCutoff' && (from === 'running' || from === 'inputEnded')) {
				engine.stdout.on('data', (chunk: unknown) => {
					this.#captureGrandchild(String(chunk))
				})
			}
			if (from === 'inputEnded') {
				await engine.end()
				this.#inputClosed = true
			}
			if (event === 'drainCutoff' && (from === 'running' || from === 'inputEnded')) {
				await waitForCondition('grandchild pid published', () => this.#grandchildPid > 0, {
					budget: 3_000,
					interval: 10,
				})
			}
			if (from === 'exited') {
				await engine.exit
			} else if (from === 'destroyed') {
				await engine.destroy()
			}
			return
		}

		const instance =
			this.#driver === 'createProcess' ? createProcess(options) : new Process(options)
		this.#process = instance
		if (event === 'drainCutoff' && from === 'running') {
			const iterator = instance.lines[Symbol.asyncIterator]()
			const first = await iterator.next()
			if (first.done !== true) this.#captureGrandchild(first.value)
		}
		if (from === 'exited') {
			await instance.exit
		} else if (from === 'destroyed') {
			await instance.destroy()
		}
	}

	/** Triggers `event` against the arranged `Supervisor` or `Process`. */
	async act(event: ProcessLifecycleEvent): Promise<void> {
		this.#event = event
		const target = this.#supervisor ?? this.#process
		if (target === undefined) throw new Error('Process scenario context is not arranged')

		if (event === 'deliver') {
			const accepted =
				this.#supervisor !== undefined
					? await this.#supervisor.deliver(PING_BYTES)
					: await targetOrThrow(this.#process).send('ping')
			this.#outcome = accepted ? 'accepted' : 'rejected'
			return
		}

		if (event === 'endInput') {
			const supervisor = targetOrThrow(this.#supervisor)
			const alreadyFinal = target.settled || target.terminated || this.#inputClosed
			await supervisor.end()
			this.#inputClosed = true
			this.#outcome = alreadyFinal ? 'noOp' : 'closed'
			return
		}

		if (event === 'naturalExit') {
			if (target.settled || target.terminated) {
				await target.exit
				this.#outcome = 'noOp'
				return
			}
			if (!this.#inputClosed) {
				if (this.#supervisor !== undefined) {
					await this.#supervisor.deliver(STOP_BYTES)
				} else {
					await targetOrThrow(this.#process).send('stop')
				}
			}
			const exit = await target.exit
			this.#outcome = exit.drained ? 'drained' : 'cutoff'
			return
		}

		if (event === 'drainCutoff') {
			if (target.settled || target.terminated) {
				await target.exit
				this.#outcome = 'noOp'
				return
			}
			const exit = await target.exit
			this.#outcome = exit.drained ? 'drained' : 'cutoff'
			return
		}

		if (event === 'stop') {
			const alreadyTerminated = target.terminated
			await target.stop()
			this.#outcome = alreadyTerminated ? 'noOp' : 'stopped'
			return
		}

		if (event === 'signalAbort') {
			const wasSettled = target.settled
			const controller = targetOrThrow(this.#controller)
			controller.abort()
			if (wasSettled) {
				await waitForDelay(20)
				this.#outcome = 'noOp'
				return
			}
			await target.exit
			await waitForCondition(
				'abort stop sets terminated',
				() => target.settled && target.terminated,
				{
					budget: 2_000,
					interval: 10,
				},
			)
			this.#outcome = 'stopped'
			return
		}

		await target.destroy()
		this.#outcome = 'resolved'
	}

	/** Verifies observed state and outcome against the matrix, then cleans up host resources. */
	async assert(expected: ProcessLifecycleState, matrix: Matrix): Promise<void> {
		try {
			const target = this.#supervisor ?? this.#process
			if (target === undefined) throw new Error('Process scenario context is not arranged')
			const observed = this.#observeState(target)
			if (observed !== expected) {
				throw new Error(
					`Expected state '${expected}' after transition, observed '${observed}' (settled=${String(target.settled)}, terminated=${String(target.terminated)})`,
				)
			}
			const resolved = resolveMatrix(
				matrix,
				{ surface: 'supervisor', from: this.#from, event: this.#event },
				'today',
			)
			if (resolved.to !== expected || resolved.outcome !== this.#outcome) {
				throw new Error(
					`Expected matrix rule (${this.#from} + ${this.#event}) -> (${String(resolved.to)}, ${String(resolved.outcome)}), observed (${observed}, ${this.#outcome})`,
				)
			}
		} finally {
			await this.dispose()
		}
	}

	/** Releases any live child, grandchild pid, and observation surfaces held by this context. */
	async dispose(): Promise<void> {
		terminatePid(this.#grandchildPid)
		this.#grandchildPid = 0
		const target = this.#supervisor ?? this.#process
		this.#supervisor = undefined
		this.#process = undefined
		if (target !== undefined) await target.destroy()
	}

	#captureGrandchild(text: string): void {
		this.#stdoutBuffer += text
		const match = GRANDCHILD_PID_PATTERN.exec(this.#stdoutBuffer)
		if (match?.[1] !== undefined) {
			this.#grandchildPid = Number.parseInt(match[1], 10)
		}
	}

	#observeState(target: Supervisor | ProcessInterface): ProcessLifecycleState {
		if (target.terminated) return 'destroyed'
		if (target.settled) return 'exited'
		if (this.#inputClosed) return 'inputEnded'
		return 'running'
	}
}

function targetOrThrow<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('Expected arranged target in ProcessScenarioContext')
	return value
}

function resolveScenarioCommand(
	from: ProcessLifecycleState,
	event?: ProcessLifecycleEvent,
): ProcessCommand {
	if (event === 'drainCutoff' && (from === 'running' || from === 'inputEnded')) {
		return childCommand('leave', '5000')
	}
	if (event === 'naturalExit' && from === 'running') {
		return childCommand('echo')
	}
	if (event === 'naturalExit' && from === 'inputEnded') {
		return childCommand('raw-echo')
	}
	if (from === 'exited' || from === 'destroyed') {
		return childCommand('exit', '0')
	}
	return childCommand('sleep')
}

/** Reads the `process` Markdown matrix under `tests/fixtures/matrices/`. */
export function readProcessMatrix(): Matrix {
	return readMatrix(MATRIX_DIRECTORY, 'process')
}

/** Builds all 28 `(from × event)` transitions on the `supervisor` surface in deterministic order. */
export function buildProcessTransitions(): ReadonlyArray<
	StateTransition<ProcessLifecycleState, ProcessLifecycleEvent>
> {
	const matrix = readProcessMatrix()
	const transitions: Array<StateTransition<ProcessLifecycleState, ProcessLifecycleEvent>> = []
	for (const from of PROCESS_STATES.map(toProcessState)) {
		for (const event of PROCESS_EVENTS_MATRIX.map(toProcessEvent)) {
			const resolved = resolveMatrix(matrix, { surface: 'supervisor', from, event }, 'today')
			if (typeof resolved.to !== 'string') {
				throw new Error(`Missing 'to' outcome for supervisor ${from} + ${event}`)
			}
			transitions.push({
				from,
				event,
				to: toProcessState(resolved.to),
				name: `${from} --(${event})--> ${resolved.to}`,
			})
		}
	}
	return Object.freeze(transitions)
}

function toProcessState(value: string): ProcessLifecycleState {
	if (
		value === 'running' ||
		value === 'inputEnded' ||
		value === 'exited' ||
		value === 'destroyed'
	) {
		return value
	}
	throw new Error(`Invalid process state: ${value}`)
}

function toProcessEvent(value: string): ProcessLifecycleEvent {
	if (
		value === 'deliver' ||
		value === 'endInput' ||
		value === 'naturalExit' ||
		value === 'drainCutoff' ||
		value === 'stop' ||
		value === 'signalAbort' ||
		value === 'destroy'
	) {
		return value
	}
	throw new Error(`Invalid process event: ${value}`)
}

/** Builds executable `StateScenario` records covering all 28 `Supervisor` / `Process` transitions. */
export function buildProcessScenarios(): ReadonlyArray<
	StateScenario<ProcessLifecycleState, ProcessLifecycleEvent, ProcessScenarioContext>
> {
	const matrix = readProcessMatrix()
	return buildProcessTransitions().map((transition) => ({
		transition,
		async arrange(context, state) {
			await context.arrange(state, transition.event)
		},
		async act(context, event) {
			await context.act(event)
		},
		async assert(context, state) {
			await context.assert(state, matrix)
		},
	}))
}

/** Creates a fresh `ProcessScenarioContext` cycling `Supervisor`, `new Process(...)`, and `createProcess(...)`. */
export function createProcessScenarioContext(index = 0): ProcessScenarioContext {
	const remainder = index % 3
	const driver = remainder === 1 ? 'process' : remainder === 2 ? 'createProcess' : 'supervisor'
	return new ProcessScenarioContext(driver)
}

/** Builds all 40 test subjects across the `supervisor` (28) and `execution` (12) surfaces. */
export function buildProcessSubjects(): readonly MatrixSubject[] {
	return [
		...buildMatrixSubjects({
			surface: ['supervisor'],
			from: PROCESS_STATES,
			event: PROCESS_EVENTS_MATRIX,
		}),
		...buildMatrixSubjects({
			surface: ['execution'],
			trigger: PROCESS_EXEC_TRIGGERS,
			strict: PROCESS_EXEC_STRICTS,
		}),
	]
}

async function runProcessExecutionCase(
	trigger: ProcessExecutionTrigger,
	strict: boolean,
): Promise<MatrixCase> {
	const controller = new AbortController()
	const timer =
		trigger === 'abort'
			? setTimeout(() => controller.abort(new Error('aborted run')), 25)
			: undefined
	const command =
		trigger === 'exitZero' || trigger === 'preAborted'
			? childCommand('exit', '0')
			: trigger === 'exitNonZero'
				? childCommand('exit', '3')
				: trigger === 'spawnFault'
					? { file: join(WORKSPACE_PATH, 'tests', 'missing-executable-fixture'), arguments: [] }
					: childCommand('sleep')
	const signal =
		trigger === 'preAborted'
			? AbortSignal.abort(new Error('pre-aborted'))
			: trigger === 'abort'
				? controller.signal
				: undefined

	try {
		const result = await execute(command, {
			workspace: WORKSPACE_PATH,
			strict,
			grace: 40,
			...(trigger === 'timeout' ? { timeout: 40 } : {}),
			...(signal === undefined ? {} : { signal }),
		})
		return {
			label: `execution ${trigger} strict=${String(strict)}`,
			subject: { surface: 'execution', trigger, strict },
			observed: {
				settlement: 'settled',
				outcome: classifyExecutionOutcome(result),
			},
		}
	} catch (error) {
		if (!isProcessError(error) || error.result === undefined) {
			throw error
		}
		return {
			label: `execution ${trigger} strict=${String(strict)}`,
			subject: { surface: 'execution', trigger, strict },
			observed: {
				settlement: 'rejected',
				outcome: classifyExecutionOutcome(error.result),
			},
		}
	} finally {
		clearTimeout(timer)
	}
}

function classifyExecutionOutcome(result: ExecuteResult): string {
	if (!result.failed) return 'delivered'
	if (result.expired) return 'expired'
	if (result.aborted) return 'aborted'
	if (result.code === null || result.code < 0) return 'spawnFault'
	return 'failed'
}

/** Runs all 28 supervisor transitions and 12 execution runs against real code and returns distinct `MatrixCase` rows. */
export async function collectProcessCases(): Promise<readonly MatrixCase[]> {
	const matrix = readProcessMatrix()
	const transitions = buildProcessTransitions()
	const cases: MatrixCase[] = []
	for (const [index, transition] of transitions.entries()) {
		const context = createProcessScenarioContext(index)
		try {
			await context.arrange(transition.from, transition.event)
			await context.act(transition.event)
			await context.assert(transition.to, matrix)
			cases.push({
				label: `supervisor ${transition.name}`,
				subject: { surface: 'supervisor', from: transition.from, event: transition.event },
				observed: { to: transition.to, outcome: context.outcome },
			})
		} finally {
			await context.dispose()
		}
	}
	for (const trigger of PROCESS_EXEC_TRIGGERS.map(toExecutionTrigger)) {
		for (const strict of PROCESS_EXEC_STRICTS) {
			cases.push(await runProcessExecutionCase(trigger, strict))
		}
	}
	return filterMatrixDistinct(cases)
}

function toExecutionTrigger(value: string): ProcessExecutionTrigger {
	if (
		value === 'exitZero' ||
		value === 'exitNonZero' ||
		value === 'timeout' ||
		value === 'abort' ||
		value === 'preAborted' ||
		value === 'spawnFault'
	) {
		return value
	}
	throw new Error(`Invalid execution trigger: ${value}`)
}

/** Appends a raw Markdown rule line to the `process` matrix text (optionally dropping row ids) and re-parses it. */
export function appendRawProcessMatrixRow(
	rawLine: string,
	dropIds: readonly string[] = [],
): Matrix {
	const lines = readFileSync(MATRIX_FILE, 'utf8')
		.trimEnd()
		.split(/\r?\n/u)
		.filter((line) => !dropIds.some((id) => line.startsWith(`| ${id} `)))
	return parseMatrix('process', `${lines.join('\n')}\n${rawLine}\n`)
}

/** Declares the bounded TLA-ts concurrency models verified by `tests/tree.test.ts`. */
export const TLA_CASES: readonly TLACase[] = Object.freeze([
	{
		name: 'supervisorLifecycle',
		subjects: ['src/server/processes/Supervisor.ts'],
		deadlock: false,
		invariants: [
			'noWriteAcceptedAfterStop',
			'allWritesSettledAtTerminal',
			'settledImpliesEnded',
			'abortListenerCleanedAtSettle',
			'teardownOnlyAfterSettle',
		],
		states: 96,
		controls: [
			{
				target: 'noWriteAcceptedAfterStop',
				from: '\tif (state.settled || state.terminated) return\n\tstate.writePending = true',
				to: '\tif (state.settled) return\n\tstate.writePending = true',
			},
			{
				target: 'allWritesSettledAtTerminal',
				from: '\tstate.settled = true\n\tstate.abortAttached = false\n\tstate.writePending = false',
				to: '\tstate.settled = true\n\tstate.abortAttached = false',
			},
			{
				target: 'settledImpliesEnded',
				from: "\tif (reason === 'close' && !state.ended) state.ended = true",
				to: '',
			},
			{
				target: 'abortListenerCleanedAtSettle',
				from: '\tstate.settled = true\n\tstate.abortAttached = false\n\tstate.writePending = false',
				to: '\tstate.settled = true\n\tstate.writePending = false',
			},
			{
				target: 'teardownOnlyAfterSettle',
				from: '\tif (!state.settled) return\n\tstate.teardownRan = true',
				to: '\tstate.teardownRan = true',
			},
		],
	},
	{
		name: 'processExecution',
		subjects: ['src/server/processes/ProcessExecution.ts'],
		deadlock: false,
		invariants: [
			'singleSettlement',
			'timersClearedAtFinish',
			'cleanupAbortedAtFinish',
			'noLateInputFailureAfterTerminate',
		],
		states: 64,
		controls: [
			{
				target: 'singleSettlement',
				from: '\tif (state.finished) return\n\tstate.finished = true',
				to: '\tstate.finished = true',
			},
			{
				target: 'timersClearedAtFinish',
				from: '\tstate.timeoutTimer = false\n\tstate.confirmTimer = false',
				to: '\tstate.timeoutTimer = false',
			},
			{
				target: 'cleanupAbortedAtFinish',
				from: '\tstate.confirmTimer = false\n\tstate.cleanupActive = false',
				to: '\tstate.confirmTimer = false',
			},
			{
				target: 'noLateInputFailureAfterTerminate',
				from: "\tif (state.finished || state.terminated) return\n\tstate.lastInputFault = state.terminated ? 'afterTerminate' : 'live'",
				to: "\tif (state.finished) return\n\tstate.lastInputFault = state.terminated ? 'afterTerminate' : 'live'",
			},
		],
	},
	{
		name: 'processManagerLifecycle',
		subjects: ['src/server/processes/ProcessManager.ts'],
		deadlock: false,
		invariants: [
			'noChildAdoptedWhileDestroying',
			'noLeakedIdAfterFailureOrEvict',
			'allOrphansDrainedAtDestroy',
			'emptyRegistryAtDestroy',
		],
		states: 64,
		controls: [
			{
				target: 'noChildAdoptedWhileDestroying',
				from: '\tif (state.destroying || state.idReserved) return',
				to: '\tif (state.idReserved) return',
			},
			{
				target: 'noLeakedIdAfterFailureOrEvict',
				from: "\tif (phase === 'fail') {\n\t\tstate.idReserved = false",
				to: "\tif (phase === 'fail') {",
			},
			{
				target: 'allOrphansDrainedAtDestroy',
				from: '\tif (state.orphanQueued) state.orphanQueued = false',
				to: '',
			},
			{
				target: 'emptyRegistryAtDestroy',
				from: '\tstate.childRegistered = false\n\tstate.idReserved = false\n\tstate.destroyed = true',
				to: '\tstate.destroyed = true',
			},
		],
	},
])
