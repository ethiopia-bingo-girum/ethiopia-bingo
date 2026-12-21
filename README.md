# Girum Bingo — Telegram Mini App

A real-multiplayer 75-ball bingo game in the style of the Telegram bingo
games, built to play with a group of friends inside Telegram.

**Fake demo points only.** There is no deposit, no withdrawal, and no
real-money payout anywhere in this code. Everyone starts with 1,000 demo
points and can take a free top-up when their balance gets low.

## How the game works

- Three stake rooms, like the example: **Play 10 № 1**, **Play 10 № 2**,
  **Play 20 № 3** (stakes are demo points).
- Real players who open the Mini App join the same room, then each player
  chooses a **board number from 1 to 600** (scrollable picker, type-a-number
  jump, or Random board, with a card preview before confirming). Board N
  always has the same fixed 75-ball card (B 1–15, I 16–30, N 31–45,
  G 46–60, O 61–75, FREE centre), and only one player can hold each board
  per game — taken boards are greyed out and the server rejects races.
  A player may play **two boards** in the same game ("Add second board");
  each board costs one stake, both cards are shown stacked in the side
  column, and either board can win. Removing the second board before the
  start refunds its stake.
- Once at least `MIN_PLAYERS` (default 2) players are in the room, a
  visible **30-second board-choosing countdown** runs (server-synced, so
  everyone sees the same seconds); latecomers can still choose boards
  during it. The countdown never loops: once everyone present has
  confirmed board(s) it shortens to 5 seconds, and when it ends the
  game starts — present players who never chose are auto-assigned one
  random free board (one stake). Only with fewer than `MIN_PLAYERS`
  present does the room simply wait, with no countdown. Players who arrive
  during a game are queued for the next one and choose their board(s)
  while they wait.
- After a winner, the result shows for **5 seconds**, then everyone
  still in the room is carried into the next round automatically: a
  fresh stake is deducted, board choosing opens with the 30-second
  countdown, and nobody has to rejoin. A player who cannot afford the
  next stake sits out with a clear message (free top-up, then rejoin);
  a lone player waits with their chosen board(s) until someone else
  enters. Your card(s) sit in the side column under Current Call,
  next to the 1–75 board.
- A recorded voice calls each number by name — **in Amharic by default**
  (e.g. "ኤን ሠላሳ ዘጠኝ" for N-39; the winning "Bingo!" stays in English).
  Tap the **🗣 አማ / EN** toggle to switch the calling voice to English;
  the choice is remembered. The Sound toggle mutes it.
- The server calls numbers for everybody at the same time. The 1–75 board,
  Current Call ball, recent balls, Game ID / Derash (prize pot) / Players /
  Stake / Called stats, players list, and Amharic waiting message all update
  live.
- **Manual mode (default):** tap your numbers yourself when they are
  called, then press the big **BINGO!** button when you complete a line.
  **Automatic mode:** your cards mark themselves and BINGO is claimed
  automatically the moment a line completes (switching to Automatic
  mid-game marks and claims at once). Switch any time with the
  Manual/Automatic switch, the Auto toggle, or the green Automatic button.
- Complete a full line (row, column, or diagonal) on either board. The server checks your card, the called numbers, and
  your marks before paying the pot of demo points to the winner. The
  winner announcement shows the winner's name and board number.
- Leaving before the game starts refunds your stake. Leaving mid-game
  forfeits it to the pot. If all 75 numbers are called with no bingo,
  stakes are refunded.
- Bottom tabs: **Game**, **History**, **Wallet** (demo balance + free
  top-up), **Profile** (stats + how to play). Balances and history are
  saved on the server between visits.

## Run it locally

Requirements: Node.js 18 or newer. There are **no npm dependencies**.

```bash
cd girum-bingo-telegram
npm start
# open http://localhost:3000
```

Outside Telegram the app asks for a name and plays as a guest, which is
handy for testing: open the page in two browser windows (or one normal +
one private window), join the same room in both, and you will see the same
game from two players' sides.

To test alone, allow a game to start with one player:

```bash
MIN_PLAYERS=1 COUNTDOWN_SECONDS=3 CALL_INTERVAL_MS=2000 npm start
```

Run the automated tests (game logic, rooms/balances, and a live
two-player HTTP + SSE flow):

