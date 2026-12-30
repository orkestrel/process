// Traces: src/server/processes/Supervisor.ts:165-370
// Traces: src/server/processes/Supervisor.ts:381-442
// Traces: src/server/processes/Supervisor.ts:514-542
interface SupervisorLifecycleState {
	terminated: boolean
	settled: boolean
	ended: boolean
	writePending: boolean
	lastWrite: 'none' | 'open' | 'afterStop'
	abortAttached: boolean
	teardownRan: boolean
}

const state: SupervisorLifecycleState = {
	terminated: false,
	settled: false,
	ended: false,
	writePending: false,
	lastWrite: 'none',
	abortAttached: true,
	teardownRan: false,
}

export function deliver(): void {
	if (state.settled || state.terminated) return
	state.writePending = true
	state.lastWrite = state.terminated ? 'afterStop' : 'open'
}

export function completeWrite(): void {
	if (!state.writePending) return
	state.writePending = false
}

export function nativeExit(): void {
	if (state.ended) return
	state.ended = true
}

export function settle(reason: 'close' | 'drain'): void {
	if (state.settled) return
	if (reason === 'close' && !state.ended) state.ended = true
	if (reason === 'drain' && !state.ended) state.ended = true
	state.settled = true
	state.abortAttached = false
	state.writePending = false
}

export function beginStop(): void {
	if (state.terminated) return
	state.terminated = true
}

export function finishStop(): void {
	if (!state.terminated || state.settled) return
	state.writePending = false
	state.settled = true
	state.ended = true
	state.abortAttached = false
}

export function destroy(): void {
	if (!state.terminated) state.terminated = true
	if (!state.settled) return
	state.teardownRan = true
}

export function noWriteAcceptedAfterStop(): boolean {
	return state.lastWrite !== 'afterStop'
}

export function allWritesSettledAtTerminal(): boolean {
	return !state.settled || !state.writePending
}

export function settledImpliesEnded(): boolean {
	return !state.settled || state.ended
}

export function abortListenerCleanedAtSettle(): boolean {
	return !state.settled || !state.abortAttached
}

export function teardownOnlyAfterSettle(): boolean {
	return !state.teardownRan || state.settled
}
