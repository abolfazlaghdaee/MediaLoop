import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import { SignJWT, jwtVerify } from 'jose';
import service from './service.mjs';

// Everything the app needs arrives through the service declaration.
const { db } = service.load();
const input = service.input();
const jwtSecret = input.secretKey.expose();
const imagekitPrivateKey = input.imagekitPrivateKey.expose();
const secretKeyBytes = new TextEncoder().encode(jwtSecret);

const orm = db.client.orm;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: unknown,
  ) {
    super(typeof detail === 'string' ? detail : 'request failed');
  }
}

/** Wraps a handler so thrown HttpErrors become FastAPI-style `{detail}` responses and anything else a 500. */
function route(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ detail: err.detail });
    return;
  }
  console.error(err);
  res.status(500).json({ detail: 'Internal Server Error' });
}

/** The OAuth2 bearer flow: the token must be present, unrevoked and a valid JWT. */
async function authenticate(req: Request): Promise<{ id: number; token: string }> {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'Not authenticated');
  }
  const token = header.slice('Bearer '.length);
  const revoked = await orm.public.RevokedToken.where((t) => t.token.eq(token)).first();
  if (revoked) {
    throw new HttpError(401, 'Token has been revoked');
  }
  let payload: Record<string, unknown>;
  try {
    payload = (await jwtVerify(token, secretKeyBytes)).payload as Record<string, unknown>;
  } catch {
    throw new HttpError(401, 'Could not validate user');
  }
  const id = payload['id'];
  if (id == null) {
    throw new HttpError(401, 'Could not validate user');
  }
  return { id: id as number, token };
}

function outUser(user: {
  id: number;
  firstName: string;
  lastName: string;
  userName: string;
  email: string;
  role: string;
}) {
  return {
    id: user.id,
    first_name: user.firstName,
    last_name: user.lastName,
    user_name: user.userName,
    email: user.email,
    role: user.role,
  };
}

async function imagekitUpload(file: { buffer: Buffer; originalname: string }) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file.buffer)]));
  form.append('fileName', file.originalname);
  form.append('useUniqueFileName', 'true');
  form.append('tags', 'backend,fastapi');
  const response = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(imagekitPrivateKey + ':').toString('base64'),
    },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`ImageKit upload failed with status ${response.status}`);
  }
  const result = (await response.json()) as { url: string; name: string };
  return { url: result.url, name: result.name };
}

const upload = multer({ storage: multer.memoryStorage() });
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// ---- auth ----

app.post(
  '/auth/',
  route(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const fields = ['first_name', 'last_name', 'user_name', 'email', 'hash_password'] as const;
    const invalid = fields.filter((f) => typeof body[f] !== 'string' || (body[f] as string).length < 1);
    if (invalid.length > 0) {
      res.status(422).json({
        detail: invalid.map((f) => ({
          loc: ['body', f],
          msg: 'String should have at least 1 character',
          type: 'string_too_short',
        })),
      });
      return;
    }
    const created = await orm.public.User.create({
      firstName: body['first_name'] as string,
      lastName: body['last_name'] as string,
      userName: body['user_name'] as string,
      email: body['email'] as string,
      // Sign-up always creates a `user` role, as before.
      role: 'user',
      hashPassword: bcrypt.hashSync(body['hash_password'] as string, 12),
    });
    void created;
    res.status(201).json(null);
  }),
);

