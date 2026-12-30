# Scanner privé des résultats NEXA

Ce service autonome ClamAV analyse les PDF, images JPEG/PNG/WebP et fichiers vocaux WebM/Ogg/MP4/MPEG transmis par les API NEXA. Pour chaque fichier audio propre, `ffprobe` décode aussi sa durée; si l’antivirus ou l’analyse de durée échoue, le fichier reste bloqué. Le service ne journalise, ne conserve et ne renvoie jamais le contenu du fichier.

L’image part de la variante officielle Debian 13, nécessaire à l’installation des paquets APT Node.js et FFmpeg. Le build refuse les versions ClamAV antérieures à 1.4.6 ou 1.5.4, qui n’incluent pas les correctifs de sécurité requis.

## Contrat HTTP

- `GET /healthz` indique seulement que le processus HTTP tourne. Ce contrôle ne remplace pas la vérification du démarrage ClamAV faite par `entrypoint.sh`.
- `POST /scan`, avec le type MIME dans `Content-Type` et les octets du fichier dans le corps. Limite : 15 Mio; types permis : `application/pdf`, `image/jpeg`, `image/png`, `image/webp`, `audio/webm`, `audio/ogg`, `audio/mp4`, `audio/mpeg`.
- Le service traite au plus deux analyses simultanément par défaut. `NEXA_SCANNER_MAX_CONCURRENT_SCANS` peut fixer une limite de 1 à 16; toute autre valeur arrête le démarrage. Quand la limite est atteinte, `/scan` répond `503` avec `Retry-After: 2` avant de lire le fichier.
- Réponse `200`: `{"status":"CLEAN"|"INFECTED","scannerVersion":"…"}` et, pour un audio propre, `durationSeconds`. Erreur ou verdict inconnu : `503` et `UNAVAILABLE`; une file momentanément saturée répond `503` avec `Retry-After`; signature ou type invalide : `415`.

## État de production vérifié

Le service Cloud Run `nexa-results-scanner` existe dans le projet `nexaris-1339d`, région `us-east4`. Son compte runtime dédié n’a aucun rôle IAM au niveau du projet. La politique Cloud Run ne donne pas `roles/run.invoker` à `allUsers` ou `allAuthenticatedUsers`; l’identité d’exécution des Cloud Functions NEXA a le droit d’invocation.

`NEXA_MALWARE_SCANNER_URL` et `NEXA_MALWARE_SCANNER_AUDIENCE` sont configurés sur les fonctions de photos médecin et infirmier et correspondent au service Cloud Run observé. Le bucket Firebase de NEXARIS n’a ni liaison IAM publique ni ACL publique; les règles Firebase Storage refusent les accès directs du navigateur. Le CORS du bucket comprend les origines publiques NEXA et le dashboard GitHub Pages.

Cela vérifie la présence et le contrôle d’accès du service, pas un verdict obtenu avec un fichier de production. Les tests d’émulateur utilisent un scanner HTTP local contrôlé; aucun fichier de patient, de professionnel ou de production n’a été envoyé au scanner pendant la vérification.
