# PRD — aio v3 : workflows d'agents en code, sur un moteur existant

> Statut : **validé le 23 décembre 2026** après le spike S1. Le découpage en tâches est
> dans `specs/roadmap.csv` (domaine 06). ✅ = décision prise, ⚖️ = décision ouverte,
> 🔬 = point vérifié par un prototype (spike).

## 1. Contexte

aio v2 (0.11.0) exécute des workflows YAML (action, route, script, end) en pilotant des
CLI d'agents (Codex, Cursor, harnais personnalisés). Il gère des profils de modèles
ordonnés avec bascule automatique, une validation indépendante avec preuves par
critère, des pauses avec consignes, une vue terminal et des notifications.

Limites constatées :

- le YAML devient un langage à part entière dès qu'on veut des conditions, du
  parallélisme ou des données entre étapes ;
- le moteur (persistance, reprise, relances) est maison, donc à maintenir et à fiabiliser ;
- la visualisation est limitée au terminal et à une seule session par projet ;
- Claude Code n'est pas un harnais intégré.

## 2. Objectif

Remplacer le moteur maison par un **outil existant et éprouvé**, et décrire les workflows
en **TypeScript** plutôt qu'en YAML. aio devient une **fine couche** au-dessus de ce
moteur, avec ce qui fait sa valeur :

1. piloter les agents via **les abonnements** (CLI et SDK officiels, pas de clé d'API obligatoire) ;
2. choisir librement ses **harnais**, avec **gestion des quotas, relances et modèles de secours** ;
3. **valider** le travail (critères, preuves, scripts déterministes, validation humaine) ;
4. **suivre** les runs depuis la CLI et, en option, depuis un serveur web local.

## 3. Utilisateurs et usages

- **Utilisateur principal** : un développeur seul qui possède un ou plusieurs abonnements
  (Claude, ChatGPT/Codex, Cursor…) et veut automatiser des tâches de code récurrentes sur
  ses projets, sur sa machine ou son VPS.
- Usages typiques :
  - « Implémente cette issue, lance les tests, fais valider par un autre modèle, puis
    demande-moi l'accord avant de pousser. »
  - Lancer un workflow le soir, être notifié sur mobile quand une validation est
    requise, répondre depuis le téléphone.
  - Voir d'un coup d'œil tous les runs en cours sur la machine, tous projets confondus.

## 4. Hors périmètre (v3)

- Un worktree ou un conteneur imposé à chaque run (l'isolation reste un choix du workflow).
- Un service hébergé (SaaS), le multi-utilisateur, la facturation.
- L'appel direct des API des modèles comme mode principal (possible via un harnais, pas
  la cible).
- La réutilisation de jetons d'abonnement en dehors des CLI et SDK officiels (interdit
  par certains fournisseurs, risque de suspension de compte).
- Une application desktop ou mobile native (voir module M12).

## 5. Principes

- **Le code est le workflow.** Pas de DSL : TypeScript, des fonctions, des types.
- **Le moteur n'est pas notre produit.** Durabilité, reprise, relances et stockage sont
  délégués à l'outil choisi ; aio n'ajoute que ce qui manque.
- **Les harnais sont des boîtes noires officielles.** aio ne lit ni ne stocke jamais les
  jetons ; chaque CLI gère sa connexion.
- **La vérification est un citoyen de première classe**, pas une option.
- **CLI d'abord, serveur en option.** Tout fonctionne sans serveur web.
- **Une seule source de vérité** : le stockage du moteur. CLI et web n'en sont que des vues.

## 6. Choix techniques

### 6.1 Langage — ✅ TypeScript

- Les SDK des agents (Claude Agent SDK, Codex SDK) sont d'abord en TypeScript.
- Node 24 et Bun exécutent le `.ts` sans étape de build.

### 6.2 Moteur — ✅ Inngest auto-hébergé (SQLite), sous réserve du spike S1

Contraintes retenues : pas de base de données au-delà de SQLite, syntaxe la plus simple
possible, démon local dès le MVP.

