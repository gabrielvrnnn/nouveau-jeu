# 🕳️ Bouche-Trou

Le jeu de phrases à trous entre potes, en temps réel, sur téléphone.

1. Une phrase à trous s'affiche, par exemple *« Le pire truc à crier pendant l'amour : ___ »*.
2. Tout le monde a **60 secondes** pour la compléter avec la pire connerie possible.
3. Les réponses s'affichent de façon anonyme et chacun a **20 secondes** pour voter pour la plus drôle (on ne peut pas voter pour soi).
4. **+100 points par vote**, **+200 points de bonus** si tout le monde a voté pour la même réponse, et **points doublés** à la dernière manche.

De 3 à 10 joueurs. Modes : **Trash 🔥**, **Mix 🎲** ou **Tranquille 😇**. Parties de 3, 5 ou 10 manches.

## Jouer en local

```bash
npm install
npm start
```

Ouvre ensuite http://localhost:3000. Pour tester seul, ouvre 3 onglets : chaque onglet compte comme un joueur.

## Mettre en ligne (gratuit) avec Render

1. Crée un compte sur https://render.com en te connectant avec GitHub.
2. Clique sur **New → Blueprint** et choisis ce dépôt. Render lit `render.yaml` tout seul.
3. Attends la fin du déploiement (environ 2 minutes), puis partage l'adresse `https://bouche-trou-xxxx.onrender.com` à tes potes.

> Avec l'offre gratuite, le serveur s'endort après environ 15 minutes sans joueur. La première ouverture prend alors 30 à 50 secondes, puis tout est fluide.

## Ajouter des phrases

Tout est dans `prompts.json` :
- `___` marque un trou (une phrase peut en avoir plusieurs) ;
- `{joueur}` est remplacé par le pseudo d'un joueur au hasard.

## Structure

| Fichier | Rôle |
|---|---|
| `server.js` | Serveur Node.js + Socket.IO : salles, chrono, votes et scores |
| `prompts.json` | La banque de phrases |
| `public/` | L'interface du jeu (HTML, CSS, JS) |
