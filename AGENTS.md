# Instructions du projet NEXARIS

## Architecture retenue

- Le site public est une application statique en HTML, CSS et JavaScript dans `site/`, publiée séparément sur GitHub Pages par `.github/workflows/pages.yml`.
- Le backend métier est constitué de Cloud Functions Firebase dans `functions/`, pour le projet NEXA `nexaris-1339d`.
- Le dashboard d’administration appartient au dépôt distinct `nexarismedicalcenter/nexamedcenter-admin`. Ne pas y déplacer le dashboard dans ce dépôt.
- Next.js et Vercel ne sont plus la cible d’hébergement. `src/` et les fichiers Next historiques servent uniquement de référence de migration; ne pas ajouter de nouvelle route produit Next.js ni Vercel.

## Données et intégrations

- Ne jamais lire ni écrire les collections Firestore directement depuis le navigateur pour les données métier. Passer par une Cloud Function qui vérifie l’utilisateur, son rôle, la propriété des ressources et les entrées.
- Ne jamais placer un secret, une clé privée ou un compte de service dans `site/`, le dépôt ou les journaux. La configuration Firebase Web est publique; les secrets restent dans Secret Manager ou l’environnement serveur autorisé.
- Smart Cut conserve uniquement la passerelle MonCash. Les échanges avec cette passerelle restent serveur-à-serveur, signés et limités à une référence opaque, un montant et une devise. Ne lui transmettre aucune identité, donnée clinique, adresse ou détail de commande.
- Ne pas importer les données historiques Smart Cut Health dans le projet NEXA.

## Vérifications et publication

- Ne pas lancer tests, builds, émulateurs, commandes de déploiement, changements DNS ou écritures Firebase de production sans demande explicite de l’utilisateur.
- Avant une publication demandée, vérifier l’état Git, ne pas écraser les changements existants, ajouter uniquement les fichiers prévus, puis vérifier le workflow Pages, le SHA publié et l’URL publique.
- Pour publier ce dépôt depuis le poste Windows, ne pas laisser SSH choisir la clé par défaut de `github.com` : elle s’authentifie comme une clé de déploiement d’un autre dépôt et le push est refusé. Utiliser la clé dédiée `%USERPROFILE%\.ssh\nexamedcenter-deploy-ed25519`. La clé `%USERPROFILE%\.ssh\nexaris_github_account_ed25519` a aussi été vérifiée comme autorisée en écriture pour ce dépôt. Ne jamais afficher, copier, ajouter au dépôt ou transmettre une clé privée.
- Dans PowerShell, vérifier d’abord l’identité puis le droit d’écriture sans publier :

  ```powershell
  $nexarisSshKey = (Join-Path $env:USERPROFILE '.ssh\nexamedcenter-deploy-ed25519').Replace('\', '/')
  $nexarisSshCommand = "ssh -F none -i $nexarisSshKey -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes"
  ssh -F none -i $nexarisSshKey -o IdentitiesOnly=yes -T git@github.com
  git -c "core.sshCommand=$nexarisSshCommand" push --dry-run origin main
  ```

- Si le `--dry-run` confirme la mise à jour, publier avec `git -c "core.sshCommand=$nexarisSshCommand" push origin main`. Ces clés ont été vérifiées le 8 décembre 2026; refaire le `--dry-run` si les clés ou leurs droits changent. Une connexion SSH réussie seule ne prouve pas l’accès en écriture.
