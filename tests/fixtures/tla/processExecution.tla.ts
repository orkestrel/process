// Traces: src/server/processes/ProcessExecution.ts:98-259
interface ProcessExecutionState {
	terminated: boolean
	finished: boolean
	settlements: 0 | 1 | 2
	timeoutTimer: boolean
	confirmTimer: boolean
	cleanupActive: boolean
	lastInputFault: 'none' | 'live' | 'afterTerminate'
}

const state: ProcessExecutionState = {
	terminated: false,
	finished: false,
	settlements: 0,
	timeoutTimer: true,
	confirmTimer: false,
	cleanupActive: true,
	lastInputFault: 'none',
}

export function triggerTerminate(trigger: 'timeout' | 'abort'): void {
	if (state.finished || state.terminated) return
	if (trigger === 'timeout') state.timeoutTimer = false
	if (trigger === 'abort') state.timeoutTimer = false
	state.terminated = true
	state.cleanupActive = false
	state.confirmTimer = true
}

export function inputError(): void {
	if (state.finished || state.terminated) return
	state.lastInputFault = state.terminated ? 'afterTerminate' : 'live'
	state.terminated = true
	state.timeoutTimer = false
	state.cleanupActive = false
	state.confirmTimer = true
}

export function finish(): void {
	if (state.finished) return
	state.finished = true
	state.timeoutTimer = false
	state.confirmTimer = false
	state.cleanupActive = false
	state.settlements = state.settlements === 0 ? 1 : 2
}

export function singleSettlement(): boolean {
	return state.settlements === 0 || state.settlements === 1
}

export function timersClearedAtFinish(): boolean {
	return !state.finished || (!state.timeoutTimer && !state.confirmTimer)
}

export function cleanupAbortedAtFinish(): boolean {
	return !state.finished || !state.cleanupActive
}

export function noLateInputFailureAfterTerminate(): boolean {
	return state.lastInputFault !== 'afterTerminate'
}