```bash
npm test
```

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on (hosts usually set this for you) |
| `HOST` | `0.0.0.0` | Interface to bind |
| `DATA_FILE` | `./data/db.json` | Where balances/history are stored |
| `MIN_PLAYERS` | `2` | Players needed before the countdown starts (`1` = solo testing) |
| `COUNTDOWN_SECONDS` | `30` | Visible board-choosing countdown once enough players are in the room |
| `READY_COUNTDOWN_SECONDS` | `5` | Shortened countdown once everyone present has confirmed board(s) |
| `CALL_INTERVAL_MS` | `4000` | Milliseconds between called numbers |
| `RESET_SECONDS` | `5` | Winner display before next round's board choosing opens |

See `.env.example`. Note: the server does not read a `.env` file itself —
set these in your host's environment settings, or pass them on the command
line as shown above.

## Put it in Telegram

Telegram Mini Apps must be served from a **public HTTPS address**. Two
steps: (1) deploy this server somewhere with HTTPS, (2) create a bot with
BotFather and point its button at your address.

### 1. Deploy to a public HTTPS host

Any host that runs a Node.js app works. Examples:

- **Render / Railway / Fly.io:** create a new web service from this folder,
  build command: *(none needed)*, start command: `npm start`. They give you
  an HTTPS address like `https://girum-bingo.onrender.com`.
- **Your own VPS:** run `npm start` behind a reverse proxy that provides
  HTTPS, e.g. Caddy (`reverse_proxy localhost:3000`) or nginx + Let's
  Encrypt. Make sure the proxy does not buffer responses, or live updates
  (Server-Sent Events) will stall — the server already sends
  `X-Accel-Buffering: no` for nginx.

Important hosting notes:

- **Persistent storage:** balances/history live in `DATA_FILE`
  (`data/db.json`). On hosts with an ephemeral filesystem, attach a
  persistent disk/volume and set `DATA_FILE` to a path on it, otherwise
  balances reset on every deploy/restart.
- **Run one instance.** Room state is kept in memory, so run a single
  server process (no horizontal scaling) for a group-sized game.
- Back up `db.json` occasionally if you care about long-term balances.

### 2. Create the bot with BotFather

1. In Telegram, open **@BotFather** and send `/newbot`.
2. Name: `Girum Bingo`
3. Username: something unique ending in `bot`, e.g. `girum_bingo_bot`
   (if it is taken, BotFather will ask for another).
4. BotFather replies with a **bot token**. Keep it secret — never post it
   in a chat or commit it to code. This app does not need the token to run
   (see the security note below for when you would add it).
5. Send `/setmenubutton` to BotFather, choose your bot, and when asked:
   - **URL:** your HTTPS address from step 1, e.g.
     `https://girum-bingo.onrender.com`
   - **Button text:** `Play Game`
6. Optional polish: `/setdescription`, `/setabouttext`, and `/setuserpic`
   to give the bot a description and picture.
7. Open your bot (`t.me/girum_bingo_bot`), tap **Play Game**, and the Mini
   App opens inside Telegram with your Telegram name and account.
8. Share the bot link with your group. Everyone opens it, taps Play Game,
   chooses the same stake room, and plays together in real time.

Optional: BotFather's `/newapp` creates a direct Mini App link
(`t.me/girum_bingo_bot/play`) that can be shared into group chats.

## Security note (before opening it to strangers)

Inside Telegram the client reads the user from `Telegram.WebApp.initDataUnsafe`,
which is convenient but **not verified**. For a private group of friends
playing with fake points this is fine. Before opening the game to the
public, validate `Telegram.WebApp.initData` on the server with your bot
token (HMAC-SHA256 check as described in Telegram's Mini Apps docs) and
derive the player id from the validated data instead of trusting the
client. That is the point where the bot token becomes necessary — supply
it to the server as an environment variable, never in code or chat.

## Project layout

```
server.js          HTTP server: static files, JSON API, SSE live updates
lib/game.js        Pure bingo logic: cards, lines, win detection
lib/rooms.js       Authoritative rooms: joining, calling, claims, prizes
lib/store.js       Durable JSON store for balances, stats, history
public/index.html  Mini App page
public/styles.css  Purple Telegram-style theme
public/app.js      Client: Telegram identity, rendering, manual/auto marking
test/              node:test suites (game, rooms, live server)
data/db.json       Created at runtime (balances/history) — not in git
```

The server is authoritative for cards, the draw, called numbers, marks,
balances, and win validation; clients only render state and send intents
(join / mark / claim / leave / top-up) over the JSON API, and receive live
room state over Server-Sent Events (`GET /api/events`).