app.post(
  '/auth/token',
  route(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = typeof body['username'] === 'string' ? body['username'] : '';
    const password = typeof body['password'] === 'string' ? body['password'] : '';
    const user = await orm.public.User.where((u) => u.userName.eq(username)).first();
    if (!user || !bcrypt.compareSync(password, user.hashPassword)) {
      throw new HttpError(401, 'Could not validate user');
    }
    const token = await new SignJWT({ sub: user.userName, id: user.id, role: user.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setExpirationTime('20m')
      .sign(secretKeyBytes);
    res.json({ access_token: token, token_type: 'bearer' });
  }),
);

// ---- users ----

app.get(
  '/users/',
  route(async (req, res) => {
    const me = await authenticate(req);
    const user = await orm.public.User.first({ id: me.id });
    if (!user) {
      res.status(404).json({ detail: 'User not found' });
      return;
    }
    res.json(outUser(user));
  }),
);

app.put(
  '/users/password',
  route(async (req, res) => {
    const me = await authenticate(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['new_password'] !== 'string' || body['new_password'].length < 6) {
      res.status(422).json({
        detail: [
          {
            loc: ['body', 'new_password'],
            msg: 'String should have at least 6 characters',
            type: 'string_too_short',
          },
        ],
      });
      return;
    }
    const user = await orm.public.User.first({ id: me.id });
    if (!user || !bcrypt.compareSync(String(body['password'] ?? ''), user.hashPassword)) {
      throw new HttpError(401, 'Error on password change');
    }
    await orm.public.User.where({ id: user.id }).update({
      hashPassword: bcrypt.hashSync(body['new_password'], 12),
    });
    res.status(202).json(null);
  }),
);

app.post(
  '/users/logout',
  route(async (req, res) => {
    const { token } = await authenticate(req);
    await orm.public.RevokedToken.create({ token });
    res.json({ message: 'Successfully logged out' });
  }),
);

app.delete(
  '/users/',
  route(async (req, res) => {
    const me = await authenticate(req);
    const user = await orm.public.User.first({ id: me.id });
    if (!user) {
      res.status(404).json({ detail: 'User not found' });
      return;
    }
    await orm.public.User.where({ id: user.id }).delete();
    res.json({ message: 'User deleted successfully' });
  }),
);

// ---- posts ----

app.post(
  '/posts/',
  upload.single('file'),
  route(async (req, res) => {
    const me = await authenticate(req);
    try {
      const file = req.file;
      if (!file) {
        res.status(422).json({ detail: [{ loc: ['body', 'file'], msg: 'field required', type: 'missing' }] });
        return;
      }
      const caption = typeof req.body?.['caption'] === 'string' ? (req.body['caption'] as string) : '';
      const uploadResult = await imagekitUpload(file);
      const isVideo = typeof file.mimetype === 'string' && file.mimetype.startsWith('video/');
      const post = await orm.public.Post.create({
        caption,
        url: uploadResult.url,
        fileType: isVideo ? 'video' : 'image',
        fileName: uploadResult.name,
        ownerId: me.id,
      });
      res.json({
        id: post.id,
        caption: post.caption,
        url: post.url,
        file_type: post.fileType,
        file_name: post.fileName,
        created_at: post.createdAt.toISOString(),
        owner_id: post.ownerId,
      });
    } catch (e) {
      throw new HttpError(500, 'An error occurred while uploading the file: ' + String(e));
    }
  }),
);

app.get(
  '/posts/feed',
  route(async (_req, res) => {
    const posts = await orm.public.Post.orderBy((p) => p.createdAt.desc()).all();
    const users = await orm.public.User.all();
    const emailByOwnerId = new Map<number, string>(users.map((u) => [u.id, u.email]));
    res.json({
      posts: posts.map((post) => ({
        id: String(post.id),
        caption: post.caption,
        url: post.url,
        file_type: post.fileType,
        file_name: post.fileName,
        created_at: post.createdAt.toISOString(),
        // The previous backend compared the numeric owner id with the owner's
        // email address, so this was always false; kept as false.
        'is owner': false,
        email: emailByOwnerId.get(post.ownerId) ?? 'Unknown',
      })),
    });
  }),
);

app.delete(
  '/posts/delete/:post_id',
  route(async (req, res) => {
    const me = await authenticate(req);
    const postId = Number(req.params['post_id']);
    const post = Number.isInteger(postId)
      ? await orm.public.Post.where((p) => p.id.eq(postId)).first()
      : null;
    if (!post || post.ownerId !== me.id) {
      res.status(404).json({ detail: 'Post not found' });
      return;
    }
    await orm.public.Post.where({ id: post.id }).delete();
    res.json({ message: 'Post deleted successfully' });
  }),
);

// ---- web frontend (plain HTML/CSS/JS served from the same origin as the API) ----

const frontendDir = fileURLToPath(new URL('./frontend', import.meta.url));

app.get('/', (_req, res) => {
  res.redirect('/ui/');
});

app.use(
  '/ui',
  express.static(frontendDir, {
    index: 'index.html',
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache');
    },
  }),
);

app.use(errorHandler);

app.listen(service.port(), '0.0.0.0');
