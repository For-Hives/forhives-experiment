// Route de santé pour le contrôle de l'hébergeur : répond 200 dès que le serveur Next
// traite les requêtes. Aucune donnée, aucun secret, aucune dépendance externe.
export function GET() {
	return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } })
}
