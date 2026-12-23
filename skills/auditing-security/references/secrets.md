# Secrets

Le scan rend des candidats masqués : `rule`, `confidence`, `test` (fichier de test), `doc`
(documentation ou modèle), `commit` (historique), `occurrences` et `lines` (répétitions regroupées).

## Juger un candidat

On lit le contexte de la ligne, sans jamais recopier la valeur :

- **Est-ce un vrai secret ?** Un identifiant public, un hash de contenu, une clé de composant Figma,
  un nom de champ ou une valeur d'exemple n'en sont pas.
- **Donne-t-il un accès ?** Vers quel service, quel environnement, avec quels droits ?
- **Qui peut le lire ?** Tout le dépôt, ou aussi le navigateur (code client, `public/`, variable
  publique, source map) ?

`confidence` décrit la reconnaissance du format, pas la gravité. `test` et `doc` baissent la
probabilité, sans l'annuler : une vraie clé copiée dans une fixture reste une fuite.

| Situation | Sévérité |
|---|---|
| Accès à la production ou à des données réelles, ou secret envoyé au navigateur | P0 |
| Accès à un environnement interne, à la préproduction ou à un service tiers | P1 |
| Clé de test, compte de développement, base locale partagée | P2 |
| Mot de passe factice de fixture, base locale de `docker-compose` | rien |

Un environnement indéterminé donne un P1 et la question à poser.

## Publics par conception

Pas des fuites, sauf droits excessifs : clé Stripe `pk_`, config web Firebase, clé `anon` ou
`publishable` Supabase (si les règles RLS sont actives), DSN Sentry, identifiants GA, Matomo ou GTM,
client id OAuth, clé Google Maps **restreinte par domaine et par API**. La restriction ne se voit
pas dans le code : c'est un point « À vérifier ».

À l'inverse, une clé `service_role` Supabase ou un compte de service Google côté client est un P0.

## Variables d'environnement

- `NUXT_PUBLIC_*`, `runtimeConfig.public`, `NEXT_PUBLIC_*`, `VITE_*`, `EXPO_PUBLIC_*` finissent dans
  le bundle. Un secret y est public.
- Toute `process.env` lue par du code client puis inlinée par le bundler (`define`, `env` de
  `next.config`) l'est aussi.
- `.env` doit être ignoré par git ; seul un `.env.example` sans valeur réelle est commité.

## Remédiation, dans cet ordre

1. **Révoquer ou faire tourner** le secret. C'est la seule étape qui ferme la fuite : l'historique,
   les forks, les clones et les caches CI le gardent.
2. Vérifier les journaux d'accès du service depuis la date du commit.
3. Déplacer la valeur vers un gestionnaire de secrets ou une variable de CI.
4. Empêcher la récidive : hook gitleaks, protection de push GitHub.
5. Réécrire l'historique seulement si nécessaire, après l'étape 1 et avec l'accord de l'équipe.

L'audit ne fait aucune de ces actions lui-même.
