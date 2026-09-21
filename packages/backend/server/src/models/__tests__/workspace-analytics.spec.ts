import { randomUUID } from 'node:crypto';

import { PrismaClient } from '@prisma/client';
import test from 'ava';

import {
  createModule,
  type TestingModule,
} from '../../__tests__/create-module';
import { Mockers } from '../../__tests__/mocks';
import { type CacheBackend } from '../../base/cache/config';
import { ConfigModule } from '../../base/config';
import { CacheRedis } from '../../base/redis';
import { Models } from '../index';

const backends = ['redis', 'postgres'] as const satisfies CacheBackend[];

// Built one after another: two runtime migrations racing each other fail.
const modules = new Map<CacheBackend, TestingModule>();
for (const provider of backends) {
  modules.set(
    provider,
    await createModule({
      imports: [ConfigModule.override({ cache: { provider } })],
    })
  );
}

test.after.always(async () => {
  await Promise.all([...modules.values()].map(module => module.close()));
});

async function viewCounts(module: TestingModule, workspaceId: string) {
  const [row] = await module.get(PrismaClient).workspaceDocViewDaily.findMany({
    where: { workspaceId },
  });
  return {
    totalViews: Number(row?.totalViews ?? 0),
    uniqueViews: Number(row?.uniqueViews ?? 0),
  };
}

for (const backend of backends) {
  const module = modules.get(backend)!;
  const name = (scenario: string) => `${backend}: ${scenario}`;

  test.serial(name('should count a repeat visitor only once'), async t => {
    const models = module.get(Models);
    const owner = await module.create(Mockers.User);
    const workspace = await module.create(Mockers.Workspace, { owner });
    const docId = randomUUID();
    const view = (visitorId: string) =>
      models.workspaceAnalytics.recordDocView({
        workspaceId: workspace.id,
        docId,
        visitorId,
        isGuest: false,
      });

    await view('visitor-a');
    await view('visitor-a');
    t.deepEqual(await viewCounts(module, workspace.id), {
      totalViews: 2,
      uniqueViews: 1,
    });

    await view('visitor-b');
    t.deepEqual(await viewCounts(module, workspace.id), {
      totalViews: 3,
      uniqueViews: 2,
    });
  });
}

// The point of the swap: on the PostgreSQL backend nothing may reach for the
// Redis client. A command would take it out of the `wait` state it is
// constructed in.
test.serial('should leave the redis cache client untouched', async t => {
  const module = modules.get('postgres')!;
  const models = module.get(Models);
  const owner = await module.create(Mockers.User);
  const workspace = await module.create(Mockers.Workspace, { owner });

  await models.workspaceAnalytics.recordDocView({
    workspaceId: workspace.id,
    docId: randomUUID(),
    visitorId: 'visitor-a',
    isGuest: false,
  });

  t.is(module.get(CacheRedis).status, 'wait');
});
