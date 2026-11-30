import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import { postgres } from '@prisma/composer-prisma-cloud/orm';
import medialoopService, { orm } from './src/service.mts';

export default appRoot('medialoop', ({ provision }) => {
  const secretKey = provision(variable.secret({ name: 'SECRET_KEY' })); // Signs JWT auth tokens.
  const imagekitPrivateKey = provision(variable.secret({ name: 'IMAGEKIT_PRIVATE_KEY' })); // Uploads media to ImageKit.
  const db = provision(postgres({ name: 'db', contract: orm, config: './prisma.config.ts' }));
  provision(medialoopService, { deps: { db }, input: { secretKey, imagekitPrivateKey } });
});
