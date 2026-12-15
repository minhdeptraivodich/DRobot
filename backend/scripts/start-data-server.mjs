import { fileURLToPath } from 'node:url';

// Load the server's private backend/.env no matter which directory launched it.
process.chdir(fileURLToPath(new URL('..', import.meta.url)));
process.env.SERVER_DATA_MODE = 'true';
await import('../dist/server.js');
