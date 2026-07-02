import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOST = process.env.HOST ?? '0.0.0.0';
const PORT = Number(process.env.PORT ?? 3000);

// Physics constants live server-side so the simulation is configured from one
// place. The client fetches these on load (and falls back to its own defaults
// if the request fails), giving the server a real role beyond serving files.
const SIM_CONFIG = {
  waveSpeed: 150, // px/s — ring expansion speed ("speed of sound" in the sim)
  maxAge: 7.0, // s before a wavefront ring is culled
  defaults: {
    mach: 0.5, // starting Mach number
    rate: 15, // wavefronts spawned per second
    reach: 900, // px — max radius a wavefront reaches before it is culled
    mode: 'h', // 'h' horizontal travel, 'v' vertical
    trails: true,
    paused: true, // start paused
    sound: true, // start with sound enabled
    soundKind: 'thud' // impulse voice: 'boom' | 'crack' | 'thud'
  },
  limits: {
    mach: { min: 0, max: 2.6, step: 0.01 },
    rate: { min: 1, max: 120, step: 1 },
    reach: { min: 200, max: 2500, step: 50 }
  }
};

const app = Fastify({ logger: true });

// Serve the client app from /public.
await app.register(fastifyStatic, {
  root: join(__dirname, 'public'),
  index: 'index.html'
});

// Simulation configuration for the client.
app.get('/api/config', async () => SIM_CONFIG);

// Lightweight liveness probe.
app.get('/api/health', async () => ({ status: 'ok', uptime: process.uptime() }));

try {
  await app.listen({ host: HOST, port: PORT });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
