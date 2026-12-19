// Test de fumée : démarre le site construit (`next start`, comme en production) et vérifie
// qu'il répond et qu'il s'affiche vraiment dans un navigateur.
//
//   pnpm build && pnpm smoke
//
// 1. Requêtes HTTP : accueil (200, titre, fichiers /_next/static référencés), animation
//    Rive, favicon, route de santé, page inconnue (404).
// 2. Chrome sans fenêtre : la page se charge sans erreur JavaScript, l'animation de
//    chargement va jusqu'au bout et laisse la place aux deux portfolios.
//
// Aucune dépendance : fetch et WebSocket de Node (22 ou plus) et le Chrome déjà installé
// (variable CHROME_BIN, sinon google-chrome ou chromium dans le PATH).
// Dans Chrome, seuls le site local et les deux CDN du moteur Rive (unpkg, jsDelivr) sont
// joignables : les portfolios et les statistiques ne reçoivent aucune visite du test.

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'

const EXPECTED_TITLE = '<title>ForHives - Collaborative Project Community</title>'
const EXPECTED_IFRAMES = ['https://andy-cinquin.com', 'https://brev.al']
const ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'unpkg.com', 'cdn.jsdelivr.net']
const VERBOSE = process.env.SMOKE_VERBOSE === '1'

const failures = []
const cleanups = []

function check(ok, label, detail = '') {
	console.info(`${ok ? 'ok   ' : 'ECHEC'} ${label}${detail === '' ? '' : ` : ${detail}`}`)
	if (!ok) failures.push(label)
}

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms))
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer()
		server.on('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address()
			server.close(() => resolve(port))
		})
	})
}

function findChrome() {
	const fromEnv = process.env.CHROME_BIN
	if (fromEnv != null && fromEnv !== '' && existsSync(fromEnv)) return fromEnv
	const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
	for (const dir of (process.env.PATH ?? '').split(delimiter)) {
		for (const name of names) {
			if (dir !== '' && existsSync(join(dir, name))) return join(dir, name)
		}
	}
	return null
}

// ---------------------------------------------------------------------------
// Serveur
// ---------------------------------------------------------------------------

async function startServer(port) {
	const output = []
	const child = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start'], {
		stdio: ['ignore', 'pipe', 'pipe'],
		env: { ...process.env, PORT: String(port), NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' },
	})
	child.stdout.on('data', chunk => output.push(String(chunk)))
	child.stderr.on('data', chunk => output.push(String(chunk)))
	cleanups.push(() => child.kill('SIGTERM'))

	const deadline = Date.now() + 60_000
	while (Date.now() < deadline) {
		if (child.exitCode !== null) break
		try {
			const response = await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(2000) })
			await response.arrayBuffer()
			return { output, child }
		} catch {
			await sleep(300)
		}
	}
	throw new Error(`le serveur n'a pas démarré sur le port ${port} :\n${output.join('')}`)
}

// ---------------------------------------------------------------------------
// Requêtes HTTP
// ---------------------------------------------------------------------------

async function get(base, path) {
	const response = await fetch(base + path, { signal: AbortSignal.timeout(15_000), redirect: 'manual' })
	const body = Buffer.from(await response.arrayBuffer())
	return { type: response.headers.get('content-type') ?? '', status: response.status, body }
}

