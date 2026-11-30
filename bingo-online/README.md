# 🎯 Bingo Online

A two-player online Bingo game, played in the browser. One player creates a room, shares a 5-letter code (or link), and a friend joins from their own device. No accounts, no database, and **no npm packages**: just Node.js.

## Quick start

Requires Node.js 18 or newer.

```bash
cd bingo-online
node server.js        # or: npm start
```

Open http://localhost:3000. Two browser tabs on the same computer are enough to try it. Other devices on the same Wi-Fi can use the `http://<your-ip>:3000` address printed in the terminal.

Run the automated test (starts its own server and plays full games):

```bash
npm test
```

## Playing over the internet

Your friend must be able to reach your server. Pick one:

**1. Quick tunnel (no deployment, good for testing).** With the server running locally:
```bash
npx cloudflared tunnel --url http://localhost:3000
# or: npx localtunnel --port 3000
# or: ngrok http 3000
```
Send the printed `https://…` link to your friend. It works only while your computer and the tunnel are running.

**2. Free hosting (always on).** Any host that runs Node works, for example Render, Railway or Fly.io. Push this folder to GitHub and create a *Web Service*:
- Build command: *(none)*
- Start command: `npm start`
- The host sets `PORT` automatically; the server reads it.

Free tiers may sleep when idle, and rooms live in memory, so a restart ends active games.

## How to play

1. Player 1 enters a name and taps **Create a room**, then shares the code or **Copy invite link**.
2. Player 2 opens the link (or types the code) and taps **Join room**.
3. Each player arranges the numbers **1–25** on their own 5×5 board: tap squares to place 1, 2, 3… in order, or tap **Randomize**. Press **I'm ready!**
4. Players take turns tapping a number on their own board. That number is marked on **both** boards.
5. Every complete row, column or diagonal counts as a **line** (12 are possible). Each line lights up a letter of B-I-N-G-O.
6. The first player with **5 lines** wins. If one call gives both players their 5th line at the same moment, the game is a draw.
7. Afterwards, both players can tap **Rematch** (the starting player alternates).

Refreshing the page or losing connection is safe: the browser remembers your seat and reconnects automatically.

## Project structure

```
bingo-online/
├── server.js          Game server: rooms, rules, live updates, static files
├── package.json       Scripts only (no dependencies)
├── public/
│   ├── index.html     Page layout: home, lobby, setup, game, result screens
│   ├── style.css      Styling and animations
│   └── app.js         Browser client: rendering and server communication
├── test/
│   └── simulate.js    End-to-end test with two simulated players
└── README.md
```

## How it works

- **Real-time:** each browser opens a Server-Sent Events stream (`GET /api/events`) and receives its full game state whenever anything changes. SSE works through ordinary HTTP hosting and proxies, and the browser reconnects automatically.
- **Actions:** the client sends JSON `POST /api/<action>` requests: `create`, `join`, `ready`, `unready`, `pick`, `rematch`, `leave`.
- **Server is the referee:** it checks whose turn it is, rejects repeated or invalid numbers, counts lines and decides the winner, so a modified client cannot cheat. Your opponent's board is never sent to you until the game ends.
- **Identity:** joining returns a random secret token, kept in the browser's `localStorage`, that identifies your seat in the room.
- **Housekeeping:** idle rooms with nobody connected are deleted after 30 minutes; there is a cap of 2000 rooms and 10 KB per request.

## Configuration

| Variable | Default   | Meaning                  |
|----------|-----------|--------------------------|
| `PORT`   | `3000`    | Port to listen on        |
| `HOST`   | `0.0.0.0` | Interface to bind        |

Game constants (board size, lines needed to win, timeouts) are at the top of `server.js`.

## Ideas to extend it

- Chat or quick emoji reactions
- A turn timer that auto-picks a number
- Spectators, or more than two players per room
- Saving results (add a database and player accounts)
- Sounds and a PWA manifest so it can be installed on a phone
