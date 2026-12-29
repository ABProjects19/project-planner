# Project Planner

Une application de suivi de projets pour Windows, qui réunit au même endroit le planning, les tâches, les notes et les documents de chaque projet.

Elle fonctionne entièrement sur votre PC : pas de compte, pas d'installation, et aucune donnée envoyée sur Internet.

![Planning d'un projet](captures/planning.png)

## Télécharger et lancer

1. Téléchargez **`project-planner.zip`** depuis la [dernière version](../../releases/latest).
2. Clic droit sur le fichier, puis **Extraire tout**. Ne lancez pas l'application depuis l'intérieur du zip.
3. Ouvrez le dossier `project-planner` et double-cliquez sur **`lancer.bat`**. L'application s'ouvre dans votre navigateur.

Gardez la fenêtre noire ouverte pendant l'utilisation : la fermer arrête l'application.

> **N'utilisez pas le bouton vert « Code > Download ZIP »** : il fournit le code sans Python, nécessaire au fonctionnement.

**Windows affiche une alerte ?** C'est courant pour un programme téléchargé et non signé. Cliquez sur « Informations complémentaires », puis « Exécuter quand même ». Sur un PC d'entreprise, le lancement peut être bloqué par la politique informatique.

**Configuration requise :** Windows 10 ou 11, 64 bits, avec un navigateur récent.

## Ce que l'application permet

- **Planifier** : une frise par projet, avec des blocs et des sous-blocs à glisser et à étirer. Les week-ends et les jours fériés français sont signalés.
- **Documenter** : chaque bloc a son journal daté (texte et tableaux), ses tâches et ses fichiers.
- **Suivre** : avancement, tâches en retard et prochaines échéances, avec une vue « À faire » pour tous les projets.
- **Voir l'ensemble** : tous les projets sur une seule frise, avec les semaines les plus chargées.
- **Gagner du temps** : des templates placent les blocs d'un nouveau projet entre sa date de début et son échéance.
- **Retrouver** : la recherche couvre les notes, les tâches et le texte des fichiers Word, Excel, PowerPoint et PDF (sauf PDF scannés ou protégés).

Les types de blocs fournis au départ sont généralistes (réalisation, réunion, tests, suivi, livrable). Vous pouvez les modifier et créer les vôtres dans la Bibliothèque.

| Tous les projets | Un bloc et son journal |
|---|---|
| ![Vue Ensemble](captures/ensemble.png) | ![Page d'un bloc](captures/bloc.png) |

## Vos données

Tout est enregistré dans le dossier `data`, créé au premier lancement à côté de `lancer.bat`.

- **Sauvegarder** : fermez l'application, puis copiez le dossier `data`. L'application copie aussi sa base à chaque lancement, mais sans les fichiers joints.
- **Mettre à jour** : fermez l'application, extrayez la nouvelle version dans un autre dossier, puis copiez-y votre dossier `data`. Gardez l'ancien dossier jusqu'à avoir vérifié que tout est là.
- **Changer de PC** : copiez le dossier `project-planner` complet.

L'application n'a pas de mot de passe : toute personne qui accède à votre session Windows peut ouvrir vos données.

## Pour les développeurs

Le serveur est écrit en Python avec la seule bibliothèque standard, et les données sont dans une base SQLite. L'interface est en HTML, CSS et JavaScript, sans étape de build. Le serveur n'écoute que sur `127.0.0.1`.

Pour lancer depuis le code source, exécutez d'abord `outils/telecharger-python.bat`, qui récupère Python 3.13 portable, puis `lancer.bat`. Avec un Python 3.13 déjà installé, `lancer.bat` suffit.

## Licence

[MIT](LICENSE). L'éditeur de texte [Jodit](https://xdsoft.net/jodit/) (MIT) et Python (licence PSF) gardent leur propre licence, fournie avec leurs fichiers.
