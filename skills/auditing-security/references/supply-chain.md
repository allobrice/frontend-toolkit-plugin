# Dépendances, scripts tiers et CI

## Dépendances

`npm audit`, `pnpm audit` et équivalents envoient la liste des paquets au registre : on demande
l'accord avant de les lancer. Sans accord, on ne cite pas de CVE de mémoire, on le note en
Couverture.

Une vulnérabilité connue n'est un finding que si le code atteint la fonction touchée, dans une
dépendance embarquée ou exécutée en production. Une dépendance de build seule descend d'un cran.

À repérer sans réseau :

- source `git+`, `http:` ou tarball sans empreinte ; lockfile absent ou ignoré par la CI
  (`npm install` au lieu de `npm ci`) ;
- paquet au nom proche d'un paquet connu, ajouté par le diff ;
- `postinstall` ajouté par le diff ; paquet interne sans scope (confusion de dépendances) ;
- `.npmrc` avec un token en clair ou `strict-ssl=false`.

## Scripts tiers dans la page

- `<script src>` d'un CDN sans version fixée ni `integrity` : le tiers exécute ce qu'il veut dans la
  page. Priorité aux pages de connexion et de paiement.
- Domaine de script abandonné ou non maîtrisé.

## GitHub Actions

Détails et parades : `setting-up-cicd/references/security-supply-chain.md`. Exploitable quand un
externe peut déclencher le workflow :

- `pull_request_target` ou `workflow_run` qui récupère puis exécute le code de la PR ;
- `${{ github.event.*.title }}`, `.body` ou `head_ref` interpolé dans un `run:` ;
- `permissions` larges ou secrets disponibles dans un tel job ;
- action tierce référencée par tag plutôt que par SHA : P2, P1 si elle reçoit un secret ;
- secret affiché dans les logs ou placé dans un artefact.

Sur un dépôt privé, l'attaquant est un membre avec droit d'écriture : la sévérité baisse d'autant.

## Docker

Secret passé par `ARG` ou `ENV` (il reste dans l'image), `COPY . .` sans `.dockerignore` excluant
`.env` et `.git`. Le reste relève de `auditing-architecture`.
