# Réfuter avant de rapporter

Pour chaque finding, on relit le code en cherchant ce qui le rend faux.

## Questions

1. La valeur vient-elle vraiment d'un attaquant ? Constante, configuration, variable d'environnement
   et énumération n'en viennent pas.
2. Un appelant, un middleware, un schéma ou le framework la neutralise-t-il ?
3. Ce code est-il atteint en production ? Test, story, script manuel et code mort : non.
4. L'attaquant gagne-t-il quelque chose qu'il n'avait pas ? S'attaquer soi-même n'est pas une faille.
5. En revue de diff : la faille est-elle introduite ou rendue exploitable par le changement ?

## Ne pas signaler

- `{{ x }}` en Vue et `{x}` en JSX : échappés par défaut.
- `v-html` ou `innerHTML` d'une constante, d'un SVG importé ou d'une traduction versionnée.
- L'absence de contrôle d'accès ou de validation **dans le seul code client**.
- Un déni de service théorique, une limite de débit absente (sauf envoi de SMS ou d'e-mails,
  connexion, code à usage unique), une expression régulière lente sans entrée distante.
- `Math.random()` pour un identifiant d'affichage, MD5 pour une clé de cache.
- Une requête dont l'attaquant ne contrôle que le chemin, sur un hôte fixe, sans traversée.
- Un UUID « devinable », un `target="_blank"` sans `rel` (couvert par les navigateurs actuels).
- Un manque de journalisation, une bonne pratique absente sans scénario d'attaque.
- Une clé publique par conception (`references/secrets.md`).

## Ne pas écarter trop vite

- « C'est un outil interne » : un compte interne compromis reste un attaquant réaliste.
- « Le front valide » : seul le serveur compte.
- « C'est assaini » : vérifier la fonction appelée, sa configuration et l'ordre des opérations.
- « Un commentaire dit que c'est sûr » : le vérifier dans le code.
- « Il faut être connecté » : l'inscription est souvent libre. C'est une condition, pas une réfutation.

En cas de doute après lecture : « À vérifier », avec la question précise. Pas de P0 ni de P1.
