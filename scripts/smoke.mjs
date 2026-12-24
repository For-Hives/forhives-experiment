// Test de fumée : démarre le site construit (`next start`, comme en production) et vérifie
// qu'il répond et qu'il s'affiche vraiment dans un navigateur.
//
//   pnpm build && pnpm smoke
//
// 1. Requêtes HTTP : accueil (200, titre, fichiers /_next/static référencés), animation
//    Rive, favicon, images d'aperçu et d'icône, route de santé, page inconnue (404).
// 2. Chrome sans fenêtre, un navigateur neuf par scénario :
//    - bureau et téléphone : la page se charge sans erreur JavaScript, l'animation de
//      chargement va jusqu'au bout et laisse la place aux deux portfolios, visibles pour de
//      bon (opacité calculée), avec l'éclair dessiné entre les deux ;
//    - séparateur : la souris passe à gauche, à droite, puis à gauche, et le trait comme le
//      calque de l'éclair suivent ;
//    - animation absente (404) et moteur Rive sans réponse : le contenu s'affiche quand même.
//
// Aucune dépendance : fetch et WebSocket de Node (22 ou plus) et le Chrome déjà installé
// (variable CHROME_BIN, sinon google-chrome ou chromium dans le PATH).
// Dans Chrome, seuls le site local et les deux CDN du moteur Rive (unpkg, jsDelivr) sont
// joignables : les portfolios et les statistiques ne reçoivent aucune visite du test. Le
// scénario du séparateur remplace les deux portfolios par une page vide.

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'

const EXPECTED_TITLE = '<title>ForHives - Collaborative Project Community</title>'
const EXPECTED_IFRAMES = ['https://andy-cinquin.com', 'https://brev.al']
const ALLOWED_HOSTS = ['localhost', '127.0.0.1', 'unpkg.com', 'cdn.jsdelivr.net']
// L'animation de chargement complète dure plus de 15 s : retirée avant, elle a été coupée.
const FULL_ANIMATION_MS = 14_000
const STUB_PAGE = '<!doctype html><title>Portfolio factice</title><p>Portfolio factice</p>'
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

	for (const image of ['/og-image.png', '/apple-touch-icon.png']) {
		const response = await get(base, image)
		check(
			response.status === 200 && response.type.startsWith('image/') && response.body.length > 0,
			`GET ${image} renvoie une image`,
			`${response.status} ${response.type}, ${response.body.length} octets`
		)
	}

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

