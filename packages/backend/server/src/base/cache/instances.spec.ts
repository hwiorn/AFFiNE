import test from 'ava';

import { cacheBackend } from './instances';

test.serial('uses Redis by default', t => {
  const previous = process.env.CACHE_BACKEND;
  delete process.env.CACHE_BACKEND;
  t.is(cacheBackend(), 'redis');
  if (previous === undefined) delete process.env.CACHE_BACKEND;
  else process.env.CACHE_BACKEND = previous;
});

test.serial('uses PostgreSQL when explicitly configured', t => {
  const previous = process.env.CACHE_BACKEND;
  process.env.CACHE_BACKEND = 'postgres';
  t.is(cacheBackend(), 'postgres');
  if (previous === undefined) delete process.env.CACHE_BACKEND;
  else process.env.CACHE_BACKEND = previous;
});
