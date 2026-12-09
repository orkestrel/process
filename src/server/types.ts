/**
 * Declares the Node-side contracts of `@orkestrel/process/server`.
 *
 * @remarks
 * The host-independent contracts live in `@orkestrel/process`. This module declares the contracts
 * the Node-side face needs, each for its own reason rather than for one shared one:
 * `ProcessChildInterface` types the child boundary the termination helpers drive and names
 * `NodeJS.Signals`, which a host-independent contract cannot; `SupervisorFace` names no Node
 * type, but its one consumer is the Node-only `Supervisor` engine, so it sits with the face that
 * constructs one. `ProcessStat`, `ProcessTask`, and `ProcessMember` describe the Linux process
 * table the Node-side readers parse.
 */

import type { Readable } from 'node:stream'
import type { ExecuteResult, ProcessExit } from '@src/core'

/**
 * Represents the child boundary the termination helpers drive.
 *
 * @remarks
 * A `ChildProcess` satisfies this structurally, and so does any object carrying the same
 * members, which is what lets a caller drive `stopChild` over a child it spawned itself. Each helper
 * takes the slice of this contract it reads: `exitCode` and `signalCode` are the host's
 * authoritative liveness answer, `pid` addresses a POSIX process group, `kill` delivers one signal,
 * `once` reports the native exit to `waitForExit` or the stream close to `waitForClose`, and `off`
 * releases the corresponding listener when either wait ends.
 *
 * A non-detached child stays in its caller's process group, so no group carries its pid. `kill` is
 * the route that reaches it: `killProcess` signals the negated `pid` first and falls back to `kill`
 * when the host reports that no group owns that pid.
 */
export interface ProcessChildInterface {
	/** Holds the process id the host assigned, or `undefined` when the spawn never produced one. */
	readonly pid?: number | undefined
	/** Holds the exit code, or `null` while the process is live or a signal ended it. */
	readonly exitCode: number | null
	/** Holds the terminating signal name, or `null` while the process is live or it exited on its own. */
	readonly signalCode: string | null
	/**
	 * Delivers one signal to the process.
	 *
	 * @param signal - The signal to deliver
	 * @returns True if the host accepted the signal; false otherwise
	 *
	 * @example
	 * ```ts
	 * const accepted = child.kill('SIGTERM')
	 * accepted // true
	 * ```
	 */
	kill(signal: NodeJS.Signals): boolean
	/**
	 * Registers a one-shot listener for the native exit or stream close.
	 *
	 * @param event - The `exit` or `close` event name
	 * @param listener - The listener invoked after the selected event
	 * @returns Whatever the emitter returns, which the helpers ignore
	 *
	 * @example
	 * ```ts
	 * const settle = (): void => undefined
	 * child.once('exit', settle)
	 * ```
	 */
	once(event: 'exit' | 'close', listener: () => void): unknown
	/**
	 * Releases one previously registered exit or close listener.
	 *
	 * @remarks
	 * `waitForExit` releases its `exit` listener, and `waitForClose` releases its `close` listener, so
	 * a child that outlives several bounded waits accumulates neither.
	 *
	 * @param event - The `exit` or `close` event name
	 * @param listener - The listener registered through `once`
	 * @returns Whatever the emitter returns, which the helpers ignore
	 *
	 * @example
	 * ```ts
	 * const settle = (): void => undefined
	 * child.once('exit', settle)
	 * child.off('exit', settle)
	 * ```
	 */
	off(event: 'exit' | 'close', listener: () => void): unknown
}

/** Represents the fields of one process-table `stat` entry a liveness reading needs. */
export interface ProcessStat {
	/** Holds the one-letter scheduler state, such as `S` for sleeping or `Z` for a zombie. */
	readonly state: string
	/** Holds the process-group id. */
	readonly group: number
	/** Holds the start time in clock ticks after boot, `stat` field 22, as its decimal text. */
	readonly start: string
}

/** Represents one process-group member as a group snapshot names it: its id and its start time. */
export interface ProcessMember {
	/** Holds the process id. */
	readonly pid: number
	/** Holds the start time `stat` field 22 carries, which tells a reused id from the original. */
	readonly start: string
}

/** Represents one thread a process-table reading found: its `<pid>/<tid>` key and its state. */
export interface ProcessTask {
	/** Holds the `<pid>/<tid>` key that names the thread across readings. */
	readonly id: string
	/** Holds the thread's one-letter scheduler state. */
	readonly state: string
}

/**
 * Represents the composing face's callbacks for each lifecycle moment of one supervised child.
 *
 * @remarks
 * `Process` and `Duplex` each construct one and hand it to the supervision engine, which captures
 * every callback before anything is read or spawned, so the first moment the child can produce
 * already has somewhere to go. `chunk` receives each decoded standard-error fragment, `fault` the
 * host error that ended the run, `close` the moment the read channels closed, `terminal` the frozen
 * exit state, and `teardown` the release of whatever the face still holds. `relieve` is optional
 * because a face that never pauses the child's output holds no backpressure to release.
 */
export interface SupervisorFace {
	/** Receives one decoded standard-error fragment. */
	readonly chunk: (text: string) => void
	/** Receives the host error that ended the run. */
	readonly fault: (cause: unknown) => void
	/** Reports that a termination began, so a face holding output backpressure releases it. */
	readonly relieve?: () => void
	/** Reports that the child's read channels closed. */
	readonly close: () => void
	/** Receives the frozen terminal state. */
	readonly terminal: (exit: ProcessExit) => void
	/** Releases whatever the face still holds after the terminal moment. */
	readonly teardown: () => void
}

