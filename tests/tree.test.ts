import * as tla from 'tla'
import {
	appendMatrixConflict,
	collectMatrixOwed,
	dropMatrixRow,
	executeScenarios,
	type MatrixCase,
	renderMatrixFindings,
	renderTLAFindings,
	replaceMatrixOutcome,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { listTLASpecs, readTLASpec, scanTLA, scanTLACitations } from '@orkestrel/test/server'
import { beforeAll, describe, expect, it } from 'vitest'
import {
	appendRawProcessMatrixRow,
	buildProcessScenarios,
	buildProcessSubjects,
	collectProcessCases,
	createProcessScenarioContext,
	PACKAGE_ROOT,
	PROCESS_EVENTS_MATRIX,
	PROCESS_EXEC_STRICTS,
	PROCESS_EXEC_TRIGGERS,
	PROCESS_SPOKEN_RULES,
	PROCESS_STATES,
	PROCESS_SURFACES,
	readProcessMatrix,
	TLA_CASES,
	TLA_DIRECTORY,
} from './setupServer.js'

const PROCESS_MATRIX = readProcessMatrix()
const started: { promise: Promise<readonly MatrixCase[]> | undefined } = { promise: undefined }

function startProcessCases(): Promise<readonly MatrixCase[]> {
	started.promise ??= collectProcessCases()
	return started.promise
}

describe('process lifecycle and execution transition matrix proofs', () => {
	const observed: { cases: readonly MatrixCase[] } = { cases: [] }

	beforeAll(async () => {
		observed.cases = Object.freeze(await startProcessCases())
	}, 60_000)

	it('passes structural validation and has zero conflicts across ruled and today', () => {
		const findings = scanMatrix(PROCESS_MATRIX)

		expect(PROCESS_MATRIX.findings).toEqual([])
		expect(PROCESS_MATRIX.rows).toHaveLength(29)
		expect(renderMatrixFindings(findings)).toBe('')
		expect(findings).toEqual([])
		expect(collectMatrixOwed([PROCESS_MATRIX])).toEqual([])
	})

	it('proves state-event completeness, determinism, reachability, terminal immutability, and zero sinks', () => {
		const ruled = scanMatrixTransitions(PROCESS_MATRIX, {
			states: [...PROCESS_STATES],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'ruled',
		})
		const today = scanMatrixTransitions(PROCESS_MATRIX, {
			states: [...PROCESS_STATES],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})

		expect(renderMatrixFindings(ruled)).toBe('')
		expect(renderMatrixFindings(today)).toBe('')
		expect(ruled).toEqual([])
		expect(today).toEqual([])
	})

	it('covers every declared surface, state, event, trigger, and strict value in condition columns', () => {
		const missingSurfaces = scanMatrixUnlisted(PROCESS_MATRIX, 'surface', [...PROCESS_SURFACES])
		const missingStates = scanMatrixUnlisted(PROCESS_MATRIX, 'from', [...PROCESS_STATES])
		const missingEvents = scanMatrixUnlisted(PROCESS_MATRIX, 'event', [...PROCESS_EVENTS_MATRIX])
		const missingTriggers = scanMatrixUnlisted(PROCESS_MATRIX, 'trigger', [
			...PROCESS_EXEC_TRIGGERS,
		])
		const missingStricts = scanMatrixUnlisted(PROCESS_MATRIX, 'strict', [...PROCESS_EXEC_STRICTS])

		expect(renderMatrixFindings(missingSurfaces)).toBe('')
		expect(renderMatrixFindings(missingStates)).toBe('')
		expect(renderMatrixFindings(missingEvents)).toBe('')
		expect(renderMatrixFindings(missingTriggers)).toBe('')
		expect(renderMatrixFindings(missingStricts)).toBe('')
		expect([
			missingSurfaces,
			missingStates,
			missingEvents,
			missingTriggers,
			missingStricts,
		]).toEqual([[], [], [], [], []])
	})

	it('grounds every rationale sentence in matching condition checks', () => {
		const findings = scanMatrixSpoken(PROCESS_MATRIX, PROCESS_SPOKEN_RULES)

		expect(renderMatrixFindings(findings)).toBe('')
		expect(findings).toEqual([])
	})

	it('reaches every rule row and verifies all 40 real cases without silent outcomes', async () => {
		const subjects = buildProcessSubjects()
		const supervisorSubjects = subjects.filter((subject) => subject.surface === 'supervisor')
		const executionSubjects = subjects.filter((subject) => subject.surface === 'execution')
		const cases = observed.cases

		expect(cases).toHaveLength(40)
		expect(renderMatrixFindings(scanMatrixIdle(PROCESS_MATRIX, subjects, 'today'))).toBe('')
		expect(
			renderMatrixFindings(scanMatrixSilent(PROCESS_MATRIX, supervisorSubjects, 'to', 'today')),
		).toBe('')
		expect(
			renderMatrixFindings(
				scanMatrixSilent(PROCESS_MATRIX, executionSubjects, 'settlement', 'today'),
			),
		).toBe('')
		expect(
			renderMatrixFindings(scanMatrixSilent(PROCESS_MATRIX, subjects, 'outcome', 'today')),
		).toBe('')
		expect(renderMatrixFindings(scanMatrixCases(PROCESS_MATRIX, cases, 'today'))).toBe('')
		expect(renderMatrixFindings(scanMatrixCases(PROCESS_MATRIX, cases, 'ruled'))).toBe('')
	}, 20_000)

	it('drives all 28 StateScenario transitions sequentially through executeScenarios', async () => {
		const scenarios = buildProcessScenarios()

		await executeScenarios(scenarios, () => createProcessScenarioContext())

		expect(scenarios).toHaveLength(28)
	}, 20_000)
})

describe('process matrix planted negative controls', () => {
	const observed: { cases: readonly MatrixCase[] } = { cases: [] }

	beforeAll(async () => {
		observed.cases = Object.freeze(await startProcessCases())
	}, 60_000)

	it('catches a dropped transition row through scanMatrixTransitions and scanMatrixCases', async () => {
		const mutated = dropMatrixRow(PROCESS_MATRIX, 'process-1')
		const transitionFindings = scanMatrixTransitions(mutated, {
			states: [...PROCESS_STATES],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})
		const caseFindings = scanMatrixCases(mutated, observed.cases, 'today')

		expect(
			transitionFindings.some((finding) => finding.detail.includes('missing transition cell')),
		).toBe(true)
		expect(caseFindings.some((finding) => finding.rule === 'outcome')).toBe(true)
	}, 20_000)

	it('catches a planted outcome conflict through scanMatrix and scanMatrixTransitions', () => {
		const mutated = appendMatrixConflict(
			PROCESS_MATRIX,
			'process-1',
			'to',
			'destroyed',
			'process-999',
		)
		const staticFindings = scanMatrix(mutated)
		const transitionFindings = scanMatrixTransitions(mutated, {
			states: [...PROCESS_STATES],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})

		expect(staticFindings.some((finding) => finding.rule === 'conflict')).toBe(true)
		expect(
			transitionFindings.some((finding) => finding.detail.includes('conflicting transitions')),
		).toBe(true)
	})

	it('catches an unreachable state through scanMatrixTransitions', () => {
		const mutated = appendRawProcessMatrixRow(
			'| process-999 | supervisor | orphan | deliver | | | orphan | | noOp | Orphaned state loop on the supervisor surface. | holds | |',
		)
		const findings = scanMatrixTransitions(mutated, {
			states: [...PROCESS_STATES, 'orphan'],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})

		expect(
			findings.some((finding) => finding.detail.includes('state is unreachable from initial')),
		).toBe(true)
	})

	it('catches a terminal-state exit through scanMatrixTransitions', () => {
		const mutated = replaceMatrixOutcome(PROCESS_MATRIX, 'process-4', 'to', 'running')
		const findings = scanMatrixTransitions(mutated, {
			states: [...PROCESS_STATES],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})

		expect(
			findings.some((finding) => finding.detail.includes('terminal state transitions to running')),
		).toBe(true)
	})

	it('catches a non-terminal sink state through scanMatrixTransitions', () => {
		const withSink = appendRawProcessMatrixRow(
			`| process-20 | supervisor | running | destroy | | | sink | | resolved | On the supervisor surface, calling destroy enters sink state. | holds | |\n| process-30 | supervisor | inputEnded | destroy | | | destroyed | | resolved | On the supervisor surface, calling destroy tears down inputEnded. | holds | |\n| process-31 | supervisor | exited | destroy | | | destroyed | | resolved | On the supervisor surface, calling destroy tears down exited. | holds | |\n| process-32 | supervisor | destroyed | destroy | | | destroyed | | resolved | On the supervisor surface, calling destroy remains destroyed. | holds | |\n| process-33 | supervisor | sink | ${PROCESS_EVENTS_MATRIX.join(' \\| ')} | | | sink | | noOp | Loops inside sink state on the supervisor surface. | holds | |`,
			['process-20'],
		)
		const findings = scanMatrixTransitions(withSink, {
			states: [...PROCESS_STATES, 'sink'],
			events: [...PROCESS_EVENTS_MATRIX],
			initial: ['running'],
			terminal: ['destroyed'],
			guards: [{ surface: 'supervisor' }],
			time: 'today',
		})

		expect(
			findings.some(
				(finding) =>
					finding.id === 'sink' &&
					finding.detail.includes('reachable non-terminal state has no outgoing exit'),
			),
		).toBe(true)
	})

	it('catches an unlisted catalog value through scanMatrixUnlisted', () => {
		const findings = scanMatrixUnlisted(PROCESS_MATRIX, 'event', [
			...PROCESS_EVENTS_MATRIX,
			'pause',
		])

		expect(findings).toEqual([
			{ id: 'pause', rule: 'column', detail: 'no row names it as a event' },
		])
	})

	it('catches an ungrounded prose rationale through scanMatrixSpoken', () => {
		const mutated = appendRawProcessMatrixRow(
			'| process-999 | supervisor | | destroy | | | destroyed | | resolved | While exited on the supervisor surface, calling destroy tears down the instance. | holds | |',
		)
		const findings = scanMatrixSpoken(mutated, PROCESS_SPOKEN_RULES)

		expect(
			findings.some((finding) => finding.id === 'process-999' && finding.rule === 'condition'),
		).toBe(true)
	})
})

describe('TLA-ts concurrency models', () => {
	it('lists every tracked TLA-ts specification 1:1 with TLA_CASES', () => {
		const names = TLA_CASES.map((entry) => entry.name)
		expect(listTLASpecs(TLA_DIRECTORY)).toStrictEqual(
			names.toSorted((left, right) => left.localeCompare(right, 'en')),
		)
	})

	it.for(TLA_CASES)(
		'verifies $name TLA-ts model and negative controls',
		{ timeout: 60_000 },
		async (entry) => {
			const source = readTLASpec(TLA_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLACitations(PACKAGE_ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
		},
	)
})
