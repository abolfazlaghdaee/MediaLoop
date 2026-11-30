import { compute } from '@prisma/composer-prisma-cloud';
import { dataContract, postgres } from '@prisma/composer-prisma-cloud/orm';
import { secretString } from '@prisma/composer/arktype';
import { type } from 'arktype';
import contractJson from './prisma/contract.json' with { type: 'json' };
import type { Contract } from './prisma/contract.d.ts';
import node from '@prisma/composer/node';

/** The Prisma ORM data contract shared by the database resource and the service's dependency end. */
export const orm = dataContract<Contract>(contractJson);

const inputSchema = type({
  secretKey: secretString(),
  imagekitPrivateKey: secretString(),
});

export default compute({
  name: 'medialoop',
  deps: { db: postgres(orm) },
  input: inputSchema,
  build: node({
    module: import.meta.url,
    dir: '../dist',
    entry: 'server.mjs',
    dependencies: 'external',
  }),
});
