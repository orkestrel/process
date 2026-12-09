import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ProcessExit, ProcessOptions } from '@src/core'
import type { ProcessMember, SupervisorFace, SupervisorInterface } from '../types.js'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import {
	ProcessError,
	PROCESS_CONFIRMATION,
	PROCESS_DRAIN,
	PROCESS_EVIDENCE,
	PROCESS_GRACE,
} from '@src/core'
import { snapshotCommand } from '../cloners.js'
import {
	buildSpawn,
	collectGroupMembers,
	mergeEnvironment,
	stopChild,
	stopGroup,
	trimTail,
	validateBytes,
	validateCommand,
	validateTimer,
	validateWorkspace,
	waitForClose,
} from '../helpers.js'

/**
 * Supervises one child process and reports each lifecycle moment to the face composing it.
 *
 * @remarks
 * This is the engine every supervised-child face shares. It owns the eager spawn, the byte-bounded
 * stderr tail and its decoded chunks, the standard-input channel and its bounded confirmation, the
 * termination sequence, and the progression from the child's native exit through the bounded `drain`
 * window to one terminal moment. It owns no output framing and no observation surface: a face
 * attaches its own consumer to `stdout`, frames bytes however its contract promises, and owns the
 * emitter and event map its consumers subscribe to.
 *
 * The child's ending and the supervision's ending are distinct. `pid`, `code`, and `signal` read the
 * host child directly, so they expose native exit as soon as the host records it, and `ended`
 * settles at that same moment. `settled`, `exit`, and `evidence` reach one terminal moment after the
 * read channels close or the bounded `drain` window cuts them off. That window is armed by the
 * child's native exit and by a termination this package initiated, so every way a child can end
 * reaches the moment. The terminal routine hands the face its `close` and `terminal` moments before
 * it destroys stdout and stderr, so a face's own pull surfaces are final while its read ends still
 * exist.
 *
 * The face is a set of callbacks rather than an emitter, because each face publishes a different
 * event map over the same moments. `chunk` and `fault` carry the live stderr text and the child or
 * channel faults, `relieve` reports that a termination began so the face can release whatever
 * backpressure it holds, `close` ends the face's read pipeline at the terminal moment, `terminal`
 * carries the frozen {@link ProcessExit}, and `teardown` releases the face's own surface after the
 * termination completes. `relieve` is optional because a face that never pauses the child's output
 * holds no backpressure to release, and a face with nothing to do there would otherwise declare an
 * empty method to say so.
 *
 * @example
 * ```ts
 * import { Supervisor } from '@orkestrel/process/server'
 *
 * const engine = new Supervisor(
 * 	{ command: { file: 'node', arguments: ['--version'] }, workspace: process.cwd() },
 * 	{
 * 		chunk: () => undefined,
 * 		fault: () => undefined,
 * 		close: () => undefined,
 * 		terminal: () => undefined,
 * 		teardown: () => undefined,
 * 	},
 * )
 * const exit = await engine.exit
 * exit.code // 0
 * await engine.destroy()
 * ```
 */
export class Supervisor implements SupervisorInterface {
	readonly #chunk: (text: string) => void
	readonly #fault: (cause: unknown) => void
	readonly #relieve: (() => void) | undefined
	readonly #close: () => void
	readonly #terminal: (exit: ProcessExit) => void
	readonly #teardown: () => void
	readonly #child: ChildProcessWithoutNullStreams | undefined
	readonly #stdout: Readable
	readonly #grace: number
	readonly #drain: number
	readonly #evidence: number
	readonly #delivery: number
	readonly #decoder = new StringDecoder('utf8')
	readonly #exit = Promise.withResolvers<ProcessExit>()
	readonly #ended = Promise.withResolvers<void>()
	readonly #signal: AbortSignal | undefined
	readonly #abort: (() => void) | undefined
	readonly #writes = new Map<
		PromiseWithResolvers<boolean>,
		ReturnType<typeof setTimeout> | undefined
	>()
	#tail: Buffer = Buffer.alloc(0)
	// A guard reads `#terminated`, never `#termination !== undefined`. `#kill` assigns the boolean in
	// its synchronous prefix, which runs while `stop` is still evaluating
	// `this.#termination = this.#kill()`, so the boolean also covers the retention and backpressure
	// decisions a face takes while `#termination` is still `undefined`.
	#terminated = false
	#settled = false
	#input = 0
	#failure: Error | undefined
	#waiting: Promise<void> | undefined
	#closure: Promise<void> | undefined
	#termination: Promise<boolean> | undefined
	#destruction: Promise<void> | undefined
	#members: readonly ProcessMember[] = Object.freeze([])

