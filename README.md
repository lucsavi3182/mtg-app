# Comptoir Magic

App de téléphone pour évaluer une carte sur Cardmarket, enregistrer achats et ventes, et suivre le stock.
Elle lit les rapports du dépôt privé `mtg-tracker-bot` (branche `reports`) et lui envoie les mouvements.

- `index.html` : les trois écrans
- `style.css` : le style (couleurs par rôle en haut du fichier, thème clair et sombre)
- `app.js` : la logique. Les frais en tête de fichier doivent rester identiques à `mtgbot/economie.py`.

Le jeton GitHub reste dans le navigateur. Droits nécessaires, sur `mtg-tracker-bot` seulement : Contents en lecture, Actions en lecture et écriture.

Après une modification, augmentez le `?v=` de `style.css` et `app.js` dans `index.html`, sinon les téléphones gardent l'ancienne version quelques minutes.
