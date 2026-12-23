# Spike S1 — Inngest auto-hébergé comme moteur d'aio v3

Date : 22 décembre 2026. Versions : Inngest CLI 1.59.0, SDK `inngest` 4.28.1,
`@anthropic-ai/claude-agent-sdk` 0.3.355 (Claude Code 2.1.355), `@openai/codex-sdk`
0.179.0, Bun 1.3.11, Node 22.16.

## Montage

- `server.sh` : `inngest start` en local (127.0.0.1), SQLite dans `data/`, option
  `INNGEST_REDIS` pour un Redis externe.
- `worker.ts` : un seul worker en mode Connect qui charge les `.aio/workflows/*.ts` de deux
  projets (`projects/alpha`, `projects/beta`). Chaque fichier exporte
  `(aio) => aio.inngest.createFunction(...)` : aucun chemin d'import à connaître.
- `aio.ts` : mini-couche harnais (Claude Agent SDK, Codex SDK en lecture seule, scripts sans shell).
- `cli.ts` : lancer un workflow, approuver, lire l'état via l'API REST du serveur.

## Résultats

| # | Critère | Résultat |
|---|---|---|
| 1 | Workflow implémenter → tests → valider → approbation, sans clé d'API | ✅ Claude (Haiku, abonnement) écrit `greeting.js`, le script le teste, Codex (abonnement ChatGPT, bac à sable lecture seule) valide avec une preuve par critère au format JSON imposé. Durée hors approbation : ~20 s. |
| 2 | Une étape de 35 min ne dépasse aucun délai | ✅ Une seule `step.run` de 35 min (15:10 → 15:45 UTC) s'est terminée sans délai dépassé ni relance, en parallèle des autres runs, puis l'étape suivante a enchaîné. |
| 3 | Reprise après `kill -9` | ⚠️ **Échec avec la configuration par défaut**, ✅ **succès avec Redis persistant** (détail ci-dessous) |
| 4 | Plusieurs projets dans un seul worker et une seule vue | ✅ Un worker charge les workflows des deux projets ; ils apparaissent comme fonctions distinctes (`alpha-implement`, `beta-durable`, `beta-long`) dans la même interface. |
| 5 | Événements des sessions d'agent lisibles | ✅ Les deux SDK donnent un flux structuré (appels d'outils, commandes, messages, usage en jetons). Le spike les écrit dans un fichier et renvoie un résumé (outils, compteurs) comme sortie d'étape, visible dans l'interface. L'interface Inngest n'affiche pas ce flux nativement. |
| 6 | Approbation envoyée depuis la CLI | ✅ `step.waitForEvent` avec `if: "async.data.token == event.data.token"` ; `bun cli.ts approve tok-2 jean` fait reprendre le run en quelques secondes. |

### Détail du critère 3 (durabilité)

1. **Configuration par défaut** (SQLite + Redis interne en mémoire) :
   - `kill -9` du serveur et du worker pendant l'étape 3/6, puis redémarrage : le run reste
     indéfiniment en `Running`, rien ne reprend ;
   - arrêt propre (SIGTERM, ~2 min 15 d'arrêt) : même résultat ;
   - la table `queue_snapshot_chunks` est restée vide pendant tout le test. Les
     sauvegardes périodiques annoncées par la doc n'ont pas eu lieu dans ces délais (une
     dizaine de minutes de fonctionnement).
2. **Avec un Redis local persistant** (`redis-server --appendonly yes`, ~14 Mo de RAM) :
   - `kill -9` pendant l'étape 3/6, puis redémarrage : l'étape 3 est relancée environ
     **2 min 30** après le redémarrage (expiration du bail), les étapes 1 et 2 ne sont
     **pas** rejouées, le run se termine en `Completed`.
   - Conséquence pour aio : l'étape interrompue repart de zéro. Une session d'agent
     interrompue sera donc relancée : il faut garder l'instruction v2 « inspecte l'état
     réel du projet avant de continuer ».

### Autres constats

- **Restriction des outils Claude** : `allowedTools` sert à approuver automatiquement,
  pas à restreindre. Claude a utilisé `Bash` alors qu'il n'était pas dans la liste
  (probablement autorisé par la configuration utilisateur). Pour un validateur en lecture
  seule côté Claude, il faudra `disallowedTools` ou un mode de permissions dédié. Côté
  Codex, `sandboxMode: "read-only"` fait le travail.
- **Arrêt propre lent** : le serveur attend la fin des étapes en cours (2 min ou plus) avant
  de s'arrêter.
- **Boucle bornée** : avec un test toujours en échec (erreur de configuration ESM du
  spike), le workflow a fait ses 3 tentatives puis s'est mis en attente d'approbation,
  comme prévu.
- **Ressources** : serveur Inngest ~145 Mo de RAM, worker Bun ~110 Mo, Redis ~14 Mo ;
  données sur disque ~4 Mo après les tests.
- **Interface web** : servie sur `127.0.0.1:8288` (runs, timeline des étapes, sorties).
  L'API REST (`/v1/events/{id}/runs`, `/v1/runs/{id}`, `/v2/runs/{id}/trace`) suffit pour
  construire la CLI et une future interface aio.
- **Syntaxe** : le workflow complet (boucle, validation, approbation) tient en ~50 lignes
  de TypeScript ordinaire.

## Conclusion provisoire

Inngest convient, **à une condition** : la durabilité exige un Redis persistant à côté du
serveur. La contrainte « SQLite au maximum » n'est donc pas tenue telle quelle. Options :

1. **Inngest + Redis local géré par le démon aio** (recommandé) : Redis est un binaire
   léger (~14 Mo), sans administration, lancé et arrêté par `aio daemon`. Les données
   restent sur la machine.
2. Inngest seul, en acceptant de perdre les runs en cours à chaque redémarrage du démon
   (inacceptable pour des runs de plusieurs heures ou en attente d'approbation).
3. Revenir à un moteur maison (journal SQLite), au prix de tout le reste (interface,
   relances, attentes).
