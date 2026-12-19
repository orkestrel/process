// Traces: src/server/processes/ProcessManager.ts:118-235
interface ProcessManagerLifecycleState {
	destroying: boolean
	destroyed: boolean
	idReserved: boolean
	childRegistered: boolean
	orphanQueued: boolean
	lastLaunch: 'none' | 'live' | 'whileDestroying'
}

const state: ProcessManagerLifecycleState = {
	destroying: false,
	destroyed: false,
	idReserved: false,
	childRegistered: false,
	orphanQueued: false,
	lastLaunch: 'none',
}

export function launch(phase: 'normal' | 'fail' | 'getterDestroy'): void {
	if (state.destroying || state.idReserved) return
	state.idReserved = true
	if (phase === 'fail') {
		state.idReserved = false
		return
	}
	if (phase === 'getterDestroy') {
		state.destroying = true
		state.idReserved = false
		state.orphanQueued = true
		return
	}
	state.lastLaunch = state.destroying ? 'whileDestroying' : 'live'
	state.childRegistered = true
}

export function evict(): void {
	if (!state.childRegistered) return
	state.childRegistered = false
	state.idReserved = false
}

export function destroy(): void {
	if (state.destroyed) return
	state.destroying = true
	if (state.orphanQueued) state.orphanQueued = false
	state.childRegistered = false
	state.idReserved = false
	state.destroyed = true
}

export function noChildAdoptedWhileDestroying(): boolean {
	return state.lastLaunch !== 'whileDestroying'
}

export function noLeakedIdAfterFailureOrEvict(): boolean {
	return !state.idReserved || state.childRegistered
}

export function allOrphansDrainedAtDestroy(): boolean {
	return !state.destroyed || !state.orphanQueued
}

export function emptyRegistryAtDestroy(): boolean {
	return !state.destroyed || (!state.childRegistered && !state.idReserved)
}