| Candidat | Verdict |
|---|---|
| **Inngest** | ✅ Retenu. `inngest start` est un binaire unique, SQLite par défaut, avec interface des runs intégrée (port 8288) et passerelle pour workers (port 8289). Syntaxe en code libre (`step.run`, `step.waitForEvent`, `step.sleepUntil`). |
| Mastra | Écarté : plus verbeux (schémas d'entrée et de sortie obligatoires pour chaque étape, chaînage `.then().commit()`), framework plus enveloppant. |
| DBOS | Écarté : Postgres requis en TypeScript. |
| Temporal | Écarté : trop lourd pour un usage local. |

Conséquences acceptées :

- le serveur Inngest **fait partie du démon** : il exécute les runs, il n'est pas seulement
  là pour les afficher. L'interface web est donc fournie d'office, et l'utilisateur peut
  simplement ne pas l'ouvrir ;
- la visualisation est une **timeline** des étapes (pas de graphe dessiné à l'avance) ;
- l'interface Inngest n'est pas personnalisable : une interface aio dédiée reste possible
  plus tard via l'API du serveur ;
- le support d'Inngest ne couvre pas les instances auto-hébergées.

🔬 **Spike S1 (Inngest)** à réussir avant la construction :

1. un workflow `.ts` « implémenter → tests → valider → approbation humaine » tourne avec
   `claude -p` (ou le Claude Agent SDK) et `codex exec` (ou le Codex SDK), sans clé d'API ;
2. une session d'agent de 30 minutes ou plus dans un `step.run` ne dépasse aucun délai
   maximal (worker en mode Connect) ;
3. un `kill -9` du serveur et du worker en cours de run, puis un redémarrage : le run
   reprend-il, et qu'est-ce qui est rejoué ? (La doc indique des sauvegardes périodiques
   de la file dans SQLite ; un guide tiers parle de perte au redémarrage sans
   Postgres/Redis : à trancher.)
4. un seul worker peut charger les workflows de plusieurs projets, et l'interface les
   distingue ;
5. les événements d'une session d'agent (outils appelés, fichiers modifiés) sont
   lisibles dans les logs du run ;
6. `step.waitForEvent` reçoit une approbation envoyée depuis la CLI.

Plan B si le point 3 échoue : Inngest avec Postgres et Redis en option pour qui veut la
durabilité forte, ou retour au moteur maison avec un journal SQLite.

**Résultat de S1 (22 décembre 2026, voir `spikes/s1-inngest/RESULTS.md`)** : les 6 critères
sont remplis, à condition d'ajouter un **Redis local persistant**. Sans lui, les runs en
cours sont perdus à chaque redémarrage du serveur, même après un arrêt propre.
✅ Décision : le démon aio lance et arrête lui-même un `redis-server` local (AOF activé,
données dans le dossier de données d'aio, écoute sur 127.0.0.1 uniquement). La contrainte
« SQLite au maximum » est assouplie pour ce seul composant, sans administration
supplémentaire pour l'utilisateur.

### 6.3 Architecture cible

```
aio daemon (service utilisateur)
├── redis-server          file et état des runs, persistant (AOF), 127.0.0.1 uniquement
├── inngest start         serveur, historique SQLite (~/.local/share/aio), interface :8288
└── worker aio (Node)     connecté via Connect (:8289), charge .aio/workflows/*.ts
                          des projets enregistrés ; contient la couche harnais et quotas
aio (CLI)                 envoie des événements (lancer, approuver, annuler), lit l'état
                          et les logs via l'API du serveur, affiche la vue terminal
```

Exemple de workflow visé :

```ts
import { workflow, agent, script, validate } from "@jeansordes/aio"

export default workflow("implement-issue", async ({ input, step }) => {
  for (let i = 0; i < 5; i++) {
    await step.run(`implement-${i}`, () => agent("mid", `Implémente : ${input.task}`))
    const tests = await step.run(`tests-${i}`, () => script("npm", ["test"]))
    if (!tests.ok) continue
    const v = await step.run(`validate-${i}`, () => validate("low", input.criteria))
    if (v.allSatisfied) break
  }
  await step.waitForEvent("approval", { event: "aio/approved", timeout: "7d" })
  await step.run("push", () => script("git", ["push"]))
})
```

Quand tous les modèles d'un profil sont à court de quota, le workflow peut attendre
durablement la remise à zéro avec `step.sleepUntil`, sans tenir de processus ouvert.

## 7. Fonctionnalités par module

Priorité : **P0** = MVP, **P1** = juste après, **P2** = plus tard.

### M0 — Socle et distribution
- P0 Paquet `aio` exécutable avec `npx`, `bunx` ou une installation globale.
- P0 Configuration globale `~/.config/aio/` (harnais, profils, notifications), reprise du format v2 si possible.
- P0 Dossier projet `.aio/` : `workflows/*.ts`, données locales ignorées par Git.
- P1 `aio init` : crée `.aio/` avec un workflow d'exemple et les types pour l'éditeur.
- P1 Mise à jour (reprise de `aio update`).

### M1 — Définition des workflows
- P0 Un fichier `.ts` = un workflow, exporté par défaut, avec nom, description et entrées typées.
- P0 Briques fournies par aio : `agent` (une session de harnais), `script` (commande sans
  shell), `approve` / `ask` (humain), `validate` (critères avec preuves).
- P0 Sorties typées par schéma entre les étapes.
- P0 Boucles bornées (ex. « corriger jusqu'à ce que les tests passent, 5 fois maximum »).
- P1 Parallélisme et branches conditionnelles.
- P1 Sous-workflows réutilisables, bibliothèque de modèles (dont l'ancien mode **Goal**).
- P2 Paquets de workflows partageables (npm).

### M2 — Exécution (délégué au moteur)
- P0 Persistance de chaque étape, reprise après interruption sans relancer les étapes terminées.
- P0 Relances par étape, délais maximaux, annulation propre (arrêt du groupe de processus).
- P0 Plafond d'invocations ou de coût par run.
- P0 Passage d'information à l'agent repris : « une tentative a été interrompue, inspecte
  l'état réel du projet » (reprise de la logique v2).
- P0 Démon local (`aio daemon start|stop|status`) qui exécute les runs en arrière-plan ;
  installable comme service utilisateur (systemd, launchd).
- P0 Plusieurs runs en parallèle, avec une limite globale configurable.
- P1 Attentes longues (« reprendre demain à 9 h »), notamment l'attente d'une remise à
  zéro de quota (`step.sleepUntil`).
- P2 Déclencheurs (cron, webhook, issue GitHub).

### M3 — Harnais
- P0 Interface commune : lancer une session, recevoir le flux d'événements, obtenir un
  résultat structuré, arrêter.
- P0 Claude Code (`claude -p` ou Claude Agent SDK), Codex (`codex exec` ou Codex SDK).
- P1 Cursor (`cursor-agent`), Gemini CLI, harnais personnalisé (reprise du format v2).
- P0 Authentification laissée à chaque CLI ; diagnostic clair si une CLI n'est pas connectée.
- P1 Choix par étape des outils autorisés et du mode lecture seule (selon ce que la CLI permet).

### M4 — Profils, quotas et bascule
- P0 Profils nommés (`low`, `mid`, `high`…) = liste ordonnée de couples harnais/modèle.
- P0 Classification des échecs : quota épuisé, limite de débit, modèle indisponible, erreur inconnue.
- P0 Bascule vers l'entrée suivante sur échec reconnu ; pause sur échec inconnu.
- P1 Pause par harnais avec heure de reprise mémorisée quand la CLI la fournit.
- P1 Limite de sessions simultanées par abonnement.
- P2 Tableau de consommation par abonnement (quand les CLI exposent l'information).

### M5 — Validation
- P0 Validateur indépendant : agent séparé, sans droit de modification (dans la limite de la
  CLI), une preuve par critère, fin impossible tant qu'un critère n'est pas satisfait.
- P0 Scripts déterministes comme critères (tests, lint, build).
- P1 Validation croisée (implémentation par un fournisseur, revue par un autre).
- P2 Évaluations : rejouer des tâches passées pour comparer workflows et profils.

### M6 — Interaction humaine
- P0 `approve` / `ask` mettent le run en pause ; réponse depuis la CLI.
- P0 Pause manuelle avec consignes, puis reprise (reprise de la v2).
- P1 Réponse depuis le serveur web.
- P1 Notification avec lien direct vers la validation en attente.

### M7 — CLI
- P0 `aio run <workflow> [entrées]`, `aio ls` (workflows et runs), `aio status`,
  `aio logs <run>`, `aio resume`, `aio cancel`, `aio approve`.
- P0 Vue en direct dans le terminal (étape courante, sortie, événements).
- P1 Menu interactif (reprise de la v2) et inspection des étapes au clavier.

### M8 — Observabilité
- P0 Logs complets par run et par étape (entrées, sorties, événements des agents).
- P0 Profil, harnais, modèle demandé et raison de chaque bascule enregistrés.
- P1 Durées, nombre d'invocations, coût ou quota consommé quand c'est connu.
- P1 Rétention configurable.

### M9 — Visualisation web
- P0 Interface Inngest fournie par le démon : liste des runs de la machine, timeline des
  étapes, sorties, logs, relance et annulation. Rien n'oblige à l'ouvrir.
- P0 Écoute en local uniquement par défaut ; accès distant via Tailscale (pas d'exposition
  publique sans authentification).
- P1 `aio open <run>` ouvre le run dans l'interface.
- P2 Interface aio dédiée (graphe observé, validations humaines en un clic, vue mobile)
  au-dessus de l'API du serveur, si l'interface Inngest ne suffit plus.

### M10 — Notifications
- P0 Reprise de la v2 : ntfy, Discord, Pushover, webhook générique ; événements
  `paused`, `completed`, `started`, `resumed`.
- P1 Événement `approval_required` avec lien vers le serveur.

### M11 — Transition depuis aio v2
- P0 Les exemples v2 (implémentation + validation, scripts) réécrits en `.ts`.
- P0 Le mode Goal disponible comme modèle de workflow.
- P1 Guide de migration ; pas de conversion automatique du YAML (cohérent avec la v2).
- ✅ Même dépôt et même paquet `@jeansordes/aio`, publiés en 1.0. La v2 reste dans
  l'historique Git et sur npm.

### M12 — Futur
- P2 Application desktop (Tauri) et mobile (PWA) au-dessus de l'API du serveur.
- P2 Plusieurs machines (ex. ordinateur et VPS) dans une même vue.

## 8. Décisions ouvertes

Tranchées :

1. ✅ Moteur : Inngest auto-hébergé avec SQLite (sous réserve de S1).
2. ✅ Langage : TypeScript.
3. ✅ Modèle d'exécution : démon local dès le MVP.
4. ✅ Nom et dépôt : aio 1.0 dans le dépôt actuel.
5. ✅ Visualisation : interface Inngest pour le MVP, interface aio dédiée plus tard (P2).

6. ✅ Harnais : Claude Code et Codex via leurs SDK (Claude Agent SDK, Codex SDK), qui
   pilotent les CLI officielles et donc l'abonnement, avec des événements structurés.
   Les autres outils passent par un harnais CLI personnalisé.
7. ✅ Enregistrement des projets : découverte automatique au premier `aio` lancé dans un
   dossier contenant `.aio/` ; `aio project ls` et `aio project rm` pour gérer la liste.
8. ✅ Code v2 : conservé jusqu'à la 1.0 pour garder un outil fonctionnel pendant la transition.

## 9. Critères de réussite du MVP

- Un workflow `.ts` d'implémentation + tests + validation indépendante + approbation
  humaine tourne de bout en bout avec un abonnement Claude et un abonnement ChatGPT, sans clé d'API.
- Un quota épuisé déclenche la bascule vers le modèle de secours, et l'événement est visible.
- Un run interrompu (`kill -9`) reprend sans relancer les étapes terminées.
- Les runs de deux projets différents apparaissent dans la même vue du serveur.
- Fermer le terminal n'interrompt pas un run, et une approbation donnée plus tard depuis
  la CLI le fait reprendre.
- Écrire un nouveau workflow simple prend moins de 30 lignes de TypeScript.

## 10. Étapes proposées

1. Valider ce PRD et trancher les décisions du §8.
2. Spike S1 (et plan B si besoin).
3. MVP : M0, M1, M2, M3 (Claude Code et Codex), M4 P0, M5 P0, M6 P0, M7 P0, M8 P0.
4. Serveur de visualisation (M9), puis notifications avec lien (M10 P1).
5. Transition (M11) et publication.
