import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import { PostgresCacheProvider } from './postgres-provider';

@Injectable()
export class Cache extends PostgresCacheProvider {
  constructor(db: PrismaClient) {
    super(db, 'cache');
  }
}

@Injectable()
export class SessionCache extends PostgresCacheProvider {
  constructor(db: PrismaClient) {
    super(db, 'session');
  }
}