// Renvoie l'adresse DevTools et une fonction d'arrêt (appelable plusieurs fois).
function startChrome(chromePath, extraArguments = []) {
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
			...extraArguments,
			'about:blank',
		],
		{ stdio: ['ignore', 'ignore', 'pipe'] }
	)
	const stop = () => {
		child.kill('SIGKILL')
		rmSync(profile, { recursive: true, maxRetries: 5, force: true })
	}
	cleanups.push(stop)

	return new Promise((resolve, reject) => {
		let stderr = ''
		const timer = setTimeout(() => reject(new Error(`Chrome n'a pas ouvert son port DevTools :\n${stderr}`)), 30_000)
		child.on('error', reject)
		child.stderr.on('data', chunk => {
			stderr += String(chunk)
			const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr)
			if (match) {
				clearTimeout(timer)
				resolve({ wsUrl: match[1], stop })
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

	// Chrome fermé ou planté : les commandes en attente échouent au lieu de ne jamais finir.
	socket.addEventListener('close', () => {
		for (const waiter of pending.values()) waiter.reject(new Error(`${waiter.method} : connexion DevTools fermée`))
		pending.clear()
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

// État de la page vu par un visiteur.
// - iframes : adresses des cadres présents dans <main> ;
// - reachable : au quart gauche et au quart droit de l'écran, le pointeur touche le contenu
//   (l'animation de chargement recouvre tout tant qu'elle n'a pas fini) ;
// - loader : un canevas hors de <main>, celui de l'animation de chargement, est encore là ;
// - opacity : opacité calculée du cadre le moins visible, ancêtres compris ;
// - bolt : le canevas de l'éclair, dessiné à sa taille d'affichage (300x150 s'il ne l'est pas) ;
// - line et layer : haut du trait et position du calque de l'éclair, en % de la largeur.
const PROBE = `(() => {
	const main = document.querySelector('main')
	const frames = main === null ? [] : [...main.querySelectorAll('iframe')]
	const reachable = [0.25, 0.75].every(x => {
		const element = document.elementFromPoint(window.innerWidth * x, window.innerHeight / 2)
		return main !== null && element !== null && main.contains(element)
	})
	const opacities = frames.map(frame => {
		let opacity = 1
		for (let node = frame; node !== null; node = node.parentElement) opacity *= Number(getComputedStyle(node).opacity)
		return opacity
	})
	const canvas = main?.querySelector('canvas') ?? null
	const svg = main?.querySelector('svg') ?? null
	const points = svg?.querySelector('polyline')?.getAttribute('points') ?? ''
	const layer = svg?.nextElementSibling ?? null
	const layerX = layer === null ? null : new DOMMatrixReadOnly(getComputedStyle(layer).transform).m41
	return JSON.stringify({
		reachable,
		opacity: opacities.length === 0 ? 0 : Math.min(...opacities),
		loader: [...document.querySelectorAll('canvas')].some(node => main === null || !main.contains(node)),
		line: points === '' ? null : Number.parseFloat(points),
		layer: layerX === null ? null : (layerX / window.innerWidth) * 100,
		iframes: frames.map(frame => frame.getAttribute('src')),
		bolt: {
			width: canvas?.width ?? 0,
			height: canvas?.height ?? 0,
			drawn: canvas !== null && canvas.clientWidth > 0 && canvas.clientHeight > 0 &&
				canvas.width === canvas.clientWidth && canvas.height === canvas.clientHeight,
		},
	})
})()`

// Ouvre la page dans un Chrome neuf, avec sa propre liste d'erreurs, puis lance `steps`.
// `outage` : requêtes de l'animation mises en panne, 404 pour le fichier .riv, aucune réponse sinon.
async function scenario(
	name,
	{ width, stubPortfolios = false, outage = null, mobile = false, height, chromePath, base },
	steps
) {
	console.info(`\n${name} (${width}x${height})`)
	// La page parente ne reçoit les mouvements de souris simulés au-dessus des cadres que si
	// Chrome les garde dans le même processus qu'elle.
	const chromeArguments = stubPortfolios
		? ['--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process']
		: []
	const chrome = await startChrome(chromePath, chromeArguments)
	const cdp = await connect(chrome.wsUrl)

	const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
	const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
	const send = (method, params) => cdp.send(method, params, sessionId)

	const pageErrors = []
	cdp.on(({ sessionId: origin, params, method }) => {
		if (origin !== sessionId) return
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
		if (method === 'Fetch.requestPaused' && outage !== null) {
			if (!params.request.url.endsWith('.riv')) return
			send('Fetch.fulfillRequest', { responseCode: 404, requestId: params.requestId }).catch(error => {
				if (VERBOSE) console.info(`      ${error.message}`)
			})
			return
		}
		if (method === 'Fetch.requestPaused') {
			send('Fetch.fulfillRequest', {
				responseHeaders: [{ value: 'text/html; charset=utf-8', name: 'Content-Type' }],
				responseCode: 200,
				requestId: params.requestId,
				body: Buffer.from(STUB_PAGE).toString('base64'),
			}).catch(error => {
				// Une requête annulée entre-temps (cadre retiré) n'attend plus de réponse.
				if (VERBOSE) console.info(`      ${error.message}`)
			})
		}
	})

	await send('Runtime.enable')
	await send('Log.enable')
	await send('Page.enable')
	await send('Emulation.setDeviceMetricsOverride', { width, mobile, height, deviceScaleFactor: mobile ? 3 : 1 })
	if (mobile) await send('Emulation.setTouchEmulationEnabled', { maxTouchPoints: 5, enabled: true })
	if (stubPortfolios)
		await send('Fetch.enable', { patterns: EXPECTED_IFRAMES.map(origin => ({ urlPattern: `${origin}/*` })) })
	if (outage !== null) await send('Fetch.enable', { patterns: [{ urlPattern: outage }] })
	const startedAt = Date.now()
	await send('Page.navigate', { url: `${base}/` })

	// Interroge la page jusqu'à ce que `predicate` soit vrai, plutôt que d'attendre un temps fixe.
	async function waitFor(predicate, timeoutMs) {
		const deadline = Date.now() + timeoutMs
		for (;;) {
			const { result } = await send('Runtime.evaluate', { returnByValue: true, expression: PROBE })
			const state = JSON.parse(result.value)
			const elapsed = Date.now() - startedAt
			if (predicate(state)) return { state, ok: true, elapsed }
			if (Date.now() >= deadline) return { state, ok: false, elapsed }
			await sleep(250)
		}
	}

	await steps({ width, waitFor, verify: (ok, label, detail) => check(ok, `${name} : ${label}`, detail), send, height })
	// Un fichier .riv en 404 se signale forcément dans la console ; une exception reste un échec.
	const unexpected = pageErrors.filter(
		error => outage !== '*.riv' || !/^(network|console\.error) : .*rive/i.test(error)
	)
	check(unexpected.length === 0, `${name} : aucune erreur JavaScript ni console.error`, unexpected.join(' | '))

	cdp.close()
	chrome.stop()
}

// Chargement complet : les portfolios sont insérés, puis l'animation de chargement disparaît.
async function loadingChecks({ waitFor, verify }) {
	const displayed = await waitFor(state => EXPECTED_IFRAMES.every(src => state.iframes.includes(src)), 45_000)
	verify(
		displayed.ok,
		"l'animation Rive démarre et les deux portfolios sont insérés dans la page",
		`cadres trouvés : ${JSON.stringify(displayed.state.iframes)}`
	)
	if (!displayed.ok) return false

	const revealed = await waitFor(state => state.reachable && !state.loader, 45_000)
	verify(revealed.ok, "l'animation de chargement se termine, est retirée et laisse la place au contenu")
	verify(revealed.elapsed >= FULL_ANIMATION_MS, "l'animation est jouée en entier", `${revealed.elapsed} ms`)
	return revealed.ok
}

// Animation en panne : les deux portfolios s'affichent quand même, en moins de `maxMs`.
function outageChecks(maxMs) {
	return async ({ waitFor, verify }) => {
		const shown = await waitFor(
			state =>
				EXPECTED_IFRAMES.every(src => state.iframes.includes(src)) &&
				state.reachable &&
				!state.loader &&
				state.opacity === 1,
			maxMs
		)
		verify(shown.ok, `le contenu s'affiche sans l'animation en moins de ${maxMs / 1000} s`, `${shown.elapsed} ms`)
	}
}

async function displayChecks(page) {
	if (!(await loadingChecks(page))) return

	const visible = await page.waitFor(state => state.opacity === 1, 10_000)
	page.verify(visible.ok, 'les deux portfolios sont opaques', `opacité ${visible.state.opacity}`)

	const drawn = await page.waitFor(state => state.bolt.drawn, 10_000)
	page.verify(drawn.ok, "l'éclair est dessiné", `canevas de ${drawn.state.bolt.width}x${drawn.state.bolt.height}`)
}

// Le trait suit la souris par requestAnimationFrame, le calque de l'éclair par motion.
// L'onde du trait ajoute environ 2 points, d'où la tolérance ; le calque s'arrête pile.
async function dividerChecks(page) {
	if (!(await loadingChecks(page))) return

	for (const { mouse, line, layer } of [
		{ mouse: 25, line: 100, layer: 110 },
		{ mouse: 95, line: 20, layer: 20 },
		{ mouse: 5, line: 100, layer: 110 },
	]) {
		await page.send('Input.dispatchMouseEvent', {
			y: page.height / 2,
			x: Math.round((page.width * mouse) / 100),
			type: 'mouseMoved',
		})
		const near = (value, expected, tolerance) => value !== null && Math.abs(value - expected) <= tolerance
		const moved = await page.waitFor(state => near(state.line, line, 4), 10_000)
		page.verify(moved.ok, `souris à ${mouse} %, le trait va vers ${line} %`, `${moved.state.line} %`)
		const followed = await page.waitFor(state => near(state.layer, layer, 1), 10_000)
		page.verify(
			followed.ok,
			`souris à ${mouse} %, le calque de l'éclair va vers ${layer} %`,
			`${followed.state.layer} %`
		)
	}
}

async function browserChecks(base, chromePath) {
	const desktop = { width: 1366, height: 900, chromePath, base }
	await scenario('bureau', desktop, displayChecks)
	await scenario('téléphone', { ...desktop, width: 390, mobile: true, height: 844 }, displayChecks)
	await scenario('séparateur', { ...desktop, stubPortfolios: true }, dividerChecks)
	// Erreur connue tout de suite : le contenu ne doit pas attendre le délai de secours (8 s).
	await scenario('animation absente', { ...desktop, outage: '*.riv' }, outageChecks(7000))
	await scenario('moteur sans réponse', { ...desktop, outage: '*.wasm' }, outageChecks(20_000))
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