async function httpChecks(base) {
	const home = await get(base, '/')
	const html = home.body.toString('utf8')
	check(
		home.status === 200 && home.type.startsWith('text/html'),
		'GET / répond 200 en HTML',
		`${home.status} ${home.type}`
	)
	check(html.includes(EXPECTED_TITLE), 'la page contient son titre')
	check(html.includes('<canvas'), "la page contient le canevas de l'animation de chargement")

	const assets = [...new Set([...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+)"/g)].map(match => match[1]))]
	const broken = []
	for (const asset of assets) {
		const response = await get(base, asset)
		if (response.status !== 200 || response.body.length === 0) broken.push(`${asset} (${response.status})`)
	}
	check(
		assets.length > 0 && broken.length === 0,
		`les ${assets.length} fichiers /_next/static de la page répondent 200`,
		broken.join(', ')
	)

	const rive = await get(base, '/rive/load_forhives.riv')
	check(
		rive.status === 200 && rive.body.subarray(0, 4).toString('latin1') === 'RIVE',
		"GET /rive/load_forhives.riv renvoie l'animation Rive",
		`${rive.status}, ${rive.body.length} octets`
	)

	const favicon = await get(base, '/favicon.ico')
	check(favicon.status === 200 && favicon.body.length > 0, 'GET /favicon.ico répond 200', String(favicon.status))

	const health = await get(base, '/api/health')
	check(
		health.status === 200 && health.body.toString('utf8') === '{"status":"ok"}',
		'GET /api/health répond 200 {"status":"ok"}',
		`${health.status} ${health.body.toString('utf8').slice(0, 80)}`
	)

	const missing = await get(base, '/cette-page-n-existe-pas')
	check(missing.status === 404, 'une page inconnue répond 404', String(missing.status))
}

// ---------------------------------------------------------------------------
// Navigateur (protocole DevTools, sans bibliothèque)
// ---------------------------------------------------------------------------

function startChrome(chromePath) {
	const profile = mkdtempSync(join(tmpdir(), 'smoke-chrome-'))
	const rules = ['MAP * ~NOTFOUND', ...ALLOWED_HOSTS.map(host => `EXCLUDE ${host}`)].join(', ')
	const child = spawn(
		chromePath,
		[
			'--headless=new',
			'--no-sandbox',
			'--disable-dev-shm-usage',
			'--no-first-run',
			'--disable-background-networking',
			'--disable-component-update',
			'--enable-unsafe-swiftshader',
			'--window-size=1366,900',
			'--remote-debugging-port=0',
			`--user-data-dir=${profile}`,
			`--host-resolver-rules=${rules}`,
			'about:blank',
		],
		{ stdio: ['ignore', 'ignore', 'pipe'] }
	)
	cleanups.push(() => {
		child.kill('SIGKILL')
		rmSync(profile, { recursive: true, maxRetries: 5, force: true })
	})

	return new Promise((resolve, reject) => {
		let stderr = ''
		const timer = setTimeout(() => reject(new Error(`Chrome n'a pas ouvert son port DevTools :\n${stderr}`)), 30_000)
		child.on('error', reject)
		child.stderr.on('data', chunk => {
			stderr += String(chunk)
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)
			if (match) {
				clearTimeout(timer)
				resolve(match[1])
			}
		})
	})
}

function connect(wsUrl) {
	const socket = new WebSocket(wsUrl)
	const pending = new Map()
	const listeners = []
	let nextId = 0

	socket.addEventListener('message', event => {
		const message = JSON.parse(String(event.data))
		if (message.id === undefined) {
			for (const listener of listeners) listener(message)
			return
		}
		const waiter = pending.get(message.id)
		pending.delete(message.id)
		if (message.error) waiter.reject(new Error(`${waiter.method} : ${message.error.message}`))
		else waiter.resolve(message.result)
	})

	const client = {
		send(method, params = {}, sessionId = undefined) {
			nextId += 1
			const id = nextId
			return new Promise((resolve, reject) => {
				pending.set(id, { resolve, reject, method })
				socket.send(JSON.stringify({ sessionId, params, method, id }))
			})
		},
		on(listener) {
			listeners.push(listener)
		},
		close() {
			socket.close()
		},
	}

	return new Promise((resolve, reject) => {
		socket.addEventListener('open', () => resolve(client))
		socket.addEventListener('error', () => reject(new Error('connexion DevTools impossible')))
	})
}

function describeArgument(argument) {
	if (argument.value !== undefined)
		return typeof argument.value === 'string' ? argument.value : JSON.stringify(argument.value)
	return argument.description ?? argument.type
}

async function browserChecks(base, chromePath) {
	const cdp = await connect(await startChrome(chromePath))
	cleanups.push(() => cdp.close())

	const pageErrors = []
	cdp.on(({ params, method }) => {
		if (method === 'Runtime.exceptionThrown') {
			const details = params.exceptionDetails
			pageErrors.push(`exception : ${details.exception?.description ?? details.text}`)
		}
		if (method === 'Runtime.consoleAPICalled') {
			const text = params.args.map(describeArgument).join(' ')
			if (VERBOSE) console.info(`      console.${params.type} ${text.slice(0, 300)}`)
			if (params.type === 'error') pageErrors.push(`console.error : ${text.slice(0, 500)}`)
		}
		// Les hôtes extérieurs sont coupés exprès : seules les erreurs du site lui-même comptent.
		if (method === 'Log.entryAdded' && params.entry.level === 'error') {
			const url = params.entry.url ?? ''
			if (VERBOSE) console.info(`      journal ${params.entry.source} ${params.entry.text} ${url}`)
			if (url.startsWith(base)) pageErrors.push(`${params.entry.source} : ${params.entry.text} ${url}`)
		}
	})

	const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
	const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
	await cdp.send('Runtime.enable', {}, sessionId)
	await cdp.send('Log.enable', {}, sessionId)
	await cdp.send('Page.enable', {}, sessionId)
	await cdp.send('Page.navigate', { url: `${base}/` }, sessionId)

	// État de la page vu par un visiteur : les cadres présents dans <main>, et ce qui se
	// trouve réellement sous le pointeur au quart gauche et au quart droit de l'écran
	// (l'animation de chargement recouvre tout tant qu'elle n'a pas fini).
	const probe = `(() => {
		const main = document.querySelector('main')
		const reachable = [0.25, 0.75].every(x => {
			const element = document.elementFromPoint(window.innerWidth * x, window.innerHeight / 2)
			return main !== null && element !== null && main.contains(element)
		})
		return JSON.stringify({
			reachable,
			iframes: main === null ? [] : [...main.querySelectorAll('iframe')].map(iframe => iframe.getAttribute('src')),
		})
	})()`

	async function waitFor(predicate, timeoutMs) {
		const deadline = Date.now() + timeoutMs
		let state = { reachable: false, iframes: [] }
		while (Date.now() < deadline) {
			const { result } = await cdp.send('Runtime.evaluate', { returnByValue: true, expression: probe }, sessionId)
			state = JSON.parse(result.value)
			if (predicate(state)) return { state, ok: true }
			await sleep(500)
		}
		return { state, ok: false }
	}

	const displayed = await waitFor(state => EXPECTED_IFRAMES.every(src => state.iframes.includes(src)), 45_000)
	check(
		displayed.ok,
		"navigateur : l'animation Rive démarre et les deux portfolios sont insérés dans la page",
		`cadres trouvés : ${JSON.stringify(displayed.state.iframes)}`
	)

	const revealed = displayed.ok ? await waitFor(state => state.reachable, 45_000) : { ok: false }
	check(revealed.ok, "navigateur : l'animation de chargement se termine et laisse la place au contenu")

	check(pageErrors.length === 0, 'navigateur : aucune erreur JavaScript ni console.error', pageErrors.join(' | '))
}

// ---------------------------------------------------------------------------

async function main() {
	if (!existsSync('.next/BUILD_ID')) throw new Error('aucun build trouvé : lancer `pnpm build` avant le test')
	const chromePath = findChrome()
	if (chromePath === null)
		throw new Error('Chrome introuvable : installer google-chrome ou chromium, ou définir CHROME_BIN')

	const port = await freePort()
	const base = `http://localhost:${port}`
	console.info(`Test de fumée sur ${base} (${chromePath})`)
	const server = await startServer(port)

	await httpChecks(base)
	await browserChecks(base, chromePath)

	const log = server.output.join('')
	const serverErrors = log.split('\n').filter(line => /⨯|error|unhandled/i.test(line))
	check(server.child.exitCode === null, 'le serveur tourne toujours à la fin du test')
	check(serverErrors.length === 0, 'aucune erreur dans la sortie du serveur', serverErrors.join(' | '))
	if (VERBOSE) console.info(log)
}

let exitCode = 0
try {
	await main()
	if (failures.length > 0) {
		console.error(`\nTest de fumée en échec : ${failures.length} vérification(s) ratée(s).`)
		exitCode = 1
	} else {
		console.info('\nTest de fumée réussi.')
	}
} catch (error) {
	console.error(`\nTest de fumée interrompu : ${error instanceof Error ? error.message : String(error)}`)
	exitCode = 1
} finally {
	for (const cleanup of cleanups.reverse()) {
		try {
			cleanup()
		} catch {
			// rien à faire de plus : le processus est déjà parti
		}
	}
}
process.exit(exitCode)
