import type { NextConfig } from 'next'

// Politique de contenu, pour l'instant en observation seulement (Report-Only) : le
// navigateur signale les écarts dans sa console mais ne bloque rien.
// - 'unsafe-inline' : Next insère des scripts et des styles en ligne dans la page pré-rendue.
// - 'wasm-unsafe-eval', unpkg.com et cdn.jsdelivr.net : le moteur Rive télécharge son
//   WebAssembly depuis unpkg, avec jsDelivr en secours.
// - umami.wadefade.fr : script de statistiques et envoi des visites.
// - frame-src : les deux portfolios affichés dans la page.
const contentSecurityPolicy = [
	"default-src 'self'",
	"script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://umami.wadefade.fr",
	"style-src 'self' 'unsafe-inline'",
	"img-src 'self' data: blob:",
	"font-src 'self'",
	"connect-src 'self' https://umami.wadefade.fr https://unpkg.com https://cdn.jsdelivr.net",
	'frame-src https://andy-cinquin.com https://brev.al',
	"worker-src 'self' blob:",
	"object-src 'none'",
	"base-uri 'self'",
	"form-action 'self'",
].join('; ')

// Pas de X-Frame-Options ni de frame-ancestors : le portfolio d'Andy peut afficher ce site
// dans un cadre (fiches de projets), un en-tête anti-cadre l'en empêcherait.
const securityHeaders = [
	{ value: 'max-age=31536000', key: 'Strict-Transport-Security' },
	{ value: 'nosniff', key: 'X-Content-Type-Options' },
	{ value: 'strict-origin-when-cross-origin', key: 'Referrer-Policy' },
	{ value: 'camera=(), microphone=(), geolocation=(), payment=()', key: 'Permissions-Policy' },
	{ value: contentSecurityPolicy, key: 'Content-Security-Policy-Report-Only' },
]

const nextConfig: NextConfig = {
	poweredByHeader: false,
	headers() {
		return [{ source: '/:path*', headers: securityHeaders }]
	},
}

export default nextConfig