/**
 * Represents one buffered command execution — exposes outcome settlement and strict-mode failure
 * delivery through the `read` method.
 */
export interface ProcessExecutionInterface {
	/**
	 * Awaits the buffered execution outcome and applies strict failure delivery.
	 *
	 * @returns The settled {@link ExecuteResult} record when the run succeeded or strict mode is
	 *   disabled
	 * @throws Thrown when the run failed under strict mode, as a {@link ProcessError} instance
	 *   carrying the settled result
	 *
	 * @example
	 * ```ts
	 * import { ProcessExecution } from '@orkestrel/process/server'
	 *
	 * const run = new ProcessExecution({ file: 'node', arguments: ['--version'] })
	 * const result = await run.read()
	 * result.code // 0
	 * ```
	 */
	read(): Promise<ExecuteResult>
}

/**
 * Represents the Node supervision engine composed by the `Process` class and `Duplex` class —
 * exposes the live child stream, exit facts, stderr evidence, and bounded input and termination
 * controls.
 */
export interface SupervisorInterface {
	/** Holds the child's standard-output stream, for the composing face to attach its own consumer to. */
	readonly stdout: Readable
	/** Holds the host process id, fixed when construction returns, or the `undefined` value when the spawn produced none or was refused. */
	readonly pid: number | undefined
	/** Holds the exit code the host recorded, or the `null` value while the child has not exited and when a signal ended it. */
	readonly code: number | null
	/** Holds the terminating signal name the host recorded, or the `null` value while the child has not exited and when it exited on its own. */
	readonly signal: string | null
	/** Holds the decoded byte-bounded stderr tail, frozen at the terminal moment. */
	readonly evidence: string
	/** Reports whether the terminal moment arrived and the `exit` promise settled. */
	readonly settled: boolean
	/** Reports whether termination began, including after the terminal moment. */
	readonly terminated: boolean
	/** Settles at the child's own ending, awaited without the terminal moment's drain window. */
	readonly ended: Promise<void>
	/** Settles with the terminal child state, observed once after stream close or the drain cutoff. */
	readonly exit: Promise<ProcessExit>
	/**
	 * Writes raw bytes to the open standard-input channel.
	 *
	 * @param bytes - The payload to write, already framed by the caller
	 * @returns True if the host accepted the bytes without reporting a fault; false otherwise
	 *
	 * @example
	 * ```ts
	 * import { Supervisor } from '@orkestrel/process/server'
	 *
	 * const engine = new Supervisor(
	 * 	{
	 * 		command: { file: 'node', arguments: ['-e', 'process.stdin.pipe(process.stdout)'] },
	 * 		workspace: process.cwd(),
	 * 		writable: true,
	 * 	},
	 * 	{
	 * 		chunk: () => undefined,
	 * 		fault: () => undefined,
	 * 		close: () => undefined,
	 * 		terminal: () => undefined,
	 * 		teardown: () => undefined,
	 * 	},
	 * )
	 * const accepted = await engine.deliver(new TextEncoder().encode('ping\n'))
	 * accepted // true
	 * await engine.destroy()
	 * ```
	 */
	deliver(bytes: Uint8Array): Promise<boolean>
	/**
	 * Closes the standard-input channel while leaving the child running.
	 *
	 * @returns The stable barrier shared by every call
	 *
	 * @example
	 * ```ts
	 * import { Supervisor } from '@orkestrel/process/server'
	 *
	 * const engine = new Supervisor(
	 * 	{
	 * 		command: { file: 'node', arguments: ['-e', 'process.stdin.resume()'] },
	 * 		workspace: process.cwd(),
	 * 		writable: true,
	 * 	},
	 * 	{
	 * 		chunk: () => undefined,
	 * 		fault: () => undefined,
	 * 		close: () => undefined,
	 * 		terminal: () => undefined,
	 * 		teardown: () => undefined,
	 * 	},
	 * )
	 * await engine.end()
	 * await engine.destroy()
	 * ```
	 */
	end(): Promise<void>
	/**
	 * Terminates the child process tree and reaches the terminal observation moment.
	 *
	 * @returns True if the child's native exit was observed; false otherwise
	 *
	 * @example
	 * ```ts
	 * import { Supervisor } from '@orkestrel/process/server'
	 *
	 * const engine = new Supervisor(
	 * 	{
	 * 		command: { file: 'node', arguments: ['-e', 'setInterval(() => {}, 1000)'] },
	 * 		workspace: process.cwd(),
	 * 	},
	 * 	{
	 * 		chunk: () => undefined,
	 * 		fault: () => undefined,
	 * 		close: () => undefined,
	 * 		terminal: () => undefined,
	 * 		teardown: () => undefined,
	 * 	},
	 * )
	 * const stopped = await engine.stop()
	 * stopped // true
	 * ```
	 */
	stop(): Promise<boolean>
	/**
	 * Stops the child and releases the composing face after the terminal state freezes.
	 *
	 * @returns The stable barrier shared by every call
	 *
	 * @example
	 * ```ts
	 * import { Supervisor } from '@orkestrel/process/server'
	 *
	 * const engine = new Supervisor(
	 * 	{
	 * 		command: { file: 'node', arguments: ['-e', 'setInterval(() => {}, 1000)'] },
	 * 		workspace: process.cwd(),
	 * 	},
	 * 	{
	 * 		chunk: () => undefined,
	 * 		fault: () => undefined,
	 * 		close: () => undefined,
	 * 		terminal: () => undefined,
	 * 		teardown: () => undefined,
	 * 	},
	 * )
	 * await engine.destroy()
	 * ```
	 */
	destroy(): Promise<void>
}
