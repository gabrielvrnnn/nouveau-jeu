# 🕳️ Bouche-Trou

Le jeu de phrases à trous entre potes, en temps réel, sur téléphone.

1. Une phrase à trous s'affiche, par exemple *« Le pire truc à crier pendant l'amour : ___ »*.
2. Tout le monde a **60 secondes** pour la compléter avec la pire connerie possible.
3. Les réponses défilent **une par une**, anonymes, sur tous les écrans en même temps. Chacun a **7 secondes** pour voter **🔥 Excellent / 😐 Bof / 💩 Nul** (pas de vote sur sa propre phrase).
4. Barème : **🔥 +100**, **😐 0**, **💩 −50**. **BANGER** (+200) quand tout le monde met 🔥. La dernière manche compte **double**.
5. À la fin de la manche, on découvre qui a écrit quoi et le classement. L'hôte lance la manche suivante quand tout le monde est prêt.
6. Fin de partie : **best-of** des meilleures phrases (et le flop 💩 de la soirée), puis le podium.

De 3 à 12 joueurs. Modes : **Trash 🔥**, **Mix 🎲** ou **Tranquille 😇**. Parties de 3, 5 ou 10 manches.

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
