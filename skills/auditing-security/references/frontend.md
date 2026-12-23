# Failles côté navigateur

Exemples de code et parades détaillées : `developing-vue/references/security.md`,
`developing-javascript/references/security.md`, `developing-react/references/anti-patterns.md` et
`developing-react-native/references/security-and-storage.md`. Ici, seulement quoi chercher et
comment conclure.

## XSS

Usages dangereux à rechercher :

- `v-html`, `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  `document.write`, `srcdoc`, `DOMParser` suivi d'une insertion, `.html()` de jQuery ;
- `:href`, `:src`, `:action`, `:formaction` ou `window.open` avec une URL non filtrée
  (`javascript:`, `data:`) ;
- `eval`, `new Function`, `setTimeout` avec une chaîne ;
- `v-bind="objet"` ou `{...props}` d'un objet distant sur un élément natif : il peut apporter
  `innerHTML` ou un gestionnaire d'événement ;
- compilation d'un template à partir d'une donnée (`Vue.compile`, `template:`), `<component :is>`
  sans liste autorisée ;
- vues PHP : `<?= $x ?>` sans échappement, et donnée injectée dans un `<script>` sans `json_encode`
  adapté au contexte.

Pour chaque usage : d'où vient la valeur ? Contenu saisi par un autre utilisateur, stocké puis
affiché : XSS stocké. Paramètre d'URL : XSS réfléchi. Contenu d'un CMS interne ou fichier de
traduction : pas un attaquant, sauf si des tiers y écrivent.

Un assainissement compte s'il est fait par une bibliothèque reconnue (DOMPurify), avec une
configuration non affaiblie (`ADD_TAGS`, `ADD_ATTR`), et **après** la dernière transformation. Une
regex maison ne compte pas. En SSR, vérifier qu'il s'exécute aussi côté serveur.

## Données embarquées dans le HTML

- `useHead` ou `<Script>` avec `innerHTML`, JSON-LD : un `JSON.stringify` brut laisse passer
  `</script>`. Il faut échapper `<`.
- État hydraté (`useState`, `useAsyncData`, payload Nuxt, props d'un Client Component) : tout y est
  lisible. Un champ sensible non affiché fuit quand même.

## Redirections et navigation

`navigateTo(route.query.x, { external: true })`, `router.push`, `redirect()`, `location.href` avec un
paramètre. L'impact est réel si le flux transporte un code ou un token, ou si `javascript:` passe.
Piège : `startsWith('/')` accepte `//evil.example`, et `startsWith('https://site.fr')` accepte
`https://site.fr.evil.example`. Il faut comparer l'origine d'un `new URL()`.

## Messages entre fenêtres

- `addEventListener('message')` sans contrôle strict de `event.origin` (`includes`, `endsWith` ou
  regex non ancrée ne suffisent pas), quand le message déclenche une action.
- `postMessage(donnée sensible, '*')`.

## Session et stockage

- Token de session dans `localStorage` : c'est un amplificateur de XSS. P2 au plus, seul.
- Cookie de session posé en JS, donc sans `HttpOnly`, ou sans `Secure` ni `SameSite`.
- Token dans une URL, un log, un événement analytics ou un rapport d'erreur.
- Données personnelles envoyées à un tiers sans nécessité.

## Contrôle d'accès

Un garde de route ou un `v-if` n'est qu'une aide à l'affichage : son absence n'est pas une faille si
l'API vérifie. Le finding existe quand la donnée protégée est déjà envoyée au client, ou quand l'API
visible dans le dépôt ne contrôle rien. Sinon : « À vérifier » auprès du back.

## Divers

- Fusion profonde d'un objet distant (`merge` maison, `lodash` ancien) : pollution de prototype, si
  un usage exploitable est montré.
- Mutation déclenchée par un simple `GET`, ou cookie de session sans protection CSRF.
