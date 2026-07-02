# Mach Scope · super-sonic

A real-time **wavefront / sonic-boom simulation**. A source emits circular
wavefronts as it travels; push it past the speed of its own waves and the rings
stack up on the listener — that pile-up *is* the boom. Toggle sound and the
overlapping arrivals sum into a saturating crack.

The simulation itself runs in the browser (Canvas + Web Audio). A small
[Fastify](https://fastify.dev/) server serves the app and hands the client its
physics constants at startup.

## Run it

```bash
npm install
npm start
```

Then open **http://localhost:3000**.

For development with auto-restart on file changes:

```bash
npm run dev
```

### Configuration

| Env var | Default   | Description                   |
| ------- | --------- | ----------------------------- |
| `PORT`  | `3000`    | Port the server listens on    |
| `HOST`  | `0.0.0.0` | Interface the server binds to |

## How it works

- **`server.js`** — Fastify app. Serves `public/` and exposes:
  - `GET /api/config` — physics constants (wave speed, max ring age, control
    limits, defaults) the client applies on load.
  - `GET /api/health` — liveness probe.
- **`public/`** — the client:
  - `index.html` — markup
  - `styles.css` — styling
  - `main.js` — the simulation (fetches `/api/config`, falls back to baked-in
    defaults if the request fails, so it also works offline).

## Controls

- **Mach** — source speed relative to wave speed. Below 1 is subsonic, `>1`
  supersonic (a Mach cone forms).
- **Spawn** — wavefronts emitted per second.
- **Sound / Axis / Trails / Reset** — audio, travel direction, motion trails,
  and restart.
- **Drag anywhere** on the canvas to reposition the listener.