	/**
	 * Spawns one child process and begins standard-error capture.
	 *
	 * @remarks
	 * The face's callbacks are captured before anything is read or spawned, so the first moment the
	 * child can produce already has somewhere to go. `options` supplies the command, workspace,
	 * termination, capture, and standard-input settings; a face's own settings, such as an output
	 * retention bound, are read and validated by that face before it constructs this engine, so an
	 * invalid one refuses construction while nothing has been spawned.
	 *
	 * @param options - Command, workspace, termination, capture, and stdin settings
	 * @param face - The composing face's callbacks for each lifecycle moment
	 * @throws A {@link ProcessError} coded `invalid` when an option or command string is malformed
	 */
	constructor(options: ProcessOptions, face: SupervisorFace) {
		this.#chunk = face.chunk
		this.#fault = face.fault
		this.#relieve = face.relieve
		this.#close = face.close
		this.#terminal = face.terminal
		this.#teardown = face.teardown
		// Every option and command property is read once, here, before anything is spawned. Reading a
		// property runs the caller's own getter, so a read after the spawn would let that getter throw
		// while a live child exists and no one holds a reference to it. Hoisting the reads is what
		// makes a construction failure unable to strand a process.
		const source = options.command
		const workspace = options.workspace
		const grace = options.grace
		const drain = options.drain
		const evidence = options.evidence
		const delivery = options.delivery
		const writable = options.writable
		const signal = options.signal
		const command = snapshotCommand(source)
		const input = command.input
		validateCommand(command)
		validateWorkspace(workspace)
		validateTimer(grace, "option 'grace'")
		validateTimer(drain, "option 'drain'")
		validateTimer(delivery, "option 'delivery'")
		validateBytes(evidence, "option 'evidence'", 0)
		this.#grace = grace ?? PROCESS_GRACE
		this.#drain = drain ?? PROCESS_DRAIN
		this.#evidence = evidence ?? PROCESS_EVIDENCE
		this.#delivery = delivery ?? 0
		this.#signal = signal
		const childEnvironment = mergeEnvironment(command.isolated === true, command.environment)
		const plan = buildSpawn(command, { workspace, environment: childEnvironment })
		// A signal that already aborted refuses the spawn: no child starts, and the termination it asks
		// for reaches the terminal moment with nothing to end.
		if (signal?.aborted === true) {
			this.#child = undefined
			this.#stdout = Readable.from([])
			void this.stop()
			return
		}
		const child = spawn(plan.file, [...plan.arguments], {
			cwd: workspace,
			detached: process.platform !== 'win32',
			env: childEnvironment,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
			windowsVerbatimArguments: plan.verbatim,
		})
		this.#child = child
		this.#stdout = child.stdout
		child.once('error', this.#fault)
		child.once('exit', this.#expire.bind(this))
		child.once('close', this.#complete.bind(this))
		child.stdin.on('error', this.#failInputStream.bind(this))
		child.stderr.on('data', this.#retain.bind(this))
		if (input !== undefined) {
			this.#input += 1
			child.stdin.write(input, this.#completeInput.bind(this))
		}
		if (writable !== true) {
			this.#input += 1
			child.stdin.end(this.#completeInput.bind(this))
		}
		if (signal !== undefined) {
			this.#abort = this.#terminate.bind(this)
			signal.addEventListener('abort', this.#abort, { once: true })
		}
	}

	/** Holds the child's standard-output stream, for the composing face to attach its own consumer to. */
	get stdout(): Readable {
		return this.#stdout
	}

	/** Holds the host process id, fixed when construction returns, or `undefined` when the spawn produced none or was refused. */
	get pid(): number | undefined {
		return this.#child?.pid
	}

	/** Holds the exit code the host recorded, or `null` while the child has not exited and when a signal ended it. */
	get code(): number | null {
		return this.#child?.exitCode ?? null
	}

	/** Holds the terminating signal name the host recorded, or `null` while the child has not exited and when it exited on its own. */
	get signal(): string | null {
		return this.#child?.signalCode ?? null
	}

	/** Holds the decoded byte-bounded stderr tail, frozen at the terminal moment. */
	get evidence(): string {
		return this.#tail.toString('utf8')
	}

	/** Reports whether the terminal moment arrived and `exit` settled. */
	get settled(): boolean {
		return this.#settled
	}

	/** Reports whether termination began, including after the terminal moment. */
	get terminated(): boolean {
		return this.#terminated
	}

	/**
	 * Settles at the child's own ending, awaited without the terminal moment's drain window.
	 *
	 * @remarks
	 * Never rejects, and resolves no value: `code` and `signal` carry the terminal facts as soon as
	 * the host records them. It settles at the native exit, and at the terminal moment for a child
	 * whose spawn produced no native exit at all, so it can never outlive the supervision.
	 */
	get ended(): Promise<void> {
		return this.#ended.promise
	}

	/** Settles with the terminal child state, observed once after stream close or the drain cutoff. */
	get exit(): Promise<ProcessExit> {
		return this.#exit.promise
	}

	/**
	 * Writes raw bytes to the open standard-input channel.
	 *
	 * @remarks
	 * Never rejects, and adds no framing: a face composes whatever terminator its contract promises
	 * before it calls this. `true` means the host accepted the bytes without reporting a fault; it
	 * does not prove that the child read them. An ordinary write settles when the kernel accepts it.
	 * Only a full pipe can hold the write unconfirmed. The `delivery` option can bound that wait, and
	 * every terminal teardown path settles pending writes. After `stop` or `destroy` begins, a later
	 * call settles `false`, because teardown cannot confirm delivery for bytes it is about to
	 * discard.
	 *
	 * @param bytes - The payload to write, already framed by the caller
	 * @returns True if the host accepted the bytes without reporting a fault; false otherwise (the channel was closed, destroyed, ended, failed, or the write remained unconfirmed through `delivery`)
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
	deliver(bytes: Uint8Array): Promise<boolean> {
		const stdin = this.#child?.stdin
		if (
			this.#settled ||
			this.#terminated ||
			this.#failure !== undefined ||
			stdin === undefined ||
			!stdin.writable
		) {
			return Promise.resolve(false)
		}
		const settled = Promise.withResolvers<boolean>()
		this.#writes.set(settled, undefined)
		try {
			stdin.write(bytes, this.#confirmWrite.bind(this, settled))
		} catch {
			this.#settleWrite(settled, false)
			return settled.promise
		}
		if (this.#delivery > 0 && this.#writes.has(settled)) {
			const timer = setTimeout(() => this.#settleWrite(settled, false), this.#delivery)
			timer.unref()
			this.#writes.set(settled, timer)
		}
		return settled.promise
	}

	/**
	 * Closes the standard-input channel while leaving the child running.
	 *
	 * @remarks
	 * Never rejects, and terminates nothing: no signal is sent, `terminated` stays false, no drain
	 * window is armed, and the terminal moment does not arrive. The child observes end of input and
	 * decides for itself what to do about it, which is what separates this from `stop`.
	 *
	 * Every call shares one barrier, and it resolves after the host flushes the writes it had already
	 * accepted, or reports that it cannot. A `deliver` after this call resolves `false`, because the
	 * host stops reporting the channel writable the moment it is ended. That same flag keeps the
	 * ended channel quiet for its remaining life, so a later host fault on it settles pending writes
	 * and reaches no face. After `stop` or `destroy` has begun, or after the terminal moment, the
	 * call resolves and changes nothing, because the channel is already being discarded.
	 *
	 * @returns The stable barrier shared by every call
	 */
	end(): Promise<void> {
		if (this.#closure !== undefined) return this.#closure
		this.#closure = this.#endInput()
		return this.#closure
	}

	/**
	 * Terminates the child process tree and reaches the terminal observation moment.
	 *
	 * @remarks
	 * Never rejects, and every call shares one termination. After the termination sequence returns,
	 * confirmed or not, it waits at most `drain` for the read channels to close, then cuts them off
	 * and settles `exit` when they remain open. A cutoff reached before the native exit reports the
	 * `code` and `signal` the host had recorded by then, which is `null` for a child still running.
	 *
	 * @returns True if the child's native exit was observed; false otherwise (the confirmation deadline elapsed without it)
	 */
	stop(): Promise<boolean> {
		if (this.#termination !== undefined) return this.#termination
		this.#termination = this.#kill()
		return this.#termination
	}

	/**
	 * Stops the child and releases the composing face after the terminal state freezes.
	 *
	 * @remarks
	 * Always resolves, including when termination was never confirmed. Every call shares one barrier.
	 *
	 * @returns The stable barrier shared by every call
	 */
	destroy(): Promise<void> {
		if (this.#destruction !== undefined) return this.#destruction
		this.#destruction = this.#conclude()
		return this.#destruction
	}

	#retain(chunk: unknown): void {
		if (!Buffer.isBuffer(chunk) || this.#settled) return
		// Only the chunk's last `evidence` bytes can survive the trim, so the rest is never copied. The
		// one byte kept before them holds the trim's cut where a whole chunk would have put it.
		const kept = chunk.subarray(Math.max(0, chunk.byteLength - this.#evidence - 1))
		this.#tail = trimTail(Buffer.concat([this.#tail, kept]), this.#evidence)
		const text = this.#decoder.write(chunk)
		if (text.length > 0) this.#chunk(text)
	}

	#complete(): void {
		if (this.#settled) return
		this.#settle(true)
	}

	// A native exit does not close the read ends: a descendant that inherited them holds them open
	// for its own remaining life, and one that never ends never closes them at all. Arming the same
	// bounded wait a requested termination awaits is what makes every ending reach the terminal
	// moment. `ended` settles here rather than at that moment, because it reports the child's own
	// exit and not the release of the channels a descendant may still hold.
	#expire(): void {
		// The group's id names the child's group only while a member the exit left behind remains, so
		// the members are read here, while the host still reserves the id for them.
		if (this.#child !== undefined) this.#members = collectGroupMembers(this.#child)
		this.#ended.resolve()
		if (this.#settled) return
		void this.#wait()
	}

	// One bounded wait per close, created once and shared: the native exit arms it and a termination
	// awaits the same one, so a close never carries two overlapping bounds. `waitForClose` clears its
	// own timer on either outcome. The constructor registers `#complete` before this listener exists,
	// so a natural close settles drained and the following continuation finds the latch already set.
	#wait(): Promise<void> {
		const child = this.#child
		if (child === undefined) return Promise.resolve()
		this.#waiting ??= waitForClose(child, this.#drain).then(() => {
			if (!this.#settled) this.#settle(false)
		})
		return this.#waiting
	}

	#settle(drained: boolean): void {
		// Flush the decoder while the face's stderr channel is still live.
		const suffix = this.#decoder.end()
		if (suffix.length > 0) this.#chunk(suffix)
		// Latch before the following lines resolve and deliver the terminal value, so a consumer
		// handed that value never reads a child still reporting itself unfinished.
		this.#settled = true
		this.#removeAbortListener()
		// Ending the face's read pipeline here preserves whatever it has already framed and queued.
		this.#close()
		const exit = Object.freeze({ code: this.code, signal: this.signal, drained })
		this.#exit.resolve(exit)
		// A spawn that produced no child reports no native exit, so the terminal moment is the last
		// place `ended` can settle rather than wait forever.
		this.#ended.resolve()
		this.#terminal(exit)
		// Release read handles only after every pull surface is final.
		this.#child?.stdout.destroy()
		this.#child?.stderr.destroy()
	}

	#terminate(): void {
		void this.stop()
	}

	#removeAbortListener(): void {
		if (this.#signal === undefined || this.#abort === undefined) return
		this.#signal.removeEventListener('abort', this.#abort)
	}

	#confirmWrite(settled: PromiseWithResolvers<boolean>, error?: Error | null): void {
		if (error === undefined || error === null) {
			this.#settleWrite(settled, true)
			return
		}
		this.#failInputCallback(error)
	}

	#completeInput(): void {
		this.#input -= 1
	}

	// A channel already ended, destroyed, or being discarded has nothing left to close, so the
	// barrier resolves without touching the stream: calling `end` on a destroyed stream raises a
	// host error that no consumer asked for. Otherwise Node's own `end` flushes whatever it already
	// accepted and reports through the callback either way, which is why this never rejects.
	#endInput(): Promise<void> {
		const stdin = this.#child?.stdin
		if (
			this.#terminated ||
			this.#settled ||
			stdin === undefined ||
			stdin.writableEnded ||
			stdin.destroyed
		) {
			return Promise.resolve()
		}
		const ended = Promise.withResolvers<void>()
		stdin.end(() => ended.resolve())
		return ended.promise
	}

	#settleWrite(settled: PromiseWithResolvers<boolean>, accepted: boolean): void {
		if (!this.#writes.has(settled)) return
		const timer = this.#writes.get(settled)
		this.#writes.delete(settled)
		clearTimeout(timer)
		settled.resolve(accepted)
	}

	#settleWrites(): void {
		for (const settled of this.#writes.keys()) this.#settleWrite(settled, false)
	}

	#failInputStream(cause: Error): void {
		// The constructor's own input phase is quiet while it runs, because the package initiated that
		// write and its closing `end`. Every other quieting rule lives in the following classifier,
		// which both the stream's error event and a write callback reach.
		if (this.#input > 0) {
			this.#settleWrites()
			return
		}
		this.#failInputCallback(cause)
	}

	#failInputCallback(cause: Error): void {
		// An ended channel stays quiet for its remaining life, whether the package ended it at
		// construction or a consumer ended it through `end`: the closure was asked for, so the fault it
		// produces is not news to report. Pending writes still settle, because nothing left is going to
		// confirm them. A `writable: true` channel never sets `writableEnded` until ended, so a later
		// host fault on an open channel stays classifiable.
		if (this.#child?.stdin.writableEnded === true) {
			this.#settleWrites()
			return
		}
		if (this.#failure !== undefined || this.#terminated) return
		this.#failure = cause
		this.#settleWrites()
		this.#fault(new ProcessError('The standard-input channel failed', { code: 'protocol', cause }))
	}

	async #kill(): Promise<boolean> {
		// A paused stdout holds the child's own write, and therefore its exit. The face releases its
		// backpressure before anything is signalled; later output drops at the face's teardown bound
		// instead of pausing the stream again.
		this.#terminated = true
		const child = this.#child
		if (child === undefined) {
			// A refused spawn left nothing to end and holds no backpressure, and its face is still
			// constructing, so the terminal moment waits one microtask for that face.
			await Promise.resolve()
			this.#settle(true)
			return true
		}
		this.#relieve?.()
		const confirmed = await stopChild(child, this.#grace, PROCESS_CONFIRMATION)
		this.#settleWrites()
		child.stdin.destroy()
		await stopGroup(child, this.#grace, this.#members)
		if (!this.#settled) await this.#wait()
		if (!this.#settled) this.#settle(false)
		return confirmed
	}

	// The composite `destroy` performs, named apart from the public `end` that closes standard input.
	async #conclude(): Promise<void> {
		await this.stop()
		this.#teardown()
	}
}
