import { cp, mkdir } from 'node:fs/promises';

const publicDirectory = new URL('../public/', import.meta.url);
await mkdir(publicDirectory, { recursive: true });
await cp(
  new URL('../../src/assets/nexusdesk.svg', import.meta.url),
  new URL('logo.svg', publicDirectory),
);
await cp(
  new URL('../../docs/assets/', import.meta.url),
  new URL('assets/', publicDirectory),
  { recursive: true },
);
