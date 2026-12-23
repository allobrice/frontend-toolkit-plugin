# Failles côté serveur (Nuxt, Next.js, Node)

Next.js est détaillé dans `developing-with-nextjs/references/security.md` (Server Functions, DAL,
`'use cache'`, `proxy.ts`). À lire avant d'auditer un projet App Router.

## Contrôle d'accès, la première cause

Lister **tous** les points d'entrée et les comparer entre eux : celui qui n'a pas le contrôle de ses
voisins est le meilleur suspect.

- Nuxt : `server/api/**`, `server/routes/**`, `server/middleware/**`. Un middleware de page
  (`app/middleware`) ne protège **aucune** route d'API.
- Next.js : `route.ts`, fichiers `'use server'`. Le contrôle fait par la page ou par `proxy.ts` ne
  protège pas une action, appelable directement.

Deux questions par point d'entrée : qui est l'appelant, vérifié côté serveur ? A-t-il un droit sur
**cette** ressource ? Un identifiant de requête utilisé sans comparer le propriétaire est une IDOR.
Un rôle ou un `userId` lu dans le corps de la requête est contrôlé par l'attaquant.

## Entrées

`readBody`, `getQuery`, `getRouterParam`, en-têtes, `formData()`, `params`, `searchParams`. Un type
TypeScript n'est pas une validation : `readBody<User>(event)` ne vérifie rien. L'absence de schéma
n'est un finding que si la valeur atteint un usage dangereux :

- **SQL/NoSQL** : requête concaténée, `$queryRawUnsafe`, `sql.raw`, objet de requête entier passé en
  filtre ;
- **affectation en masse** : `update({ data: body })`, qui permet d'écrire `role` ou `isAdmin` ;
- **commande** : `exec` ou `spawn` avec `shell: true` ; argument commençant par `-` ;
- **fichier** : `readFile`, `sendFile` ou `join(base, x)` sans vérifier le chemin résolu ;
- **template** compilé depuis une donnée.

## SSRF

`$fetch`, `fetch`, `proxyRequest`, proxy d'images, aperçu de lien, webhook dont l'attaquant choisit
**l'hôte ou le protocole**. Ne contrôler que le chemin suffit rarement, sauf si `..` ou `@` permet de
changer de cible. Une liste autorisée se compare sur `new URL(x).hostname`, et les redirections
suivies la contournent. Vérifier aussi `image.remotePatterns` ou `image.domains` trop larges.

## Fuite de données

- Retour de l'enregistrement complet au lieu d'un objet réduit.
- Erreur technique (stack, SQL) renvoyée au client.
- `runtimeConfig` privé copié dans une réponse, un `useState` ou le payload.
- **État partagé entre requêtes SSR** : `ref()` ou store au niveau module, qui sert les données d'un
  utilisateur à un autre.
- **Cache partagé** d'une réponse personnalisée : `defineCachedEventHandler`, `routeRules` (`swr`,
  `isr`) ou `Cache-Control: public` sans varier selon l'utilisateur.

## Session, crypto, configuration

- JWT décodé sans vérifier la signature (`jwtDecode`, `decode`), algorithme non fixé, expiration
  absente.
- `Math.random()` pour un token ou un code ; MD5 ou SHA-1 pour un mot de passe.
- Comparaison de signature de webhook absente, ou faite sur le corps déjà parsé.
- CORS qui reflète l'origine reçue **avec** `credentials: true`.
- TLS désactivé (`rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED=0`) hors développement.
- Route de debug ou de test accessible en production.
- En-têtes de sécurité manquants : un seul P3 groupé, après avoir vérifié qu'ils ne sont pas posés
  par le proxy ou le CDN (souvent invisible dans le dépôt).

## Appels à un modèle d'IA

Le contenu d'un utilisateur dans un prompt n'est pas une faille en soi. Il le devient si la sortie du
modèle est insérée en HTML, exécutée, ou déclenche un outil avec des droits que l'utilisateur n'a pas.
